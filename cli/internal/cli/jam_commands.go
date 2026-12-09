// Copyright 2026. Hand-written GPS jamming analytics for gpsjam-pp-cli.
// No generator marker: preserved across `cli-printing-press generate --force`.
// Registered through registerNovelCommand, so the generated root is untouched,
// and picked up by the MCP Cobra-tree walker as tools.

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
		addNovelCommandIfAbsent(root, newJamHistorySyncCmd(flags))
		addNovelCommandIfAbsent(root, newJamCurrentCmd(flags))
		addNovelCommandIfAbsent(root, newJamHotspotsCmd(flags))
		addNovelCommandIfAbsent(root, newJamTrendCmd(flags))
		addNovelCommandIfAbsent(root, newJamRouteExposureCmd(flags))
		addNovelCommandIfAbsent(root, newJamWatchCmd(flags))
		addNovelCommandIfAbsent(root, newJamCheckCmd(flags))
		addNovelCommandIfAbsent(root, newJamEventsSinceCmd(flags))
		addNovelCommandIfAbsent(root, newJamAirportStatusCmd(flags))
		addNovelCommandIfAbsent(root, newJamFlightCheckCmd(flags))
	})
}

func jamReadOnly() map[string]string   { return map[string]string{"mcp:read-only": "true"} }
func jamLocalWrite() map[string]string { return map[string]string{"mcp:local-write": "true"} }

// ---------------------------------------------------------------- history-sync

func newJamHistorySyncCmd(flags *rootFlags) *cobra.Command {
	var dbPath string
	var days int
	var force bool
	cmd := &cobra.Command{
		Use:         "history-sync",
		Short:       "Pull daily interference hexes into the local store for trend, hotspot and route analysis",
		Long:        "Fetches every day the feed has (or the last --days) that is not stored yet into the local jam_hex_day table. The last two days are always re-fetched: live feeds publish a partial current day and finish it after midnight UTC.",
		Example:     "  gpsjam-pp-cli history-sync --days 45",
		Args:        cobra.NoArgs,
		Annotations: jamLocalWrite(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			c, err := flags.newClient()
			if err != nil {
				return err
			}
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			raw, err := c.Get(ctx, "/v1/dates", nil)
			if err != nil {
				return classifyAPIError(cmd.OutOrStdout(), err, flags)
			}
			var dl struct {
				Dates []struct {
					Date string `json:"date"`
				} `json:"dates"`
			}
			if err := json.Unmarshal(raw, &dl); err != nil {
				return fmt.Errorf("decoding dates: %w", err)
			}
			all := make([]string, 0, len(dl.Dates))
			for _, d := range dl.Dates {
				all = append(all, d.Date)
			}
			sort.Strings(all)
			if days > 0 && len(all) > days {
				all = all[len(all)-days:]
			}
			have := map[string]bool{}
			rows, err := db.DB().QueryContext(ctx, `SELECT date FROM jam_day`)
			if err != nil {
				return err
			}
			for rows.Next() {
				var d string
				_ = rows.Scan(&d)
				have[d] = true
			}
			rows.Close()
			synced, total := []string{}, 0
			for i, date := range all {
				if have[date] && !force && i < len(all)-2 {
					continue
				}
				n, err := jamFetchDay(ctx, c, db, date)
				if err != nil {
					return classifyAPIError(cmd.OutOrStdout(), err, flags)
				}
				synced = append(synced, date)
				total += n
			}
			latest := ""
			if len(all) > 0 {
				latest = all[len(all)-1]
			}
			return jamPrint(cmd, map[string]any{"synced_days": synced, "rows": total, "latest_date": latest, "days_in_feed": len(dl.Dates)})
		},
	}
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().IntVar(&days, "days", 0, "Only fetch the most recent N days (0 = everything the feed has)")
	cmd.Flags().BoolVar(&force, "force", false, "Re-fetch days already stored")
	return cmd
}

func jamFetchDay(ctx context.Context, c *client.Client, db *store.Store, date string) (int, error) {
	const page = 20000
	hexes := []jamHex{}
	for offset := 0; ; offset += page {
		raw, err := c.Get(ctx, "/v1/interference", map[string]string{"date": date, "limit": strconv.Itoa(page), "offset": strconv.Itoa(offset)})
		if err != nil {
			return 0, err
		}
		var resp struct {
			Hexes   []jamHex `json:"hexes"`
			HasMore bool     `json:"has_more"`
		}
		if err := json.Unmarshal(raw, &resp); err != nil {
			return 0, fmt.Errorf("decoding %s: %w", date, err)
		}
		hexes = append(hexes, resp.Hexes...)
		if !resp.HasMore || len(resp.Hexes) == 0 {
			break
		}
	}
	tx, err := db.DB().BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM jam_hex_day WHERE date = ?`, date); err != nil {
		return 0, err
	}
	stmt, err := tx.PrepareContext(ctx, `INSERT INTO jam_hex_day (h3, date, lat, lon, aircraft, bad_aircraft, bad_pct, level) VALUES (?,?,?,?,?,?,?,?)`)
	if err != nil {
		return 0, err
	}
	defer stmt.Close()
	for _, h := range hexes {
		lvl := h.Level
		if lvl == "" {
			lvl = jamLevelOf(h.BadPct)
		}
		if _, err := stmt.ExecContext(ctx, h.H3, date, h.Lat, h.Lon, h.Aircraft, h.BadAircraft, h.BadPct, lvl); err != nil {
			return 0, err
		}
	}
	if _, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO jam_day (date, hexes, synced_at) VALUES (?,?,?)`, date, len(hexes), jamNow()); err != nil {
		return 0, err
	}
	return len(hexes), tx.Commit()
}

// ---------------------------------------------------------------- current

