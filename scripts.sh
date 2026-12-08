#!/usr/bin/env bash
# Dev helper. Usage: ./scripts.sh build | feed | feed-live | app | dev | test | test-oauth
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-}" in
  build)
    (cd cli && go build -o bin/ ./cmd/...)
    (cd feed && npm ci)
    (cd app && npm ci && npm run build) ;;
  feed)        # synthetic demo feed (or GPSJAM_CSV_DIR=... for gpsjam-style CSVs)
    cd feed && PORT=${PORT:-8787} node server.mjs ;;
  feed-live)   # live feed from public ADS-B (non-commercial); see feed/adsb.mjs for options
    cd feed && PORT=${PORT:-8787} node --no-warnings adsb.mjs ;;
  app)
    cd app && PORT=${PORT:-3000} GPSJAM_BASE_URL=${GPSJAM_BASE_URL:-http://localhost:8787} npm start ;;
  dev)
    cd app && GPSJAM_BASE_URL=${GPSJAM_BASE_URL:-http://localhost:8787} npm run dev ;;
  test)        # needs: ./scripts.sh feed and ./scripts.sh app running, app started with
               # MCP_USE_EVENTS_INSECURE=1 GPSJAM_WEBHOOK_URLS=http://127.0.0.1:9911/generic GPSJAM_WEBHOOK_SECRET=testsecret
    (cd cli && go test ./...)
    python3 tests/adsb_feed_test.py
    python3 tests/mcp_smoke.py
    python3 tests/events_e2e.py ;;
  test-oauth)  # GitHub sign-in end to end against a mock GitHub; needs ./scripts.sh feed running and a built app
    node tests/mock_github.mjs 9902 & gh=$!
    home=$(mktemp -d)
    set -m   # own process group for the app, so the trap stops npm and node together
    (cd app && exec env PORT=3100 GPSJAM_HOME=$home GPSJAM_BASE_URL=${GPSJAM_BASE_URL:-http://localhost:8787} \
      GPSJAM_GITHUB_CLIENT_ID=cid GPSJAM_GITHUB_CLIENT_SECRET=csec GPSJAM_GITHUB_BASE_URL=http://127.0.0.1:9902 \
      GPSJAM_ALLOWED_GITHUB_USERS=octo MCP_URL=http://localhost:3100 MCP_USE_OAUTH_SECRET=$(openssl rand -base64 32) \
      npm start >"$home/app.log" 2>&1) & app=$!
    trap 'kill $gh 2>/dev/null; kill -- -$app 2>/dev/null' EXIT
    for _ in $(seq 60); do curl -s -o /dev/null localhost:3100/mcp -X POST && break; sleep 1; done
    APP=http://localhost:3100 python3 tests/oauth_e2e.py ;;
  *) echo "usage: $0 build|feed|feed-live|app|dev|test|test-oauth"; exit 2 ;;
esac
