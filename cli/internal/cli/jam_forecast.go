// Copyright 2026. Hand-written GPS jamming analytics for gpsjam-pp-cli.
// No generator marker: preserved across `cli-printing-press generate --force`.
//
// Forecast: the probability that a hex is at medium or high interference in a
// coming UTC hour. A pattern model, not a prediction of anyone's intent:
//
//   p_day   share of recent days the hex was active (stored daily history),
//           shrunk toward the area's average when there are few days
//   p_hour  share of past days the hex was active in that hour of day (the
//           feed's hourly history, recent days weigh more), shrunk toward p_day
//   now     whether the hex is active in the live window; it dominates the
//           next hours and fades with a 3 hour time constant
//
//   p = w*now + (1-w)*p_hour,   w = exp(-lead_hours/3) when the hex is seen live
//
// Reliability is reported with every forecast: below 3 days of hourly history
// it is "low", below 14 "medium", otherwise "high".

package cli

import (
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
		addNovelCommandIfAbsent(root, newJamForecastCmd(flags))
		addNovelCommandIfAbsent(root, newJamRouteForecastCmd(flags))
	})
}

type jamProfileHex struct {
	H3         string    `json:"h3"`
	Lat        float64   `json:"lat"`
	Lon        float64   `json:"lon"`
	Observed   []float64 `json:"observed"`
	Active     []float64 `json:"active"`
	High       []float64 `json:"high"`
	ObservedW  []float64 `json:"observed_w"`
	ActiveW    []float64 `json:"active_w"`
	HighW      []float64 `json:"high_w"`
	Days       int       `json:"days"`
	ActiveDays int       `json:"active_days"`
	LastActive string    `json:"last_active"`
}

type jamProfile struct {
	From         string          `json:"from"`
	To           string          `json:"to"`
	Days         int             `json:"days"`
	HoursSwept   int             `json:"hours_with_sweeps"`
	FirstHour    string          `json:"first_hour"`
	HalfLifeDays float64         `json:"half_life_days"`
	Hexes        []jamProfileHex `json:"hexes"`
}

var errJamProfileUnavailable = errors.New("this feed has no hourly history")

func jamFetchProfile(ctx context.Context, flags *rootFlags, b [4]float64, days, minObs int) (*jamProfile, error) {
	c, err := flags.newClient()
	if err != nil {
		return nil, err
	}
	return jamFetchProfileWith(ctx, c, b, days, minObs)
}

func jamFetchProfileWith(ctx context.Context, c *client.Client, b [4]float64, days, minObs int) (*jamProfile, error) {
	params := map[string]string{"days": strconv.Itoa(days), "min_obs": strconv.Itoa(minObs)}
	if !jamIsGlobal(b) {
		params["bbox"] = fmt.Sprintf("%g,%g,%g,%g", b[0], b[1], b[2], b[3])
	}
	raw, err := c.GetNoCache(ctx, "/v1/hourly/profile", params)
	if err != nil {
		var apiErr *client.APIError
		if errors.As(err, &apiErr) && apiErr.StatusCode == 404 {
			return nil, errJamProfileUnavailable
		}
		return nil, err
	}
	var p jamProfile
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, fmt.Errorf("decoding hourly profile: %w", err)
	}
	return &p, nil
}

// ---------------------------------------------------------------- model

type jamForecastModel struct {
	prof      *jamProfile
	byH3      map[string]*jamProfileHex
	pDay      map[string]float64 // medium+ share of days
	pDayHigh  map[string]float64
	areaPrior float64
	now       map[string]jamHex // live window
	nowAt     time.Time
	hexInfo   map[string]jamHex // every hex we know a position for
	dailyDays int
	tauHours  float64
}

type jamHexForecast struct {
	H3       string  `json:"h3"`
	Lat      float64 `json:"lat"`
	Lon      float64 `json:"lon"`
	P        float64 `json:"p_active"` // medium or high
	PHigh    float64 `json:"p_high"`
	Basis    string  `json:"basis"` // live+pattern | pattern | daily
	NowLevel string  `json:"now_level,omitempty"`
}

