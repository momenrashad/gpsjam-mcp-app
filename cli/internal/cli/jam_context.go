// Copyright 2026. Hand-written GPS jamming analytics for gpsjam-pp-cli.
// No generator marker: preserved across `cli-printing-press generate --force`.
//
// area-context: public information near a hotspot, as context only.
//   - a bundled list of published advisories (EASA SIB 2022-02R4 areas and
//     EASA's list of FIRs with reported GNSS interference), each with source
//     and date; extend or replace with GPSJAM_CONTEXT_FILE (conflict-zone
//     bulletins can be added there)
//   - optional live NOTAMs that mention GNSS for nearby airports, from a NOTAM
//     API set with GPSJAM_NOTAM_URL_TEMPLATE (e.g. the FAA NOTAM API)
// Nothing here says who or what causes interference, and the output says so.

package cli

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

//go:embed jam_context.json
var jamContextJSON []byte

func init() {
	registerNovelCommand(func(root *cobra.Command, flags *rootFlags) {
		addNovelCommandIfAbsent(root, newJamAreaContextCmd(flags))
	})
}

const jamContextDisclaimer = "Context only. These are public advisories and listings near the area; they do not identify who or what causes the interference, and none of this is evidence of responsibility."

type jamContextItem struct {
	ID          string     `json:"id"`
	Kind        string     `json:"kind"` // gnss_advisory | gnss_affected_fir | conflict_zone | airspace_restriction | other
	Name        string     `json:"name"`
	BBox        [4]float64 `json:"bbox"`
	Approximate bool       `json:"approximate,omitempty"`
	Source      string     `json:"source"`
	SourceURL   string     `json:"source_url,omitempty"`
	AsOf        string     `json:"as_of"`
	ValidUntil  string     `json:"valid_until,omitempty"`
}

func jamLoadContext() ([]jamContextItem, []string, error) {
	var doc struct {
		Items []jamContextItem `json:"items"`
	}
	if err := json.Unmarshal(jamContextJSON, &doc); err != nil {
		return nil, nil, fmt.Errorf("bundled context: %w", err)
	}
	items := doc.Items
	var notes []string
	if p := os.Getenv("GPSJAM_CONTEXT_FILE"); p != "" {
		raw, err := os.ReadFile(p)
		if err != nil {
			return nil, nil, fmt.Errorf("GPSJAM_CONTEXT_FILE: %w", err)
		}
		var extra struct {
			Replace bool             `json:"replace"`
			Items   []jamContextItem `json:"items"`
		}
		if err := json.Unmarshal(raw, &extra); err != nil {
			return nil, nil, fmt.Errorf("GPSJAM_CONTEXT_FILE: %w", err)
		}
		if extra.Replace {
			items = nil
		}
		byID := map[string]int{}
		for i, it := range items {
			byID[it.ID] = i
		}
		for _, it := range extra.Items {
			if i, ok := byID[it.ID]; ok {
				items[i] = it
			} else {
				items = append(items, it)
			}
		}
		notes = append(notes, fmt.Sprintf("context file %s: %d item(s)", p, len(extra.Items)))
	}
	return items, notes, nil
}

// jamDistToBBoxKm is 0 inside the box, else the distance to its nearest point.
func jamDistToBBoxKm(lat, lon float64, b [4]float64) float64 {
	cl := math.Max(b[1], math.Min(b[3], lat))
	co := math.Max(b[0], math.Min(b[2], lon))
	if cl == lat && co == lon {
		return 0
	}
	return jamHaversineKm(lat, lon, cl, co)
}

var jamNotamGNSS = regexp.MustCompile(`(?i)\b(GNSS|GPS|RAIM|JAMM\w*|SPOOF\w*|RNAV\s*\(?GNSS|GBAS|SBAS|EGNOS)\b`)

type jamNotam struct {
	ID       string `json:"id"`
	Location string `json:"location"`
	Start    string `json:"effective_start,omitempty"`
	End      string `json:"effective_end,omitempty"`
	Text     string `json:"text"`
}

