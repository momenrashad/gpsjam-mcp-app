#!/usr/bin/env bash
# Dev helper. Usage: ./scripts.sh build | feed | feed-live | app | dev | test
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
  *) echo "usage: $0 build|feed|feed-live|app|dev|test"; exit 2 ;;
esac