func newJamCurrentCmd(flags *rootFlags) *cobra.Command {
	var dbPath, region, bbox, watch, minLevel, date, polygon string
	var minAircraft, limit, windowMin int
	cmd := &cobra.Command{
		Use:         "jam-current",
		Short:       "Hexes at or above a level for the latest stored day or the last N minutes, for a region, bbox or watched area",
		Long:        "Reads the local store (run history-sync first), or with --window-min the feed's live window of recent sweeps. Returns hexes sorted worst first plus level counts. Use this for maps and 'where is jamming now' questions.",
		Example:     "  gpsjam-pp-cli jam-current --region baltic --min-level medium\n  gpsjam-pp-cli jam-current --region baltic --window-min 15",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			b, label, poly, err := jamResolveShape(ctx, flags, db, region, bbox, watch, polygon)
			if err != nil {
				return err
			}
			var hexes []jamHex
			var live *jamLiveWindow
			if windowMin > 0 && date == "" {
				if !cmd.Flags().Changed("min-aircraft") {
					minAircraft = jamLiveDefaultMinAircraft
				}
				if live, err = jamFetchLive(ctx, flags, b, windowMin, minAircraft); err != nil {
					return err
				}
				date, hexes = live.Date(), live.Hexes
			} else {
				if date == "" {
					if date, err = jamLatestDate(db); err != nil {
						return err
					}
				}
				if hexes, err = jamHexesIn(db, b, date, date, minAircraft); err != nil {
					return err
				}
			}
			hexes = jamClipPolygon(hexes, poly)
			if _, ok := jamLevelRank[minLevel]; !ok {
				return usageErr(fmt.Errorf("--min-level must be low, medium or high"))
			}
			counts := map[string]int{"low": 0, "medium": 0, "high": 0}
			out := make([]jamHex, 0, len(hexes))
			for _, h := range hexes {
				counts[h.Level]++
				if jamLevelRank[h.Level] >= jamLevelRank[minLevel] {
					out = append(out, h)
				}
			}
			sort.Slice(out, func(i, j int) bool { return out[i].BadPct > out[j].BadPct })
			total := len(out)
			if limit > 0 && len(out) > limit {
				out = out[:limit]
			}
			res := map[string]any{"area": label, "bbox": b, "date": date, "counts": counts, "total": total, "returned": len(out), "hexes": out, "min_aircraft": minAircraft}
			if poly != nil {
				res["polygon"] = poly
			}
			if live != nil {
				for k, v := range jamLiveFields(live) {
					res[k] = v
				}
			}
			return jamPrint(cmd, res)
		},
	}
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().StringVar(&region, "region", "", "Region id (see 'regions')")
	cmd.Flags().StringVar(&bbox, "bbox", "", "minLon,minLat,maxLon,maxLat")
	cmd.Flags().StringVar(&watch, "watch", "", "Watched area id")
	cmd.Flags().StringVar(&polygon, "polygon", "", "Drawn area as 'lat,lon;lat,lon;...' (hex centres inside count)")
	cmd.Flags().StringVar(&minLevel, "min-level", "medium", "low, medium or high")
	cmd.Flags().StringVar(&date, "date", "", "Day YYYY-MM-DD (default latest stored)")
	cmd.Flags().IntVar(&minAircraft, "min-aircraft", 5, "Ignore hexes with fewer aircraft (reduces false positives); live default 3")
	cmd.Flags().IntVar(&limit, "limit", 2000, "Max hexes returned (0 = all)")
	cmd.Flags().IntVar(&windowMin, "window-min", 0, "Use the feed's live window of the last N minutes instead of a stored day (0 = daily; ignored with --date)")
	return cmd
}

// ---------------------------------------------------------------- hotspots

type jamHotspot struct {
	ID         string     `json:"id"`
	Status     string     `json:"status"` // new | persistent
	Lat        float64    `json:"lat"`
	Lon        float64    `json:"lon"`
	Hexes      int        `json:"hexes"`
	HighHexes  int        `json:"high_hexes"`
	MaxBadPct  float64    `json:"max_bad_pct"`
	MeanBadPct float64    `json:"mean_bad_pct"`
	Aircraft   int        `json:"aircraft"`
	FirstSeen  string     `json:"first_seen"`
	DaysActive int        `json:"days_active_in_lookback"`
	Score      float64    `json:"score"`
	BBox       [4]float64 `json:"bbox"`
	Region     string     `json:"region,omitempty"`
	WorstH3    string     `json:"worst_h3"`
}

func jamComputeHotspots(db *store.Store, b [4]float64, date string, minAircraft, lookback, newWithinDays int) ([]jamHotspot, error) {
	hexes, err := jamHexesIn(db, b, date, date, minAircraft)
	if err != nil {
		return nil, err
	}
	return jamHotspotsFrom(db, hexes, b, date, minAircraft, lookback, newWithinDays)
}

// jamHotspotsFrom clusters the given hexes (a stored day or a live window
// ending on date) and judges each cluster new or persistent against the
// stored daily history before date.
func jamHotspotsFrom(db *store.Store, hexes []jamHex, b [4]float64, date string, minAircraft, lookback, newWithinDays int) ([]jamHotspot, error) {
	var hot []jamHex
	for _, h := range hexes {
		if h.Level != "low" {
			hot = append(hot, h)
		}
	}
	// Per hex, the days it was medium+ in the lookback window.
	from := jamAddDays(date, -lookback)
	hist := map[string][]string{}
	rows, err := db.DB().Query(`SELECT h3, date FROM jam_hex_day WHERE date >= ? AND date < ? AND level != 'low' AND aircraft >= ?
		AND lon >= ? AND lat >= ? AND lon <= ? AND lat <= ?`, from, date, minAircraft, b[0], b[1], b[2], b[3])
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var h, d string
		_ = rows.Scan(&h, &d)
		hist[h] = append(hist[h], d)
	}
	rows.Close()
	newCutoff := jamAddDays(date, -newWithinDays)
	out := []jamHotspot{}
	for _, g := range jamCluster(hot, jamLinkKm(db)) {
		hs := jamHotspot{FirstSeen: date, BBox: [4]float64{180, 90, -180, -90}}
		var sumLat, sumLon, sumPct float64
		// Count, per prior day, how many of this cluster's hexes were active.
		// A day counts only when enough of the cluster was active, so stray
		// noisy cells do not make a new hotspot look persistent.
		perDay := map[string]int{}
		for _, h := range g {
			hs.Hexes++
			if h.Level == "high" {
				hs.HighHexes++
			}
			if h.BadPct > hs.MaxBadPct {
				hs.MaxBadPct, hs.WorstH3 = h.BadPct, h.H3
			}
			sumLat += h.Lat
			sumLon += h.Lon
			sumPct += h.BadPct
			hs.Aircraft += h.Aircraft
			hs.BBox[0], hs.BBox[1] = math.Min(hs.BBox[0], h.Lon), math.Min(hs.BBox[1], h.Lat)
			hs.BBox[2], hs.BBox[3] = math.Max(hs.BBox[2], h.Lon), math.Max(hs.BBox[3], h.Lat)
			for _, d := range hist[h.H3] {
				perDay[d]++
			}
		}
		n := float64(len(g))
		hs.Lat, hs.Lon = round2(sumLat/n), round2(sumLon/n)
		hs.MeanBadPct = round2(sumPct / n)
		need := int(math.Max(2, math.Ceil(0.25*n)))
		hs.Status = "new"
		for d, c := range perDay {
			if c < need {
				continue
			}
			hs.DaysActive++
			if d < hs.FirstSeen {
				hs.FirstSeen = d
			}
			if d < newCutoff {
				hs.Status = "persistent"
			}
		}
		hs.DaysActive++ // the day itself
		hs.Score = round2(float64(hs.HighHexes)*2 + float64(hs.Hexes) + hs.MeanBadPct/10)
		hs.ID = fmt.Sprintf("hs_%.1f_%.1f", math.Round(hs.Lat*2)/2, math.Round(hs.Lon*2)/2)
		out = append(out, hs)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Score > out[j].Score })
	return out, nil
}