func jamBuildForecastModel(ctx context.Context, flags *rootFlags, db *store.Store, b [4]float64, days int, liveWindow int) (*jamForecastModel, []string, error) {
	m := &jamForecastModel{byH3: map[string]*jamProfileHex{}, pDay: map[string]float64{}, pDayHigh: map[string]float64{}, now: map[string]jamHex{}, hexInfo: map[string]jamHex{}, tauHours: 3}
	var notes []string
	prof, err := jamFetchProfile(ctx, flags, b, days, 3)
	switch {
	case err == nil:
		m.prof = prof
		for i := range prof.Hexes {
			h := &prof.Hexes[i]
			m.byH3[h.H3] = h
			m.hexInfo[h.H3] = jamHex{H3: h.H3, Lat: h.Lat, Lon: h.Lon}
		}
	case errors.Is(err, errJamProfileUnavailable):
		notes = append(notes, "the feed has no hourly history; the forecast uses daily history only (no hour-of-day pattern)")
	default:
		return nil, nil, err
	}
	// Daily history.
	if latest, err := jamLatestDate(db); err == nil {
		from := jamAddDays(latest, -(days - 1))
		hexes, err := jamHexesIn(db, b, from, latest, 5)
		if err != nil {
			return nil, nil, err
		}
		type cnt struct{ n, act, high int }
		c := map[string]*cnt{}
		dates := map[string]bool{}
		for _, h := range hexes {
			dates[h.Date] = true
			x := c[h.H3]
			if x == nil {
				x = &cnt{}
				c[h.H3] = x
			}
			x.n++
			if h.Level != "low" {
				x.act++
			}
			if h.Level == "high" {
				x.high++
			}
			if _, ok := m.hexInfo[h.H3]; !ok {
				m.hexInfo[h.H3] = jamHex{H3: h.H3, Lat: h.Lat, Lon: h.Lon}
			}
		}
		m.dailyDays = len(dates)
		var tn, ta int
		for _, x := range c {
			tn += x.n
			ta += x.act
		}
		m.areaPrior = 0.02
		if tn > 0 {
			m.areaPrior = math.Max(0.005, float64(ta)/float64(tn))
		}
		for id, x := range c {
			m.pDay[id] = (float64(x.act) + 2*m.areaPrior) / (float64(x.n) + 2)
			m.pDayHigh[id] = (float64(x.high) + 2*m.areaPrior/2) / (float64(x.n) + 2)
		}
	}
	// Live window.
	if liveWindow > 0 {
		w, err := jamFetchLive(ctx, flags, b, liveWindow, jamLiveDefaultMinAircraft)
		switch {
		case err == nil && w.Sweeps > 0:
			m.nowAt, _ = time.Parse(time.RFC3339, w.To)
			for _, h := range w.Hexes {
				m.now[h.H3] = h
				if _, ok := m.hexInfo[h.H3]; !ok {
					m.hexInfo[h.H3] = h
				}
			}
		case err == nil:
			notes = append(notes, "the live window has no aircraft; the forecast uses history only")
		case !errors.Is(err, errJamLiveUnavailable):
			return nil, nil, err
		}
	}
	if m.nowAt.IsZero() {
		m.nowAt = time.Now().UTC()
	}
	return m, notes, nil
}

// HourlyDays is how many days of hourly history the model has.
func (m *jamForecastModel) HourlyDays() int {
	if m.prof == nil {
		return 0
	}
	return m.prof.Days
}

func (m *jamForecastModel) Reliability() (string, string) {
	d := m.HourlyDays()
	switch {
	case d < 3:
		return "low", fmt.Sprintf("only %d day(s) of hourly history (and %d of daily history); hour-of-day patterns need about 14 days. Treat this as a rough guide driven mostly by what is active now.", d, m.dailyDays)
	case d < 14:
		return "medium", fmt.Sprintf("%d days of hourly history; patterns firm up at about 14 days", d)
	default:
		return "high", fmt.Sprintf("%d days of hourly history", d)
	}
}

