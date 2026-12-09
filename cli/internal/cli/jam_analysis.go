// Copyright 2026. Hand-written GPS jamming analytics for gpsjam-pp-cli.
// No generator marker: preserved across `cli-printing-press generate --force`.
//
// Cause analysis from per-aircraft ADS-B samples (/v1/samples):
//   interference-type  jamming vs spoofing vs mixed, from integrity loss,
//                      position jumps, geometric/barometric altitude split and
//                      aircraft reported on top of each other
//   source-estimate    rough transmitter location with an error circle
//   pattern            behaviour fingerprint: steady, intermittent, moving, sporadic
//
// Everything here works from what aircraft broadcast. It cannot see the
// transmitter or who operates it, and the outputs say so.

package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"gpsjam-pp-cli/internal/client"
	"gpsjam-pp-cli/internal/store"
)

func init() {
	registerNovelCommand(func(root *cobra.Command, flags *rootFlags) {
		addNovelCommandIfAbsent(root, newJamInterferenceTypeCmd(flags))
		addNovelCommandIfAbsent(root, newJamSourceEstimateCmd(flags))
		addNovelCommandIfAbsent(root, newJamPatternCmd(flags))
	})
}

const jamCauseCaveat = "Inferred from what aircraft broadcast over ADS-B. It does not identify the transmitter, its operator or its purpose."

// ---------------------------------------------------------------- samples

type jamSample struct {
	TS      string   `json:"ts"`
	ICAO    string   `json:"icao"`
	H3      string   `json:"h3"`
	Bad     int      `json:"bad"`
	Lat     float64  `json:"lat"`
	Lon     float64  `json:"lon"`
	Approx  bool     `json:"approx,omitempty"`
	NACp    *int     `json:"nacp"`
	NIC     *int     `json:"nic"`
	AltBaro *int     `json:"alt_baro"`
	AltGeom *int     `json:"alt_geom"`
	GS      *float64 `json:"gs"`
	Track   *float64 `json:"track"`
	Lost    *int     `json:"lost"`
	t       time.Time
}

func (s jamSample) degraded() bool { return s.Bad == 1 || (s.Lost != nil && *s.Lost == 1) }
func (s jamSample) airborne() bool {
	return s.AltBaro != nil && *s.AltBaro > 5000 && (s.GS == nil || *s.GS > 100)
}

type jamSamples struct {
	WindowMin int         `json:"window_min"`
	From      string      `json:"from"`
	To        string      `json:"to"`
	Sweeps    int         `json:"sweeps"`
	Total     int         `json:"total"`
	HasMore   bool        `json:"has_more"`
	Samples   []jamSample `json:"samples"`
}

var errJamSamplesUnavailable = errors.New("this feed has no per-aircraft samples (needs the live ADS-B feed or the synthetic feed)")

func jamFetchSamples(ctx context.Context, flags *rootFlags, b [4]float64, windowMin, limit int) (*jamSamples, error) {
	c, err := flags.newClient()
	if err != nil {
		return nil, err
	}
	return jamFetchSamplesWith(ctx, c, b, windowMin, limit)
}

func jamFetchSamplesWith(ctx context.Context, c *client.Client, b [4]float64, windowMin, limit int) (*jamSamples, error) {
	params := map[string]string{"window_min": strconv.Itoa(windowMin), "limit": strconv.Itoa(limit)}
	if !jamIsGlobal(b) {
		params["bbox"] = fmt.Sprintf("%g,%g,%g,%g", b[0], b[1], b[2], b[3])
	}
	raw, err := c.GetNoCache(ctx, "/v1/samples", params)
	if err != nil {
		var apiErr *client.APIError
		if errors.As(err, &apiErr) && apiErr.StatusCode == 404 {
			return nil, errJamSamplesUnavailable
		}
		return nil, err
	}
	var out jamSamples
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("decoding samples: %w", err)
	}
	for i := range out.Samples {
		out.Samples[i].t, _ = time.Parse(time.RFC3339Nano, out.Samples[i].TS)
	}
	sort.SliceStable(out.Samples, func(i, j int) bool { return out.Samples[i].t.Before(out.Samples[j].t) })
	return &out, nil
}

// ---------------------------------------------------------------- area flags

// jamArea adds --airport/--point/--radius-km to the usual --region/--bbox/--watch.
type jamArea struct {
	region, bbox, watch, airport, point string
	radiusKm                            float64
}

func (a *jamArea) register(cmd *cobra.Command, defRadius float64) {
	cmd.Flags().StringVar(&a.region, "region", "", "Region id (see regions)")
	cmd.Flags().StringVar(&a.bbox, "bbox", "", "Bounding box minLon,minLat,maxLon,maxLat")
	cmd.Flags().StringVar(&a.watch, "watch", "", "Watched area id")
	cmd.Flags().StringVar(&a.airport, "airport", "", "ICAO or IATA airport code (with --radius-km)")
	cmd.Flags().StringVar(&a.point, "point", "", "Centre 'lat,lon' (with --radius-km)")
	cmd.Flags().Float64Var(&a.radiusKm, "radius-km", defRadius, "Radius around --airport or --point")
}

