# GPS Jamming MCP App

An MCP server for monitoring and analysing GPS/GNSS interference. Users get an interactive H3 hex map inside the chat, plus area trends, flight-route checks, watched areas with alerts (MCP Events and webhooks), and three skills served over MCP.

**Setup guide: [docs/SETUP.md](docs/SETUP.md)** covers Docker, live data, connecting Claude, alerts, and reprinting with cli-printing-press.

There are two feeds. `feed/adsb.mjs` builds a live jamming index from public ADS-B data (adsb.fi, adsb.lol or airplanes.live; **non-commercial use only**). `feed/server.mjs` serves **synthetic** demo data, and results are labelled "synthetic" while it is in use. Move to a licensed source before any client delivery (see [Data](#data-and-licensing)).

## Architecture

```
            MCP clients (Claude, ChatGPT, VS Code, Goose, Claude Code)
                         │  Streamable HTTP /mcp
┌────────────────────────▼─────────────────────────────────────────┐
│ app/  mcp-use server (TypeScript)                                │
│  • 22 tools (incl. 3 app-only helpers)   • MCP Apps views:       │
│  • resources gpsjam://area/{id}/latest     jam-map, hotspot-map, │
│    and gpsjam://events/recent              route-map, area-trend,│
│  • 5 MCP Events (SEP-3415, webhook+poll)   watch-manager,        │
│  • 6 skills (SEP-2640) + prompt fallbacks  forecast/source/...   │
│  • scheduler → Slack / signed webhooks      MapLibre)            │
└────────────────────────┬─────────────────────────────────────────┘
                         │ execFile  gpsjam-pp-cli <cmd>  (JSON)
┌────────────────────────▼─────────────────────────────────────────┐
│ cli/  gpsjam-pp-cli + gpsjam-pp-mcp (Go, printed by               │
│       cli-printing-press 4.36.2 from spec/gpsjam-openapi.yaml)    │
│  generated: status, regions, dates, interference, sync, sql, ... │
│  hand-written (internal/cli/jam_*.go, survives reprints):        │
│   history-sync, jam-current, hotspots, trend, route-exposure,    │
│   watch add|list|remove, check (event detection), events-since,  │
│   airport-status, flight-check, interference-type,               │
│   source-estimate, pattern, area-context, forecast,              │
│   route-forecast                                                 │
│  SQLite: jam_hex_day, jam_day, jam_watch, jam_watch_state,       │
│          jam_event, jam_forecast_state                           │
└────────────────────────┬─────────────────────────────────────────┘
                         │ HTTP (GPSJAM_BASE_URL)
     feed/adsb.mjs (live ADS-B → H3 index) · feed/server.mjs (synthetic/CSV)
```

The analytics live in the Go CLI, so they are also available on the command line and through the printed Go MCP server (`gpsjam-pp-mcp`, 38 tools over stdio or HTTP) for anyone who only needs tools without views.

## How the brief's phases map to the code

| Phase | Status | Where |
|---|---|---|
| 0 Decide data | Internal use first: live public ADS-B feed (non-commercial). A licensed feed comes later, for clients | `feed/`, `spec/gpsjam-openapi.yaml` |
| 1 Print the base | Done | `cli/` printed with `cli-printing-press generate --spec spec/gpsjam-openapi.yaml` |
| 2 Analytics + MCP Apps map | Done | `cli/internal/cli/jam_commands.go`, `app/index.ts`, `app/views/` |
| 3 Events and alerts | Done: MCP Events (webhook + poll), Slack, signed webhooks, `jam_events_since` | `check` in the CLI, `app/src/events.ts`, `app/src/webhooks.ts` |
| 4 Skills | Done: served over MCP (`skills/list`, `skill://…`), and as MCP prompts | `app/skills/` |
| 5 Harden and deliver | Bearer-token auth, Docker Compose, setup guide. For a client: OAuth and HTTPS hosting | `app/index.ts`, `docker-compose.yml`, `docs/SETUP.md` |

Change from the brief: mcp-use 2.13 now implements the MCP Events extension (webhook and poll; push streams are not supported yet) and Skills over MCP. So that protocol layer was not hand-written.

## Run it locally

```bash
docker compose up --build                   # synthetic demo
FEED_MODE=adsb docker compose up --build    # live public ADS-B
```
or without Docker: `./scripts.sh build`, then `./scripts.sh feed` (or `feed-live`) and `./scripts.sh app`. The MCP endpoint is `http://localhost:3000/mcp`. Connect Claude Code with `claude mcp add --transport http gpsjam http://localhost:3000/mcp`. For claude.ai and Claude Desktop, see [docs/SETUP.md](docs/SETUP.md#4-connect-claude). For a public HTTPS deployment with GitHub sign-in, run `docker compose --profile https up -d --build` ([docs/SETUP.md §5](docs/SETUP.md#5-public-https-with-github-sign-in)).

To trigger a demo alert on the synthetic feed: `curl -X POST localhost:8787/v1/_dev/advance`, then call `jam_sync`.

## Configuration (app)

| Variable | Default | Meaning |
|---|---|---|
| `GPSJAM_BASE_URL` | `http://localhost:8787` | Feed URL (`feed/` or a licensed adapter) |
| `GPSJAM_API_KEY` | none | Bearer key sent to the feed |
| `GPSJAM_CLI` | `../cli/bin/gpsjam-pp-cli` | Path to the printed CLI |
| `GPSJAM_HOME` | `app/.gpsjam-data` | CLI config, cache and SQLite store |
| `GPSJAM_SYNC_INTERVAL_MIN` | `60` | Scheduler period (0 = only at start and via `jam_sync`) |
| `GPSJAM_LIVE_WINDOW_MIN` | `15` | Live window: `jam_current`, `jam_hotspots` and alerts use the last N minutes of sweeps (0 = whole UTC day, the old behaviour) |
| `GPSJAM_LIVE_MIN_AIRCRAFT` | `3` | Aircraft a hex needs in the live window. Short windows see few aircraft, so this is lower than the daily floors |
| `GPSJAM_LIVE_CHECK_SEC` | `120` | How often alerts are re-checked against the live window between syncs (0 = only with each sync) |
| `GPSJAM_ALERTS_FROM` | `live` | `live` judges watches and new hotspots on the live window; `daily` uses the whole UTC day |
| `GPSJAM_LIVE_REFRESH_SEC` | `60` | How often an open live map reloads itself |
| `GPSJAM_HISTORY_DAYS` | `60` | Days of history kept in sync |
| `GPSJAM_SCHEDULER` | on | `off` disables the scheduler |
| `GPSJAM_SLACK_WEBHOOK_URL` | none | Slack incoming webhook for alerts |
| `GPSJAM_WEBHOOK_URLS` | none | Comma-separated URLs that receive raw event JSON |
| `GPSJAM_WEBHOOK_SECRET` | none | Signs generic webhooks: `X-Gpsjam-Signature: sha256=HMAC(secret, ts + "." + body)` |
| `GPSJAM_MCP_TOKEN` | none | When set, MCP requests need `Authorization: Bearer <token>` |
| `GPSJAM_BASEMAP_STYLE` | none (Compose: OpenFreeMap positron) | MapLibre style URL; its origin is added to the view CSP. Without it, or when tiles can't load, the map draws a bundled world outline. |
| `GPSJAM_BASEMAP_HOSTS` | none | Extra tile, glyph or sprite hosts for the CSP, comma-separated |
| `GPSJAM_HOTSPOT_MIN_AIRCRAFT` | `10` | Aircraft a hex needs to count toward a new-hotspot event |
| `GPSJAM_STALE_AFTER_HOURS` | `30` | Feed-stale threshold |
| `MCP_USE_EVENTS_INSECURE` | unset | `1` allows http:// and unauthenticated MCP Event webhooks (dev only) |

## MCP surface

`jam_current` and `jam_hotspots` show the live window (the last 15 minutes) by default, with a "Last 15 min / Today" switch in the map that reloads every minute while live. `window_min: 0` gives the whole UTC day so far, and `date` gives a past day. Trends, history and route checks stay daily.

Tools: `jam_status`, `jam_current` (map), `jam_hotspots` (map), `jam_trend` (chart), `jam_history`, `route_exposure` (map), `airport_status` (map), `flight_check` (map), `spoofing_vs_jamming` (map), `source_estimate` (map), `jam_pattern` (map), `area_context`, `jam_forecast` (map), `route_forecast` (map), `watch_add`, `watch_list` (manager view), `watch_remove`, `jam_events_since`, `jam_sync`. App-only tools: `hex_history`, `watch_list_data`, `map_refresh`, `area_compare`. View tools (registered by an open map, callable by the model): `map_draw_area`, `map_get_drawings`.

Events: `jamming.threshold_crossed`, `jamming.cleared`, `forecast.risk_rising` (filter `watch_id`), `jamming.new_hotspot` (filter `region`), `data.feed_stale`.

Resources: `gpsjam://area/{id}/latest`, `gpsjam://events/recent`, `skill://<name>/SKILL.md`.

Skills and prompts: `jamming-daily-brief`, `jamming-incident-triage`, `route-risk-check`, `preflight-briefing`, `jamming-cause-analysis`, `jamming-forecast`.

### Map tools: geofences, measuring, pins and comparison

Every map view (`jam_current`, hotspots, route, airport, flight, forecast and the cause maps) has a toolbar:

- **Polygon, Box, Circle** draw an area (a geofence). Each area gets a card with its size, its hexes by level, the share of bad aircraft and the worst hex, counted from the hexes loaded in the map (a hex counts when its centre is inside). **Watch this area** saves it as a watched area with its exact polygon (`watch_add polygon=...`), so alerts and `jamming.threshold_crossed` use the shape, not its bounding box.
- **Compare**: with two or more areas the panel shows them side by side, and **Compare last 30 days** plots each area's daily share of affected hexes (`area_compare`, app-only).
- **Measure** draws great-circle legs with distance and bearing, the total, and the share of the path over medium/high hexes. **Full route check** runs `route_exposure` on the measured points (30 km corridor, last 7 days). km and NM switch.
- **Pin** checks a point: the level of the hex under it, the nearest medium/high hex with distance and bearing, and the distance from the previous pin.
- **Watches** shows the watched areas on the map (red when in alert).
- **Ask about these** sends the drawings to the chat as a message, and the drawings are also kept in the model context, so "is my area getting worse?" works without pasting coordinates. **Copy GeoJSON** exports areas, path and pins. **Full screen** where the host allows it.
- The model can draw on an open map (`map_draw_area` with a polygon or centre and radius) and read what the user drew (`map_get_drawings`).

`jam_current` and `jam_trend` also take `polygon='lat,lon;lat,lon;...'` (CLI `--polygon`), and the map opened with a polygon starts with it drawn. Keyboard: Enter finishes a polygon or path, Backspace removes the last point, Esc cancels. Polygons that cross the antimeridian are not supported.

### Airport status, flight check and pre-flight briefing

- **`airport_status(airport)`** takes an ICAO (`OMDB`) or IATA (`DXB`) code. Airports come from an embedded [OurAirports](https://ourairports.com/data/) list (public domain) of about 3,300 large and scheduled airports; `route_exposure` now accepts the same codes. It reports hexes within `radius_km` (default 100): a status (`affected` = any high hex, `watch` = medium only, `clear`, `no_data` = no coverage), the worst and nearest medium/high hex with distance and bearing, the terminal-area level (50 km), the live window, the UTC day so far and the last 7 days. The map draws the airport with its radius and terminal-area rings, and has the same "Last 15 min / Today" switch. CLI: `gpsjam-pp-cli airport-status --airport DXB --window-min 15`.
- **`flight_check(callsign)`** takes the ADS-B callsign (ICAO airline code + number: `QTR1`, `UAE5`, `FIN1EA`) or the 24-bit `hex`. The feed's new `/v1/flight` looks the aircraft up live (adsb.fi, adsb.lol or airplanes.live callsign/hex endpoints; `ADSB_CALLSIGN_URL_TEMPLATE` / `ADSB_HEX_URL_TEMPLATE` for other sources, otherwise the last sweep) and adds the hexes it reported from in the live window. The verdict is `in_interference` (its own NACp is degraded, its position is lost, or it is inside a medium/high hex), `approaching` (a medium/high hex on the straight path ahead for `ahead_min`, with km and minutes), `clear` or `not_found`. ADS-B carries no flight plan, so "ahead" means the current track. The map shows the aircraft, its recent positions and the path ahead, and refreshes every minute. CLI: `gpsjam-pp-cli flight-check --callsign QTR1`. The synthetic feed has `SYN101` (approaching), `SYN102` (in interference) and `SYN103` (clear).
- **`preflight-briefing`** (skill and prompt) writes a NOTAM-style, UTC brief for a route: one item per departure, en-route and destination/alternate, with levels, km and bearings, aircraft counts and the last 7 days, then crew considerations. It is marked informational, not an official NOTAM.

### Causes: jamming or spoofing, source location, pattern, context

These read the feed's new `/v1/samples` (one row per aircraft per sweep with position, NACp, NIC, barometric and GNSS altitude, speed and track, kept for the live retention of 6 hours). None of them says who is behind interference: they show the effect on aircraft, not the transmitter or its operator, and the tools, skills and server instructions say so.

- **`spoofing_vs_jamming`** (`interference-type`): per aircraft, looks for spoofing indicators: a position jump no aircraft can fly (implied speed over 1,300 km/h or twice its ground speed, over 30 km), GNSS altitude more than 2,500 ft from barometric, and 3+ airborne aircraft reported within about 2 km in one sweep (the false position is marked on the map). Aircraft that only lose integrity count as jamming. Verdict `jamming`, `spoofing` (3+ aircraft and at least 30% of the affected ones), `mixed`, `none` or `insufficient_data` (under 10 aircraft), with a confidence.
- **`source_estimate`** (`source-estimate`): clusters medium/high hexes (live window, default 60 min) and takes each cluster's centre weighted by bad share and aircraft, blended 50/50 with degraded reports weighted by 1/radio horizon (a low aircraft that loses GNSS is closer to the transmitter) when there are 10+. The error radius comes from the footprint's spread, at least 20 km, and grows 1.8x when traffic is missing in 2+ of 8 directions ("coverage limited", low confidence). Gives the nearest airport for orientation.
- **`jam_pattern`** (`pattern`): per hotspot over the last 6 hours: `steady` (active in 80%+ of sweeps), `intermittent` (20-80% with on/off switches), `moving` (the centre of degraded reports drifts 40+ km with a linear fit R² of 0.4+; reports km/h and heading), `sporadic`; days active in the last 14; usual hours of day from the hourly history.
- **`area_context`** (`area-context`): published items near a point with source and date: areas named in EASA SIB 2022-02R4 (3 July 2026) and FIRs on EASA's list of reported GNSS interference (14 October 2026), as approximate boxes. Add items such as EASA conflict-zone bulletins with `GPSJAM_CONTEXT_FILE` (same JSON format as `cli/internal/cli/jam_context.json`; `"replace": true` drops the bundled list). With `GPSJAM_NOTAM_URL_TEMPLATE` (and `GPSJAM_NOTAM_HEADERS`) it also fetches NOTAMs mentioning GNSS for the nearest airports; it reads the FAA NOTAM API's shape or a plain `{"notams":[...]}`. Items older than 90 days are marked stale.

### Forecast

The feed now also keeps an hourly per-hex table for `RETENTION_DAYS` and serves `/v1/hourly/profile`: per hex and UTC hour of day, the days it was observed, active and high, weighted toward recent days (half-life 7 days). On first start it seeds the table from the live rows it still has (6 hours), so history starts at deploy.

- **`jam_forecast`** (`forecast`): for each coming hour and hex, `p = w*now + (1-w)*p_hour`, where `now` is the live state, `w = exp(-lead_hours/3)`, and `p_hour` is the hour-of-day share shrunk toward the hex's daily share (itself shrunk toward the area average). Hexes on the map are coloured likely (60%+), possible (30-60%) or unlikely.
- **`route_forecast`** (`route-forecast`): the route flown as great-circle legs at `speed_kt` (default 450) after 15 min taxi; each 25 km point gets the forecast for the hour the flight passes it. Segments at 30%+, expected minutes in interference, departure and arrival chances.
- **Reliability**: `low` under 3 days of hourly history (the forecast is then mostly "what is active now"), `medium` under 14, `high` from 14. Every answer quotes it.
- **`forecast.risk_rising`**: on every check, each watch that is not in alert gets a forecast for the next `GPSJAM_FORECAST_HOURS` (6); the event fires when its highest chance reaches `GPSJAM_FORECAST_THRESHOLD` (0.5), and re-arms when it falls 0.15 below. It carries the peak hour, probability and reliability. `watch_add` now takes an `airport` code.

## Detection rules (cli `check`)

- **Live window (default)**: `check --window-min 15` judges watches and new hotspots on the feed's last 15 minutes of sweeps (`/v1/live`) instead of the whole day, and runs every `GPSJAM_LIVE_CHECK_SEC`. Each watch's `min_aircraft` is capped at `GPSJAM_LIVE_MIN_AIRCRAFT`. Event ids carry the minute, so an area can cross and clear more than once a day. A watch with no aircraft in the window keeps its state. New hotspots are looked for in both the live window and the stored day, and one within about 200 km of a hotspot already reported in the last 24 hours is not reported again. Live events carry `live`, `window_min`, `window_from` and `window_to`.
- **threshold_crossed / cleared**: a watch is in alert when at least `min_hexes` hexes with at least `min_aircraft` aircraft are above `threshold_pct`. An event fires only when the state changes. Event ids include the day, so each event fires once.
- **new_hotspot**: medium and high hexes within about 140 km (res 3) are clustered. A cluster is new when it was not active on enough days before the last 3 days of a 14-day lookback. A prior day counts as active only when at least 25% of the cluster's hexes (and at least 2) were active, so isolated noisy cells don't count. A new hotspot needs at least 3 hexes and at least 1 high hex.
- **feed_stale**: fires when the latest day ended more than 30 hours ago.

## Data and licensing

`spec/gpsjam-openapi.yaml` is the contract. There are three ways to supply it:
- **Live public ADS-B** (`feed/adsb.mjs`): keeps each sweep for 6 hours and serves `/v1/live?window_min=N`, the same index over the last N minutes. It sweeps adsb.fi, adsb.lol or airplanes.live at about 1 request per second, and marks an aircraft "bad" in a hex if it reported NACp < 8 there that day (the gpsjam.org method). This is fine for internal use; those feeds are **non-commercial only**.
- **gpsjam-style CSVs** (`GPSJAM_CSV_DIR` with `feed/server.mjs`), only with data you are licensed to use.
- **A paid source** for client delivery. Use a readsb-compatible paid API through `ADSB_URL_TEMPLATE` and `ADSB_HEADERS`, or an adapter or reprint for a jamming API such as WorldMonitor or Spire ([docs/SETUP.md §7c](docs/SETUP.md#7-api-discovery-and-reprinting-with-cli-printing-press)).

## Tests that ran

- `go test ./...` in `cli/` (generated tests plus `jam_commands_test.go` and `jam_analysis_test.go`: jamming/spoofing classification, source estimate centre and coverage, steady/intermittent/moving fingerprints, the forecast model and reliability, NOTAM parsing).
- `tests/mcp_smoke.py`: every tool, including the cause and forecast tools against the synthetic feed's known behaviours (east-med spoofing at a fixed false position, Baltic steady jamming, Black Sea source moving east, Iraq/Iran intermittent, Gulf of Finland active 18-06 UTC only) (including `airport_status` live and daily, unknown codes, and `flight_check` for each synthetic verdict), both resources, `skills/list` and `resources/read` on `skill://`, prompts, `events/list` and `events/poll`.
- `tests/adsb_feed_test.py`: the live-feed adapter, including `/v1/samples`, `/v1/hourly/profile` and upgrading a database from before them, against a mock readsb aggregator. It checks that the jamming zone shows high hexes and nothing else does, that per-hex history works, and that `/v1/flight` finds a flight by callsign (lookup endpoint) and by hex (last sweep) with its integrity and recent track.
- Reprint check: `cli-printing-press generate --force` keeps `jam_*.go` and `extras.go` unchanged, and the result builds and passes the tests.
- `tests/events_e2e.py`: a new synthetic day produces `threshold_crossed` and `new_hotspot`, and a watch with a high threshold over steady jamming produces `forecast.risk_rising`. The test checks the MCP webhook challenge and the v1 HMAC signature, the poll cursor, and the generic webhook signature.
- Views were rendered in headless Chrome with `tests/host/` (a minimal MCP Apps host built on `@modelcontextprotocol/ext-apps` AppBridge), in both light and dark themes.
- `tests/host/map_tools.mjs` drives the map tools in that host: draws a box, a polygon and a circle, compares them over 30 days, measures a path, drops pins, saves a geofence watch, and checks the model context, the follow-up message, both view tools and the route check (build `host.js` from `host.ts` first, for example with `rolldown host.ts --file host.js --format esm`).

Not tested from here, because the build sandbox blocks these hosts: the real adsb.fi, adsb.lol and airplanes.live APIs, OpenFreeMap tiles (the fallback outline was tested), Docker image builds (Docker Hub rate-limited; `docker compose config` validates), a real Claude or ChatGPT client, and Slack itself.
