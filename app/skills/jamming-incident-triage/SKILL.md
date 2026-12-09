---
name: jamming-incident-triage
description: Triage a GPS jamming alert (jamming.threshold_crossed or jamming.new_hotspot event) - confirm it, compare against baseline, and give a verdict. Use when an event arrives, a Slack alert is forwarded, or someone asks "is this real?".
---

# Jamming incident triage

## Steps

1. **Get the event.** If you were given an `eventId`, find it with `jam_events_since` (`after_seq: 0`, filter by `name`). Otherwise take the most recent `jamming.*` event.
2. **Confirm on the map.** Call `jam_current` for the event's area and day:
   - threshold events: `watch: <data.watch_id>`, `date: <data.date>`
   - new hotspot: `bbox` from `data.bbox` padded by 1 degree, `date: <data.date>`
   - if the event has `live: true`, it was judged on the last `data.window_min` minutes: also call `jam_current` with the same area and no `date` to see whether it is still active now. Live hexes hold few aircraft, so weigh the whole-day map more for the verdict.
   Count hexes at high and medium and check their aircraft counts.
3. **Compare with baseline.** Call `jam_trend` for the same area (`days: 30`). Record the change vs the 7-day and 30-day baselines.
4. **Check persistence.** For the worst hex (`data.worst_hex.h3`, or the first hex from step 2), call `jam_history` with `h3` for the last 14 days.
5. **Type and source (if confirmed or unclear).** Call `spoofing_vs_jamming` for the same area to tell jamming from spoofing, and `source_estimate` for a rough location with its error circle. For a `forecast.risk_rising` event, follow the jamming-forecast skill instead.
6. **Verdict.** Pick one:
   - **Confirmed interference**: at least 2 adjacent hexes high, each with 20+ aircraft, and the area is above its 7-day baseline.
   - **Likely noise**: a single hex, or fewer than 10 aircraft per hex, or the next day is back to baseline.
   - **Needs more data**: anything else. Say what would settle it (next day's data, a satellite ADS-B source).

## Output

Five lines at most: event, what the map shows (with counts), change vs baseline, verdict, next step (for example "keep watching; re-check after the next refresh" or `watch_add` for a tighter area).

Always add: low integrity is an interference indicator, not proof of jamming. Never say who is behind it.
