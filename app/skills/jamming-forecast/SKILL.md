---
name: jamming-forecast
description: Forecast GPS interference for an area, an airport or a future flight, and report how reliable the forecast is. Use for "will there be jamming tomorrow?", "what is the risk on my 06:00 DXB-BEY flight?", or when a forecast.risk_rising event arrives.
---

# Jamming forecast

## Steps

1. **Area or airport.** Call `jam_forecast` (`region`, `bbox`, `watch`, or `airport` + `radius_km`; `hours` default 12; `start` in UTC for a later time).
2. **Future flight.** Call `route_forecast` with `airports` in order and `depart` in UTC (ask for the time if missing and convert local time to UTC). Add `speed_kt` for slow aircraft.
3. **forecast.risk_rising event.** Take `watch_id` and `peak_hour_utc` from the event and call `jam_forecast` with `watch: <watch_id>` and `start` a few hours before the peak.
4. **Now vs pattern.** For the first 2-3 hours the forecast leans on what is active now; check `jam_current` for the area if the user acts on it right away.

## Output

- Lead with the highest chance and when (UTC), e.g. "70% chance of medium or high interference around 21:00 UTC".
- List the hours, or the route segments with times, at 30% or more (possible) and 60% or more (likely).
- For a flight: departure and arrival chance at their times, and expected minutes in interference.
- Always give the reliability (low, medium or high) and how many days of hourly history it rests on. With low reliability, say it is a rough guide driven mostly by what is active now.
- Call it a probability from past patterns, not a confirmation. Never say who causes the interference.
