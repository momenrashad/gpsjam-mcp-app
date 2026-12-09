# Setup guide

This guide runs the GPS jamming MCP app on your own machine, points it at live data, and connects it to Claude.

## 1. What runs where

```
public ADS-B API (adsb.fi / adsb.lol / airplanes.live)
        │  raw aircraft positions with NACp
        ▼
feed/adsb.mjs        builds the daily H3 jamming index, serves /v1/*   (port 8787)
        │
cli/gpsjam-pp-cli    printed by cli-printing-press; sync + analytics in SQLite
        │
app/  (mcp-use)      MCP tools, map views, events, skills               (port 3000/mcp)
        │
Claude Code / Claude Desktop / claude.ai / ChatGPT
```

`feed/server.mjs` is the synthetic demo feed. You can use it in place of `adsb.mjs` whenever you want predictable data.

## 2. Quick start with Docker

Prerequisite: Docker with Compose v2.

```bash
git clone https://github.com/momenrashad/gpsjam-mcp-app && cd gpsjam-mcp-app
cp .env.example .env          # optional: tokens, Slack webhook, areas

docker compose up --build                     # synthetic demo data
FEED_MODE=adsb docker compose up --build      # live data from adsb.fi (non-commercial)
```

The MCP endpoint is at `http://localhost:3000/mcp`. Data is kept in the `feed-data` and `app-data` volumes.

The port is bound to `127.0.0.1` by default. Docker publishes ports past host firewalls such as ufw, so exposing it is opt-in: put a reverse proxy with TLS in front, or set `BIND_ADDR=0.0.0.0` together with `GPSJAM_MCP_TOKEN`.

With live data, the first useful picture takes a few sweeps (5 minutes each by default), and the history fills in day by day. New-hotspot alerts start once 7 days of history exist. Until then, only watched-area alerts fire.

## 3. Without Docker

Prerequisites: Go 1.26+, Node 22.22+, Python 3 (only needed for the tests).

```bash
./scripts.sh build
./scripts.sh feed          # terminal 1: synthetic feed  (or: ./scripts.sh feed-live)
./scripts.sh app           # terminal 2: MCP server on http://localhost:3000/mcp
```

Settings for the live feed (`feed/adsb.mjs`), all optional:

| Variable | Default | Meaning |
|---|---|---|
| `ADSB_SOURCE` | `adsbfi` | `adsbfi`, `adsblol` or `airplaneslive` |
| `ADSB_URL_TEMPLATE` | none | Any readsb-style API, e.g. a paid one: `https://host/v2/point/{lat}/{lon}/{dist}` |
| `ADSB_HEADERS` | none | Extra headers as JSON, e.g. `{"api-auth":"KEY"}` |
| `ADSB_AREAS` | `baltic,nordic,black-sea,east-med,middle-east` | Region ids, or bboxes `minLon,minLat,maxLon,maxLat;...` |
| `ADSB_RADIUS_NM` | `250` | Query radius (adsb.fi caps it at 250 NM) |
| `ADSB_RATE_MS` | `1100` | Gap between requests (the public APIs allow about 1 request per second) |
| `ADSB_SWEEP_EVERY_S` | `300` | How often to sweep all areas |
| `H3_RES` | `4` | Hex size (res 4 is about 1,770 km², like gpsjam.org) |
| `NACP_BAD_BELOW` | `8` | An aircraft is "bad" in a hex if any report there had NACp below this |
| `COUNT_LOST_POSITION` | `1` | Count aircraft that lost position (typical under jamming) at their last position |
| `INCLUDE_TODAY` | `1` | Serve today's partial day, for near-real-time alerts |
| `RETENTION_DAYS` | `60` | Days kept in `data/adsb.sqlite` |
| `LIVE_RETENTION_MIN` | `360` | Minutes of individual sweeps kept for the live window (`/v1/live`), and the longest window a client can ask for |

The live window needs at least one sweep inside it. With the default 5-minute sweeps, a 15-minute window covers about 3 sweeps. A shorter `ADSB_SWEEP_EVERY_S` gives a fresher picture, but keep the request rate within the source's limits.

