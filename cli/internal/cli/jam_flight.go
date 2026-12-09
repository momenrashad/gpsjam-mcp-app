// Copyright 2026. Hand-written GPS jamming analytics for gpsjam-pp-cli.
// No generator marker: preserved across `cli-printing-press generate --force`.
// flight-check: is a specific flight crossing GPS interference right now?
// Reads the aircraft's live ADS-B state from the feed (/v1/flight), its own
// position integrity, the live window around it, and the path ahead.

package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"

	"github.com/spf13/cobra"

	"gpsjam-pp-cli/internal/client"
)

// jamFlightState is one aircraft as /v1/flight returns it.
type jamFlightState struct {
	Hex          string   `json:"hex"`
	Callsign     string   `json:"callsign"`
	Registration string   `json:"registration,omitempty"`
	Type         string   `json:"type,omitempty"`
	Lat          *float64 `json:"lat"`
	Lon          *float64 `json:"lon"`
	PositionAgeS *float64 `json:"position_age_s,omitempty"`
	PositionLost bool     `json:"position_lost"`
	AltBaro      any      `json:"alt_baro,omitempty"`
	GroundSpeed  *float64 `json:"gs,omitempty"`
	Track        *float64 `json:"track,omitempty"`
	NACp         *float64 `json:"nac_p,omitempty"`
	NIC          *float64 `json:"nic,omitempty"`
	Degraded     bool     `json:"degraded"`
	OnGround     bool     `json:"on_ground"`
	Squawk       string   `json:"squawk,omitempty"`
	Recent       []struct {
		TS  string  `json:"ts"`
		H3  string  `json:"h3"`
		Lat float64 `json:"lat"`
		Lon float64 `json:"lon"`
		Bad bool    `json:"bad"`
	} `json:"recent_track"`
}

type jamFlightResp struct {
	Query        string           `json:"query"`
	Source       string           `json:"source"`
	FetchedAt    string           `json:"fetched_at"`
	Note         string           `json:"note,omitempty"`
	Aircraft     []jamFlightState `json:"aircraft"`
	NACpBadBelow float64          `json:"nacp_bad_below"`
}

// jamDestination moves distKm from a point along a bearing.
func jamDestination(lat, lon, bearingDeg, distKm float64) (float64, float64) {
	const r = 6371.0
	d := distKm / r
	b := bearingDeg * math.Pi / 180
	p1, l1 := lat*math.Pi/180, lon*math.Pi/180
	p2 := math.Asin(math.Sin(p1)*math.Cos(d) + math.Cos(p1)*math.Sin(d)*math.Cos(b))
	l2 := l1 + math.Atan2(math.Sin(b)*math.Sin(d)*math.Cos(p1), math.Cos(d)-math.Sin(p1)*math.Sin(p2))
	return p2 * 180 / math.Pi, math.Mod(l2*180/math.Pi+540, 360) - 180
}

type jamPathSample struct {
	Lat    float64 `json:"lat"`
	Lon    float64 `json:"lon"`
	Km     float64 `json:"km_from_start"`
	Min    float64 `json:"minutes_ahead"`
	Level  string  `json:"level"`
	BadPct float64 `json:"bad_pct"`
	H3     string  `json:"h3,omitempty"`
}

// jamProjectPath samples the straight-ahead path every stepKm for aheadMin
// minutes at the current ground speed and track, taking the worst hex within
// corridorKm (+ half a cell) of each sample.
func jamProjectPath(lat, lon, track, gsKt, aheadMin, stepKm, corridorKm, cellKm float64, hexes []jamHex) []jamPathSample {
	kmPerMin := gsKt * 1.852 / 60
	total := kmPerMin * aheadMin
	n := int(math.Max(1, math.Ceil(total/stepKm)))
	out := make([]jamPathSample, 0, n+1)
	for i := 0; i <= n; i++ {
		km := math.Min(total, float64(i)*stepKm)
		la, lo := jamDestination(lat, lon, track, km)
		s := jamPathSample{Lat: round2(la), Lon: round2(lo), Km: math.Round(km), Level: "none"}
		if kmPerMin > 0 {
			s.Min = math.Round(km / kmPerMin)
		}
		for _, h := range hexes {
			if jamHaversineKm(la, lo, h.Lat, h.Lon) <= corridorKm+cellKm*0.5 && (s.Level == "none" || h.BadPct > s.BadPct) {
				s.Level, s.BadPct, s.H3 = h.Level, h.BadPct, h.H3
			}
		}
		out = append(out, s)
	}
	return out
}