// resolve returns the area's bbox, label and centre (nil unless airport/point).
func (a *jamArea) resolve(ctx context.Context, flags *rootFlags, db *store.Store) ([4]float64, string, *[2]float64, error) {
	var zero [4]float64
	if a.airport != "" || a.point != "" {
		if a.region != "" || a.bbox != "" || a.watch != "" || (a.airport != "" && a.point != "") {
			return zero, "", nil, usageErr(fmt.Errorf("use only one of --region, --bbox, --watch, --airport or --point"))
		}
		if a.radiusKm <= 0 || a.radiusKm > 1000 {
			return zero, "", nil, usageErr(fmt.Errorf("--radius-km must be between 1 and 1000"))
		}
		var lat, lon float64
		label := ""
		if a.airport != "" {
			ap, ok := jamLookupAirport(a.airport)
			if !ok {
				return zero, "", nil, notFoundErr(fmt.Errorf("unknown airport %s", strings.ToUpper(a.airport)))
			}
			lat, lon = ap.Lat, ap.Lon
			label = fmt.Sprintf("%s (%s), %g km", ap.Name, strings.ToUpper(a.airport), a.radiusKm)
		} else {
			if _, err := fmt.Sscanf(strings.TrimSpace(a.point), "%g,%g", &lat, &lon); err != nil {
				return zero, "", nil, usageErr(fmt.Errorf("--point must be lat,lon"))
			}
			label = fmt.Sprintf("%.2f,%.2f, %g km", lat, lon, a.radiusKm)
		}
		return jamCircleBBox(lat, lon, a.radiusKm), label, &[2]float64{lat, lon}, nil
	}
	b, label, err := jamResolveArea(ctx, flags, db, a.region, a.bbox, a.watch)
	return b, label, nil, err
}

// jamPrintLast prints out as JSON with key/value appended last, so a long
// array (map hexes) does not push the summary out of a truncated read.
func jamPrintLast(cmd *cobra.Command, out map[string]any, key string, value any) error {
	head, err := json.Marshal(out)
	if err != nil {
		return err
	}
	tail, err := json.Marshal(map[string]any{key: value})
	if err != nil {
		return err
	}
	raw := append(append(head[:len(head)-1:len(head)-1], ','), tail[1:]...)
	if len(head) == 2 { // empty map
		raw = tail
	}
	var buf bytes.Buffer
	if err := json.Indent(&buf, raw, "", "  "); err != nil {
		return err
	}
	_, err = fmt.Fprintln(cmd.OutOrStdout(), buf.String())
	return err
}

// ---------------------------------------------------------------- interference type

type jamAircraftFlags struct {
	ICAO         string   `json:"icao"`
	Samples      int      `json:"samples"`
	Degraded     bool     `json:"degraded"`
	Jump         bool     `json:"position_jump"`
	MaxJumpKmh   float64  `json:"max_implied_kmh,omitempty"`
	AltSplit     bool     `json:"altitude_split"`
	MaxAltSplit  int      `json:"max_altitude_split_ft,omitempty"`
	Colocated    bool     `json:"colocated"`
	Spoof        bool     `json:"spoofing_indicator"`
	Lat          float64  `json:"lat"`
	Lon          float64  `json:"lon"`
	Indicators   []string `json:"indicators,omitempty"`
	lastH3       string
	degradedOnly bool
}

type jamColocation struct {
	Lat      float64 `json:"lat"`
	Lon      float64 `json:"lon"`
	Aircraft int     `json:"aircraft"`
	TS       string  `json:"ts"`
}

type jamTypeHex struct {
	jamHex
	Kind      string `json:"kind"` // jamming | spoofing | mixed | none
	Degraded  int    `json:"degraded_aircraft"`
	SpoofSign int    `json:"spoofing_aircraft"`
}

type jamTypeResult struct {
	Verdict      string             `json:"verdict"` // jamming | spoofing | mixed | none | insufficient_data
	Confidence   string             `json:"confidence"`
	Reason       string             `json:"reason"`
	Aircraft     int                `json:"aircraft"`
	Degraded     int                `json:"degraded_aircraft"`
	Spoofing     int                `json:"spoofing_aircraft"`
	DegradedOnly int                `json:"degraded_only_aircraft"`
	Indicators   map[string]int     `json:"indicators"`
	Colocations  []jamColocation    `json:"false_position_clusters"`
	Examples     []jamAircraftFlags `json:"examples"`
	Hexes        []jamTypeHex       `json:"hexes"`
}