func newJamHotspotsCmd(flags *rootFlags) *cobra.Command {
	var dbPath, region, bbox, date string
	var top, minAircraft, lookback, newWithin, windowMin int
	var minHexes int
	cmd := &cobra.Command{
		Use:         "hotspots",
		Short:       "Top N interference hotspots (clusters of medium/high hexes), marked new or persistent",
		Long:        "Clusters adjacent medium/high hexes on a day (or, with --window-min, in the last N minutes) into hotspots, ranks them, and marks each 'new' when none of its hexes were active before the last --new-within days of the --lookback window.",
		Example:     "  gpsjam-pp-cli hotspots --top 10\n  gpsjam-pp-cli hotspots --region baltic",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			b, label, err := jamResolveArea(ctx, flags, db, region, bbox, "")
			if err != nil {
				return err
			}
			var hs []jamHotspot
			var live *jamLiveWindow
			if windowMin > 0 && date == "" {
				if !cmd.Flags().Changed("min-aircraft") {
					minAircraft = jamLiveDefaultMinAircraft
				}
				if live, err = jamFetchLive(ctx, flags, b, windowMin, minAircraft); err != nil {
					return err
				}
				date = live.Date()
				if hs, err = jamHotspotsFrom(db, live.Hexes, b, date, minAircraft, lookback, newWithin); err != nil {
					return err
				}
			} else {
				if date == "" {
					if date, err = jamLatestDate(db); err != nil {
						return err
					}
				}
				if hs, err = jamComputeHotspots(db, b, date, minAircraft, lookback, newWithin); err != nil {
					return err
				}
			}
			filtered := hs[:0]
			for _, h := range hs {
				if h.Hexes >= minHexes {
					filtered = append(filtered, h)
				}
			}
			if top > 0 && len(filtered) > top {
				filtered = filtered[:top]
			}
			jamLabelRegions(ctx, flags, filtered)
			res := map[string]any{"area": label, "date": date, "count": len(filtered), "hotspots": filtered, "min_aircraft": minAircraft}
			if live != nil {
				for k, v := range jamLiveFields(live) {
					res[k] = v
				}
			}
			return jamPrint(cmd, res)
		},
	}
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().StringVar(&region, "region", "", "Region id")
	cmd.Flags().StringVar(&bbox, "bbox", "", "minLon,minLat,maxLon,maxLat")
	cmd.Flags().StringVar(&date, "date", "", "Day YYYY-MM-DD (default latest stored)")
	cmd.Flags().IntVar(&top, "top", 10, "Return the N worst hotspots")
	cmd.Flags().IntVar(&minAircraft, "min-aircraft", 10, "Ignore hexes with fewer aircraft")
	cmd.Flags().IntVar(&minHexes, "min-hexes", 2, "Ignore clusters smaller than this (single noisy cells)")
	cmd.Flags().IntVar(&lookback, "lookback", 14, "Days of history used to judge new vs persistent")
	cmd.Flags().IntVar(&newWithin, "new-within", 3, "A hotspot first active within this many days counts as new")
	cmd.Flags().IntVar(&windowMin, "window-min", 0, "Cluster the feed's live window of the last N minutes instead of a stored day (0 = daily; ignored with --date)")
	return cmd
}

func jamLabelRegions(ctx context.Context, flags *rootFlags, hs []jamHotspot) {
	regs, err := jamRegions(ctx, flags)
	if err != nil {
		return
	}
	for i := range hs {
		best, bestArea := "", math.MaxFloat64
		for _, r := range regs {
			if hs[i].Lon >= r.BBox[0] && hs[i].Lat >= r.BBox[1] && hs[i].Lon <= r.BBox[2] && hs[i].Lat <= r.BBox[3] {
				a := (r.BBox[2] - r.BBox[0]) * (r.BBox[3] - r.BBox[1])
				if a < bestArea {
					best, bestArea = r.Name, a
				}
			}
		}
		hs[i].Region = best
	}
}

// ---------------------------------------------------------------- trend

type jamTrendDay struct {
	Date        string  `json:"date"`
	Hexes       int     `json:"hexes"`
	Medium      int     `json:"medium_hexes"`
	High        int     `json:"high_hexes"`
	Aircraft    int     `json:"aircraft"`
	AreaBadPct  float64 `json:"area_bad_pct"`
	AffectedPct float64 `json:"affected_hex_pct"`
}