// jamFetchNotams asks the configured NOTAM API for one location and keeps GNSS-related NOTAMs.
// It understands the FAA NOTAM API GeoJSON shape and a plain {"notams":[{id,location,text,...}]}.
func jamFetchNotams(icao string) ([]jamNotam, error) {
	tpl := os.Getenv("GPSJAM_NOTAM_URL_TEMPLATE")
	u := strings.ReplaceAll(tpl, "{icao}", url.QueryEscape(icao))
	req, err := http.NewRequest("GET", u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("accept", "application/json")
	req.Header.Set("user-agent", "gpsjam-pp-cli")
	if h := os.Getenv("GPSJAM_NOTAM_HEADERS"); h != "" {
		var m map[string]string
		if err := json.Unmarshal([]byte(h), &m); err != nil {
			return nil, fmt.Errorf("GPSJAM_NOTAM_HEADERS must be a JSON object: %w", err)
		}
		for k, v := range m {
			req.Header.Set(k, v)
		}
	}
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("NOTAM API HTTP %d for %s", resp.StatusCode, icao)
	}
	var doc struct {
		Items []struct {
			Properties struct {
				Core struct {
					Notam struct {
						ID             string `json:"id"`
						Number         string `json:"number"`
						Location       string `json:"location"`
						ICAOLocation   string `json:"icaoLocation"`
						EffectiveStart string `json:"effectiveStart"`
						EffectiveEnd   string `json:"effectiveEnd"`
						Text           string `json:"text"`
					} `json:"notam"`
				} `json:"coreNOTAMData"`
			} `json:"properties"`
		} `json:"items"`
		Notams []jamNotam `json:"notams"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, fmt.Errorf("NOTAM API: %w", err)
	}
	all := doc.Notams
	for _, it := range doc.Items {
		n := it.Properties.Core.Notam
		id := n.Number
		if id == "" {
			id = n.ID
		}
		loc := n.ICAOLocation
		if loc == "" {
			loc = n.Location
		}
		all = append(all, jamNotam{ID: id, Location: loc, Start: n.EffectiveStart, End: n.EffectiveEnd, Text: n.Text})
	}
	out := []jamNotam{}
	for _, n := range all {
		if jamNotamGNSS.MatchString(n.Text) {
			if n.Location == "" {
				n.Location = icao
			}
			out = append(out, n)
		}
	}
	return out, nil
}

func newJamAreaContextCmd(flags *rootFlags) *cobra.Command {
	var area jamArea
	var dbPath string
	var lat, lon float64
	var notamAirports int
	cmd := &cobra.Command{
		Use:   "area-context",
		Short: "Public advisories and GNSS NOTAMs near a hotspot (context only, no attribution)",
		Long: "Lists published items near a point or area: areas named in EASA's GNSS outage bulletin, FIRs on EASA's list of reported GNSS interference, " +
			"any conflict-zone bulletins or other items added through GPSJAM_CONTEXT_FILE, and, when GPSJAM_NOTAM_URL_TEMPLATE is set, current NOTAMs mentioning GNSS for the nearest airports. " +
			"Every item carries its source and date. This is context, not attribution: it never says who causes interference.",
		Example:     "  gpsjam-pp-cli area-context --point 54.7,20.5 --radius-km 200\n  gpsjam-pp-cli area-context --airport OLBA",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			if cmd.Flags().Changed("lat") || cmd.Flags().Changed("lon") {
				area.point = fmt.Sprintf("%g,%g", lat, lon)
			}
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			b, label, centre, err := area.resolve(ctx, flags, db)
			if err != nil {
				return err
			}
			if jamIsGlobal(b) {
				return usageErr(fmt.Errorf("give a point, airport, bbox, region or watch"))
			}
			c := [2]float64{(b[1] + b[3]) / 2, (b[0] + b[2]) / 2}
			radius := area.radiusKm
			if centre != nil {
				c = *centre
			} else {
				radius = jamHaversineKm(c[0], c[1], b[3], b[2])
			}
			items, notes, err := jamLoadContext()
			if err != nil {
				return err
			}
			type hit struct {
				jamContextItem
				DistanceKm float64 `json:"distance_km"`
				Inside     bool    `json:"within_approx_area"`
				Stale      bool    `json:"stale,omitempty"`
				Expired    bool    `json:"expired,omitempty"`
			}
			now := time.Now().UTC()
			hits := []hit{}
			for _, it := range items {
				d := jamDistToBBoxKm(c[0], c[1], it.BBox)
				if d > radius {
					continue
				}
				h := hit{jamContextItem: it, DistanceKm: math.Round(d), Inside: d == 0}
				if t, err := time.Parse("2006-01-02", it.AsOf); err == nil && now.Sub(t) > 90*24*time.Hour {
					h.Stale = true
				}
				if t, err := time.Parse("2006-01-02", it.ValidUntil); err == nil && now.After(t.Add(24*time.Hour)) {
					h.Expired = true
				}
				hits = append(hits, h)
			}
			sort.SliceStable(hits, func(i, j int) bool { return hits[i].DistanceKm < hits[j].DistanceKm })
			out := map[string]any{"area": label, "centre": c, "radius_km": math.Round(radius), "items": hits, "disclaimer": jamContextDisclaimer,
				"areas_note": "Areas are approximate bounding boxes, so within_approx_area can be true near a border; check the source for the exact area."}
			// NOTAMs for the nearest airports.
			if os.Getenv("GPSJAM_NOTAM_URL_TEMPLATE") != "" && notamAirports > 0 {
				type apd struct {
					code string
					d    float64
				}
				var aps []apd
				for code, ap := range jamLoadAirports() {
					if len(code) != 4 {
						continue
					}
					if d := jamHaversineKm(c[0], c[1], ap.Lat, ap.Lon); d <= math.Max(radius, 150) {
						aps = append(aps, apd{code, d})
					}
				}
				sort.Slice(aps, func(i, j int) bool { return aps[i].d < aps[j].d })
				if len(aps) > notamAirports {
					aps = aps[:notamAirports]
				}
				notams := []jamNotam{}
				checked := []string{}
				for _, a := range aps {
					ns, err := jamFetchNotams(a.code)
					if err != nil {
						notes = append(notes, err.Error())
						continue
					}
					checked = append(checked, a.code)
					notams = append(notams, ns...)
				}
				out["notams"] = map[string]any{"airports_checked": checked, "gnss_notams": notams}
			} else {
				out["notams"] = map[string]any{"configured": false, "note": "set GPSJAM_NOTAM_URL_TEMPLATE (and GPSJAM_NOTAM_HEADERS) to include current GNSS NOTAMs; otherwise check official NOTAM sources"}
			}
			if len(notes) > 0 {
				out["note"] = strings.Join(notes, "; ")
			}
			return jamPrint(cmd, out)
		},
	}
	area.register(cmd, 150)
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().Float64Var(&lat, "lat", 0, "Latitude (with --lon), same as --point")
	cmd.Flags().Float64Var(&lon, "lon", 0, "Longitude (with --lat)")
	cmd.Flags().IntVar(&notamAirports, "notam-airports", 3, "Nearest airports to query for GNSS NOTAMs")
	return cmd
}
