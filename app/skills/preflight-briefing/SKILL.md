---
name: preflight-briefing
description: Write a NOTAM-style GNSS interference pre-flight briefing for a route (departure, destination, alternates, en-route). Use when a crew, dispatcher or ops controller asks for a pre-flight brief, a GPS/GNSS NOTAM-style summary, or "anything to know about jamming on DEP-DEST today".
---

# Pre-flight GNSS interference briefing

Produces a short, NOTAM-style brief a crew can read at the briefing table in under two minutes. It is informational and built from ADS-B integrity data. It is **not** an official NOTAM and does not replace the AIS/NOTAM briefing.

## Inputs

- Route: departure and destination, by ICAO or IATA code (EFHK-EVRA, HEL-RIX). Optional en-route waypoints or extra airports, and alternates.
- Optional: off-block time (UTC). If it is more than about 3 hours away, say the live picture may change and lean on the daily history.
- Optional: a flight callsign if the aircraft is already airborne on an earlier leg.

## Steps

1. Call `jam_status`. If `feed.synthetic` is true, put "SYNTHETIC DEV DATA - NOT FOR OPERATIONAL USE" on the first line. If the collector has errors or `refreshed_at` is older than 30 minutes, say the live picture is stale.
2. Call `airport_status` for the departure, the destination and each alternate (default `radius_km: 100`). Note `status`, `approach_level` (terminal area, 50 km), the live and day summaries, the worst and nearest medium/high hexes (distance and bearing), and `affected_days` in the last 7 days.
3. Call `route_exposure` with all route airports in order (`airports: "DEP,...,DEST"`), `corridor_km: 30`. Note `risk`, `affected_route_pct`, the `segments` (km ranges, level, max %), and `daily`. Route exposure uses the UTC day, so also call `jam_hotspots` (live window) for the region the route crosses, or with a `bbox` around the route, to say whether each affected segment is active right now.
4. For any `high` segment, call `jam_trend` with a `bbox` around it (pad 1 degree) to say whether it is rising, steady or easing against the 7-day baseline.
5. If a callsign was given, call `flight_check` and add its verdict to the en-route item.
6. Write the brief in the format below. Use UTC throughout. Keep it under 300 words.

## Format

Header, then one item per location in NOTAM style (A = location, B/C = validity, E = text), then the summary.

```
GNSS INTERFERENCE PRE-FLIGHT BRIEF   EFHK-EVRA   ISSUED 091240Z DEC26
INFORMATIONAL - ADS-B INTEGRITY DATA - NOT AN OFFICIAL NOTAM

1. A) EFHK  B) 091240Z  C) 091840Z
   E) GNSS INTERFERENCE NOT DETECTED WI 100KM. TERMINAL AREA (50KM) CLEAR.
      LAST 7 DAYS: CLEAR 7/7.
2. A) EN-ROUTE EFHK-EVRA  B) 091240Z  C) 091840Z
   E) GNSS INTERFERENCE (HIGH) KM 120-260 OF 370 (38 PCT OF ROUTE), MAX 64 PCT
      OF ACFT WITH DEGRADED NACP. ACTIVE IN LAST 15 MIN. TREND RISING VS 7-DAY.
3. A) EVRA  B) 091240Z  C) 091840Z
   E) GNSS INTERFERENCE (MEDIUM) 70KM SW OF AD, 6 PCT OF 31 ACFT. TERMINAL AREA CLEAR.
      AFFECTED 3 OF LAST 7 DAYS.

SUMMARY: ROUTE RISK HIGH. EXPECT GNSS DEGRADATION OR LOSS EN-ROUTE KM 120-260.
```

Wording rules:
- Levels: HIGH (> 10% of aircraft degraded), MEDIUM (2-10%), CLEAR / NOT DETECTED (< 2%). Always give the aircraft count behind a percentage.
- Distances in KM with a compass bearing from the aerodrome ("70KM SW OF AD").
- Validity: B is now; C is 6 hours later unless the person gave a different window. Say the picture is refreshed every few minutes and the brief should be re-run close to off-block.
- If there is no data near a location (`no_data`), write "NO ADS-B COVERAGE - NOT ASSESSED", never "clear".
- Spoofing and jamming look the same in this data. Write "GNSS INTERFERENCE", not "jamming" or "spoofing".

## Crew considerations (add only the lines that apply)

- Any HIGH item en-route: be prepared for GNSS loss or erroneous position; cross-check with conventional navaids and IRS; expect possible spurious terrain or GPWS alerts; report interference to ATC.
- HIGH or MEDIUM in a terminal area (`approach_level`): RNP/RNAV (GNSS) approaches may be unavailable; plan a conventional approach (ILS, VOR) and check the alternate has one.
- After passing through a HIGH area: GNSS position and time may take time to recover; check the FMS position before relying on it.
- Always: check official NOTAMs and company guidance; this brief adds context, it does not replace them.

## Prompt fallback

Clients that do not load skills can use the `preflight-briefing` prompt, which carries the same steps.