// jamClassify looks at each aircraft's reports in time order.
//
//	position_jump   consecutive positions imply a speed no airliner can fly
//	altitude_split  GNSS (geometric) altitude far from barometric altitude
//	colocated       3+ airborne aircraft reported within ~2 km of each other in one sweep
//
// Any of these is a spoofing indicator; low NACp or a lost position alone is jamming.
func jamClassify(samples []jamSample) jamTypeResult {
	byAC := map[string][]jamSample{}
	order := []string{}
	for _, s := range samples {
		if _, ok := byAC[s.ICAO]; !ok {
			order = append(order, s.ICAO)
		}
		byAC[s.ICAO] = append(byAC[s.ICAO], s)
	}
	flagsOf := map[string]*jamAircraftFlags{}
	for _, id := range order {
		ss := byAC[id]
		f := &jamAircraftFlags{ICAO: id, Samples: len(ss)}
		for i, s := range ss {
			if s.degraded() {
				f.Degraded = true
			}
			f.Lat, f.Lon, f.lastH3 = s.Lat, s.Lon, s.H3
			if s.AltBaro != nil && s.AltGeom != nil && *s.AltBaro > 5000 {
				d := *s.AltGeom - *s.AltBaro
				if d < 0 {
					d = -d
				}
				if d > 2500 {
					f.AltSplit = true
					if d > f.MaxAltSplit {
						f.MaxAltSplit = d
					}
				}
			}
			if i == 0 {
				continue
			}
			p := ss[i-1]
			if p.Approx || s.Approx || (p.Lost != nil && *p.Lost == 1) || (s.Lost != nil && *s.Lost == 1) {
				continue
			}
			dt := s.t.Sub(p.t).Hours()
			if dt <= 0 || dt > 0.34 {
				continue
			}
			km := jamHaversineKm(p.Lat, p.Lon, s.Lat, s.Lon)
			limit := 1300.0
			if s.GS != nil && *s.GS*1.852*2 > limit {
				limit = *s.GS * 1.852 * 2
			}
			if km > 30 && km/dt > limit {
				f.Jump = true
				if km/dt > f.MaxJumpKmh {
					f.MaxJumpKmh = math.Round(km / dt)
				}
			}
		}
		flagsOf[id] = f
	}
	// Aircraft reported on top of each other (a spoofed receiver reports the spoofer's position).
	type bucket struct {
		ids      map[string]bool
		lat, lon float64
		ts       string
	}
	buckets := map[string]*bucket{}
	for _, s := range samples {
		if s.Approx || !s.airborne() {
			continue
		}
		k := fmt.Sprintf("%s|%.0f|%.0f", s.TS, s.Lat/0.02, s.Lon/0.02)
		b := buckets[k]
		if b == nil {
			b = &bucket{ids: map[string]bool{}, lat: s.Lat, lon: s.Lon, ts: s.TS}
			buckets[k] = b
		}
		b.ids[s.ICAO] = true
	}
	coloc := []jamColocation{}
	seenSpot := [][2]float64{}
	for _, b := range buckets {
		if len(b.ids) < 3 {
			continue
		}
		for id := range b.ids {
			flagsOf[id].Colocated = true
		}
		if !jamNearAny(b.lat, b.lon, seenSpot, 10) {
			seenSpot = append(seenSpot, [2]float64{b.lat, b.lon})
			coloc = append(coloc, jamColocation{Lat: round2(b.lat), Lon: round2(b.lon), Aircraft: len(b.ids), TS: b.ts})
		}
	}
	sort.Slice(coloc, func(i, j int) bool { return coloc[i].Aircraft > coloc[j].Aircraft })

	res := jamTypeResult{Indicators: map[string]int{"position_jump": 0, "altitude_split": 0, "colocated": 0, "integrity_loss": 0}, Colocations: coloc, Examples: []jamAircraftFlags{}}
	type hexAgg struct {
		ac, deg, spoof int
		lat, lon       float64
	}
	hexes := map[string]*hexAgg{}
	for _, id := range order {
		f := flagsOf[id]
		f.Spoof = f.Jump || f.AltSplit || f.Colocated
		if f.Jump {
			f.Indicators = append(f.Indicators, "position_jump")
			res.Indicators["position_jump"]++
		}
		if f.AltSplit {
			f.Indicators = append(f.Indicators, "altitude_split")
			res.Indicators["altitude_split"]++
		}
		if f.Colocated {
			f.Indicators = append(f.Indicators, "colocated")
			res.Indicators["colocated"]++
		}
		if f.Degraded {
			f.Indicators = append(f.Indicators, "integrity_loss")
			res.Indicators["integrity_loss"]++
		}
		res.Aircraft++
		if f.Degraded {
			res.Degraded++
		}
		if f.Spoof {
			res.Spoofing++
		} else if f.Degraded {
			res.DegradedOnly++
			f.degradedOnly = true
		}
		h := hexes[f.lastH3]
		if h == nil {
			h = &hexAgg{}
			hexes[f.lastH3] = h
		}
		h.ac++
		h.lat, h.lon = f.Lat, f.Lon
		if f.Degraded || f.Spoof {
			h.deg++
		}
		if f.Spoof {
			h.spoof++
		}
		if (f.Spoof || f.Degraded) && len(res.Examples) < 12 && (f.Spoof || len(res.Examples) < 6) {
			res.Examples = append(res.Examples, *f)
		}
	}
	for id, h := range hexes {
		pct := 0.0
		if h.ac > 0 {
			pct = round2(100 * float64(h.deg) / float64(h.ac))
		}
		kind := "none"
		switch {
		case h.spoof > 0 && h.deg > h.spoof:
			kind = "mixed"
		case h.spoof > 0:
			kind = "spoofing"
		case h.deg > 0:
			kind = "jamming"
		}
		res.Hexes = append(res.Hexes, jamTypeHex{jamHex: jamHex{H3: id, Lat: h.lat, Lon: h.lon, Aircraft: h.ac, BadAircraft: h.deg, BadPct: pct, Level: jamLevelOf(pct)}, Kind: kind, Degraded: h.deg, SpoofSign: h.spoof})
	}
	sort.Slice(res.Hexes, func(i, j int) bool { return res.Hexes[i].BadPct > res.Hexes[j].BadPct })

	affected := res.Spoofing + res.DegradedOnly
	types := 0
	for _, k := range []string{"position_jump", "altitude_split", "colocated"} {
		if res.Indicators[k] > 0 {
			types++
		}
	}
	switch {
	case res.Aircraft < 10:
		res.Verdict, res.Reason = "insufficient_data", fmt.Sprintf("only %d aircraft in the window", res.Aircraft)
	case res.Spoofing >= 3 && float64(res.Spoofing) >= 0.3*float64(affected):
		res.Verdict = "spoofing"
		if res.DegradedOnly >= 3 && float64(res.DegradedOnly) >= 0.3*float64(affected) {
			res.Verdict = "mixed"
		}
		res.Reason = fmt.Sprintf("%d aircraft show spoofing indicators (%d position jumps, %d altitude splits, %d reported on top of others); %d more only lost integrity",
			res.Spoofing, res.Indicators["position_jump"], res.Indicators["altitude_split"], res.Indicators["colocated"], res.DegradedOnly)
	case res.Degraded >= 2 && float64(res.Degraded) >= 0.02*float64(res.Aircraft):
		res.Verdict = "jamming"
		res.Reason = fmt.Sprintf("%d of %d aircraft lost position integrity with no spoofing indicators", res.Degraded, res.Aircraft)
		if res.Spoofing > 0 {
			res.Reason += fmt.Sprintf(" (%d aircraft had a single spoofing indicator, too few to call it spoofing)", res.Spoofing)
		}
	default:
		res.Verdict, res.Reason = "none", fmt.Sprintf("%d of %d aircraft degraded", res.Degraded, res.Aircraft)
	}
	switch {
	case res.Verdict == "insufficient_data" || res.Verdict == "none":
		res.Confidence = "n/a"
	case affected < 10:
		res.Confidence = "low"
	case res.Verdict == "jamming" && affected >= 30:
		res.Confidence = "high"
	case res.Verdict != "jamming" && types >= 2 && affected >= 10:
		res.Confidence = "high"
	default:
		res.Confidence = "medium"
	}
	if res.Hexes == nil {
		res.Hexes = []jamTypeHex{}
	}
	return res
}