func jamTrendSeries(db *store.Store, b [4]float64, from, to string, minAircraft int) ([]jamTrendDay, error) {
	rows, err := db.DB().Query(`SELECT date, COUNT(*), SUM(level='medium'), SUM(level='high'), SUM(aircraft), SUM(bad_aircraft)
		FROM jam_hex_day WHERE date >= ? AND date <= ? AND aircraft >= ? AND lon >= ? AND lat >= ? AND lon <= ? AND lat <= ?
		GROUP BY date ORDER BY date`, from, to, minAircraft, b[0], b[1], b[2], b[3])
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []jamTrendDay{}
	for rows.Next() {
		var d jamTrendDay
		var bad int
		if err := rows.Scan(&d.Date, &d.Hexes, &d.Medium, &d.High, &d.Aircraft, &bad); err != nil {
			return nil, err
		}
		if d.Aircraft > 0 {
			d.AreaBadPct = round2(100 * float64(bad) / float64(d.Aircraft))
		}
		if d.Hexes > 0 {
			d.AffectedPct = round2(100 * float64(d.Medium+d.High) / float64(d.Hexes))
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func jamMean(xs []jamTrendDay, f func(jamTrendDay) float64) float64 {
	if len(xs) == 0 {
		return 0
	}
	s := 0.0
	for _, x := range xs {
		s += f(x)
	}
	return round2(s / float64(len(xs)))
}

func newJamTrendCmd(flags *rootFlags) *cobra.Command {
	var dbPath, region, bbox, watch, date, polygon string
	var days, minAircraft int
	cmd := &cobra.Command{
		Use:         "trend",
		Short:       "Daily interference index for an area with change vs its 7 and 30 day baselines",
		Long:        "For a region, bbox or watched area: per-day share of affected hexes and of bad aircraft, then the latest day compared with the mean of the previous 7 and 30 days. Answers 'what changed this week over X'.",
		Example:     "  gpsjam-pp-cli trend --region baltic --days 30",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			b, label, poly, err := jamResolveShape(ctx, flags, db, region, bbox, watch, polygon)
			if err != nil {
				return err
			}
			if date == "" {
				if date, err = jamLatestDate(db); err != nil {
					return err
				}
			}
			win := days
			if win < 31 {
				win = 31
			}
			series, err := jamTrendSeriesShape(db, b, poly, jamAddDays(date, -win), date, minAircraft)
			if err != nil {
				return err
			}
			if len(series) == 0 {
				return jamPrint(cmd, map[string]any{"area": label, "date": date, "series": []any{}, "note": "no data in this area"})
			}
			last := series[len(series)-1]
			prev := series[:len(series)-1]
			b7 := prev
			if len(b7) > 7 {
				b7 = b7[len(b7)-7:]
			}
			b30 := prev
			if len(b30) > 30 {
				b30 = b30[len(b30)-30:]
			}
			aff := func(d jamTrendDay) float64 { return d.AffectedPct }
			bad := func(d jamTrendDay) float64 { return d.AreaBadPct }
			change := func(now, base float64) any {
				if base == 0 {
					return nil
				}
				return round2(100 * (now - base) / base)
			}
			shown := series
			if len(shown) > days {
				shown = shown[len(shown)-days:]
			}
			direction := "steady"
			c1, _ := change(last.AffectedPct, jamMean(b7, aff)).(float64)
			c2, _ := change(last.AreaBadPct, jamMean(b7, bad)).(float64)
			if c1 > 10 || c2 > 10 {
				direction = "rising"
			} else if c1 < -10 && c2 < -10 {
				direction = "falling"
			}
			return jamPrint(cmd, map[string]any{
				"area": label, "bbox": b, "date": date, "latest": last, "direction_vs_7d": direction,
				"baseline_7d":       map[string]any{"affected_hex_pct": jamMean(b7, aff), "area_bad_pct": jamMean(b7, bad), "days": len(b7)},
				"baseline_30d":      map[string]any{"affected_hex_pct": jamMean(b30, aff), "area_bad_pct": jamMean(b30, bad), "days": len(b30)},
				"change_pct_vs_7d":  map[string]any{"affected_hex_pct": change(last.AffectedPct, jamMean(b7, aff)), "area_bad_pct": change(last.AreaBadPct, jamMean(b7, bad))},
				"change_pct_vs_30d": map[string]any{"affected_hex_pct": change(last.AffectedPct, jamMean(b30, aff)), "area_bad_pct": change(last.AreaBadPct, jamMean(b30, bad))},
				"series":            shown,
			})
		},
	}
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().StringVar(&region, "region", "", "Region id")
	cmd.Flags().StringVar(&bbox, "bbox", "", "minLon,minLat,maxLon,maxLat")
	cmd.Flags().StringVar(&watch, "watch", "", "Watched area id")
	cmd.Flags().StringVar(&polygon, "polygon", "", "Drawn area as 'lat,lon;lat,lon;...'")
	cmd.Flags().StringVar(&date, "date", "", "End day YYYY-MM-DD (default latest stored)")
	cmd.Flags().IntVar(&days, "days", 30, "Days of series to return")
	cmd.Flags().IntVar(&minAircraft, "min-aircraft", 5, "Ignore hexes with fewer aircraft")
	return cmd
}

// ---------------------------------------------------------------- route exposure

// Approximate airport reference points (ICAO). Enough for route checks in the
// regions the feed covers; pass --points for anything else.
var jamAirports = map[string][2]float64{
	"EFHK": {60.317, 24.963}, "EVRA": {56.924, 23.971}, "EYVI": {54.634, 25.286}, "EETN": {59.413, 24.833},
	"EPWA": {52.166, 20.967}, "EPGD": {54.378, 18.466}, "ESSA": {59.652, 17.919}, "EKCH": {55.618, 12.656},
	"ENGM": {60.194, 11.100}, "ENKR": {69.726, 29.891}, "EFRO": {66.565, 25.830}, "EFOU": {64.930, 25.355},
	"ENTC": {69.683, 18.919}, "ESNQ": {67.822, 20.337}, "EDDB": {52.362, 13.501}, "EDDF": {50.033, 8.571},
	"EDDM": {48.354, 11.786}, "EGLL": {51.470, -0.454}, "LFPG": {49.010, 2.548}, "EHAM": {52.309, 4.764},
	"LOWW": {48.110, 16.570}, "LKPR": {50.101, 14.260}, "LHBP": {47.439, 19.262}, "LROP": {44.571, 26.085},
	"LBSF": {42.697, 23.411}, "LTFM": {41.262, 28.742}, "LTAC": {40.128, 32.995}, "LCLK": {34.875, 33.625},
	"LLBG": {32.011, 34.887}, "OLBA": {33.821, 35.488}, "OJAI": {31.723, 35.993}, "ORBI": {33.262, 44.235},
	"OIIE": {35.416, 51.152}, "OMDB": {25.253, 55.364}, "OTHH": {25.273, 51.608}, "OEJN": {21.680, 39.157},
	"OERK": {24.958, 46.699}, "HECA": {30.122, 31.406}, "LGAV": {37.936, 23.944}, "LIRF": {41.800, 12.239},
	"LEMD": {40.472, -3.561}, "LUKK": {46.928, 28.931}, "UGTB": {41.669, 44.955}, "UDYZ": {40.147, 44.396},
	"UBBB": {40.467, 50.047}, "LYBE": {44.818, 20.309}, "LDZA": {45.743, 16.069}, "EBBR": {50.901, 4.484},
	"LSZH": {47.465, 8.549}, "EIDW": {53.421, -6.270}, "ENBR": {60.294, 5.218}, "LTAI": {36.899, 30.800},
}

func jamParseRoute(points, airports string) ([][2]float64, []string, error) {
	var pts [][2]float64
	var names []string
	if airports != "" {
		for _, code := range strings.FieldsFunc(airports, func(r rune) bool { return r == ',' || r == ' ' || r == '-' || r == '>' }) {
			code = strings.ToUpper(strings.TrimSpace(code))
			a, ok := jamLookupAirport(code)
			if !ok {
				return nil, nil, usageErr(fmt.Errorf("unknown airport %s; use --points lat,lon;lat,lon instead", code))
			}
			pts = append(pts, [2]float64{a.Lat, a.Lon})
			names = append(names, code)
		}
	}
	if points != "" {
		for _, s := range strings.Split(points, ";") {
			var lat, lon float64
			if _, err := fmt.Sscanf(strings.TrimSpace(s), "%g,%g", &lat, &lon); err != nil {
				return nil, nil, usageErr(fmt.Errorf("point %q must be lat,lon", s))
			}
			pts = append(pts, [2]float64{lat, lon})
			names = append(names, fmt.Sprintf("%.2f,%.2f", lat, lon))
		}
	}
	if len(pts) < 2 {
		return nil, nil, usageErr(fmt.Errorf("a route needs at least two points (--airports EFHK,EVRA or --points 'lat,lon;lat,lon')"))
	}
	return pts, names, nil
}

// jamInterpolate returns points along the great circle every stepKm.
func jamInterpolate(a, b [2]float64, stepKm float64) [][2]float64 {
	d := jamHaversineKm(a[0], a[1], b[0], b[1])
	n := int(math.Max(1, math.Ceil(d/stepKm)))
	la1, lo1, la2, lo2 := a[0]*math.Pi/180, a[1]*math.Pi/180, b[0]*math.Pi/180, b[1]*math.Pi/180
	delta := d / 6371.0
	out := make([][2]float64, 0, n+1)
	for i := 0; i <= n; i++ {
		f := float64(i) / float64(n)
		if delta == 0 {
			out = append(out, a)
			continue
		}
		A := math.Sin((1-f)*delta) / math.Sin(delta)
		B := math.Sin(f*delta) / math.Sin(delta)
		x := A*math.Cos(la1)*math.Cos(lo1) + B*math.Cos(la2)*math.Cos(lo2)
		y := A*math.Cos(la1)*math.Sin(lo1) + B*math.Cos(la2)*math.Sin(lo2)
		z := A*math.Sin(la1) + B*math.Sin(la2)
		out = append(out, [2]float64{math.Atan2(z, math.Sqrt(x*x+y*y)) * 180 / math.Pi, math.Atan2(y, x) * 180 / math.Pi})
	}
	return out
}

type jamRouteSample struct {
	Lat    float64 `json:"lat"`
	Lon    float64 `json:"lon"`
	Km     float64 `json:"km_from_start"`
	Level  string  `json:"level"`
	BadPct float64 `json:"bad_pct"`
	H3     string  `json:"h3,omitempty"`
}

func newJamRouteExposureCmd(flags *rootFlags) *cobra.Command {
	var dbPath, points, airports, date string
	var corridorKm float64
	var days, minAircraft int
	cmd := &cobra.Command{
		Use:         "route-exposure",
		Short:       "Interference along a flight route: jammed segments, share of route affected, and recent days",
		Long:        "Samples the great-circle route every 25 km and takes the worst hex within --corridor-km of each point. Reports segments at medium/high, the share of route length affected, and the same share for each of the last --days days.",
		Example:     "  gpsjam-pp-cli route-exposure --airports EFHK,EVRA,EPWA\n  gpsjam-pp-cli route-exposure --points '60.3,24.9;54.6,25.3'",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			pts, names, err := jamParseRoute(points, airports)
			if err != nil {
				return err
			}
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			if date == "" {
				if date, err = jamLatestDate(db); err != nil {
					return err
				}
			}
			var path [][2]float64
			for i := 0; i+1 < len(pts); i++ {
				seg := jamInterpolate(pts[i], pts[i+1], 25)
				if i > 0 {
					seg = seg[1:]
				}
				path = append(path, seg...)
			}
			bb := [4]float64{180, 90, -180, -90}
			pad := corridorKm/111 + 1
			for _, p := range path {
				bb[0], bb[1] = math.Min(bb[0], p[1]-pad*2), math.Min(bb[1], p[0]-pad)
				bb[2], bb[3] = math.Max(bb[2], p[1]+pad*2), math.Max(bb[3], p[0]+pad)
			}
			cellKm := jamLinkKm(db) / 2.2 // approx cell radius
			from := jamAddDays(date, -(days - 1))
			hexes, err := jamHexesIn(db, bb, from, date, minAircraft)
			if err != nil {
				return err
			}
			byDate := map[string][]jamHex{}
			for _, h := range hexes {
				byDate[h.Date] = append(byDate[h.Date], h)
			}
			sample := func(day []jamHex) ([]jamRouteSample, float64) {
				out := make([]jamRouteSample, len(path))
				km, affected := 0.0, 0
				for i, p := range path {
					if i > 0 {
						km += jamHaversineKm(path[i-1][0], path[i-1][1], p[0], p[1])
					}
					s := jamRouteSample{Lat: round2(p[0]), Lon: round2(p[1]), Km: math.Round(km), Level: "none"}
					for _, h := range day {
						if jamHaversineKm(p[0], p[1], h.Lat, h.Lon) <= corridorKm+cellKm && (s.Level == "none" || h.BadPct > s.BadPct) {
							s.Level, s.BadPct, s.H3 = h.Level, h.BadPct, h.H3
						}
					}
					if s.Level == "medium" || s.Level == "high" {
						affected++
					}
					out[i] = s
				}
				return out, round2(100 * float64(affected) / float64(len(path)))
			}
			samples, share := sample(byDate[date])
			// Merge consecutive affected samples into segments.
			type segment struct {
				FromKm, ToKm float64
				Level        string
				MaxBadPct    float64
				FromLatLon   [2]float64
				ToLatLon     [2]float64
			}
			segs := []map[string]any{}
			var cur *segment
			flush := func() {
				if cur != nil {
					segs = append(segs, map[string]any{"from_km": cur.FromKm, "to_km": cur.ToKm, "length_km": cur.ToKm - cur.FromKm, "level": cur.Level, "max_bad_pct": cur.MaxBadPct, "from": cur.FromLatLon, "to": cur.ToLatLon})
					cur = nil
				}
			}
			for _, s := range samples {
				if s.Level != "medium" && s.Level != "high" {
					flush()
					continue
				}
				if cur == nil {
					cur = &segment{FromKm: s.Km, Level: s.Level, FromLatLon: [2]float64{s.Lat, s.Lon}}
				}
				cur.ToKm, cur.ToLatLon = s.Km, [2]float64{s.Lat, s.Lon}
				if s.BadPct > cur.MaxBadPct {
					cur.MaxBadPct = s.BadPct
				}
				if s.Level == "high" {
					cur.Level = "high"
				}
			}
			flush()
			daily := []map[string]any{}
			for d := from; d <= date; d = jamAddDays(d, 1) {
				if _, ok := byDate[d]; !ok {
					continue
				}
				_, sh := sample(byDate[d])
				daily = append(daily, map[string]any{"date": d, "affected_route_pct": sh})
			}
			risk := "low"
			switch {
			case share >= 25:
				risk = "high"
			case share > 0:
				risk = "medium"
			}
			total := 0.0
			if len(samples) > 0 {
				total = samples[len(samples)-1].Km
			}
			return jamPrint(cmd, map[string]any{
				"route": names, "date": date, "length_km": total, "corridor_km": corridorKm,
				"affected_route_pct": share, "risk": risk, "segments": segs, "daily": daily, "samples": samples,
			})
		},
	}
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().StringVar(&points, "points", "", "Route as 'lat,lon;lat,lon;...'")
	cmd.Flags().StringVar(&airports, "airports", "", "Route as ICAO codes, e.g. EFHK,EVRA,EPWA")
	cmd.Flags().StringVar(&date, "date", "", "Day YYYY-MM-DD (default latest stored)")
	cmd.Flags().Float64Var(&corridorKm, "corridor-km", 30, "Half-width of the corridor around the route")
	cmd.Flags().IntVar(&days, "days", 7, "Also report the affected share for each of the last N days")
	cmd.Flags().IntVar(&minAircraft, "min-aircraft", 5, "Ignore hexes with fewer aircraft")
	return cmd
}

// ---------------------------------------------------------------- watches

type jamWatch struct {
	ID           string       `json:"id"`
	Name         string       `json:"name"`
	BBox         [4]float64   `json:"bbox"`
	Polygon      [][2]float64 `json:"polygon,omitempty"` // [lon,lat] ring when drawn as a geofence
	ThresholdPct float64      `json:"threshold_pct"`
	MinAircraft  int          `json:"min_aircraft"`
	MinHexes     int          `json:"min_hexes"`
	CreatedAt    string       `json:"created_at"`
	State        string       `json:"state,omitempty"`
	LastDate     string       `json:"last_date,omitempty"`
	HexesOver    int          `json:"hexes_over"`
	AreaBadPct   float64      `json:"area_bad_pct"`
}

func jamListWatches(db *store.Store) ([]jamWatch, error) {
	rows, err := db.DB().Query(`SELECT w.id, w.name, w.bbox, w.threshold_pct, w.min_aircraft, w.min_hexes, w.created_at,
		COALESCE(s.state,''), COALESCE(s.last_date,''), COALESCE(s.hexes_over,0), COALESCE(s.area_bad_pct,0), COALESCE(g.polygon,'')
		FROM jam_watch w LEFT JOIN jam_watch_state s ON s.watch_id = w.id LEFT JOIN jam_watch_shape g ON g.watch_id = w.id ORDER BY w.created_at`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []jamWatch{}
	for rows.Next() {
		var w jamWatch
		var bb, shape string
		if err := rows.Scan(&w.ID, &w.Name, &bb, &w.ThresholdPct, &w.MinAircraft, &w.MinHexes, &w.CreatedAt, &w.State, &w.LastDate, &w.HexesOver, &w.AreaBadPct, &shape); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(bb), &w.BBox)
		if shape != "" {
			_ = json.Unmarshal([]byte(shape), &w.Polygon)
		}
		out = append(out, w)
	}
	return out, rows.Err()
}

func jamGetWatch(db *store.Store, id string) (jamWatch, error) {
	ws, err := jamListWatches(db)
	if err != nil {
		return jamWatch{}, err
	}
	for _, w := range ws {
		if w.ID == id || strings.EqualFold(w.Name, id) {
			return w, nil
		}
	}
	return jamWatch{}, notFoundErr(fmt.Errorf("no watched area %q", id))
}

func jamSlug(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case b.Len() > 0 && !strings.HasSuffix(b.String(), "-"):
			b.WriteRune('-')
		}
	}
	return strings.Trim(b.String(), "-")
}

