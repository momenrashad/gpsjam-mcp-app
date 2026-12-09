package cli

// Drawn geofences: watched areas and ad-hoc areas bounded by a polygon
// instead of a bounding box. The map view lets users draw them (polygon,
// rectangle or circle); the polygon is passed as --polygon 'lat,lon;lat,lon;...'.
//
// A hex belongs to a polygon when its centre is inside it. At H3 res 3/4 a
// cell is 20-60 km across, so edges are approximate to about half a cell.

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"

	"gpsjam-pp-cli/internal/store"
)

const jamMaxPolygonPoints = 500

// jamParsePolygon parses 'lat,lon;lat,lon;...' into [lon,lat] pairs (GeoJSON
// order). A repeated closing point is dropped. Needs at least 3 distinct points.
func jamParsePolygon(s string) ([][2]float64, error) {
	var out [][2]float64
	for _, part := range strings.Split(s, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		var lat, lon float64
		if _, err := fmt.Sscanf(strings.ReplaceAll(part, " ", ""), "%g,%g", &lat, &lon); err != nil {
			return nil, usageErr(fmt.Errorf("polygon point %q must be lat,lon", part))
		}
		if lat < -90 || lat > 90 || lon < -180 || lon > 180 {
			return nil, usageErr(fmt.Errorf("polygon point %q is out of range", part))
		}
		out = append(out, [2]float64{lon, lat})
	}
	if n := len(out); n > 1 && out[0] == out[n-1] {
		out = out[:n-1]
	}
	if len(out) < 3 {
		return nil, usageErr(fmt.Errorf("polygon needs at least 3 points as 'lat,lon;lat,lon;lat,lon'"))
	}
	if len(out) > jamMaxPolygonPoints {
		return nil, usageErr(fmt.Errorf("polygon has %d points; the limit is %d", len(out), jamMaxPolygonPoints))
	}
	if jamPolygonAreaKm2(out) < 1 {
		return nil, usageErr(fmt.Errorf("polygon has no area"))
	}
	return out, nil
}

// jamPolygonBBox is the polygon's bounding box [minLon, minLat, maxLon, maxLat].
func jamPolygonBBox(p [][2]float64) [4]float64 {
	b := [4]float64{180, 90, -180, -90}
	for _, q := range p {
		b[0], b[1] = math.Min(b[0], q[0]), math.Min(b[1], q[1])
		b[2], b[3] = math.Max(b[2], q[0]), math.Max(b[3], q[1])
	}
	return b
}

// jamInPolygon is an even-odd ray-casting test in lon/lat space. Polygons
// that cross the antimeridian are not supported.
func jamInPolygon(lat, lon float64, p [][2]float64) bool {
	in := false
	for i, j := 0, len(p)-1; i < len(p); j, i = i, i+1 {
		xi, yi, xj, yj := p[i][0], p[i][1], p[j][0], p[j][1]
		if (yi > lat) != (yj > lat) && lon < (xj-xi)*(lat-yi)/(yj-yi)+xi {
			in = !in
		}
	}
	return in
}

// jamClipPolygon keeps the hexes whose centre is inside p (all of them when p is empty).
func jamClipPolygon(hexes []jamHex, p [][2]float64) []jamHex {
	if len(p) < 3 {
		return hexes
	}
	out := make([]jamHex, 0, len(hexes))
	for _, h := range hexes {
		if jamInPolygon(h.Lat, h.Lon, p) {
			out = append(out, h)
		}
	}
	return out
}

// jamPolygonAreaKm2 is the spherical-excess area of a lon/lat polygon.
func jamPolygonAreaKm2(p [][2]float64) float64 {
	const r = 6371.0
	rad := math.Pi / 180
	s := 0.0
	for i := range p {
		a, b := p[i], p[(i+1)%len(p)]
		s += (b[0] - a[0]) * rad * (2 + math.Sin(a[1]*rad) + math.Sin(b[1]*rad))
	}
	return round2(math.Abs(s * r * r / 2))
}

