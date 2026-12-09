package cli

import (
	"math"
	"testing"
)

func TestJamLookupAirportICAOAndIATA(t *testing.T) {
	for _, code := range []string{"OMDB", "dxb", " DXB "} {
		a, ok := jamLookupAirport(code)
		if !ok || a.ICAO != "OMDB" || a.IATA != "DXB" {
			t.Fatalf("%q: got %+v %v", code, a, ok)
		}
	}
	if a, ok := jamLookupAirport("HEL"); !ok || a.ICAO != "EFHK" {
		t.Fatalf("HEL: %+v", a)
	}
	// The original short list is still reachable.
	for code := range jamAirports {
		if _, ok := jamLookupAirport(code); !ok {
			t.Errorf("legacy airport %s missing", code)
		}
	}
	if _, ok := jamLookupAirport("ZZZZ"); ok {
		t.Fatal("ZZZZ should be unknown")
	}
	if n := len(jamLoadAirports()); n < 3000 {
		t.Fatalf("airport index too small: %d", n)
	}
}

func TestJamSummarizeNear(t *testing.T) {
	hexes := []jamHex{
		{H3: "a", Lat: 25.25, Lon: 55.40, Aircraft: 20, BadAircraft: 0, BadPct: 0, Level: "low"},
		{H3: "b", Lat: 25.60, Lon: 55.40, Aircraft: 10, BadAircraft: 1, BadPct: 10, Level: "medium"},
		{H3: "c", Lat: 26.10, Lon: 55.40, Aircraft: 10, BadAircraft: 5, BadPct: 50, Level: "high"},
		{H3: "far", Lat: 30.00, Lon: 55.40, Aircraft: 10, BadAircraft: 9, BadPct: 90, Level: "high"},
	}
	near := jamNearPoint(hexes, 25.25, 55.36, 100, 25)
	if len(near) != 3 || near[0].H3 != "a" {
		t.Fatalf("near: %+v", near)
	}
	s := jamSummarizeNear(near, 50)
	if s.Status != "affected" || s.Approach != "medium" || s.Worst.H3 != "c" || s.NearestActive.H3 != "b" || s.NearestActive.Bearing != "N" {
		t.Fatalf("summary: %+v worst=%+v nearest=%+v", s, s.Worst, s.NearestActive)
	}
	if s.AreaBadPct != 15 {
		t.Fatalf("area_bad_pct %v", s.AreaBadPct)
	}
	if got := jamSummarizeNear(nil, 50).Status; got != "no_data" {
		t.Fatalf("empty: %s", got)
	}
	if got := jamSummarizeNear(near[:1], 50).Status; got != "clear" {
		t.Fatalf("low only: %s", got)
	}
}

func TestJamDestinationAndBearing(t *testing.T) {
	lat, lon := jamDestination(60, 25, 90, 100)
	if d := jamHaversineKm(60, 25, lat, lon); math.Abs(d-100) > 0.5 {
		t.Fatalf("distance %.2f", d)
	}
	if b := jamBearing(60, 25, 61, 25); math.Abs(b) > 0.01 {
		t.Fatalf("bearing north %.2f", b)
	}
	if jamCompass(225) != "SW" || jamCompass(359) != "N" {
		t.Fatal("compass")
	}
}

func TestJamFlightVerdict(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	hexes := []jamHex{{H3: "x", Lat: 55.0, Lon: 20.0, Aircraft: 10, BadAircraft: 6, BadPct: 60, Level: "high"}}
	// Heading south from 57N at 450 kt: hits the hex at 55N about 220 km ahead.
	path := jamProjectPath(57, 20, 180, 450, 30, 20, 30, 25, hexes)
	ac := jamFlightState{NACp: f(9)}
	v, _, hit := jamFlightVerdict(ac, jamAreaSummary{Status: "clear"}, "none", path)
	if v != "approaching" || hit == nil || hit.Km < 150 || hit.Km > 230 || hit.Min < 10 || hit.Min > 20 {
		t.Fatalf("approaching: %s %+v", v, hit)
	}
	away := jamProjectPath(57, 20, 0, 450, 30, 20, 30, 25, hexes)
	if v, _, _ := jamFlightVerdict(ac, jamAreaSummary{Status: "clear"}, "none", away); v != "clear" {
		t.Fatalf("heading away: %s", v)
	}
	if v, _, _ := jamFlightVerdict(jamFlightState{NACp: f(3), Degraded: true}, jamAreaSummary{}, "none", nil); v != "in_interference" {
		t.Fatalf("degraded: %s", v)
	}
	if v, _, _ := jamFlightVerdict(jamFlightState{PositionLost: true}, jamAreaSummary{}, "none", nil); v != "in_interference" {
		t.Fatalf("lost: %s", v)
	}
	if v, _, _ := jamFlightVerdict(ac, jamAreaSummary{Status: "affected"}, "high", nil); v != "in_interference" {
		t.Fatalf("inside high hex: %s", v)
	}
}