func newJamInterferenceTypeCmd(flags *rootFlags) *cobra.Command {
	var area jamArea
	var dbPath string
	var windowMin, limit int
	cmd := &cobra.Command{
		Use:   "interference-type",
		Short: "Jamming or spoofing? Classifies interference in an area from per-aircraft ADS-B reports",
		Long: "Reads the feed's per-aircraft samples for the last --window-min minutes and looks for spoofing indicators: position jumps no aircraft can fly, " +
			"GNSS altitude far from barometric altitude, and 3+ airborne aircraft reported within about 2 km of each other. Aircraft that only lose integrity (low NACp, lost position) count as jamming. " +
			"Verdict: jamming, spoofing, mixed, none or insufficient_data, with indicator counts, false-position clusters and example aircraft. Heuristic: avionics faults and data glitches can look the same.",
		Example:     "  gpsjam-pp-cli interference-type --region east-med --window-min 60\n  gpsjam-pp-cli interference-type --airport OLBA --radius-km 200",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			b, label, _, err := area.resolve(ctx, flags, db)
			if err != nil {
				return err
			}
			sm, err := jamFetchSamples(ctx, flags, b, windowMin, limit)
			if err != nil {
				return err
			}
			r := jamClassify(sm.Samples)
			out := map[string]any{
				"area": label, "bbox": b, "window_min": sm.WindowMin, "window_from": sm.From, "window_to": sm.To, "sweeps": sm.Sweeps,
				"samples": len(sm.Samples), "result": r, "caveat": jamCauseCaveat + " Spoofing indicators are heuristics: a data glitch or an avionics fault can trigger one, and GNSS altitude also drifts with temperature.",
			}
			if sm.HasMore {
				out["note"] = fmt.Sprintf("sample limit reached (%d of %d); narrow the area or window", len(sm.Samples), sm.Total)
			}
			return jamPrint(cmd, out)
		},
	}
	area.register(cmd, 150)
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().IntVar(&windowMin, "window-min", 60, "Minutes of per-aircraft samples to read (max: the feed's live retention)")
	cmd.Flags().IntVar(&limit, "limit", 100000, "Most samples to read")
	return cmd
}

// ---------------------------------------------------------------- source estimate

type jamSourceEstimate struct {
	Rank             int        `json:"rank"`
	Lat              float64    `json:"lat"`
	Lon              float64    `json:"lon"`
	ErrorRadiusKm    float64    `json:"error_radius_km"`
	Confidence       string     `json:"confidence"` // low | medium
	Method           string     `json:"method"`
	Hexes            int        `json:"hexes"`
	HighHexes        int        `json:"high_hexes"`
	Aircraft         int        `json:"aircraft"`
	DegradedSamples  int        `json:"degraded_samples,omitempty"`
	AffectedRadiusKm float64    `json:"affected_radius_km"`
	CoverageLimited  bool       `json:"coverage_limited"`
	CoveredSectors   int        `json:"covered_sectors_of_8"`
	Near             string     `json:"near,omitempty"`
	Region           string     `json:"region,omitempty"`
	Type             string     `json:"type,omitempty"`
	TypeReason       string     `json:"type_reason,omitempty"`
	BBox             [4]float64 `json:"bbox"`
}

// jamRadioHorizonKm: distance at which an aircraft at altFt can see a ground transmitter.
func jamRadioHorizonKm(altFt float64) float64 {
	m := math.Max(300, altFt*0.3048)
	return 4.12 * math.Sqrt(m)
}

// jamEstimateSource locates one cluster's centre. Hex weights grow with the bad
// share and (sqrt) aircraft count. When per-aircraft samples are given, degraded
// reports are weighted by 1/radio horizon: a low aircraft that loses GNSS must
// be closer to the transmitter than a high one.
func jamEstimateSource(cluster []jamHex, all []jamHex, cellKm float64, samples []jamSample) jamSourceEstimate {
	var sw, sLat, sLon, sw2 float64
	est := jamSourceEstimate{Method: "affected-hex centroid"}
	minLat, minLon, maxLat, maxLon := 90.0, 180.0, -90.0, -180.0
	for _, h := range cluster {
		w := (h.BadPct / 100) * math.Sqrt(float64(h.Aircraft))
		sw += w
		sw2 += w * w
		sLat += w * h.Lat
		sLon += w * h.Lon
		est.Hexes++
		est.Aircraft += h.Aircraft
		if h.Level == "high" {
			est.HighHexes++
		}
		minLat, maxLat = math.Min(minLat, h.Lat), math.Max(maxLat, h.Lat)
		minLon, maxLon = math.Min(minLon, h.Lon), math.Max(maxLon, h.Lon)
	}
	est.BBox = [4]float64{round2(minLon), round2(minLat), round2(maxLon), round2(maxLat)}
	lat, lon := sLat/sw, sLon/sw
	// Refine with low-altitude-weighted degraded reports inside the cluster footprint.
	var pw, pLat, pLon float64
	n := 0
	for _, s := range samples {
		if !s.degraded() || s.Approx || s.Lon < minLon-1 || s.Lon > maxLon+1 || s.Lat < minLat-1 || s.Lat > maxLat+1 {
			continue
		}
		alt := 35000.0
		if s.AltBaro != nil {
			alt = float64(*s.AltBaro)
		}
		w := 1 / jamRadioHorizonKm(alt)
		pw += w
		pLat += w * s.Lat
		pLon += w * s.Lon
		n++
	}
	if n >= 10 {
		lat, lon = 0.5*lat+0.5*pLat/pw, 0.5*lon+0.5*pLon/pw
		est.Method = "affected-hex centroid blended with low-altitude-weighted degraded aircraft reports"
		est.DegradedSamples = n
	}
	est.Lat, est.Lon = math.Round(lat*1000)/1000, math.Round(lon*1000)/1000
	// Spread of the footprint around the estimate.
	var ss, maxD float64
	for _, h := range cluster {
		w := (h.BadPct / 100) * math.Sqrt(float64(h.Aircraft))
		d := jamHaversineKm(lat, lon, h.Lat, h.Lon)
		ss += w * d * d
		maxD = math.Max(maxD, d)
	}
	rms := math.Sqrt(ss / sw)
	nEff := sw * sw / sw2
	errKm := math.Max(cellKm, 1.5*rms/math.Sqrt(math.Max(1, nEff))) + cellKm/2
	// Coverage around the footprint: an affected area clipped by missing
	// traffic (closed airspace, open sea) pulls the centroid away from the source.
	reach := math.Max(maxD*1.3, cellKm*3)
	sectors := map[int]bool{}
	for _, h := range all {
		d := jamHaversineKm(lat, lon, h.Lat, h.Lon)
		if d > cellKm && d <= reach {
			sectors[int(jamBearing(lat, lon, h.Lat, h.Lon)/45)%8] = true
		}
	}
	est.CoveredSectors = len(sectors)
	if len(sectors) < 7 {
		est.CoverageLimited = true
		errKm *= 1.8
	}
	est.ErrorRadiusKm = math.Round(math.Max(20, errKm))
	hexArea := 2.598 * cellKm * cellKm * 0.6
	est.AffectedRadiusKm = math.Round(math.Sqrt(float64(est.Hexes) * hexArea / math.Pi))
	est.Confidence = "medium"
	if est.CoverageLimited || est.Hexes < 4 {
		est.Confidence = "low"
	}
	return est
}