// jamFlightVerdict decides in_interference / approaching / clear for one aircraft.
func jamFlightVerdict(ac jamFlightState, here jamAreaSummary, atPos string, path []jamPathSample) (string, string, *jamPathSample) {
	var firstHit *jamPathSample
	for i := range path {
		if path[i].Km > 0 && (path[i].Level == "medium" || path[i].Level == "high") {
			firstHit = &path[i]
			break
		}
	}
	switch {
	case ac.PositionLost:
		return "in_interference", "the aircraft has stopped reporting a position (typical under heavy jamming)", firstHit
	case ac.Degraded:
		nac := "low"
		if ac.NACp != nil {
			nac = fmt.Sprintf("%g", *ac.NACp)
		}
		return "in_interference", fmt.Sprintf("the aircraft itself reports degraded position integrity (NACp %s)", nac), firstHit
	case atPos == "high" || atPos == "medium":
		return "in_interference", fmt.Sprintf("it is inside a %s-interference hex, although its own integrity still looks normal", atPos), firstHit
	case firstHit != nil:
		return "approaching", fmt.Sprintf("%s interference about %g km ahead (about %g min at current speed and track)", firstHit.Level, firstHit.Km, firstHit.Min), firstHit
	case here.Status == "no_data":
		return "clear", "no other aircraft around it in the live window to compare with; its own integrity looks normal", nil
	default:
		return "clear", "its own integrity is normal and no medium or high hexes are around it or on the path ahead", nil
	}
}