App settings are listed in the [README](../README.md#configuration-app).

## 4. Connect Claude

**Claude Code**
```bash
claude mcp add --transport http gpsjam http://localhost:3000/mcp
# with GPSJAM_MCP_TOKEN set:
claude mcp add --transport http gpsjam http://localhost:3000/mcp --header "Authorization: Bearer $GPSJAM_MCP_TOKEN"
```
To use the skills as Claude Code skills as well: `cp -r app/skills/* ~/.claude/skills/`.

**claude.ai and Claude Desktop (custom connector, shows the map views)**
These need a public HTTPS URL. For testing:
```bash
cd app && npm start -- --tunnel     # prints a public https://… URL
```
In Claude, go to Settings → Connectors → Add custom connector and paste `<tunnel-url>/mcp`. Custom connectors can't send a static bearer token, so leave `GPSJAM_MCP_TOKEN` unset while you test and stop the tunnel when you're done. For a long-running setup, use the public HTTPS setup with GitHub sign-in in [section 5](#5-public-https-with-github-sign-in).

Things to ask Claude once it's connected:
- "Show me where GPS jamming is now in the Baltic." (map)
- "What changed this week over the eastern Mediterranean?" (trend chart)
- "Check route EFHK, EVRA, EPWA for jamming." (route map)
- "Watch 150 km around Helsinki and alert me above 10%." (watch)
- "Give me today's jamming brief." (skill)

## 5. Public HTTPS with GitHub sign-in

This puts the app on your own domain with a real certificate and a login, so claude.ai, Claude Desktop and the Claude mobile apps can use it as a custom connector. Caddy terminates HTTPS and renews the Let's Encrypt certificate itself. The app becomes its own OAuth server in front of GitHub: Claude opens a GitHub sign-in page the first time, and only the GitHub accounts you list get in.

**1. DNS and firewall.** Point an A (and AAAA, if you use IPv6) record such as `jam.example.com` at the server. Open ports 80 and 443. Port 3000 stays bound to 127.0.0.1.

**2. GitHub OAuth app.** On GitHub, go to Settings → Developer settings → OAuth Apps → New OAuth App.
- Homepage URL: `https://jam.example.com`
- Authorization callback URL: `https://jam.example.com/mcp/oauth/callback`

Copy the client ID, then generate a client secret.

**3. `.env`:**
```bash
GPSJAM_DOMAIN=jam.example.com
ACME_EMAIL=you@example.com                 # optional, for Let's Encrypt expiry notices
GPSJAM_GITHUB_CLIENT_ID=Ov23li...
GPSJAM_GITHUB_CLIENT_SECRET=...
GPSJAM_ALLOWED_GITHUB_USERS=your-github-login,colleague   # logins or numeric ids
MCP_USE_OAUTH_SECRET=$(openssl rand -base64 32)          # paste the value; keep it stable
FEED_MODE=adsb
```
`MCP_URL` defaults to `https://$GPSJAM_DOMAIN`.

**4. Start:**
```bash
docker compose --profile https up -d --build
curl -I https://jam.example.com/mcp        # 401 with a WWW-Authenticate header means sign-in is on
```

**5. Connect.** In Claude, go to Settings → Connectors → Add custom connector and enter `https://jam.example.com/mcp`. Claude opens a consent page on your domain, then GitHub. After that the tools and map views work. In Claude Code, `claude mcp add --transport http gpsjam https://jam.example.com/mcp` and then `/mcp` sign you in the same way.

Notes:
- Sign-ins, clients and tokens are stored encrypted in `/data/oauth.db` in the `app-data` volume, so restarts don't sign people out. Changing `MCP_USE_OAUTH_SECRET` signs everyone out.
- To remove someone, take them off `GPSJAM_ALLOWED_GITHUB_USERS` and restart. They can't sign in again, and their access token expires within an hour.
- With sign-in on, `GPSJAM_MCP_TOKEN` is ignored. The app refuses to start on a public `MCP_URL` with no sign-in at all, unless you set `GPSJAM_ALLOW_PUBLIC_NO_AUTH=1`.
- Behind another proxy (nginx, Cloudflare Tunnel, Traefik) instead of Caddy: skip the profile, proxy `https://your-domain` to `127.0.0.1:3000` with response buffering off (so server-sent events stream), and set `MCP_URL=https://your-domain`.

## 6. Alerts

The scheduler syncs the daily history every `GPSJAM_SYNC_INTERVAL_MIN` minutes. Between syncs it re-checks watched areas and new hotspots against the live window (the last `GPSJAM_LIVE_WINDOW_MIN` minutes, 15 by default) every `GPSJAM_LIVE_CHECK_SEC` seconds, so an alert fires, and clears, within a few minutes of the interference starting or stopping. A watch whose area has no aircraft in the window keeps its state, so a quiet night or a collector outage does not clear it. Set `GPSJAM_ALERTS_FROM=daily` to go back to judging the whole UTC day. New events go to:
- **Slack**: set `GPSJAM_SLACK_WEBHOOK_URL` to an incoming-webhook URL.
- **Any HTTP endpoint**: set `GPSJAM_WEBHOOK_URLS`. Add `GPSJAM_WEBHOOK_SECRET` to sign the requests (`X-Gpsjam-Signature: sha256=HMAC(secret, timestamp + "." + body)`).
- **MCP Events subscribers**: clients that support the Events extension subscribe with `events/subscribe` (webhook) or `events/poll`.
- **Polling**: agents can call `jam_events_since`.

**Forecast alerts.** Each check also forecasts every watched area for the next `GPSJAM_FORECAST_HOURS` hours (default 6; 0 turns it off) and fires `forecast.risk_rising` when the chance of medium or high interference reaches `GPSJAM_FORECAST_THRESHOLD` (default 0.5) while the area is not already in alert. The hourly history the forecast learns from starts when this version of the feed is deployed, so for the first days the reliability is `low` and the forecast mostly follows what is active now.

**Area context.** `area_context` lists published GNSS advisories near a hotspot. To add your own items (for example EASA conflict-zone bulletins), mount a JSON file in the app container and set `GPSJAM_CONTEXT_FILE` to its path; the format is `cli/internal/cli/jam_context.json`. To include live GNSS NOTAMs, set `GPSJAM_NOTAM_URL_TEMPLATE` (with `{icao}`) and `GPSJAM_NOTAM_HEADERS`, e.g. the FAA NOTAM API with your `client_id` and `client_secret`. Context is never attribution.

## 7. API discovery and reprinting with cli-printing-press

The data layer is printed, not hand-written, so you can re-run discovery against the real APIs and reprint.

**a. Explore the raw ADS-B API.** You need Claude Code with the Printing Press skills installed (`curl -fsSL https://raw.githubusercontent.com/mvanhorn/cli-printing-press/main/scripts/install.sh | bash`):
```text
/printing-press https://opendata.adsb.fi
```
This discovers the real endpoints and prints `adsbfi-pp-cli` and `adsbfi-pp-mcp`, with sync and SQLite. Use it to check what the live API returns, for example the fields `nac_p`, `nic` and `lastPosition` that `feed/adsb.mjs` reads. If discovery shows different field names or limits, change `classify()` and the defaults at the top of `feed/adsb.mjs`.

**b. Reprint the jamming CLI** after you change `spec/gpsjam-openapi.yaml` (or update Printing Press):
```bash
cli-printing-press generate --spec spec/gpsjam-openapi.yaml --name gpsjam --output cli --force --validate=false
cd cli && go build -o bin/ ./cmd/... && go test ./...
```
`--force` merges the new output and keeps hand-written files. These files are kept: `internal/cli/jam_commands.go`, `internal/cli/jam_store.go`, `internal/cli/jam_commands_test.go` and `internal/store/extras.go`. The MCP server only calls CLI commands, so it keeps working as long as the command names stay the same: `history-sync`, `jam-current`, `hotspots`, `trend`, `route-exposure`, `watch`, `check`, `events-since`, `status`, `regions`, `interference history get-hex`. Run `python3 tests/mcp_smoke.py` to confirm. (`--validate=false` skips govulncheck, which needs network access to vuln.go.dev. Drop it if your machine has that access.)

**c. Switch to a paid jamming API** (WorldMonitor, Spire). There are two ways:
- Write a small adapter that serves the five `/v1/*` endpoints from the vendor's data. Nothing else changes.
- Or print from the vendor's own OpenAPI spec (`/printing-press <vendor spec URL>`), then change `jamFetchDay()` in `jam_commands.go` to read from the vendor's endpoint. The analytics, events and views stay the same.

## 8. Data terms

adsb.fi and adsb.lol open data are free for **non-commercial use only**. That fits your own internal use. Before delivering to a client, move to a licensed source (`ADSB_URL_TEMPLATE` plus `ADSB_HEADERS`, or a paid jamming API), get its terms in writing, and keep the "interference indicator, not proof of jamming" wording that the app shows.

## 9. Troubleshooting

- **The map has no tiles:** OpenFreeMap can't be reached, or your client's CSP blocked it. The view falls back to a bundled world outline and shows "simplified basemap" under the title.
- **`no history in the local store yet`:** the first sync hasn't finished. Call `jam_sync` or wait one cycle.
- **The live feed shows errors in `/v1/status` → `collector.last_error`:** you're probably rate-limited. Raise `ADSB_RATE_MS`, or narrow `ADSB_AREAS`.
- **The view shows no "Synthetic data" badge:** that's expected with the live feed. The badge only appears for the demo feed.