func newJamWatchCmd(flags *rootFlags) *cobra.Command {
	parent := &cobra.Command{
		Use:         "watch",
		Short:       "Manage watched areas and their alert thresholds",
		Annotations: map[string]string{"pp:parent-group": "true"},
	}
	var dbPath string
	parent.PersistentFlags().StringVar(&dbPath, "db", "", "SQLite database file path")

	var name, region, bbox, center, airport, polygon string
	var radiusKm, threshold float64
	var minAircraft, minHexes int
	add := &cobra.Command{
		Use:         "add",
		Short:       "Add or replace a watched area (region, bbox, airport, or centre + radius) with an alert threshold",
		Example:     "  gpsjam-pp-cli watch add --name 'Helsinki approach' --center 60.3,24.9 --radius-km 150 --threshold 10",
		Args:        cobra.NoArgs,
		Annotations: jamLocalWrite(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			if name == "" {
				return usageErr(fmt.Errorf("--name is required"))
			}
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			var b [4]float64
			var poly [][2]float64
			if airport != "" {
				ap, ok := jamLookupAirport(airport)
				if !ok {
					return notFoundErr(fmt.Errorf("unknown airport %s", strings.ToUpper(airport)))
				}
				center = fmt.Sprintf("%g,%g", ap.Lat, ap.Lon)
				if !cmd.Flags().Changed("radius-km") || radiusKm <= 0 {
					radiusKm = 100
				}
			}
			switch {
			case polygon != "":
				if poly, err = jamParsePolygon(polygon); err != nil {
					return err
				}
				b = jamPolygonBBox(poly)
			case center != "":
				var lat, lon float64
				if _, err := fmt.Sscanf(center, "%g,%g", &lat, &lon); err != nil {
					return usageErr(fmt.Errorf("--center must be lat,lon"))
				}
				if radiusKm <= 0 {
					return usageErr(fmt.Errorf("--radius-km must be positive"))
				}
				b = jamCircleBBox(lat, lon, radiusKm)
			default:
				if region == "" && bbox == "" {
					return usageErr(fmt.Errorf("give one of --region, --bbox or --center with --radius-km"))
				}
				if b, _, err = jamResolveArea(ctx, flags, db, region, bbox, ""); err != nil {
					return err
				}
			}
			id := jamSlug(name)
			if id == "" {
				return usageErr(fmt.Errorf("--name needs letters or digits"))
			}
			bb, _ := json.Marshal(b)
			if _, err := db.DB().ExecContext(ctx, `INSERT OR REPLACE INTO jam_watch (id, name, bbox, threshold_pct, min_aircraft, min_hexes, created_at) VALUES (?,?,?,?,?,?,?)`,
				id, name, string(bb), threshold, minAircraft, minHexes, jamNow()); err != nil {
				return err
			}
			_, _ = db.DB().ExecContext(ctx, `DELETE FROM jam_watch_state WHERE watch_id = ?`, id)
			if err := jamSaveWatchShape(ctx, db, id, poly); err != nil {
				return err
			}
			w, err := jamGetWatch(db, id)
			if err != nil {
				return err
			}
			return jamPrint(cmd, w)
		},
	}
	add.Flags().StringVar(&name, "name", "", "Display name (its slug becomes the id)")
	add.Flags().StringVar(&region, "region", "", "Region id")
	add.Flags().StringVar(&bbox, "bbox", "", "minLon,minLat,maxLon,maxLat")
	add.Flags().StringVar(&polygon, "polygon", "", "Geofence as 'lat,lon;lat,lon;...' (at least 3 points)")
	add.Flags().StringVar(&center, "center", "", "Centre as lat,lon (use with --radius-km)")
	add.Flags().StringVar(&airport, "airport", "", "ICAO or IATA airport code as the centre (radius default 100 km)")
	add.Flags().Float64Var(&radiusKm, "radius-km", 0, "Radius around --center")
	add.Flags().Float64Var(&threshold, "threshold", 10, "Alert when hexes exceed this % of bad aircraft")
	add.Flags().IntVar(&minAircraft, "min-aircraft", 10, "Hexes need at least this many aircraft to count")
	add.Flags().IntVar(&minHexes, "min-hexes", 2, "Alert only when at least this many hexes are over the threshold")

	list := &cobra.Command{
		Use:         "list",
		Short:       "List watched areas with their current alert state",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			db, err := jamOpenStore(cmd.Context(), dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			ws, err := jamListWatches(db)
			if err != nil {
				return err
			}
			return jamPrint(cmd, map[string]any{"count": len(ws), "watches": ws})
		},
	}
	remove := &cobra.Command{
		Use:         "remove <id>",
		Short:       "Remove a watched area",
		Args:        cobra.ExactArgs(1),
		Annotations: jamLocalWrite(),
		RunE: func(cmd *cobra.Command, args []string) error {
			db, err := jamOpenStore(cmd.Context(), dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			w, err := jamGetWatch(db, args[0])
			if err != nil {
				return err
			}
			_, _ = db.DB().Exec(`DELETE FROM jam_watch_state WHERE watch_id = ?`, w.ID)
			_, _ = db.DB().Exec(`DELETE FROM jam_watch_shape WHERE watch_id = ?`, w.ID)
			if _, err := db.DB().Exec(`DELETE FROM jam_watch WHERE id = ?`, w.ID); err != nil {
				return err
			}
			return jamPrint(cmd, map[string]any{"removed": w.ID})
		},
	}
	parent.AddCommand(add, list, remove)
	return parent
}

// ---------------------------------------------------------------- check (event detection)

type jamEvent struct {
	Seq       int64          `json:"seq"`
	EventID   string         `json:"eventId"`
	Name      string         `json:"name"`
	Timestamp string         `json:"timestamp"`
	Data      map[string]any `json:"data"`
}

func jamRecordEvent(db *store.Store, id, name string, data map[string]any) (*jamEvent, error) {
	b, _ := json.Marshal(data)
	ts := jamNow()
	res, err := db.DB().Exec(`INSERT OR IGNORE INTO jam_event (id, name, timestamp, data) VALUES (?,?,?,?)`, id, name, ts, string(b))
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, nil // already recorded
	}
	seq, _ := res.LastInsertId()
	return &jamEvent{Seq: seq, EventID: id, Name: name, Timestamp: ts, Data: data}, nil
}