// jamNearestAirport describes a point relative to the nearest listed airport.
func jamNearestAirport(lat, lon float64) string {
	best, bestD := "", math.MaxFloat64
	var bestAp jamAirport
	for code, ap := range jamLoadAirports() {
		if len(code) != 4 {
			continue
		}
		if d := jamHaversineKm(lat, lon, ap.Lat, ap.Lon); d < bestD {
			best, bestD, bestAp = code, d, ap
		}
	}
	if best == "" {
		return ""
	}
	return fmt.Sprintf("%.0f km %s of %s (%s)", bestD, jamCompass(jamBearing(bestAp.Lat, bestAp.Lon, lat, lon)), bestAp.Name, best)
}

func newJamSourceEstimateCmd(flags *rootFlags) *cobra.Command {
	var area jamArea
	var dbPath, date string
	var windowMin, minHexes, minAircraft, top int
	cmd := &cobra.Command{
		Use:   "source-estimate",
		Short: "Rough location of each interference source, with an error circle",
		Long: "Clusters medium/high hexes (the live window by default, or a stored --date) and estimates each cluster's source as the weighted centre of the affected area, " +
			"refined with degraded aircraft reports weighted toward low-flying aircraft. The error radius grows with the footprint's spread and when traffic around it is missing on one side. " +
			"Expect tens of kilometres. A source estimate is a location on the map, not an identification of who or what transmits.",
		Example:     "  gpsjam-pp-cli source-estimate --region baltic\n  gpsjam-pp-cli source-estimate --region black-sea --window-min 60",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			b, label, _, err := area.resolve(ctx, flags, db)
			if err != nil {
				return err
			}
			out := map[string]any{"area": label, "bbox": b}
			var hexes []jamHex
			live := false
			if windowMin > 0 && date == "" {
				w, err := jamFetchLive(ctx, flags, b, windowMin, minAircraft)
				switch {
				case err == nil && w.Sweeps > 0:
					hexes, live = w.Hexes, true
					for k, v := range jamLiveFields(w) {
						out[k] = v
					}
					out["date"] = w.Date()
				case err != nil && !errors.Is(err, errJamLiveUnavailable):
					return err
				}
			}
			if !live {
				if date == "" {
					if date, err = jamLatestDate(db); err != nil {
						return err
					}
				}
				dayMin := minAircraft
				if !cmd.Flags().Changed("min-aircraft") {
					dayMin = 5
				}
				if hexes, err = jamHexesIn(db, b, date, date, dayMin); err != nil {
					return err
				}
				out["date"], out["live"] = date, false
			}
			var samples []jamSample
			if live {
				if sm, err := jamFetchSamples(ctx, flags, b, windowMin, 100000); err == nil {
					samples = sm.Samples
				} else if !errors.Is(err, errJamSamplesUnavailable) {
					return err
				}
			}
			cellKm := jamCellRadiusKm(hexes, db)
			var hot []jamHex
			for _, h := range hexes {
				if h.Level != "low" {
					hot = append(hot, h)
				}
			}
			ests := []jamSourceEstimate{}
			for _, c := range jamCluster(hot, cellKm*2.2) {
				if len(c) < minHexes {
					continue
				}
				e := jamEstimateSource(c, hexes, cellKm, samples)
				if len(samples) > 0 {
					var in []jamSample
					for _, s := range samples {
						if s.Lon >= e.BBox[0]-1 && s.Lon <= e.BBox[2]+1 && s.Lat >= e.BBox[1]-1 && s.Lat <= e.BBox[3]+1 {
							in = append(in, s)
						}
					}
					if t := jamClassify(in); t.Verdict == "jamming" || t.Verdict == "spoofing" || t.Verdict == "mixed" {
						e.Type, e.TypeReason = t.Verdict, t.Reason
					}
				}
				e.Near = jamNearestAirport(e.Lat, e.Lon)
				ests = append(ests, e)
			}
			sort.Slice(ests, func(i, j int) bool {
				return float64(ests[i].HighHexes)*2+float64(ests[i].Hexes) > float64(ests[j].HighHexes)*2+float64(ests[j].Hexes)
			})
			if len(ests) > top {
				ests = ests[:top]
			}
			if regs, err := jamRegions(ctx, flags); err == nil {
				for i := range ests {
					best, bestArea := "", math.MaxFloat64
					for _, r := range regs {
						if ests[i].Lon >= r.BBox[0] && ests[i].Lat >= r.BBox[1] && ests[i].Lon <= r.BBox[2] && ests[i].Lat <= r.BBox[3] {
							if a := (r.BBox[2] - r.BBox[0]) * (r.BBox[3] - r.BBox[1]); a < bestArea {
								best, bestArea = r.Name, a
							}
						}
					}
					ests[i].Region = best
				}
			}
			for i := range ests {
				ests[i].Rank = i + 1
			}
			out["sources"] = ests
			out["caveat"] = jamCauseCaveat + " The estimate assumes one ground or sea-level transmitter per cluster and even traffic around it. Several transmitters, an airborne source, or spoofing (false positions) can move it far off."
			return jamPrintLast(cmd, out, "hexes", hexes)
		},
	}
	area.register(cmd, 300)
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().StringVar(&date, "date", "", "Use a stored UTC day instead of the live window")
	cmd.Flags().IntVar(&windowMin, "window-min", 60, "Live window in minutes (0 = latest stored day)")
	cmd.Flags().IntVar(&minHexes, "min-hexes", 2, "Smallest cluster to estimate")
	cmd.Flags().IntVar(&minAircraft, "min-aircraft", jamLiveDefaultMinAircraft, "Ignore hexes with fewer aircraft (day default 5)")
	cmd.Flags().IntVar(&top, "top", 10, "Most sources to return")
	return cmd
}