// At returns the forecast for hex id at UTC hour t.
func (m *jamForecastModel) At(id string, t time.Time) jamHexForecast {
	info := m.hexInfo[id]
	f := jamHexForecast{H3: id, Lat: info.Lat, Lon: info.Lon, Basis: "daily"}
	pDay, ok := m.pDay[id]
	if !ok {
		pDay = m.areaPrior
	}
	pDayHigh, ok := m.pDayHigh[id]
	if !ok {
		pDayHigh = m.areaPrior / 2
	}
	p, ph := pDay, pDayHigh
	if h := m.byH3[id]; h != nil {
		hr := t.UTC().Hour()
		const beta = 2.0
		obs, act, high := h.ObservedW, h.ActiveW, h.HighW
		if len(obs) != 24 {
			obs, act, high = h.Observed, h.Active, h.High
		}
		p = (act[hr] + beta*pDay) / (obs[hr] + beta)
		ph = (high[hr] + beta*pDayHigh) / (obs[hr] + beta)
		f.Basis = "pattern"
	}
	if now, ok := m.now[id]; ok {
		lead := math.Max(0, t.Sub(m.nowAt).Hours())
		w := math.Exp(-lead / m.tauHours)
		s, sh := 0.0, 0.0
		if now.Level != "low" {
			s = 1
		}
		if now.Level == "high" {
			sh = 1
		}
		p = w*s + (1-w)*p
		ph = w*sh + (1-w)*ph
		f.NowLevel = now.Level
		f.Basis = "live+" + f.Basis
	}
	f.P, f.PHigh = round2(math.Min(0.99, p)), round2(math.Min(0.99, ph))
	return f
}

func jamRiskOf(p float64) string {
	switch {
	case p >= 0.6:
		return "likely"
	case p >= 0.3:
		return "possible"
	case p >= 0.1:
		return "unlikely"
	default:
		return "very_unlikely"
	}
}

// jamProbLevel maps a probability onto the map's level colours.
func jamProbLevel(p float64) string {
	switch {
	case p >= 0.6:
		return "high"
	case p >= 0.3:
		return "medium"
	default:
		return "low"
	}
}

type jamForecastHour struct {
	Hour          string           `json:"hour_utc"`
	LeadHours     int              `json:"lead_hours"`
	MaxP          float64          `json:"max_p_active"`
	MaxPHigh      float64          `json:"max_p_high"`
	ExpectedHexes float64          `json:"expected_active_hexes"`
	Risk          string           `json:"risk"`
	Top           []jamHexForecast `json:"top,omitempty"`
}

// jamForecastArea forecasts every hex in ids for each of the next hours starting at start.
func jamForecastArea(m *jamForecastModel, ids []string, start time.Time, hours int) ([]jamForecastHour, map[string]jamHexForecast) {
	out := []jamForecastHour{}
	peak := map[string]jamHexForecast{}
	for i := 0; i < hours; i++ {
		t := start.Add(time.Duration(i) * time.Hour)
		fh := jamForecastHour{Hour: t.Format("2006-01-02T15:00Z"), LeadHours: int(math.Round(t.Sub(m.nowAt).Hours()))}
		var all []jamHexForecast
		for _, id := range ids {
			f := m.At(id, t)
			all = append(all, f)
			fh.ExpectedHexes += f.P
			fh.MaxP = math.Max(fh.MaxP, f.P)
			fh.MaxPHigh = math.Max(fh.MaxPHigh, f.PHigh)
			if f.P > peak[id].P || peak[id].H3 == "" {
				peak[id] = f
			}
		}
		sort.Slice(all, func(a, b int) bool { return all[a].P > all[b].P })
		if len(all) > 5 {
			all = all[:5]
		}
		fh.Top = all
		fh.ExpectedHexes = round2(fh.ExpectedHexes)
		fh.Risk = jamRiskOf(fh.MaxP)
		out = append(out, fh)
	}
	return out, peak
}