func newJamCheckCmd(flags *rootFlags) *cobra.Command {
	var dbPath string
	var staleHours float64
	var hotspotMinHexes, hotspotMinAircraft, minHistoryDays, windowMin, liveMinAircraft, forecastHours, forecastMinDays int
	var forecastThreshold float64
	var atDate string
	cmd := &cobra.Command{
		Use:   "check",
		Short: "Diff the latest stored day against watched areas and history, and record new events",
		Long: "Detects jamming.threshold_crossed and jamming.cleared for each watched area, jamming.new_hotspot for clusters with no recent history, data.feed_stale when the feed misses its refresh, " +
			"and with --forecast-hours, forecast.risk_rising when a watched area that is not in alert is forecast to reach --forecast-threshold. " +
			"Events are deduplicated in the local store, so running check repeatedly only returns events that are new. Run history-sync first. " +
			"With --window-min, watched areas and new hotspots are judged on the feed's live window of the last N minutes instead of the whole day, so alerts fire (and clear) within minutes; a watch whose area has no aircraft in the window keeps its state.",
		Example:     "  gpsjam-pp-cli history-sync && gpsjam-pp-cli check\n  gpsjam-pp-cli check --window-min 15",
		Args:        cobra.NoArgs,
		Annotations: jamLocalWrite(),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			db, err := jamOpenStore(ctx, dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			date, err := jamLatestDate(db)
			if err != nil {
				return err
			}
			if atDate != "" {
				date = atDate // replay an earlier day (backtesting, demos)
			}
			// Live window (all areas, fetched once). Falls back to the stored
			// day when the feed has no live window.
			var live *jamLiveWindow
			var notes []string
			if windowMin > 0 && atDate == "" {
				live, err = jamFetchLive(ctx, flags, [4]float64{-180, -90, 180, 90}, windowMin, 1)
				switch {
				case errors.Is(err, errJamLiveUnavailable):
					notes = append(notes, "feed has no live window; checked the latest stored day")
					live = nil
				case err != nil:
					return err
				case len(live.Hexes) == 0:
					notes = append(notes, fmt.Sprintf("live window of %d min has no aircraft (collector down or just started); watch states kept", windowMin))
				}
			}
			var events []*jamEvent
			add := func(e *jamEvent, err error) error {
				if err != nil {
					return err
				}
				if e != nil {
					events = append(events, e)
				}
				return nil
			}

			// Feed freshness: a daily feed should have yesterday's day by early UTC morning.
			day, _ := time.Parse("2006-01-02", date)
			ageH := time.Since(day.Add(24 * time.Hour)).Hours()
			evalDate := date
			if live != nil {
				evalDate = live.Date()
			}
			if ageH > staleHours && atDate == "" {
				if err := add(jamRecordEvent(db, "feed_stale:"+date, "data.feed_stale", map[string]any{
					"latest_date": date, "hours_since_day_end": round2(ageH), "expected_within_hours": staleHours,
				})); err != nil {
					return err
				}
			}

			// Watched areas.
			ws, err := jamListWatches(db)
			if err != nil {
				return err
			}
			for _, w := range ws {
				var hexes []jamHex
				if live != nil {
					minAc := w.MinAircraft
					if minAc > liveMinAircraft {
						minAc = liveMinAircraft
					}
					hexes = jamClipPolygon(jamFilterBBox(live.Hexes, w.BBox, minAc), w.Polygon)
					if len(hexes) == 0 {
						continue // no data is not "cleared": keep the previous state
					}
				} else if hexes, err = jamHexesIn(db, w.BBox, date, date, w.MinAircraft); err != nil {
					return err
				}
				hexes = jamClipPolygon(hexes, w.Polygon)
				over, ac, bad := 0, 0, 0
				var worst jamHex
				for _, h := range hexes {
					ac += h.Aircraft
					bad += h.BadAircraft
					if h.BadPct > w.ThresholdPct {
						over++
					}
					if h.BadPct > worst.BadPct {
						worst = h
					}
				}
				areaPct := 0.0
				if ac > 0 {
					areaPct = round2(100 * float64(bad) / float64(ac))
				}
				state := "normal"
				if over >= w.MinHexes {
					state = "alert"
				}
				prev := w.State
				if prev == "" {
					prev = "normal"
				}
				data := map[string]any{
					"watch_id": w.ID, "watch_name": w.Name, "date": evalDate, "threshold_pct": w.ThresholdPct,
					"hexes_over": over, "hexes_total": len(hexes), "area_bad_pct": areaPct, "bbox": w.BBox,
					"worst_hex": map[string]any{"h3": worst.H3, "bad_pct": worst.BadPct, "lat": worst.Lat, "lon": worst.Lon, "aircraft": worst.Aircraft},
				}
				// Daily: one transition per watch per day. Live: a transition can
				// happen any time, so the event id carries the window end minute.
				stamp := date
				changed := state != prev && w.LastDate != date
				if live != nil {
					for k, v := range jamLiveFields(live) {
						data[k] = v
					}
					stamp = live.To
					if len(stamp) >= 16 {
						stamp = stamp[:16]
					}
					changed = state != prev
				}
				if changed {
					name := "jamming.threshold_crossed"
					if state == "normal" {
						name = "jamming.cleared"
					}
					if err := add(jamRecordEvent(db, fmt.Sprintf("%s:%s:%s", name, w.ID, stamp), name, data)); err != nil {
						return err
					}
				}
				if _, err := db.DB().Exec(`INSERT OR REPLACE INTO jam_watch_state (watch_id, state, last_date, hexes_over, area_bad_pct, updated_at) VALUES (?,?,?,?,?,?)`,
					w.ID, state, stamp, over, areaPct, jamNow()); err != nil {
					return err
				}
			}

			// Forecast: a watched area whose chance of interference in the next
			// hours rises above the threshold, while it is not already in alert.
			if forecastHours > 0 && atDate == "" {
				ws2, err := jamListWatches(db)
				if err != nil {
					return err
				}
				for _, w := range ws2 {
					m, _, err := jamBuildForecastModel(ctx, flags, db, w.BBox, 28, 30)
					if err != nil {
						notes = append(notes, "forecast skipped: "+err.Error())
						break
					}
					if m.HourlyDays() < forecastMinDays {
						continue
					}
					start := m.nowAt.UTC().Truncate(time.Hour).Add(time.Hour)
					series, _ := jamForecastArea(m, m.idsIn(w.BBox, nil, 0), start, forecastHours)
					var peak jamForecastHour
					for _, h := range series {
						if h.MaxP > peak.MaxP || peak.Hour == "" {
							peak = h
						}
					}
					var prev string
					_ = db.DB().QueryRow(`SELECT state FROM jam_forecast_state WHERE watch_id = ?`, w.ID).Scan(&prev)
					st := prev
					switch {
					case w.State == "alert":
						st = "alert"
					case peak.MaxP >= forecastThreshold:
						st = "rising"
					case peak.MaxP < forecastThreshold-0.15 || st == "" || st == "alert":
						st = "normal"
					}
					if st == "rising" && prev != "rising" {
						rel, relNote := m.Reliability()
						top := peak.Top
						if len(top) > 3 {
							top = top[:3]
						}
						data := map[string]any{
							"watch_id": w.ID, "watch_name": w.Name, "bbox": w.BBox, "max_probability": peak.MaxP, "max_probability_high": peak.MaxPHigh,
							"peak_hour_utc": peak.Hour, "hours_ahead": peak.LeadHours, "horizon_hours": forecastHours, "threshold": forecastThreshold,
							"expected_risk": peak.Risk, "reliability": rel, "reliability_note": relNote, "hourly_history_days": m.HourlyDays(), "top_hexes": top,
						}
						if err := add(jamRecordEvent(db, fmt.Sprintf("forecast.risk_rising:%s:%s", w.ID, start.Format("2006-01-02T15")), "forecast.risk_rising", data)); err != nil {
							return err
						}
					}
					if _, err := db.DB().Exec(`INSERT OR REPLACE INTO jam_forecast_state (watch_id, state, max_p, peak_hour, updated_at) VALUES (?,?,?,?,?)`,
						w.ID, st, peak.MaxP, peak.Hour, jamNow()); err != nil {
						return err
					}
				}
			}

			// New hotspots anywhere in the feed. Skipped until there is enough
			// history to tell new from persistent (a fresh install would
			// otherwise call every existing hotspot new).
			var priorDays int
			if err := db.DB().QueryRow(`SELECT COUNT(*) FROM jam_day WHERE date < ?`, date).Scan(&priorDays); err != nil {
				return err
			}
			// Live mode checks the live window first (fast), then the stored
			// day so far (more aircraft per hex, so small clusters still show).
			// Nearby duplicates are dropped below.
			type hsSet struct {
				hs   []jamHotspot
				live bool
			}
			var sets []hsSet
			if priorDays >= minHistoryDays {
				if live != nil {
					minAc := hotspotMinAircraft
					if minAc > liveMinAircraft {
						minAc = liveMinAircraft
					}
					hexes := jamFilterBBox(live.Hexes, [4]float64{-180, -90, 180, 90}, minAc)
					lhs, err := jamHotspotsFrom(db, hexes, [4]float64{-180, -90, 180, 90}, evalDate, minAc, 14, 3)
					if err != nil {
						return err
					}
					sets = append(sets, hsSet{lhs, true})
				}
				dhs, err := jamComputeHotspots(db, [4]float64{-180, -90, 180, 90}, date, hotspotMinAircraft, 14, 3)
				if err != nil {
					return err
				}
				sets = append(sets, hsSet{dhs, false})
			}
			newOnes := []jamHotspot{}
			fromLive := map[string]bool{}
			for _, set := range sets {
				for _, h := range set.hs {
					if h.Status == "new" && h.Hexes >= hotspotMinHexes && h.HighHexes > 0 {
						newOnes = append(newOnes, h)
						if _, seen := fromLive[h.ID+h.FirstSeen]; !seen {
							fromLive[h.ID+h.FirstSeen] = set.live
						}
					}
				}
			}
			jamLabelRegions(ctx, flags, newOnes)
			// A hotspot's centroid (and so its id) shifts between checks, most
			// of all on short live windows. Skip one that lies near a hotspot
			// already reported in the last 24 hours.
			recent, err := jamRecentHotspotEvents(db, 24*time.Hour)
			if err != nil {
				return err
			}
			for _, h := range newOnes {
				if jamNearAny(h.Lat, h.Lon, recent, jamLinkKm(db)*1.5) {
					continue
				}
				recent = append(recent, [2]float64{h.Lat, h.Lon})
				hsDate := date
				if fromLive[h.ID+h.FirstSeen] {
					hsDate = evalDate
				}
				data := map[string]any{
					"hotspot_id": h.ID, "date": hsDate, "first_seen": h.FirstSeen, "lat": h.Lat, "lon": h.Lon, "region": h.Region,
					"hexes": h.Hexes, "high_hexes": h.HighHexes, "max_bad_pct": h.MaxBadPct, "mean_bad_pct": h.MeanBadPct, "bbox": h.BBox,
				}
				if fromLive[h.ID+h.FirstSeen] {
					for k, v := range jamLiveFields(live) {
						data[k] = v
					}
				}
				if err := add(jamRecordEvent(db, fmt.Sprintf("new_hotspot:%s:%s", h.ID, h.FirstSeen), "jamming.new_hotspot", data)); err != nil {
					return err
				}
			}
			if events == nil {
				events = []*jamEvent{}
			}
			out := map[string]any{"date": evalDate, "watches_checked": len(ws), "new_events": events}
			if live != nil {
				for k, v := range jamLiveFields(live) {
					out[k] = v
				}
				out["live_hexes"] = len(live.Hexes)
			}
			if priorDays < minHistoryDays {
				notes = append(notes, fmt.Sprintf("new-hotspot detection waits for %d days of history (have %d)", minHistoryDays, priorDays))
			}
			if len(notes) > 0 {
				out["note"] = strings.Join(notes, "; ")
			}
			return jamPrint(cmd, out)
		},
	}
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().Float64Var(&staleHours, "stale-after-hours", 30, "Flag the feed as stale when the latest day ended more than this many hours ago")
	cmd.Flags().IntVar(&hotspotMinHexes, "hotspot-min-hexes", 3, "Smallest cluster that counts as a new hotspot")
	cmd.Flags().StringVar(&atDate, "date", "", "Evaluate this stored day instead of the latest (replay/backtest)")
	cmd.Flags().IntVar(&hotspotMinAircraft, "hotspot-min-aircraft", 10, "Hexes need this many aircraft to count toward a new hotspot")
	cmd.Flags().IntVar(&minHistoryDays, "min-history-days", 7, "Days of history needed before new-hotspot events fire")
	cmd.Flags().IntVar(&windowMin, "window-min", 0, "Judge watches and new hotspots on the feed's live window of the last N minutes (0 = latest stored day)")
	cmd.Flags().IntVar(&forecastHours, "forecast-hours", 0, "Also fire forecast.risk_rising when a watch's forecast for the next N hours reaches --forecast-threshold (0 = off)")
	cmd.Flags().Float64Var(&forecastThreshold, "forecast-threshold", 0.5, "Probability (0-1) of medium+ interference that counts as rising risk")
	cmd.Flags().IntVar(&forecastMinDays, "forecast-min-days", 1, "Days of hourly history needed before forecast events fire")
	cmd.Flags().IntVar(&liveMinAircraft, "live-min-aircraft", jamLiveDefaultMinAircraft, "With --window-min, caps each watch's and the hotspot aircraft floor at this value (short windows see fewer aircraft)")
	return cmd
}

