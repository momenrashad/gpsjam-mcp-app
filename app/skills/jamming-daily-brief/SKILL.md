---
name: jamming-daily-brief
description: Write a short daily GPS/GNSS interference brief for a region or for everything the feed covers, using the gpsjam MCP tools. Use when someone asks for today's jamming picture, a morning brief, or "what changed overnight".
---

# Daily GPS jamming brief

Produces a brief a duty officer can read in under a minute.

## Steps

1. Call `jam_status`. Note `feed.latest_date`. If the feed is stale (the scheduler shows an error, or the latest day ended more than 30 hours ago), say so at the top and continue with the latest day available. If `feed.synthetic` is true, label the whole brief "SYNTHETIC DEV DATA".
2. Call `jam_hotspots` with `window_min: 0` for the whole UTC day (pass `region` if the person named one, `top: 10`). Then call it again without `window_min` for the live window (the last 15 minutes) and add a "Right now" line on whether each hotspot is still active.
3. For the three highest-scoring hotspots, call `jam_trend` with the hotspot's region id, or with `bbox` built from the hotspot `bbox` padded by 1 degree.
4. Call `jam_events_since` with `since` set to 24 hours ago to pick up alerts.
5. Write the brief (format below). Keep it under 250 words.

## Format

- **Headline**: one sentence on the single most important change.
- **New hotspots**: every hotspot with `status: new`, with location, region, hexes (high hexes), max %, first seen.
- **Persistent hotspots**: one line each, with direction from `jam_trend` (rising / steady / falling and % vs 7-day baseline).
- **Alerts in the last 24 h**: from `jam_events_since`, or "none".
- **Next 12 h** (optional): for the top hotspot region, `jam_forecast` highest chance and hour, with its reliability.
- **Caveat** (always): "Interference indicator from ADS-B position integrity. Low integrity can also come from spoofing or avionics faults; areas with few aircraft are less certain."

## Rules

- Always give aircraft counts or hex counts with percentages, never a bare percentage.
- Do not call an area "jammed" on one day of data with fewer than 10 aircraft per hex.
- Dates are UTC days.
- Never say who is behind interference.
