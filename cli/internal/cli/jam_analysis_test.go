package cli

import (
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func ip(v int) *int           { return &v }
func fp64(v float64) *float64 { return &v }

// mkSample builds one report; alt split and position come from the caller.
func mkSample(t time.Time, icao string, lat, lon float64, bad int, altBaro, altGeom int) jamSample {
	return jamSample{TS: t.UTC().Format(time.RFC3339), t: t, ICAO: icao, H3: fmt.Sprintf("h%.0f_%.0f", lat, lon), Bad: bad, Lat: lat, Lon: lon,
		NACp: ip(9 - 9*bad), AltBaro: ip(altBaro), AltGeom: ip(altGeom), GS: fp64(450), Lost: ip(0)}
}

// Aircraft fly east at ~830 km/h (about 69 km per 5-minute sweep at 55N).
func track(n int, t0 time.Time, icao string, lat, lon0 float64, f func(i int, lat, lon float64) jamSample) []jamSample {
	var out []jamSample
	for i := 0; i < n; i++ {
		lon := lon0 + float64(i)*69/(111*math.Cos(lat*math.Pi/180))
		out = append(out, f(i, lat, lon))
	}
	_ = t0
	return out
}

func TestJamClassifyJamming(t *testing.T) {
	t0 := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	var ss []jamSample
	for a := 0; a < 40; a++ {
		bad := 0
		if a < 15 {
			bad = 1
		}
		ss = append(ss, track(4, t0, fmt.Sprintf("a%02d", a), 54+float64(a)*0.05, 18, func(i int, lat, lon float64) jamSample {
			return mkSample(t0.Add(time.Duration(i)*5*time.Minute), fmt.Sprintf("a%02d", a), lat, lon, bad, 35000, 35200)
		})...)
	}
	r := jamClassify(ss)
	if r.Verdict != "jamming" || r.Degraded != 15 || r.Spoofing != 0 {
		t.Fatalf("want jamming with 15 degraded, got %+v", r)
	}
}

func TestJamClassifySpoofing(t *testing.T) {
	t0 := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	var ss []jamSample
	for a := 0; a < 30; a++ {
		id := fmt.Sprintf("s%02d", a)
		ss = append(ss, track(4, t0, id, 33+float64(a)*0.1, 30, func(i int, lat, lon float64) jamSample {
			ts := t0.Add(time.Duration(i) * 5 * time.Minute)
			if a < 8 && i >= 2 { // spoofed: jumps to one false spot, GNSS altitude off
				return mkSample(ts, id, 33.82+float64(a)*0.001, 35.49, 0, 30000, 34500)
			}
			return mkSample(ts, id, lat, lon, 0, 30000, 30200)
		})...)
	}
	r := jamClassify(ss)
	if r.Verdict != "spoofing" || r.Spoofing != 8 {
		t.Fatalf("want spoofing with 8 aircraft, got %s %d (%s)", r.Verdict, r.Spoofing, r.Reason)
	}
	if r.Indicators["position_jump"] != 8 || r.Indicators["altitude_split"] != 8 || r.Indicators["colocated"] != 8 {
		t.Fatalf("indicators %+v", r.Indicators)
	}
	if len(r.Colocations) == 0 || math.Abs(r.Colocations[0].Lat-33.82) > 0.05 {
		t.Fatalf("false-position cluster %+v", r.Colocations)
	}
	if r.Confidence != "low" { // 8 affected aircraft < 10
		t.Fatalf("confidence %s", r.Confidence)
	}
}

func TestJamClassifyInsufficient(t *testing.T) {
	t0 := time.Now()
	r := jamClassify([]jamSample{mkSample(t0, "x", 1, 1, 1, 30000, 30000)})
	if r.Verdict != "insufficient_data" {
		t.Fatal(r.Verdict)
	}
}

func TestJamEstimateSourceCentre(t *testing.T) {
	// Ring of affected hexes around 55,20: the weighted centre must come back near it.
	var cluster, all []jamHex
	for k := 0; k < 12; k++ {
		ang := float64(k) * 30 * math.Pi / 180
		for _, r := range []float64{0, 60, 120} {
			lat := 55 + r*math.Cos(ang)/111
			lon := 20 + r*math.Sin(ang)/(111*math.Cos(55*math.Pi/180))
			pct := 40 - r/4
			h := jamHex{H3: fmt.Sprintf("%d-%v", k, r), Lat: lat, Lon: lon, Aircraft: 30, BadPct: pct, Level: jamLevelOf(pct)}
			cluster = append(cluster, h)
			all = append(all, h)
		}
		// clean hexes further out give full coverage
		all = append(all, jamHex{H3: fmt.Sprintf("c%d", k), Lat: 55 + 200*math.Cos(ang)/111, Lon: 20 + 200*math.Sin(ang)/(111*math.Cos(55*math.Pi/180)), Aircraft: 30, Level: "low"})
	}
	e := jamEstimateSource(cluster, all, 25, nil)
	if d := jamHaversineKm(e.Lat, e.Lon, 55, 20); d > 10 {
		t.Fatalf("estimate %v,%v is %.0f km off", e.Lat, e.Lon, d)
	}
	if e.CoverageLimited || e.ErrorRadiusKm < 20 || e.Confidence != "medium" {
		t.Fatalf("unexpected %+v", e)
	}
	// Drop the clean ring on one side: coverage is limited, error grows.
	var half []jamHex
	for _, h := range all {
		if h.Lon < 20 {
			continue
		}
		half = append(half, h)
	}
	var halfCluster []jamHex
	for _, h := range cluster {
		if h.Lon >= 20 {
			halfCluster = append(halfCluster, h)
		}
	}
	e2 := jamEstimateSource(halfCluster, half, 25, nil)
	if !e2.CoverageLimited || e2.ErrorRadiusKm <= e.ErrorRadiusKm || e2.Confidence != "low" {
		t.Fatalf("one-sided coverage not flagged: %+v", e2)
	}
}

func fingerprintSamples(active func(i int) bool, centre func(i int) (float64, float64)) []jamSample {
	t0 := time.Date(2026, 12, 9, 6, 0, 0, 0, time.UTC)
	var ss []jamSample
	for i := 0; i < 48; i++ {
		ts := t0.Add(time.Duration(i) * 5 * time.Minute)
		cl, co := centre(i)
		for a := 0; a < 60; a++ {
			lat := 45 + float64(a%6)*0.5 - 1.25
			lon := 26 + float64(a/6)*1.4 + float64(i%2)*0.3
			bad := 0
			if active(i) && jamHaversineKm(lat, lon, cl, co) < 150 {
				bad = 1
			}
			s := mkSample(ts, fmt.Sprintf("p%d-%d", i, a), lat, lon, bad, 33000, 33100)
			ss = append(ss, s)
		}
	}
	return ss
}

func TestJamFingerprintKinds(t *testing.T) {
	b := [4]float64{20, 40, 50, 50}
	steady := jamFingerprintOf(fingerprintSamples(func(int) bool { return true }, func(int) (float64, float64) { return 45, 33 }), b)
	if steady.Kind != "steady" {
		t.Fatalf("steady: %s %+v", steady.Kind, steady.DriftKm)
	}
	inter := jamFingerprintOf(fingerprintSamples(func(i int) bool { return (i/6)%2 == 0 }, func(int) (float64, float64) { return 45, 33 }), b)
	if inter.Kind != "intermittent" || inter.Switches < 6 {
		t.Fatalf("intermittent: %s switches %d", inter.Kind, inter.Switches)
	}
	moving := jamFingerprintOf(fingerprintSamples(func(int) bool { return true }, func(i int) (float64, float64) { return 45, 31 + float64(i)*0.12 }), b)
	if moving.Kind != "moving" || moving.DriftHeading != "E" || moving.DriftKm < 200 {
		t.Fatalf("moving: %s drift %.0f km %s fit %.2f", moving.Kind, moving.DriftKm, moving.DriftHeading, moving.DriftFit)
	}
}

func TestJamHourRanges(t *testing.T) {
	if got := jamHourRanges([]int{0, 1, 2, 3, 4, 5, 18, 19, 20, 21, 22, 23}); got != "18-06 UTC" {
		t.Fatal(got)
	}
	if got := jamHourRanges([]int{9, 10}); got != "09-11 UTC" {
		t.Fatal(got)
	}
	if got := jamHourRanges([]int{0, 2, 4, 6, 8, 10}); !strings.HasPrefix(got, "on and off") {
		t.Fatal(got)
	}
}

func TestJamForecastModel(t *testing.T) {
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	night := func(v float64) []float64 {
		out := make([]float64, 24)
		for h := range out {
			if h >= 18 || h < 6 {
				out[h] = v
			}
		}
		return out
	}
	full := func(v float64) []float64 {
		out := make([]float64, 24)
		for h := range out {
			out[h] = v
		}
		return out
	}
	m := &jamForecastModel{
		prof: &jamProfile{Days: 14},
		byH3: map[string]*jamProfileHex{
			"night": {H3: "night", ObservedW: full(10), ActiveW: night(9), HighW: night(5)},
			"live":  {H3: "live", ObservedW: full(10), ActiveW: full(0), HighW: full(0)},
		},
		pDay:     map[string]float64{"night": 0.6, "live": 0.05},
		pDayHigh: map[string]float64{},
		now:      map[string]jamHex{"live": {H3: "live", Level: "high"}},
		nowAt:    now,
		hexInfo:  map[string]jamHex{"night": {H3: "night"}, "live": {H3: "live"}},
		tauHours: 3,
	}
	if p := m.At("night", now.Add(10*time.Hour)).P; p < 0.7 { // 22:00
		t.Fatalf("night hex at 22h: %.2f", p)
	}
	if p := m.At("night", now.Add(2*time.Hour)).P; p > 0.15 { // 14:00
		t.Fatalf("night hex at 14h: %.2f", p)
	}
	p1, p12 := m.At("live", now.Add(time.Hour)).P, m.At("live", now.Add(12*time.Hour)).P
	if p1 < 0.6 || p12 > 0.1 || m.At("live", now.Add(time.Hour)).Basis != "live+pattern" {
		t.Fatalf("live decay: 1h %.2f 12h %.2f", p1, p12)
	}
	if rel, _ := m.Reliability(); rel != "high" {
		t.Fatal(rel)
	}
	m.prof.Days = 1
	if rel, note := m.Reliability(); rel != "low" || !strings.Contains(note, "rough guide") {
		t.Fatal(rel, note)
	}
	series, _ := jamForecastArea(m, []string{"night", "live"}, now.Add(time.Hour), 12)
	if len(series) != 12 || series[0].Risk != "likely" {
		t.Fatalf("series %+v", series[0])
	}
}

func TestJamDistToBBox(t *testing.T) {
	b := [4]float64{20, 50, 30, 60}
	if jamDistToBBoxKm(55, 25, b) != 0 {
		t.Fatal("inside")
	}
	if d := jamDistToBBoxKm(55, 31, b); d < 50 || d > 80 {
		t.Fatal(d)
	}
}

func TestJamFetchNotamsFAAShape(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("client_id") != "abc" {
			w.WriteHeader(401)
			return
		}
		fmt.Fprint(w, `{"items":[
		 {"properties":{"coreNOTAMData":{"notam":{"number":"A1234/26","icaoLocation":"EYVI","text":"GNSS SIGNAL UNRELIABLE WI 50NM OF EYVI","effectiveStart":"2026-12-01T00:00Z","effectiveEnd":"2026-12-31T23:59Z"}}}},
		 {"properties":{"coreNOTAMData":{"notam":{"number":"A1235/26","icaoLocation":"EYVI","text":"TWY B CLOSED"}}}}]}`)
	}))
	defer srv.Close()
	t.Setenv("GPSJAM_NOTAM_URL_TEMPLATE", srv.URL+"/notams?icaoLocation={icao}")
	t.Setenv("GPSJAM_NOTAM_HEADERS", `{"client_id":"abc"}`)
	ns, err := jamFetchNotams("EYVI")
	if err != nil {
		t.Fatal(err)
	}
	if len(ns) != 1 || ns[0].ID != "A1234/26" || ns[0].Location != "EYVI" {
		t.Fatalf("%+v", ns)
	}
}

func TestJamContextBundled(t *testing.T) {
	items, _, err := jamLoadContext()
	if err != nil || len(items) < 20 {
		t.Fatal(err, len(items))
	}
	for _, it := range items {
		if it.Source == "" || it.AsOf == "" || it.Kind == "" {
			t.Fatalf("item without source/date: %+v", it)
		}
	}
}