// ---------------------------------------------------------------- events-since

func newJamEventsSinceCmd(flags *rootFlags) *cobra.Command {
	var dbPath, since, name string
	var afterSeq int64
	var limit int
	cmd := &cobra.Command{
		Use:         "events-since",
		Short:       "List recorded jamming events after a time or sequence number (polling fallback for clients without MCP Events)",
		Example:     "  gpsjam-pp-cli events-since --since 2026-12-01T00:00:00Z\n  gpsjam-pp-cli events-since --after-seq 42",
		Args:        cobra.NoArgs,
		Annotations: jamReadOnly(),
		RunE: func(cmd *cobra.Command, args []string) error {
			db, err := jamOpenStore(cmd.Context(), dbPath)
			if err != nil {
				return err
			}
			defer db.Close()
			q := `SELECT seq, id, name, timestamp, data FROM jam_event WHERE seq > ? AND timestamp >= ?`
			params := []any{afterSeq, since}
			if name != "" {
				q += ` AND name = ?`
				params = append(params, name)
			}
			q += ` ORDER BY seq LIMIT ?`
			params = append(params, limit)
			rows, err := db.DB().Query(q, params...)
			if err != nil {
				return err
			}
			defer rows.Close()
			out := []jamEvent{}
			var last int64 = afterSeq
			for rows.Next() {
				var e jamEvent
				var data string
				if err := rows.Scan(&e.Seq, &e.EventID, &e.Name, &e.Timestamp, &data); err != nil {
					return err
				}
				_ = json.Unmarshal([]byte(data), &e.Data)
				out = append(out, e)
				last = e.Seq
			}
			return jamPrint(cmd, map[string]any{"count": len(out), "next_after_seq": last, "events": out})
		},
	}
	cmd.Flags().StringVar(&dbPath, "db", "", "SQLite database file path")
	cmd.Flags().StringVar(&since, "since", "", "Only events at or after this RFC 3339 time")
	cmd.Flags().Int64Var(&afterSeq, "after-seq", 0, "Only events with a sequence number above this (use next_after_seq from the last call)")
	cmd.Flags().StringVar(&name, "name", "", "Filter by event name, e.g. jamming.threshold_crossed")
	cmd.Flags().IntVar(&limit, "limit", 100, "Max events")
	return cmd
}
