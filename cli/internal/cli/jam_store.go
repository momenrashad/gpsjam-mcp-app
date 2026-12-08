// Copyright 2026. Hand-written GPS jamming analytics for gpsjam-pp-cli.
// This file has no generator marker, so `cli-printing-press generate --force`
// keeps it. Shared helpers for the jam_* commands.

package cli

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"gpsjam-pp-cli/internal/store"
)

type jamHex struct {
	H3          string  `json:"h3"`
	Date        string  `json:"date"`
	Lat         float64 `json:"lat"`
	Lon         float64 `json:"lon"`
	Aircraft    int     `json:"aircraft"`
	BadAircraft int     `json:"bad_aircraft"`
	BadPct      float64 `json:"bad_pct"`
	Level       string  `json:"level"`
}

type jamRegion struct {
	ID   string     `json:"id"`
	Name string     `json:"name"`
	BBox [4]float64 `json:"bbox"`
}

var jamLevelRank = map[string]int{"low": 0, "medium": 1, "high": 2}

func jamLevelOf(pct float64) string {
	switch {
	case pct > 10:
		return "high"
	case pct >= 2:
		return "medium"
	default:
		return "low"
	}
}

func jamOpenStore(ctx context.Context, dbPath string) (*store.Store, error) {
	if dbPath == "" {
		dbPath = defaultDBPath("gpsjam-pp-cli")
	}
	return store.OpenWithContext(ctx, dbPath)
}

// jamPrint writes v as JSON. These commands are agent-first, so output is JSON
// regardless of terminal; --select/--compact are not applied.
func jamPrint(cmd *cobra.Command, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(cmd.OutOrStdout(), string(b))
	return err
}

func jamParseBBox(s string) ([4]float64, error) {
	var b [4]float64
	parts := strings.Split(s, ",")
	if len(parts) != 4 {
		return b, usageErr(fmt.Errorf("bbox must be minLon,minLat,maxLon,maxLat"))
	}
	for i, p := range parts {
		if _, err := fmt.Sscanf(strings.TrimSpace(p), "%g", &b[i]); err != nil {
			return b, usageErr(fmt.Errorf("bbox value %q is not a number", p))
		}
	}
	if b[0] >= b[2] || b[1] >= b[3] {
		return b, usageErr(fmt.Errorf("bbox min must be below max"))
	}
	return b, nil
}

// jamCircleBBox turns a centre and radius into a bounding box.
func jamCircleBBox(lat, lon, radiusKm float64) [4]float64 {
	dLat := radiusKm / 111.0
	dLon := radiusKm / (111.0 * math.Max(0.1, math.Cos(lat*math.Pi/180)))
	return [4]float64{lon - dLon, lat - dLat, lon + dLon, lat + dLat}
}

// jamResolveArea resolves --region / --bbox / --watch into a bbox and label.
func jamResolveArea(ctx context.Context, flags *rootFlags, db *store.Store, region, bbox, watch string) ([4]float64, string, error) {
	var zero [4]float64
	n := 0
	for _, s := range []string{region, bbox, watch} {
		if s != "" {
			n++
		}
	}
	if n > 1 {
		return zero, "", usageErr(fmt.Errorf("use only one of --region, --bbox or --watch"))
	}
	switch {
	case bbox != "":
		b, err := jamParseBBox(bbox)
		return b, "bbox " + bbox, err
	case watch != "":
		w, err := jamGetWatch(db, watch)
		if err != nil {
			return zero, "", err
		}
		return w.BBox, "watch " + w.Name, nil
	case region != "":
		regs, err := jamRegions(ctx, flags)
		if err != nil {
			return zero, "", err
		}
		for _, r := range regs {
			if r.ID == region {
				return r.BBox, r.Name, nil
			}
		}
		return zero, "", notFoundErr(fmt.Errorf("unknown region %q", region))
	}
	return [4]float64{-180, -90, 180, 90}, "all areas", nil
}