// jamWatchShape loads a watch's polygon, or nil when it is a plain bbox watch.
func jamWatchShape(db *store.Store, id string) [][2]float64 {
	var raw string
	if err := db.DB().QueryRow(`SELECT polygon FROM jam_watch_shape WHERE watch_id = ?`, id).Scan(&raw); err != nil {
		return nil
	}
	var p [][2]float64
	if json.Unmarshal([]byte(raw), &p) != nil || len(p) < 3 {
		return nil
	}
	return p
}

// jamSaveWatchShape stores (or, with nil, clears) a watch's polygon.
func jamSaveWatchShape(ctx context.Context, db *store.Store, id string, p [][2]float64) error {
	if len(p) < 3 {
		_, err := db.DB().ExecContext(ctx, `DELETE FROM jam_watch_shape WHERE watch_id = ?`, id)
		return err
	}
	raw, _ := json.Marshal(p)
	_, err := db.DB().ExecContext(ctx, `INSERT OR REPLACE INTO jam_watch_shape (watch_id, polygon) VALUES (?, ?)`, id, string(raw))
	return err
}

// jamResolveShape is jamResolveArea plus --polygon: it also returns the polygon
// that bounds the area (from --polygon or a polygon watch), or nil.
func jamResolveShape(ctx context.Context, flags *rootFlags, db *store.Store, region, bbox, watch, polygon string) ([4]float64, string, [][2]float64, error) {
	if polygon != "" {
		if region != "" || bbox != "" || watch != "" {
			return [4]float64{}, "", nil, usageErr(fmt.Errorf("use only one of --region, --bbox, --watch or --polygon"))
		}
		p, err := jamParsePolygon(polygon)
		if err != nil {
			return [4]float64{}, "", nil, err
		}
		return jamPolygonBBox(p), fmt.Sprintf("drawn area (%d points, %.0f km²)", len(p), jamPolygonAreaKm2(p)), p, nil
	}
	b, label, err := jamResolveArea(ctx, flags, db, region, bbox, watch)
	if err != nil || watch == "" {
		return b, label, nil, err
	}
	w, err := jamGetWatch(db, watch)
	if err != nil {
		return b, label, nil, err
	}
	return b, label, w.Polygon, nil
}

// jamTrendSeriesShape is jamTrendSeries restricted to a polygon.
func jamTrendSeriesShape(db *store.Store, b [4]float64, p [][2]float64, from, to string, minAircraft int) ([]jamTrendDay, error) {
	if len(p) < 3 {
		return jamTrendSeries(db, b, from, to, minAircraft)
	}
	hexes, err := jamHexesIn(db, b, from, to, minAircraft)
	if err != nil {
		return nil, err
	}
	hexes = jamClipPolygon(hexes, p)
	type acc struct {
		d   jamTrendDay
		bad int
	}
	byDate := map[string]*acc{}
	var order []string
	for _, h := range hexes {
		a := byDate[h.Date]
		if a == nil {
			a = &acc{d: jamTrendDay{Date: h.Date}}
			byDate[h.Date] = a
			order = append(order, h.Date)
		}
		a.d.Hexes++
		a.d.Aircraft += h.Aircraft
		a.bad += h.BadAircraft
		switch h.Level {
		case "medium":
			a.d.Medium++
		case "high":
			a.d.High++
		}
	}
	out := make([]jamTrendDay, 0, len(order))
	for _, date := range order { // jamHexesIn orders by date
		a := byDate[date]
		if a.d.Aircraft > 0 {
			a.d.AreaBadPct = round2(100 * float64(a.bad) / float64(a.d.Aircraft))
		}
		if a.d.Hexes > 0 {
			a.d.AffectedPct = round2(100 * float64(a.d.Medium+a.d.High) / float64(a.d.Hexes))
		}
		out = append(out, a.d)
	}
	return out, nil
}
