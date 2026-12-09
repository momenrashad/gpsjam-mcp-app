"""Live-data check for the cause and forecast tools against a running app on a LIVE ADS-B feed.
Needs a feed that has run at least ~20 minutes (a few sweeps). Usage:
  MCP_URL=http://127.0.0.1:3901/mcp python3 tests/live_check_analysis.py
Read-only except for one temporary watch it adds and removes."""
import datetime, json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from mcp_smoke_lib import rpc, tool

rpc("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "live-check-analysis", "version": "1"}})
st = json.loads(tool("jam_status")["content"][0]["text"])
assert st["feed"]["synthetic"] is False, "this check needs the live ADS-B feed"
assert st["feed"].get("samples", {}).get("available") and st["feed"].get("hourly", {}).get("available"), st["feed"]
print(f"feed {st['feed']['source']}, sweeps {st['feed']['collector']['sweeps']}, latest {st['feed']['latest_date']}")
first = lambda r, n=3: "\n".join(r["content"][0]["text"].splitlines()[:n])
BAN = ("military", "russia", "russian", "israel", "iran", "state actor", "army", "navy")

def no_attribution(text):
    low = text.lower()
    hits = [w for w in BAN if w in low]
    # place names in context items are allowed; the verdict text must not name actors
    return hits

print("\n== spoofing_vs_jamming")
for area in [{"region": "baltic"}, {"region": "east-med"}, {"region": "middle-east"}, {"airport": "OLBA", "radius_km": 250}]:
    r = tool("spoofing_vs_jamming", {**area, "window_min": 60})
    a = r["structuredContent"]["analysis"]
    assert a["verdict"] in {"jamming", "spoofing", "mixed", "none", "insufficient_data"}, a
    assert not no_attribution(a["reason"]), a["reason"]
    print(first(r, 4))

print("\n== source_estimate")
for area in [{"region": "baltic"}, {"region": "east-med"}, {"region": "middle-east"}, {"region": "black-sea"}]:
    r = tool("source_estimate", {**area})
    for s in r["structuredContent"]["analysis"]["sources"]:
        assert s["error_radius_km"] >= 20 and s["confidence"] in ("low", "medium"), s
    print(first(r, 5))

print("\n== jam_pattern")
for area in [{"region": "baltic"}, {"region": "east-med"}, {"region": "middle-east"}]:
    r = tool("jam_pattern", {**area})
    for p in r["structuredContent"]["analysis"]["patterns"]:
        assert p["kind"] in {"steady", "intermittent", "moving", "sporadic", "none", "insufficient_data"}, p
    print(first(r, 5))

print("\n== area_context")
for args in [{"point": "54.7,20.5", "radius_km": 150}, {"airport": "OLBA"}]:
    r = tool("area_context", args)
    t = r["content"][0]["text"]
    assert "do not identify who" in t, t
    print(first(r, 4))

print("\n== jam_forecast")
for args in [{"region": "baltic", "hours": 12}, {"airport": "EYVI", "hours": 6}, {"airport": "DXB", "hours": 6}]:
    r = tool("jam_forecast", args)
    f = r["structuredContent"]["forecast"]
    assert f["reliability"] in ("low", "medium", "high") and len(f["series"]) == args["hours"], f
    print(first(r, 3))

print("\n== route_forecast")
tomorrow = (datetime.datetime.now(datetime.UTC) + datetime.timedelta(days=1)).strftime("%Y-%m-%d")
for route, dep in [("HEL,RIX", f"{tomorrow}T06:00Z"), ("DXB,BEY", f"{tomorrow}T06:00Z"), ("WAW,VNO", f"{tomorrow}T18:00Z")]:
    r = tool("route_forecast", {"airports": route, "depart": dep})
    assert r["structuredContent"]["forecast"]["route"]["endpoints"], r["structuredContent"]
    print(first(r, 4))

print("\n== forecast.risk_rising via a temporary watch")
tool("watch_add", {"name": "live-check-forecast", "airport": "KGD", "radius_km": 150, "threshold": 99})
ev = tool("jam_events_since", {"after_seq": 0, "name": "forecast.risk_rising"})["structuredContent"]["events"]
mine = [e for e in ev if e["data"]["watch_id"] == "live-check-forecast"]
print(f"forecast.risk_rising for the temporary KGD watch: {[(e['data']['max_probability'], e['data']['peak_hour_utc'], e['data']['reliability']) for e in mine] or 'none (forecast below threshold)'}")
tool("watch_remove", {"id": "live-check-forecast"})
print("\nPASS live analysis check")
