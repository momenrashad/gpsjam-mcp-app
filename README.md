# GPS Jamming MCP App

An MCP server for monitoring and analysing GPS/GNSS interference. Users get an interactive H3 hex map inside the chat, plus area trends, flight-route checks, watched areas with alerts (MCP Events and webhooks), and three skills served over MCP.

> **Development data only.** The bundled `sample-api/` serves **synthetic** data in the shape of a daily H3 interference feed. Every tool result and view is labelled "synthetic" while it is in use. You need a licensed feed before any client delivery (see [Data](#data-and-licensing)).

## Architecture

```
            MCP clients (Claude, ChatGPT, VS Code, Goose, Claude Code)
                         │  Streamable HTTP /mcp
┌────────────────────────▼─────────────────────────────────────────┐
│ app/  mcp-use server (TypeScript)                                │
│  • 13 tools (incl. 2 app-only helpers)   • MCP Apps views:       │
│  • resources gpsjam://area/{id}/latest     jam-map, hotspot-map, │
│    and gpsjam://events/recent              route-map, area-trend,│
│  • 4 MCP Events (SEP-3415, webhook+poll)   watch-manager         │
│  • 3 skills (SEP-2640) + prompt fallbacks  (deck.gl H3 on        │
│  • scheduler → Slack / signed webhooks      MapLibre)            │
└────────────────────────┬─────────────────────────────────────────┘
                         │ execFile  gpsjam-pp-cli <cmd>  (JSON)
┌────────────────────────▼─────────────────────────────────────────┐
│ cli/  gpsjam-pp-cli + gpsjam-pp-mcp (Go, printed by               │
│       cli-printing-press 4.36.2 from spec/gpsjam-openapi.yaml)    │
│  generated: status, regions, dates, interference, sync, sql, ... │
│  hand-written (internal/cli/jam_*.go, survives reprints):        │
│   history-sync, jam-current, hotspots, trend, route-exposure,    │
│   watch add|list|remove, check (event detection), events-since   │
│  SQLite: jam_hex_day, jam_day, jam_watch, jam_watch_state,       │
│          jam_event                                               │
└────────────────────────┬─────────────────────────────────────────┘
                         │ HTTP (GPSJAM_BASE_URL)
                 sample-api/ (synthetic)  or  a licensed feed adapter
```

The analytics live in the Go CLI, so they are also available on the command line and through the printed Go MCP server (`gpsjam-pp-mcp`, 38 tools over stdio or HTTP) for anyone who only needs tools without views.

## How the brief's phases map to the code

| Phase | Status | Where |
|---|---|---|
| 0 Decide data | **Open**: synthetic sample feed for now | `sample-api/`, `spec/gpsjam-openapi.yaml` |
| 1 Print the base | Done | `cli/` printed with `cli-printing-press generate --spec spec/gpsjam-openapi.yaml` |
| 2 Analytics + MCP Apps map | Done | `cli/internal/cli/jam_commands.go`, `app/index.ts`, `app/views/` |
| 3 Events and alerts | Done: MCP Events (webhook + poll), Slack, signed webhooks, `jam_events_since` | `check` in the CLI, `app/src/events.ts`, `app/src/webhooks.ts` |
| 4 Skills | Done: served over MCP (`skills/list`, `skill://…`), and as MCP prompts | `app/skills/` |
| 5 Harden and deliver | Partial: bearer-token auth, Dockerfile. Still to do: OAuth, TLS and hosting choice, monitoring | `app/index.ts`, `Dockerfile` |

Change from the brief: mcp-use 2.13 now implements the MCP Events extension (webhook and poll; push streams are not supported yet) and Skills over MCP. So that protocol layer was not hand-written.

## Run it locally

Needs Go 1.26+ and Node 22.22+.

```bash
./scripts.sh build                 # builds cli/bin, installs sample-api and app deps, builds app
./scripts.sh sample-api            # terminal 1: synthetic feed on :8787
./scripts.sh app                   # terminal 2: MCP server on http://localhost:3000/mcp
./scripts.sh test                  # Go tests + MCP smoke test + events end-to-end test
```

On start, the app syncs history (`history-sync`), runs `check`, and then repeats every `GPSJAM_SYNC_INTERVAL_MIN` minutes.

To trigger a demo alert, run `curl -X POST localhost:8787/v1/_dev/advance`. This adds a synthetic day with a new hotspot near Crete. Then call `jam_sync` or wait for the next cycle.

Connect a client:
- **Claude Code**: `claude mcp add --transport http gpsjam http://localhost:3000/mcp`
- **Claude (web, desktop)**: deploy it, or use `npm run dev -- --tunnel` in `app/`, then add the URL as a custom connector.
- **Inspector**: `cd app && npm run dev` and open http://localhost:3000/inspector

Claude Code skills without MCP: `cp -r app/skills/* ~/.claude/skills/`.

## Configuration (app)

| Variable | Default | Meaning |
|---|---|---|
| `GPSJAM_BASE_URL` | `http://localhost:8787` | Feed URL (sample API or licensed adapter) |
| `GPSJAM_API_KEY` | none | Bearer key sent to the feed |
| `GPSJAM_CLI` | `../cli/bin/gpsjam-pp-cli` | Path to the printed CLI |
| `GPSJAM_HOME` | `app/.gpsjam-data` | CLI config, cache and SQLite store |
| `GPSJAM_SYNC_INTERVAL_MIN` | `60` | Scheduler period (0 = only at start and via `jam_sync`) |
| `GPSJAM_HISTORY_DAYS` | `60` | Days of history kept in sync |
| `GPSJAM_SCHEDULER` | on | `off` disables the scheduler |
| `GPSJAM_SLACK_WEBHOOK_URL` | none | Slack incoming webhook for alerts |
| `GPSJAM_WEBHOOK_URLS` | none | Comma-separated URLs that receive raw event JSON |
| `GPSJAM_WEBHOOK_SECRET` | none | Signs generic webhooks: `X-Gpsjam-Signature: sha256=HMAC(secret, ts + "." + body)` |
| `GPSJAM_MCP_TOKEN` | none | When set, MCP requests need `Authorization: Bearer <token>` |
| `GPSJAM_BASEMAP_STYLE` | none | MapLibre style URL; its origin is added to the view CSP. Without it the map uses a bundled world outline and fetches no tiles. |
| `MCP_USE_EVENTS_INSECURE` | unset | `1` allows http:// and unauthenticated MCP Event webhooks (dev only) |

## MCP surface

Tools: `jam_status`, `jam_current` (map), `jam_hotspots` (map), `jam_trend` (chart), `jam_history`, `route_exposure` (map), `watch_add`, `watch_list` (manager view), `watch_remove`, `jam_events_since`, `jam_sync`. App-only tools: `hex_history`, `watch_list_data`.

Events: `jamming.threshold_crossed`, `jamming.cleared` (filter `watch_id`), `jamming.new_hotspot` (filter `region`), `data.feed_stale`.

Resources: `gpsjam://area/{id}/latest`, `gpsjam://events/recent`, `skill://<name>/SKILL.md`.

Skills and prompts: `jamming-daily-brief`, `jamming-incident-triage`, `route-risk-check`.

## Detection rules (cli `check`)

- **threshold_crossed / cleared**: a watch is in alert when at least `min_hexes` hexes with at least `min_aircraft` aircraft are above `threshold_pct`. An event fires only when the state changes. Event ids include the day, so each event fires once.
- **new_hotspot**: medium and high hexes within about 140 km (res 3) are clustered. A cluster is new when it was not active on enough days before the last 3 days of a 14-day lookback. A prior day counts as active only when at least 25% of the cluster's hexes (and at least 2) were active, so isolated noisy cells don't count. A new hotspot needs at least 3 hexes and at least 1 high hex.
- **feed_stale**: fires when the latest day ended more than 30 hours ago.

## Data and licensing

`spec/gpsjam-openapi.yaml` is the contract. Any real source needs an adapter that serves `/v1/status`, `/v1/regions`, `/v1/dates`, `/v1/interference` and `/v1/interference/{h3}/history`. Two options:

- **Use your own gpsjam-style daily CSVs** (`YYYY-MM-DD-h3_<res>.csv` with `hex,count_good_aircraft,count_bad_aircraft`). Set `GPSJAM_CSV_DIR=/path` and the sample API serves them as-is. Only do this with data you are licensed to use.
- **Use a paid feed** (WorldMonitor, Spire, or a commercial ADS-B tier). Write a small adapter to the contract, or reprint the CLI from the vendor's OpenAPI spec and keep `jam_*.go`.

Free ADS-B feeds (adsb.fi, adsb.lol) are non-commercial. gpsjam.org has no published API or terms.

## Tests that ran

- `go test ./...` in `cli/` (generated tests plus `jam_commands_test.go`).
- `tests/mcp_smoke.py`: every tool, both resources, `skills/list` and `resources/read` on `skill://`, prompts, `events/list` and `events/poll`.
- `tests/events_e2e.py`: a new synthetic day produces `threshold_crossed` and `new_hotspot`. The test checks the MCP webhook challenge and the v1 HMAC signature, the poll cursor, and the generic webhook signature.
- Views were rendered in headless Chrome with `tests/host/` (a minimal MCP Apps host built on `@modelcontextprotocol/ext-apps` AppBridge), in both light and dark themes.

Not tested from here: a real Claude or ChatGPT client (the sandbox has no public tunnel), the external basemap tiles, Slack itself (the Slack payload follows Slack's incoming-webhook format), and the Docker image.
