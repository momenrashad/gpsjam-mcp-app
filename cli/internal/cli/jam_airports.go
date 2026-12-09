// Copyright 2026. Hand-written GPS jamming analytics for gpsjam-pp-cli.
// No generator marker: preserved across `cli-printing-press generate --force`.
// Airport lookup (ICAO or IATA) and the airport-status command: interference
// within a radius of an airport, in the live window and per UTC day.

package cli

import (
	_ "embed"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/spf13/cobra"

	"gpsjam-pp-cli/internal/store"
)

// airports.csv: large airports and medium airports with scheduled service,
// from OurAirports (public domain, https://ourairports.com/data/).
// Columns: icao,iata,name,city,country,lat,lon,size (L or M).
//
//go:embed airports.csv
var jamAirportsCSV string

type jamAirport struct {
	ICAO    string  `json:"icao,omitempty"`
	IATA    string  `json:"iata,omitempty"`
	Name    string  `json:"name"`
	City    string  `json:"city,omitempty"`
	Country string  `json:"country,omitempty"`
	Lat     float64 `json:"lat"`
	Lon     float64 `json:"lon"`
}

var (
	jamAirportOnce  sync.Once
	jamAirportIndex map[string]jamAirport
)

func jamLoadAirports() map[string]jamAirport {
	jamAirportOnce.Do(func() {
		idx := map[string]jamAirport{}
		// Plain comma-separated, no quoting (commas were removed from names).
		for i, line := range strings.Split(jamAirportsCSV, "\n") {
			rec := strings.Split(strings.TrimSpace(line), ",")
			if i == 0 || len(rec) < 8 {
				continue
			}
			lat, err1 := strconv.ParseFloat(rec[5], 64)
			lon, err2 := strconv.ParseFloat(rec[6], 64)
			if err1 != nil || err2 != nil {
				continue
			}
			a := jamAirport{ICAO: rec[0], IATA: rec[1], Name: rec[2], City: rec[3], Country: rec[4], Lat: lat, Lon: lon}
			if a.ICAO != "" {
				idx[a.ICAO] = a
			}
			// IATA codes are 3 letters and ICAO 4, so they never collide. A large
			// airport wins an IATA code over a medium one.
			if a.IATA != "" {
				if old, ok := idx[a.IATA]; !ok || (rec[7] == "L" && old.ICAO != a.ICAO) {
					idx[a.IATA] = a
				}
			}
		}
		// The original short list stays as a fallback.
		for code, p := range jamAirports {
			if _, ok := idx[code]; !ok {
				idx[code] = jamAirport{ICAO: code, Name: code, Lat: p[0], Lon: p[1]}
			}
		}
		jamAirportIndex = idx
	})
	return jamAirportIndex
}

// jamLookupAirport finds an airport by ICAO (EFHK) or IATA (HEL) code.
func jamLookupAirport(code string) (jamAirport, bool) {
	a, ok := jamLoadAirports()[strings.ToUpper(strings.TrimSpace(code))]
	return a, ok
}

// jamCellRadiusKm is roughly the centre-to-corner size of the hexes' H3 cells.
func jamCellRadiusKm(hexes []jamHex, db *store.Store) float64 {
	for _, h := range hexes {
		switch {
		case strings.HasPrefix(h.H3, "83"):
			return 64
		case strings.HasPrefix(h.H3, "84"):
			return 25
		case strings.HasPrefix(h.H3, "85"):
			return 10
		}
	}
	if db != nil {
		return jamLinkKm(db) / 2.2
	}
	return 25
}

// jamBearing is the initial great-circle bearing from a to b in degrees.
func jamBearing(lat1, lon1, lat2, lon2 float64) float64 {
	p1, p2 := lat1*math.Pi/180, lat2*math.Pi/180
	dl := (lon2 - lon1) * math.Pi / 180
	y := math.Sin(dl) * math.Cos(p2)
	x := math.Cos(p1)*math.Sin(p2) - math.Sin(p1)*math.Cos(p2)*math.Cos(dl)
	return math.Mod(math.Atan2(y, x)*180/math.Pi+360, 360)
}

func jamCompass(deg float64) string {
	dirs := []string{"N", "NE", "E", "SE", "S", "SW", "W", "NW"}
	return dirs[int(math.Round(deg/45))%8]
}

type jamNearHex struct {
	jamHex
	DistanceKm float64 `json:"distance_km"`
	Bearing    string  `json:"bearing"`
}

