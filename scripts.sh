#!/usr/bin/env bash
# Dev helper. Usage: ./scripts.sh build | sample-api | app | test
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-}" in
  build)
    (cd cli && go build -o bin/ ./cmd/...)
    (cd sample-api && npm ci)
    (cd app && npm ci && npm run build) ;;
  sample-api)
    cd sample-api && PORT=${PORT:-8787} node server.mjs ;;
  app)
    cd app && PORT=${PORT:-3000} GPSJAM_BASE_URL=${GPSJAM_BASE_URL:-http://localhost:8787} npm start ;;
  dev)
    cd app && GPSJAM_BASE_URL=${GPSJAM_BASE_URL:-http://localhost:8787} npm run dev ;;
  test)
    (cd cli && go test ./...)
    python3 tests/mcp_smoke.py
    python3 tests/events_e2e.py ;;
  *) echo "usage: $0 build|sample-api|app|dev|test"; exit 2 ;;
esac