func (m *jamForecastModel) idsIn(b [4]float64, centre *[2]float64, radiusKm float64) []string {
	ids := []string{}
	for id, h := range m.hexInfo {
		if h.Lon < b[0] || h.Lon > b[2] || h.Lat < b[1] || h.Lat > b[3] {
			continue
		}
		if centre != nil && jamHaversineKm(centre[0], centre[1], h.Lat, h.Lon) > radiusKm {
			continue
		}
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func jamParseStart(s string, now time.Time) (time.Time, error) {
	if s == "" {
		return now.UTC().Truncate(time.Hour).Add(time.Hour), nil
	}
	for _, layout := range []string{time.RFC3339, "2006-01-02T15:04Z", "2006-01-02T15:04", "2006-01-02T15Z", "2006-01-02 15:04"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), nil
		}
	}
	return time.Time{}, usageErr(fmt.Errorf("time %q must be UTC like 2026-12-10T06:00Z", s))
}

// ---------------------------------------------------------------- forecast command

func newJamForecastCmd(flags *rootFlags) *cobra.Command {
	var area jamArea
	var dbPath, start string
	var hours, days, liveWindow int
	cmd := &cobra.Command{
		Use:   "forecast",
		Short: "Chance of GPS interference per hex and per hour for the coming hours",
		Long: "Pattern forecast for an area (region, bbox, watch, or airport/point + radius): for each coming UTC hour, the probability that hexes are at medium or high interference. " +
			"Built from the hour-of-day pattern in the feed's hourly history, the stored daily history, and what is active in the live window now (which dominates the first few hours). " +
			"Reports reliability from how much hourly history exists. A probability from past patterns, not a confirmation.",
		Example:     "  gpsjam-pp-cli forecast --region baltic --hours 12\n  gpsjam-pp-cli forecast --airport DXB --radius-km 150 --start 2026-12-10T06:00Z --hours 6",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			if hours < 1 || hours > 72 {
				return usageErr(fmt.Errorf("--hours must be between 1 and 72"))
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
			m, notes, err := jamBuildForecastModel(ctx, flags, db, b, days, liveWindow)
			if err != nil {
				return err
			}
			st, err := jamParseStart(start, m.nowAt)
			if err != nil {
				return err
			}
			ids := m.idsIn(b, centre, area.radiusKm)
			series, peak := jamForecastArea(m, ids, st, hours)
			rel, relNote := m.Reliability()
			hexes := []map[string]any{}
			for _, id := range ids {
				f := peak[id]
				hexes = append(hexes, map[string]any{"h3": id, "lat": f.Lat, "lon": f.Lon, "p_active": f.P, "p_high": f.PHigh, "level": jamProbLevel(f.P), "basis": f.Basis, "now_level": f.NowLevel})
			}
			sort.Slice(hexes, func(i, j int) bool { return hexes[i]["p_active"].(float64) > hexes[j]["p_active"].(float64) })
			var worst jamForecastHour
			for _, h := range series {
				if h.MaxP > worst.MaxP || worst.Hour == "" {
					worst = h
				}
			}
			out := map[string]any{
				"area": label, "bbox": b, "start": st.Format("2006-01-02T15:00Z"), "hours": hours, "generated_from": m.nowAt.Format(time.RFC3339),
				"reliability": rel, "reliability_note": relNote, "hourly_history_days": m.HourlyDays(), "daily_history_days": m.dailyDays,
				"peak": worst, "series": series, "hexes": hexes, "hexes_count": len(ids),
				"method": "p = w*now + (1-w)*hour_of_day_pattern, w = exp(-lead_hours/3); pattern shrunk toward daily history, recent days weigh more",
				"caveat": "A probability from past patterns and the current state. Interference can start or stop without warning.",
			}
			if len(notes) > 0 {
				out["note"] = strings.Join(notes, "; ")
			}
			return jamPrint(cmd, out)
		},
	}
	area.register(cmd, 100)
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().StringVar(&start, "start", "", "First UTC hour, e.g. 2026-12-10T06:00Z (default: next hour)")
	cmd.Flags().IntVar(&hours, "hours", 12, "Hours to forecast (1-72)")
	cmd.Flags().IntVar(&days, "days", 28, "Days of history to learn from")
	cmd.Flags().IntVar(&liveWindow, "window-min", 30, "Live window for the current state (0 = history only)")
	return cmd
}