// jamAreaSummary describes interference among hexes around a point.
type jamAreaSummary struct {
	Status        string         `json:"status"` // affected | watch | clear | no_data
	Counts        map[string]int `json:"counts"`
	Hexes         int            `json:"hexes"`
	Aircraft      int            `json:"aircraft"`
	BadAircraft   int            `json:"bad_aircraft"`
	AreaBadPct    float64        `json:"area_bad_pct"`
	Worst         *jamNearHex    `json:"worst,omitempty"`
	NearestActive *jamNearHex    `json:"nearest_active,omitempty"`
	ApproachKm    float64        `json:"approach_km"`
	Approach      string         `json:"approach_level"` // worst level within approach_km of the airport
}

// jamAirportStatusOf ranks a set of hexes near a point. Hexes must already
// carry their distance.
func jamSummarizeNear(near []jamNearHex, approachKm float64) jamAreaSummary {
	s := jamAreaSummary{Status: "no_data", Counts: map[string]int{"low": 0, "medium": 0, "high": 0}, ApproachKm: approachKm, Approach: "none"}
	for i := range near {
		h := &near[i]
		s.Counts[h.Level]++
		s.Hexes++
		s.Aircraft += h.Aircraft
		s.BadAircraft += h.BadAircraft
		if s.Worst == nil || h.BadPct > s.Worst.BadPct {
			w := *h
			s.Worst = &w
		}
		if h.Level != "low" && (s.NearestActive == nil || h.DistanceKm < s.NearestActive.DistanceKm) {
			n := *h
			s.NearestActive = &n
		}
		if h.DistanceKm <= approachKm && (s.Approach == "none" || jamLevelRank[h.Level] > jamLevelRank[s.Approach]) {
			s.Approach = h.Level
		}
	}
	if s.Aircraft > 0 {
		s.AreaBadPct = round2(100 * float64(s.BadAircraft) / float64(s.Aircraft))
	}
	switch {
	case s.Hexes == 0:
		s.Status = "no_data"
	case s.Counts["high"] > 0:
		s.Status = "affected"
	case s.Counts["medium"] > 0:
		s.Status = "watch"
	default:
		s.Status = "clear"
	}
	return s
}

// jamNearPoint keeps hexes whose centre is within radiusKm (+ a cell) of a
// point, nearest first.
func jamNearPoint(hexes []jamHex, lat, lon, radiusKm, cellKm float64) []jamNearHex {
	out := []jamNearHex{}
	for _, h := range hexes {
		d := jamHaversineKm(lat, lon, h.Lat, h.Lon)
		if d > radiusKm+cellKm*0.5 {
			continue
		}
		out = append(out, jamNearHex{jamHex: h, DistanceKm: math.Round(d), Bearing: jamCompass(jamBearing(lat, lon, h.Lat, h.Lon))})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].DistanceKm < out[j].DistanceKm })
	return out
}

