---
name: route-risk-check
description: Check a planned flight route against current and recent GPS interference and report affected segments and risk. Use when someone gives a route, a city pair, ICAO codes, or asks whether a flight will cross jamming.
---

# Route risk check

## Steps

1. **Normalise the route.** Turn city names into ICAO or IATA codes (Helsinki EFHK, Riga EVRA, Vilnius EYVI, Tallinn EETN, Warsaw EPWA, Stockholm ESSA, Larnaca LCLK, Tel Aviv LLBG, Istanbul LTFM ...). If an airport is not known to the tool it will say so; then use `points` with `lat,lon` pairs instead.
2. Call `route_exposure` with `airports` (or `points`) and the default `corridor_km: 30`. For approaches and departures, a 50 km corridor is more realistic near the airports.
3. Read `risk`, `affected_route_pct`, `segments` (km ranges and max %), and `daily` for the last 7 days.
4. If any segment is `high`, call `jam_trend` with a `bbox` around that segment to say whether it is rising or steady.

## Output

- One-line verdict: route, risk (low / medium / high), percent of route affected.
- Affected segments: "km A to B, level, max %", nearest airport or region.
- Last 7 days: is today typical or unusual for this route?
- Suggestion: if high, offer `watch_add` around the worst segment so the crew gets alerts.

Always add: data is a daily index (not real time), and low integrity is an interference indicator, not proof of jamming.