// ---------------------------------------------------------------- pattern fingerprint

type jamSweepPoint struct {
	TS       string   `json:"ts"`
	Aircraft int      `json:"aircraft"`
	Degraded int      `json:"degraded"`
	Active   *bool    `json:"active"` // nil = too few aircraft to tell
	Lat      *float64 `json:"lat,omitempty"`
	Lon      *float64 `json:"lon,omitempty"`
}

type jamFingerprint struct {
	Rank          int             `json:"rank"`
	Kind          string          `json:"kind"` // steady | intermittent | moving | sporadic | none | insufficient_data
	Summary       string          `json:"summary"`
	Lat           float64         `json:"lat"`
	Lon           float64         `json:"lon"`
	BBox          [4]float64      `json:"bbox"`
	Region        string          `json:"region,omitempty"`
	Near          string          `json:"near,omitempty"`
	KnownSweeps   int             `json:"known_sweeps"`
	ActiveSweeps  int             `json:"active_sweeps"`
	ActivityPct   float64         `json:"activity_pct"`
	Switches      int             `json:"on_off_switches"`
	DriftKm       float64         `json:"drift_km"`
	DriftKmh      float64         `json:"drift_kmh"`
	DriftHeading  string          `json:"drift_heading,omitempty"`
	DriftFit      float64         `json:"drift_fit_r2"`
	DaysWithData  int             `json:"days_with_data"`
	DaysActive    int             `json:"days_active"`
	FirstSeen     string          `json:"first_seen,omitempty"`
	PeakHoursUTC  []int           `json:"peak_hours_utc,omitempty"`
	QuietHoursUTC []int           `json:"quiet_hours_utc,omitempty"`
	HourlyDays    int             `json:"hourly_days"`
	HourShare     []float64       `json:"hour_of_day_active_share,omitempty"`
	Series        []jamSweepPoint `json:"series"`
}

