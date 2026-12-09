package cli

import (
	"math"
	"testing"
)

func TestJamLevelOf(t *testing.T) {
	cases := map[float64]string{0: "low", 1.99: "low", 2: "medium", 10: "medium", 10.01: "high", 80: "high"}
	for pct, want := range cases {
		if got := jamLevelOf(pct); got != want {
			t.Errorf("jamLevelOf(%v) = %s, want %s", pct, got, want)
		}
	}
}

func TestJamClusterSeparatesDistantGroups(t *testing.T) {
	hexes := []jamHex{
		{H3: "a", Lat: 54.0, Lon: 20.0}, {H3: "b", Lat: 54.5, Lon: 20.5}, // ~65 km apart
		{H3: "c", Lat: 34.0, Lon: 35.0},
	}
	groups := jamCluster(hexes, 140)
	if len(groups) != 2 || len(groups[0]) != 2 {
		t.Fatalf("want 2 groups (2+1), got %v", groups)
	}
}

func TestJamInterpolateEndpointsAndSpacing(t *testing.T) {
	a, b := [2]float64{60.317, 24.963}, [2]float64{56.924, 23.971} // EFHK -> EVRA
	pts := jamInterpolate(a, b, 25)
	if math.Abs(pts[0][0]-a[0]) > 1e-9 || math.Abs(pts[len(pts)-1][0]-b[0]) > 1e-6 {
		t.Fatalf("endpoints not preserved: %v .. %v", pts[0], pts[len(pts)-1])
	}
	for i := 1; i < len(pts); i++ {
		if d := jamHaversineKm(pts[i-1][0], pts[i-1][1], pts[i][0], pts[i][1]); d > 26 {
			t.Fatalf("step %d is %.1f km", i, d)
		}
	}
}

func TestJamParseRoute(t *testing.T) {
	pts, names, err := jamParseRoute("", "efhk-EVRA")
	if err != nil || len(pts) != 2 || names[1] != "EVRA" {
		t.Fatalf("got %v %v %v", pts, names, err)
	}
	if _, _, err := jamParseRoute("", "ZZZZ,EFHK"); err == nil {
		t.Fatal("unknown airport should fail")
	}
	if _, _, err := jamParseRoute("60,24", ""); err == nil {
		t.Fatal("single point should fail")
	}
}

func TestJamCircleBBox(t *testing.T) {
	b := jamCircleBBox(60, 25, 111)
	if math.Abs(b[1]-59) > 0.01 || math.Abs(b[3]-61) > 0.01 || b[0] >= 25 || b[2] <= 25 {
		t.Fatalf("bbox %v", b)
	}
}

func TestJamFilterBBoxAndLiveDate(t *testing.T) {
	hexes := []jamHex{
		{H3: "in", Lat: 55, Lon: 20, Aircraft: 4},
		{H3: "thin", Lat: 55, Lon: 21, Aircraft: 2},
		{H3: "out", Lat: 40, Lon: 20, Aircraft: 9},
	}
	got := jamFilterBBox(hexes, [4]float64{19, 54, 22, 56}, 3)
	if len(got) != 1 || got[0].H3 != "in" {
		t.Fatalf("want only 'in', got %v", got)
	}
	if !jamIsGlobal([4]float64{-180, -90, 180, 90}) || jamIsGlobal([4]float64{19, 54, 22, 56}) {
		t.Fatal("jamIsGlobal")
	}
	w := jamLiveWindow{To: "2026-12-09T23:59:30Z"}
	if w.Date() != "2026-12-09" {
		t.Fatalf("live date %s", w.Date())
	}
}