// ---------------------------------------------------------------- route forecast

func newJamRouteForecastCmd(flags *rootFlags) *cobra.Command {
	var dbPath, points, airports, depart string
	var corridorKm, speedKt, taxiMin float64
	var days, liveWindow int
	cmd := &cobra.Command{
		Use:   "route-forecast",
		Short: "Chance of GPS interference along a future flight: route, departure time and speed",
		Long: "Samples the great-circle route every 25 km, works out when the flight reaches each point (departure time + --taxi-min, then --speed-kt), " +
			"and takes the highest forecast probability among hexes within --corridor-km at that hour. Reports segments where interference is possible or likely, " +
			"expected minutes in interference, and the departure and arrival airports at their times.",
		Example:     "  gpsjam-pp-cli route-forecast --airports DXB,BEY --depart 2026-12-10T06:00Z\n  gpsjam-pp-cli route-forecast --airports EFHK,EVRA --depart 2026-12-10T18:30Z --speed-kt 420",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			pts, names, err := jamParseRoute(points, airports)
			if err != nil {
				return err
			}
			if speedKt < 100 || speedKt > 700 {
				return usageErr(fmt.Errorf("--speed-kt must be between 100 and 700"))
			}
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			var path [][2]float64
			for i := 0; i+1 < len(pts); i++ {
				seg := jamInterpolate(pts[i], pts[i+1], 25)
				if i > 0 {
					seg = seg[1:]
				}
				path = append(path, seg...)
			}
			minLat, minLon, maxLat, maxLon := 90.0, 180.0, -90.0, -180.0
			for _, p := range path {
				minLat, maxLat = math.Min(minLat, p[0]), math.Max(maxLat, p[0])
				minLon, maxLon = math.Min(minLon, p[1]), math.Max(maxLon, p[1])
			}
			pad := corridorKm/111 + 1
			b := [4]float64{minLon - pad*1.5, minLat - pad, maxLon + pad*1.5, maxLat + pad}
			m, notes, err := jamBuildForecastModel(ctx, flags, db, b, days, liveWindow)
			if err != nil {
				return err
			}
			dep, err := jamParseStart(depart, m.nowAt)
			if err != nil {
				return err
			}
			if !cmd.Flags().Changed("depart") {
				notes = append(notes, "no --depart given: assumed departure at the next full hour")
			}
			if dep.Before(m.nowAt.Add(-time.Hour)) {
				return usageErr(fmt.Errorf("--depart %s is in the past", dep.Format(time.RFC3339)))
			}
			ids := m.idsIn(b, nil, 0)
			kmh := speedKt * 1.852
			type sample struct {
				Lat   float64 `json:"lat"`
				Lon   float64 `json:"lon"`
				Km    float64 `json:"km_from_start"`
				ETA   string  `json:"eta_utc"`
				P     float64 `json:"p_active"`
				PHigh float64 `json:"p_high"`
				Level string  `json:"level"`
				Risk  string  `json:"risk"`
				H3    string  `json:"h3,omitempty"`
			}
			var samples []sample
			km := 0.0
			expMin, maxP := 0.0, 0.0
			for i, p := range path {
				if i > 0 {
					km += jamHaversineKm(path[i-1][0], path[i-1][1], p[0], p[1])
				}
				eta := dep.Add(time.Duration((taxiMin + km/kmh*60) * float64(time.Minute)))
				s := sample{Lat: round2(p[0]), Lon: round2(p[1]), Km: math.Round(km), ETA: eta.Format("2006-01-02T15:04Z")}
				for _, id := range ids {
					h := m.hexInfo[id]
					if jamHaversineKm(p[0], p[1], h.Lat, h.Lon) > corridorKm+25 {
						continue
					}
					f := m.At(id, eta.Truncate(time.Hour))
					if f.P > s.P {
						s.P, s.PHigh, s.H3 = f.P, f.PHigh, id
					}
				}
				s.Level, s.Risk = jamProbLevel(s.P), jamRiskOf(s.P)
				maxP = math.Max(maxP, s.P)
				if i > 0 {
					stepMin := jamHaversineKm(path[i-1][0], path[i-1][1], p[0], p[1]) / kmh * 60
					expMin += stepMin * s.P
				}
				samples = append(samples, s)
			}
			// Segments at possible (>= 30%) or likely.
			segs := []map[string]any{}
			for i := 0; i < len(samples); {
				if samples[i].P < 0.3 {
					i++
					continue
				}
				j, mx := i, 0.0
				for j < len(samples) && samples[j].P >= 0.3 {
					mx = math.Max(mx, samples[j].P)
					j++
				}
				segs = append(segs, map[string]any{"from_km": samples[i].Km, "to_km": samples[j-1].Km, "from_eta": samples[i].ETA, "to_eta": samples[j-1].ETA, "max_p_active": mx, "risk": jamRiskOf(mx)})
				i = j
			}
			ends := []map[string]any{}
			for k, idx := range []int{0, len(pts) - 1} {
				p := pts[idx]
				t := dep
				if k == 1 {
					t = dep.Add(time.Duration((taxiMin + km/kmh*60) * float64(time.Minute)))
				}
				best := jamHexForecast{}
				for _, id := range ids {
					h := m.hexInfo[id]
					if jamHaversineKm(p[0], p[1], h.Lat, h.Lon) > 75 {
						continue
					}
					if f := m.At(id, t.Truncate(time.Hour)); f.P > best.P || best.H3 == "" {
						best = f
					}
				}
				ends = append(ends, map[string]any{"name": names[idx], "role": map[int]string{0: "departure", 1: "arrival"}[k], "time_utc": t.Format("2006-01-02T15:04Z"), "p_active": best.P, "risk": jamRiskOf(best.P)})
			}
			rel, relNote := m.Reliability()
			out := map[string]any{
				"route": names, "length_km": math.Round(km), "depart_utc": dep.Format("2006-01-02T15:04Z"),
				"arrive_utc": dep.Add(time.Duration((taxiMin + km/kmh*60) * float64(time.Minute))).Format("2006-01-02T15:04Z"),
				"speed_kt":   speedKt, "corridor_km": corridorKm, "max_p_active": maxP, "risk": jamRiskOf(maxP),
				"expected_minutes_in_interference": math.Round(expMin), "segments": segs, "endpoints": ends, "samples": samples, "bbox": b,
				"reliability": rel, "reliability_note": relNote, "hourly_history_days": m.HourlyDays(),
				"caveat": "Straight great-circle legs at constant speed; real routings, holds and delays change the times. A probability from past patterns, not a confirmation.",
			}
			if len(notes) > 0 {
				out["note"] = strings.Join(notes, "; ")
			}
			return jamPrint(cmd, out)
		},
	}
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().StringVar(&airports, "airports", "", "ICAO or IATA codes in order, e.g. DXB,BEY")
	cmd.Flags().StringVar(&points, "points", "", "Waypoints 'lat,lon;lat,lon'")
	cmd.Flags().StringVar(&depart, "depart", "", "Departure time UTC, e.g. 2026-12-10T06:00Z (default: next hour)")
	cmd.Flags().Float64Var(&speedKt, "speed-kt", 450, "Average ground speed in knots")
	cmd.Flags().Float64Var(&taxiMin, "taxi-min", 15, "Minutes from departure time to wheels-up")
	cmd.Flags().Float64Var(&corridorKm, "corridor-km", 30, "Half-width of the corridor")
	cmd.Flags().IntVar(&days, "days", 28, "Days of history to learn from")
	cmd.Flags().IntVar(&liveWindow, "window-min", 30, "Live window for the current state (0 = history only)")
	return cmd
}