func newJamFlightCheckCmd(flags *rootFlags) *cobra.Command {
	var dbPath, callsign, hex string
	var windowMin, minAircraft int
	var aheadMin, corridorKm, radiusKm float64
	cmd := &cobra.Command{
		Use:   "flight-check",
		Short: "Is a specific flight crossing GPS interference right now (live ADS-B)",
		Long: "Looks the flight up by callsign (or ICAO 24-bit hex) through the feed's /v1/flight, then reports its own position integrity (NACp), " +
			"the live window's hexes within --radius-km of it, and the straight-ahead path for --ahead-min at its current ground speed and track. " +
			"verdict is in_interference (own integrity degraded, position lost, or inside a medium/high hex), approaching (medium/high on the path ahead), clear, or not_found.",
		Example:     "  gpsjam-pp-cli flight-check --callsign FIN1EA\n  gpsjam-pp-cli flight-check --hex 461f2a --ahead-min 45",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			callsign = strings.ToUpper(strings.TrimSpace(callsign))
			hex = strings.ToLower(strings.TrimSpace(hex))
			if callsign == "" && hex == "" {
				return usageErr(fmt.Errorf("give --callsign (e.g. FIN1EA) or --hex (ICAO 24-bit address)"))
			}
			c, err := flags.newClient()
			if err != nil {
				return err
			}
			params := map[string]string{}
			if callsign != "" {
				params["callsign"] = callsign
			}
			if hex != "" {
				params["hex"] = hex
			}
			params["window_min"] = fmt.Sprint(windowMin)
			raw, err := c.GetNoCache(ctx, "/v1/flight", params)
			if err != nil {
				var apiErr *client.APIError
				if errors.As(err, &apiErr) && apiErr.StatusCode == 404 {
					return notFoundErr(fmt.Errorf("this feed has no flight lookup (/v1/flight); use the live ADS-B feed"))
				}
				return classifyAPIError(cmd.OutOrStdout(), err, flags)
			}
			var fr jamFlightResp
			if err := json.Unmarshal(raw, &fr); err != nil {
				return fmt.Errorf("decoding flight: %w", err)
			}
			query := callsign
			if query == "" {
				query = hex
			}
			res := map[string]any{"query": query, "source": fr.Source, "fetched_at": fr.FetchedAt, "ahead_min": aheadMin, "corridor_km": corridorKm, "radius_km": radiusKm}
			if fr.Note != "" {
				res["note"] = fr.Note
			}
			if len(fr.Aircraft) == 0 {
				res["verdict"] = "not_found"
				res["reason"] = "no aircraft with that callsign is visible in ADS-B right now (not airborne, outside coverage, or not broadcasting the callsign)"
				res["flights"] = []any{}
				return jamPrint(cmd, res)
			}
			if len(fr.Aircraft) > 5 {
				fr.Aircraft = fr.Aircraft[:5]
			}
			var db interface{ Close() error }
			store, err := jamOpenStore(ctx, dbPath)
			if err == nil {
				db = store
				defer db.Close()
			}
			flights := []map[string]any{}
			for _, ac := range fr.Aircraft {
				f := map[string]any{"aircraft": ac}
				lat, lon, ok := 0.0, 0.0, false
				if ac.Lat != nil && ac.Lon != nil {
					lat, lon, ok = *ac.Lat, *ac.Lon, true
				} else if n := len(ac.Recent); n > 0 {
					lat, lon, ok = ac.Recent[n-1].Lat, ac.Recent[n-1].Lon, true
					f["position_from"] = "last hex in the live window"
				}
				if !ok {
					f["verdict"], f["reason"] = "unknown", "no position for this aircraft"
					flights = append(flights, f)
					continue
				}
				aheadKm := 0.0
				if ac.GroundSpeed != nil && ac.Track != nil && !ac.OnGround {
					aheadKm = *ac.GroundSpeed * 1.852 / 60 * aheadMin
				}
				// One box around the aircraft and the path ahead.
				bb := jamCircleBBox(lat, lon, math.Max(radiusKm, aheadKm)+corridorKm+70)
				var hexes []jamHex
				basis := "live"
				w, lerr := jamFetchLiveWith(ctx, c, bb, windowMin, minAircraft)
				switch {
				case lerr == nil && w.Sweeps > 0:
					hexes = w.Hexes
					f["window"] = jamLiveFields(w)
				case lerr == nil || errors.Is(lerr, errJamLiveUnavailable):
					basis = "day"
					if store != nil {
						if d, derr := jamLatestDate(store); derr == nil {
							hexes, _ = jamHexesIn(store, bb, d, d, 5)
							f["date"] = d
						}
					}
				default:
					return lerr
				}
				f["basis"] = basis
				cellKm := jamCellRadiusKm(hexes, nil)
				near := jamNearPoint(hexes, lat, lon, radiusKm, cellKm)
				here := jamSummarizeNear(near, cellKm)
				atPos := "none"
				if len(near) > 0 && near[0].DistanceKm <= cellKm {
					atPos = near[0].Level
				}
				var path []jamPathSample
				if aheadKm > 0 {
					path = jamProjectPath(lat, lon, *ac.Track, *ac.GroundSpeed, aheadMin, 20, corridorKm, cellKm, hexes)
				}
				verdict, reason, hit := jamFlightVerdict(ac, here, atPos, path)
				badSweeps := 0
				for _, r := range ac.Recent {
					if r.Bad {
						badSweeps++
					}
				}
				f["verdict"], f["reason"] = verdict, reason
				f["position"] = map[string]float64{"lat": lat, "lon": lon}
				f["level_at_position"] = atPos
				f["around"] = here
				f["hexes"] = near
				f["path_ahead"] = path
				if hit != nil {
					f["first_interference_ahead"] = hit
				}
				f["recent_bad_sweeps"] = badSweeps
				f["recent_sweeps"] = len(ac.Recent)
				flights = append(flights, f)
			}
			// Headline from the first (closest match) aircraft.
			res["verdict"] = flights[0]["verdict"]
			res["reason"] = flights[0]["reason"]
			res["flights"] = flights
			return jamPrint(cmd, res)
		},
	}
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path (daily fallback when the feed has no live window)")
	cmd.Flags().StringVar(&callsign, "callsign", "", "Flight callsign as broadcast, e.g. FIN1EA, QTR1, UAE5")
	cmd.Flags().StringVar(&hex, "hex", "", "ICAO 24-bit address instead of a callsign")
	cmd.Flags().IntVar(&windowMin, "window-min", 15, "Live window in minutes")
	cmd.Flags().IntVar(&minAircraft, "min-aircraft", jamLiveDefaultMinAircraft, "Ignore live hexes with fewer aircraft")
	cmd.Flags().Float64Var(&aheadMin, "ahead-min", 30, "Minutes of straight-ahead path to check")
	cmd.Flags().Float64Var(&corridorKm, "corridor-km", 30, "Half-width of the path corridor")
	cmd.Flags().Float64Var(&radiusKm, "radius-km", 100, "Radius around the aircraft for the 'around' summary")
	return cmd
}