// jamFingerprintOf reads one cluster's sweeps (samples inside bbox) in time order.
func jamFingerprintOf(samples []jamSample, b [4]float64) jamFingerprint {
	fp := jamFingerprint{BBox: b, Series: []jamSweepPoint{}}
	type sweep struct {
		t             time.Time
		ts            string
		ac, deg       map[string]bool
		w, wLat, wLon float64
	}
	var sweeps []*sweep
	idx := map[string]*sweep{}
	for _, s := range samples {
		if s.Lon < b[0] || s.Lon > b[2] || s.Lat < b[1] || s.Lat > b[3] {
			continue
		}
		sw := idx[s.TS]
		if sw == nil {
			sw = &sweep{t: s.t, ts: s.TS, ac: map[string]bool{}, deg: map[string]bool{}}
			idx[s.TS] = sw
			sweeps = append(sweeps, sw)
		}
		sw.ac[s.ICAO] = true
		if s.degraded() && !s.Approx {
			sw.deg[s.ICAO] = true
			alt := 35000.0
			if s.AltBaro != nil {
				alt = float64(*s.AltBaro)
			}
			w := 1 / jamRadioHorizonKm(alt)
			sw.w += w
			sw.wLat += w * s.Lat
			sw.wLon += w * s.Lon
		}
	}
	sort.Slice(sweeps, func(i, j int) bool { return sweeps[i].t.Before(sweeps[j].t) })
	var prev *bool
	var ts, lats, lons []float64
	for _, sw := range sweeps {
		p := jamSweepPoint{TS: sw.ts, Aircraft: len(sw.ac), Degraded: len(sw.deg)}
		if len(sw.ac) >= 5 {
			a := len(sw.deg) >= 2 && float64(len(sw.deg)) >= 0.05*float64(len(sw.ac))
			p.Active = &a
			fp.KnownSweeps++
			if a {
				fp.ActiveSweeps++
				la, lo := sw.wLat/sw.w, sw.wLon/sw.w
				p.Lat, p.Lon = &la, &lo
				ts = append(ts, sw.t.Sub(sweeps[0].t).Hours())
				lats = append(lats, la)
				lons = append(lons, lo)
			}
			if prev != nil && *prev != a {
				fp.Switches++
			}
			prev = &a
		}
		fp.Series = append(fp.Series, p)
	}
	if fp.KnownSweeps > 0 {
		fp.ActivityPct = round2(100 * float64(fp.ActiveSweeps) / float64(fp.KnownSweeps))
	}
	// Drift of the degraded-report centre: least squares on lat and lon over time.
	if len(ts) >= 4 {
		fit := func(y []float64) (float64, float64, float64) {
			var mt, my float64
			for i := range ts {
				mt += ts[i]
				my += y[i]
			}
			mt /= float64(len(ts))
			my /= float64(len(ts))
			var stt, sty float64
			for i := range ts {
				stt += (ts[i] - mt) * (ts[i] - mt)
				sty += (ts[i] - mt) * (y[i] - my)
			}
			if stt == 0 {
				return my, 0, my
			}
			slope := sty / stt
			return my - slope*mt, slope, my
		}
		aLat, bLat, mLat := fit(lats)
		aLon, bLon, mLon := fit(lons)
		kx := 111 * math.Cos(mLat*math.Pi/180)
		var ssRes, ssTot float64
		for i := range ts {
			dy, dx := (lats[i]-(aLat+bLat*ts[i]))*111, (lons[i]-(aLon+bLon*ts[i]))*kx
			ssRes += dy*dy + dx*dx
			ty, tx := (lats[i]-mLat)*111, (lons[i]-mLon)*kx
			ssTot += ty*ty + tx*tx
		}
		t0, t1 := ts[0], ts[len(ts)-1]
		la0, lo0, la1, lo1 := aLat+bLat*t0, aLon+bLon*t0, aLat+bLat*t1, aLon+bLon*t1
		fp.DriftKm = math.Round(jamHaversineKm(la0, lo0, la1, lo1))
		if t1 > t0 {
			fp.DriftKmh = math.Round(fp.DriftKm / (t1 - t0))
		}
		if ssTot > 0 {
			fp.DriftFit = round2(1 - ssRes/ssTot)
		}
		if fp.DriftKm > 0 {
			fp.DriftHeading = jamCompass(jamBearing(la0, lo0, la1, lo1))
		}
	}
	switch {
	case fp.KnownSweeps < 4:
		fp.Kind = "insufficient_data"
	case fp.ActiveSweeps == 0:
		fp.Kind = "none"
	case fp.ActiveSweeps >= 6 && fp.DriftKm >= 40 && fp.DriftFit >= 0.4:
		fp.Kind = "moving"
	case fp.ActivityPct >= 80:
		fp.Kind = "steady"
	case fp.ActivityPct >= 20 && fp.Switches >= 2:
		fp.Kind = "intermittent"
	default:
		fp.Kind = "sporadic"
	}
	return fp
}

func jamHourRanges(hours []int) string {
	if len(hours) == 0 {
		return ""
	}
	set := map[int]bool{}
	for _, h := range hours {
		set[h] = true
	}
	// Start a run at an hour whose predecessor is not in the set (wrapping past midnight).
	var parts []string
	for h := 0; h < 24; h++ {
		if !set[h] || set[(h+23)%24] && len(set) < 24 {
			continue
		}
		end := h
		for set[(end+1)%24] && (end+1)%24 != h {
			end = (end + 1) % 24
		}
		parts = append(parts, fmt.Sprintf("%02d-%02d", h, (end+1)%24))
	}
	if len(parts) == 0 {
		return "all day"
	}
	if len(parts) > 4 {
		return fmt.Sprintf("on and off through the day (%d of 24 hours)", len(hours))
	}
	return strings.Join(parts, ", ") + " UTC"
}

