// Copyright 2026. Hand-written GPS jamming analytics for gpsjam-pp-cli.
// No generator marker: preserved across `cli-printing-press generate --force`.
// Live (rolling window) data: the last N minutes of collector sweeps, read
// straight from the feed's /v1/live endpoint. Nothing here is stored locally;
// the daily table stays the source for history, trends and new-vs-persistent.

package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"gpsjam-pp-cli/internal/client"
	"gpsjam-pp-cli/internal/store"
)

// jamLiveDefaultMinAircraft is the default per-hex aircraft floor for live
// windows. A 15-minute window sees far fewer aircraft per hex than a whole day,
// so the daily defaults (5-10) would hide most of the map.
const jamLiveDefaultMinAircraft = 3

type jamLiveWindow struct {
	WindowMin int      `json:"window_min"`
	From      string   `json:"from"`
	To        string   `json:"to"`
	Sweeps    int      `json:"sweeps"`
	Hexes     []jamHex `json:"hexes"`
}

// Date is the UTC day the window ends in, used to compare against daily history.
func (w *jamLiveWindow) Date() string {
	if t, err := time.Parse(time.RFC3339, w.To); err == nil {
		return t.UTC().Format("2006-01-02")
	}
	return time.Now().UTC().Format("2006-01-02")
}

// errJamLiveUnavailable means the feed has no /v1/live (daily-only sources).
var errJamLiveUnavailable = errors.New("this feed has no live window")

func jamIsGlobal(b [4]float64) bool {
	return b[0] <= -180 && b[1] <= -90 && b[2] >= 180 && b[3] >= 90
}

// jamFetchLive loads hexes for the last windowMin minutes inside b.
func jamFetchLive(ctx context.Context, flags *rootFlags, b [4]float64, windowMin, minAircraft int) (*jamLiveWindow, error) {
	c, err := flags.newClient()
	if err != nil {
		return nil, err
	}
	return jamFetchLiveWith(ctx, c, b, windowMin, minAircraft)
}

func jamFetchLiveWith(ctx context.Context, c *client.Client, b [4]float64, windowMin, minAircraft int) (*jamLiveWindow, error) {
	const page = 20000
	params := map[string]string{"window_min": strconv.Itoa(windowMin), "limit": strconv.Itoa(page)}
	if minAircraft > 0 {
		params["min_aircraft"] = strconv.Itoa(minAircraft)
	}
	if !jamIsGlobal(b) {
		params["bbox"] = fmt.Sprintf("%g,%g,%g,%g", b[0], b[1], b[2], b[3])
	}
	out := &jamLiveWindow{Hexes: []jamHex{}}
	for offset := 0; ; offset += page {
		params["offset"] = strconv.Itoa(offset)
		raw, err := c.GetNoCache(ctx, "/v1/live", params)
		if err != nil {
			var apiErr *client.APIError
			if errors.As(err, &apiErr) && apiErr.StatusCode == 404 {
				return nil, errJamLiveUnavailable
			}
			return nil, err
		}
		var resp struct {
			jamLiveWindow
			HasMore bool `json:"has_more"`
		}
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, fmt.Errorf("decoding live window: %w", err)
		}
		out.WindowMin, out.From, out.To, out.Sweeps = resp.WindowMin, resp.From, resp.To, resp.Sweeps
		for _, h := range resp.Hexes {
			if h.Level == "" {
				h.Level = jamLevelOf(h.BadPct)
			}
			out.Hexes = append(out.Hexes, h)
		}
		if !resp.HasMore || len(resp.Hexes) == 0 {
			break
		}
	}
	return out, nil
}

// jamFilterBBox keeps hexes whose centre is inside b and that have at least minAircraft.
func jamFilterBBox(hexes []jamHex, b [4]float64, minAircraft int) []jamHex {
	out := []jamHex{}
	for _, h := range hexes {
		if h.Lon >= b[0] && h.Lat >= b[1] && h.Lon <= b[2] && h.Lat <= b[3] && h.Aircraft >= minAircraft {
			out = append(out, h)
		}
	}
	return out
}

// jamLiveFields are the extra output fields every live-mode command adds.
func jamLiveFields(w *jamLiveWindow) map[string]any {
	return map[string]any{"live": true, "window_min": w.WindowMin, "window_from": w.From, "window_to": w.To, "sweeps": w.Sweeps}
}

// jamRecentHotspotEvents returns the positions of new_hotspot events recorded within d.
func jamRecentHotspotEvents(db *store.Store, d time.Duration) ([][2]float64, error) {
	since := time.Now().UTC().Add(-d).Format(time.RFC3339)
	rows, err := db.DB().Query(`SELECT data FROM jam_event WHERE name = 'jamming.new_hotspot' AND timestamp >= ?`, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out [][2]float64
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var p struct {
			Lat float64 `json:"lat"`
			Lon float64 `json:"lon"`
		}
		if json.Unmarshal([]byte(raw), &p) == nil {
			out = append(out, [2]float64{p.Lat, p.Lon})
		}
	}
	return out, rows.Err()
}

func jamNearAny(lat, lon float64, pts [][2]float64, km float64) bool {
	for _, p := range pts {
		if jamHaversineKm(lat, lon, p[0], p[1]) <= km {
			return true
		}
	}
	return false
}