func newJamAirportStatusCmd(flags *rootFlags) *cobra.Command {
	var dbPath, code, point, name, date string
	var radiusKm, approachKm float64
	var windowMin, days, minAircraft int
	cmd := &cobra.Command{
		Use:   "airport-status",
		Short: "GPS interference around an airport: live window, the UTC day, and the last days",
		Long: "Looks up the airport by ICAO or IATA code (OurAirports list of large and scheduled airports) and reports hexes within --radius-km: " +
			"a status (affected = any high hex, watch = medium only, clear, no_data), the worst and nearest active hexes with distance and bearing, " +
			"the worst level within --approach-km (terminal area), the same for the stored day, and a daily series. With --window-min it also reads the feed's live window.",
		Example:     "  gpsjam-pp-cli airport-status --airport OMDB --window-min 15\n  gpsjam-pp-cli airport-status --airport DXB --radius-km 150 --days 14",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			var ap jamAirport
			switch {
			case code != "":
				a, ok := jamLookupAirport(code)
				if !ok {
					return notFoundErr(fmt.Errorf("unknown airport %s; give an ICAO (OMDB) or IATA (DXB) code of a scheduled airport, or --point lat,lon", strings.ToUpper(code)))
				}
				ap = a
			case point != "":
				var lat, lon float64
				if _, err := fmt.Sscanf(strings.TrimSpace(point), "%g,%g", &lat, &lon); err != nil {
					return usageErr(fmt.Errorf("--point must be lat,lon"))
				}
				ap = jamAirport{Name: name, Lat: lat, Lon: lon}
				if ap.Name == "" {
					ap.Name = fmt.Sprintf("%.3f,%.3f", lat, lon)
				}
			default:
				return usageErr(fmt.Errorf("give --airport ICAO/IATA or --point lat,lon"))
			}
			if radiusKm <= 0 || radiusKm > 500 {
				return usageErr(fmt.Errorf("--radius-km must be between 1 and 500"))
			}
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			cellKm := jamLinkKm(db) / 2.2
			bb := jamCircleBBox(ap.Lat, ap.Lon, radiusKm+cellKm)

			res := map[string]any{"airport": ap, "radius_km": radiusKm, "approach_km": approachKm, "bbox": bb}

			// Live window.
			var liveSum *jamAreaSummary
			var liveNear []jamNearHex
			if windowMin > 0 && date == "" {
				liveMin := minAircraft
				if !cmd.Flags().Changed("min-aircraft") {
					liveMin = jamLiveDefaultMinAircraft
				}
				w, err := jamFetchLive(ctx, flags, bb, windowMin, liveMin)
				switch {
				case err == nil:
					liveNear = jamNearPoint(w.Hexes, ap.Lat, ap.Lon, radiusKm, jamCellRadiusKm(w.Hexes, db))
					s := jamSummarizeNear(liveNear, approachKm)
					liveSum = &s
					live := map[string]any{"summary": s, "min_aircraft": liveMin, "date": w.Date()}
					for k, v := range jamLiveFields(w) {
						live[k] = v
					}
					res["live"] = live
				case err == errJamLiveUnavailable:
					res["live_note"] = "this feed has no live window"
				default:
					return err
				}
			}

			// Stored day and daily series.
			if date == "" {
				if date, err = jamLatestDate(db); err != nil {
					return err
				}
			}
			from := jamAddDays(date, -(days - 1))
			hexes, err := jamHexesIn(db, bb, from, date, minAircraft)
			if err != nil {
				return err
			}
			byDate := map[string][]jamHex{}
			for _, h := range hexes {
				byDate[h.Date] = append(byDate[h.Date], h)
			}
			dayNear := jamNearPoint(byDate[date], ap.Lat, ap.Lon, radiusKm, cellKm)
			daySum := jamSummarizeNear(dayNear, approachKm)
			res["day"] = map[string]any{"date": date, "summary": daySum, "min_aircraft": minAircraft}
			daily := []map[string]any{}
			affectedDays := 0
			for d := from; d <= date; d = jamAddDays(d, 1) {
				hs, ok := byDate[d]
				if !ok {
					continue
				}
				s := jamSummarizeNear(jamNearPoint(hs, ap.Lat, ap.Lon, radiusKm, cellKm), approachKm)
				worst := 0.0
				if s.Worst != nil {
					worst = s.Worst.BadPct
				}
				if s.Status == "affected" {
					affectedDays++
				}
				daily = append(daily, map[string]any{"date": d, "status": s.Status, "high_hexes": s.Counts["high"], "medium_hexes": s.Counts["medium"], "worst_bad_pct": worst, "area_bad_pct": s.AreaBadPct, "approach_level": s.Approach})
			}
			res["daily"] = daily
			res["affected_days"] = affectedDays

			// Headline: the live window when it has data, otherwise the day.
			basis, sum, near := "day", daySum, dayNear
			if liveSum != nil && liveSum.Status != "no_data" {
				basis, sum, near = "live", *liveSum, liveNear
			}
			res["basis"] = basis
			res["status"] = sum.Status
			res["approach_level"] = sum.Approach
			res["hexes"] = near
			return jamPrint(cmd, res)
		},
	}
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().StringVar(&code, "airport", "", "ICAO (OMDB) or IATA (DXB) code")
	cmd.Flags().StringVar(&point, "point", "", "Use a point 'lat,lon' instead of an airport code")
	cmd.Flags().StringVar(&name, "name", "", "Label for --point")
	cmd.Flags().Float64Var(&radiusKm, "radius-km", 100, "Radius around the airport")
	cmd.Flags().Float64Var(&approachKm, "approach-km", 50, "Terminal-area radius reported as approach_level")
	cmd.Flags().IntVar(&windowMin, "window-min", 0, "Also read the feed's live window of the last N minutes (0 = daily only; ignored with --date)")
	cmd.Flags().StringVar(&date, "date", "", "Day YYYY-MM-DD (default latest stored)")
	cmd.Flags().IntVar(&days, "days", 7, "Days of daily series")
	cmd.Flags().IntVar(&minAircraft, "min-aircraft", 5, "Ignore hexes with fewer aircraft (live default 3)")
	return cmd
}