func newJamPatternCmd(flags *rootFlags) *cobra.Command {
	var area jamArea
	var dbPath string
	var windowMin, days, top int
	cmd := &cobra.Command{
		Use:   "pattern",
		Short: "Behaviour fingerprint per hotspot: steady, intermittent, moving or sporadic",
		Long: "Splits the area into hotspots from the per-aircraft samples of the last --window-min minutes, then for each one reports: the share of sweeps it was active, " +
			"how often it switched on and off, how far and how fast the centre of degraded reports drifted (a moving source can be a ship or a vehicle), " +
			"days active in the stored history, and the hours of day it is usually active (from the feed's hourly history).",
		Example:     "  gpsjam-pp-cli pattern --region black-sea\n  gpsjam-pp-cli pattern --bbox 18,53,24,57 --window-min 360",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			b, label, _, err := area.resolve(ctx, flags, db)
			if err != nil {
				return err
			}
			sm, err := jamFetchSamples(ctx, flags, b, windowMin, 200000)
			if err != nil {
				return err
			}
			// Hexes over the whole window: distinct aircraft and degraded aircraft per cell.
			type agg struct {
				ac, bad  map[string]bool
				lat, lon float64
			}
			cells := map[string]*agg{}
			for _, s := range sm.Samples {
				a := cells[s.H3]
				if a == nil {
					a = &agg{ac: map[string]bool{}, bad: map[string]bool{}, lat: s.Lat, lon: s.Lon}
					cells[s.H3] = a
				}
				a.ac[s.ICAO] = true
				if s.degraded() {
					a.bad[s.ICAO] = true
				}
			}
			var hot []jamHex
			for id, a := range cells {
				if len(a.ac) < 3 {
					continue
				}
				pct := round2(100 * float64(len(a.bad)) / float64(len(a.ac)))
				if pct >= 2 && len(a.bad) >= 1 {
					hot = append(hot, jamHex{H3: id, Lat: a.lat, Lon: a.lon, Aircraft: len(a.ac), BadAircraft: len(a.bad), BadPct: pct, Level: jamLevelOf(pct)})
				}
			}
			cellKm := jamCellRadiusKm(hot, db)
			latest, _ := jamLatestDate(db)
			prof, _ := jamFetchProfile(ctx, flags, b, days, 3)
			fps := []jamFingerprint{}
			for _, c := range jamCluster(hot, cellKm*2.5) {
				if len(c) < 2 {
					continue
				}
				minLat, minLon, maxLat, maxLon := 90.0, 180.0, -90.0, -180.0
				var bad int
				for _, h := range c {
					minLat, maxLat = math.Min(minLat, h.Lat), math.Max(maxLat, h.Lat)
					minLon, maxLon = math.Min(minLon, h.Lon), math.Max(maxLon, h.Lon)
					bad += h.BadAircraft
				}
				if bad < 3 {
					continue
				}
				pad := cellKm / 111
				cb := [4]float64{minLon - pad*1.5, minLat - pad, maxLon + pad*1.5, maxLat + pad}
				fp := jamFingerprintOf(sm.Samples, cb)
				fp.Lat, fp.Lon = round2((minLat+maxLat)/2), round2((minLon+maxLon)/2)
				fp.Near = jamNearestAirport(fp.Lat, fp.Lon)
				// Daily persistence from the stored history.
				if latest != "" {
					from := jamAddDays(latest, -(days - 1))
					rows, err := db.DB().Query(`SELECT date, SUM(level != 'low') FROM jam_hex_day WHERE date >= ? AND date <= ? AND lon >= ? AND lat >= ? AND lon <= ? AND lat <= ? AND aircraft >= 5 GROUP BY date ORDER BY date`,
						from, latest, cb[0], cb[1], cb[2], cb[3])
					if err != nil {
						return err
					}
					for rows.Next() {
						var d string
						var n int
						_ = rows.Scan(&d, &n)
						fp.DaysWithData++
						if n >= 2 {
							fp.DaysActive++
							if fp.FirstSeen == "" {
								fp.FirstSeen = d
							}
						}
					}
					rows.Close()
				}
				// Hours of day from the hourly profile.
				if prof != nil {
					var obs, act [24]float64
					for _, h := range prof.Hexes {
						if h.Lon < cb[0] || h.Lon > cb[2] || h.Lat < cb[1] || h.Lat > cb[3] {
							continue
						}
						for i := 0; i < 24; i++ {
							obs[i] += h.Observed[i]
							act[i] += h.Active[i]
						}
					}
					fp.HourlyDays = prof.Days
					share := make([]float64, 24)
					mx := 0.0
					for i := range share {
						if obs[i] > 0 {
							share[i] = round2(act[i] / obs[i])
						}
						mx = math.Max(mx, share[i])
					}
					if mx > 0 {
						fp.HourShare = share
						for i, v := range share {
							if v >= 0.6*mx {
								fp.PeakHoursUTC = append(fp.PeakHoursUTC, i)
							} else if v <= 0.2*mx {
								fp.QuietHoursUTC = append(fp.QuietHoursUTC, i)
							}
						}
					}
				}
				parts := []string{}
				switch fp.Kind {
				case "moving":
					parts = append(parts, fmt.Sprintf("moving: the centre of degraded reports drifted %.0f km %s at about %.0f km/h (fit %.2f), which fits a source on a ship or vehicle", fp.DriftKm, fp.DriftHeading, fp.DriftKmh, fp.DriftFit))
				case "steady":
					parts = append(parts, fmt.Sprintf("steady: active in %.0f%% of %d sweeps", fp.ActivityPct, fp.KnownSweeps))
				case "intermittent":
					parts = append(parts, fmt.Sprintf("intermittent: active in %.0f%% of %d sweeps, switching on/off %d times", fp.ActivityPct, fp.KnownSweeps, fp.Switches))
				case "sporadic":
					parts = append(parts, fmt.Sprintf("sporadic: active in only %.0f%% of %d sweeps", fp.ActivityPct, fp.KnownSweeps))
				default:
					parts = append(parts, strings.ReplaceAll(fp.Kind, "_", " "))
				}
				if fp.DaysWithData > 0 {
					parts = append(parts, fmt.Sprintf("active on %d of the last %d days with data", fp.DaysActive, fp.DaysWithData))
				}
				if len(fp.PeakHoursUTC) > 0 && len(fp.PeakHoursUTC) < 22 && fp.HourlyDays >= 2 {
					parts = append(parts, "usually active "+jamHourRanges(fp.PeakHoursUTC))
				}
				fp.Summary = strings.Join(parts, "; ")
				fps = append(fps, fp)
			}
			sort.Slice(fps, func(i, j int) bool { return fps[i].ActiveSweeps > fps[j].ActiveSweeps })
			if len(fps) > top {
				fps = fps[:top]
			}
			if regs, err := jamRegions(ctx, flags); err == nil {
				for i := range fps {
					best, bestArea := "", math.MaxFloat64
					for _, r := range regs {
						if fps[i].Lon >= r.BBox[0] && fps[i].Lat >= r.BBox[1] && fps[i].Lon <= r.BBox[2] && fps[i].Lat <= r.BBox[3] {
							if a := (r.BBox[2] - r.BBox[0]) * (r.BBox[3] - r.BBox[1]); a < bestArea {
								best, bestArea = r.Name, a
							}
						}
					}
					fps[i].Region = best
				}
			}
			for i := range fps {
				fps[i].Rank = i + 1
			}
			out := map[string]any{
				"area": label, "bbox": b, "window_min": sm.WindowMin, "window_from": sm.From, "window_to": sm.To, "sweeps": sm.Sweeps,
				"hotspots": fps, "caveat": jamCauseCaveat + " A moving pattern can also come from traffic shifting; check the fit and the aircraft counts.",
			}
			if prof != nil {
				out["hourly_history_days"] = prof.Days
			}
			return jamPrint(cmd, out)
		},
	}
	area.register(cmd, 300)
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().IntVar(&windowMin, "window-min", 360, "Minutes of per-aircraft samples to read (max: the feed's live retention)")
	cmd.Flags().IntVar(&days, "days", 14, "Days of daily and hourly history for persistence and hours of day")
	cmd.Flags().IntVar(&top, "top", 10, "Most hotspots to return")
	return cmd
}