func jamRegions(ctx context.Context, flags *rootFlags) ([]jamRegion, error) {
	c, err := flags.newClient()
	if err != nil {
		return nil, err
	}
	raw, err := c.Get(ctx, "/v1/regions", nil)
	if err != nil {
		return nil, err
	}
	var out struct {
		Regions []jamRegion `json:"regions"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("decoding regions: %w", err)
	}
	return out.Regions, nil
}

func jamLatestDate(db *store.Store) (string, error) {
	var d sql.NullString
	if err := db.DB().QueryRow(`SELECT MAX(date) FROM jam_day`).Scan(&d); err != nil {
		return "", err
	}
	if !d.Valid || d.String == "" {
		return "", fmt.Errorf("no history in the local store yet; run 'gpsjam-pp-cli history-sync' first")
	}
	return d.String, nil
}

func jamAddDays(date string, n int) string {
	t, err := time.Parse("2006-01-02", date)
	if err != nil {
		return date
	}
	return t.AddDate(0, 0, n).Format("2006-01-02")
}

// jamHexesIn loads hexes in a bbox for a date range (inclusive).
func jamHexesIn(db *store.Store, b [4]float64, from, to string, minAircraft int) ([]jamHex, error) {
	rows, err := db.DB().Query(`SELECT h3, date, lat, lon, aircraft, bad_aircraft, bad_pct, level
		FROM jam_hex_day WHERE date >= ? AND date <= ? AND lon >= ? AND lat >= ? AND lon <= ? AND lat <= ? AND aircraft >= ?
		ORDER BY date, h3`, from, to, b[0], b[1], b[2], b[3], minAircraft)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []jamHex
	for rows.Next() {
		var h jamHex
		if err := rows.Scan(&h.H3, &h.Date, &h.Lat, &h.Lon, &h.Aircraft, &h.BadAircraft, &h.BadPct, &h.Level); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

func jamHaversineKm(lat1, lon1, lat2, lon2 float64) float64 {
	const r = 6371.0
	p1, p2 := lat1*math.Pi/180, lat2*math.Pi/180
	dp, dl := (lat2-lat1)*math.Pi/180, (lon2-lon1)*math.Pi/180
	a := math.Sin(dp/2)*math.Sin(dp/2) + math.Cos(p1)*math.Cos(p2)*math.Sin(dl/2)*math.Sin(dl/2)
	return 2 * r * math.Asin(math.Min(1, math.Sqrt(a)))
}

func round2(v float64) float64 { return math.Round(v*100) / 100 }

// jamCluster groups hexes whose centres are within linkKm of each other.
func jamCluster(hexes []jamHex, linkKm float64) [][]jamHex {
	parent := make([]int, len(hexes))
	for i := range parent {
		parent[i] = i
	}
	var find func(int) int
	find = func(i int) int {
		for parent[i] != i {
			parent[i] = parent[parent[i]]
			i = parent[i]
		}
		return i
	}
	for i := range hexes {
		for j := i + 1; j < len(hexes); j++ {
			if jamHaversineKm(hexes[i].Lat, hexes[i].Lon, hexes[j].Lat, hexes[j].Lon) <= linkKm {
				parent[find(i)] = find(j)
			}
		}
	}
	groups := map[int][]jamHex{}
	for i, h := range hexes {
		r := find(i)
		groups[r] = append(groups[r], h)
	}
	out := make([][]jamHex, 0, len(groups))
	for _, g := range groups {
		out = append(out, g)
	}
	sort.Slice(out, func(i, j int) bool { return len(out[i]) > len(out[j]) })
	return out
}

// jamResolution guesses the H3 resolution from the typical spacing, used for
// cluster linking distance. Res 3 cells are ~60 km edge, res 4 ~23 km.
func jamLinkKm(db *store.Store) float64 {
	var res sql.NullInt64
	_ = db.DB().QueryRow(`SELECT COUNT(*) FROM jam_hex_day WHERE h3 LIKE '83%' LIMIT 1`).Scan(&res)
	if res.Valid && res.Int64 > 0 {
		return 140
	}
	return 55
}

func jamNow() string { return time.Now().UTC().Format(time.RFC3339) }
