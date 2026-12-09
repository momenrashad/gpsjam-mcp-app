import json, sys
sys.path.insert(0, __import__("os").path.dirname(__file__))
from mcp_smoke_lib import rpc, tool

ok = lambda m: print("PASS", m)

rpc("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "smoke", "version": "1"}})
tools = {t["name"]: t for t in rpc("tools/list")["tools"]}
expected = {"spoofing_vs_jamming", "source_estimate", "jam_pattern", "area_context", "jam_forecast", "route_forecast", "airport_status", "flight_check", "jam_status", "jam_current", "jam_hotspots", "jam_trend", "jam_history", "route_exposure", "watch_add", "watch_list", "watch_remove", "jam_events_since", "jam_sync", "hex_history"}
assert expected <= set(tools), expected - set(tools)
assert tools["hex_history"]["_meta"]["ui"]["visibility"] == ["app"], tools["hex_history"]["_meta"]
assert tools["jam_current"]["_meta"]["ui"]["resourceUri"].startswith("ui://"), tools["jam_current"]["_meta"]
ok(f"tools/list: {len(tools)} tools, views bound, hex_history app-only")

assert tools["map_refresh"]["_meta"]["ui"]["visibility"] == ["app"], tools["map_refresh"]["_meta"]
r = tool("jam_current", {"region": "baltic"})
sc = r["structuredContent"]; assert sc["hexes"] and sc["counts"]["high"] > 0
assert sc["live"] is True and sc["window_min"] == 15 and sc["request"]["window_min"] == 15, {k: sc.get(k) for k in ("live", "window_min", "request")}
ok(f"jam_current baltic (live, last {sc['window_min']} min): {sc['counts']}; " + r["content"][0]["text"].splitlines()[0])
r = tool("jam_current", {"region": "baltic", "window_min": 0})
sc_day = r["structuredContent"]; assert sc_day["live"] is False and sc_day["counts"]["high"] > 0
ok(f"jam_current baltic (whole day): {sc_day['counts']} on {sc_day['date']}")
r = tool("map_refresh", {"mode": "hotspots", "window_min": 15, "top": 5})
assert r["structuredContent"]["live"] is True and r["structuredContent"]["mode"] == "hotspots"
ok(f"map_refresh (app-only) live hotspots: {len(r['structuredContent']['hotspots'])}")
r = tool("jam_hotspots", {"top": 5, "window_min": 0})
hs = r["structuredContent"]["hotspots"]; assert any(h["status"] == "new" for h in hs)
ok("jam_hotspots: " + "; ".join(f"{h['region']} {h['status']}" for h in hs))
r = tool("jam_hotspots", {"bbox": "-40,30,-30,40"})
assert not r.get("isError"), r; assert r["structuredContent"]["hotspots"] == [], r["structuredContent"]
ok("jam_hotspots on an empty area: " + r["content"][0]["text"].splitlines()[0])
r = tool("jam_trend", {"region": "baltic"})
ok("jam_trend: " + r["content"][0]["text"].splitlines()[0][:160])
r = tool("route_exposure", {"airports": "EFHK,EVRA,EPWA"})
ok("route_exposure: " + r["content"][0]["text"].splitlines()[0])
r = tool("route_exposure", {"airports": "HEL,RIX"})
assert r["structuredContent"]["route"]["names"] == ["HEL", "RIX"]
ok("route_exposure with IATA codes: " + r["content"][0]["text"].splitlines()[0])

# airport_status
assert tools["airport_status"]["_meta"]["ui"]["resourceUri"].startswith("ui://"), tools["airport_status"]["_meta"]
r = tool("airport_status", {"airport": "KGD"})
sc = r["structuredContent"]; a = sc["airport"]
assert sc["mode"] == "airport" and a["info"]["icao"] == "UMKK" and a["status"] == "affected" and a["basis"] == "live" and sc["live"] is True, a
assert a["approach_level"] == "high" and a["day"]["summary"]["status"] == "affected" and len(a["daily"]) == 7 and sc["hexes"], a
ok("airport_status KGD (Kaliningrad, live): " + r["content"][0]["text"].splitlines()[0])
r = tool("airport_status", {"airport": "OMDB", "window_min": 0})
a = r["structuredContent"]["airport"]; assert a["info"]["iata"] == "DXB" and a["basis"] == "day" and a["status"] == "clear", a
ok("airport_status OMDB (whole day): " + r["content"][0]["text"].splitlines()[0])
r = rpc("tools/call", {"name": "airport_status", "arguments": {"airport": "ZZZZ"}})
assert r.get("isError") and "unknown airport" in r["content"][0]["text"], r
ok("airport_status unknown code: " + r["content"][0]["text"][:80])
r = tool("map_refresh", {"mode": "airport", "airport": "KGD", "window_min": 0})
assert r["structuredContent"]["mode"] == "airport" and r["structuredContent"]["live"] is False
ok("map_refresh airport -> today")

# flight_check (synthetic flights SYN101..103)
want = {"SYN101": "approaching", "SYN102": "in_interference", "SYN103": "clear", "NOSUCH1": "not_found"}
for cs, v in want.items():
    r = tool("flight_check", {"callsign": cs})
    f = r["structuredContent"]["flight"]
    assert r["structuredContent"]["mode"] == "flight" and f["verdict"] == v, (cs, f["verdict"], f["reason"])
    if v == "approaching":
        assert f["first_interference_ahead"]["minutes_ahead"] <= 30 and len(f["path_ahead"]) > 5, f
    ok(f"flight_check {cs}: " + r["content"][0]["text"].splitlines()[0])
r = rpc("tools/call", {"name": "flight_check", "arguments": {}})
assert r.get("isError"), r
r = tool("map_refresh", {"mode": "flight", "callsign": "SYN101"})
assert r["structuredContent"]["flight"]["verdict"] == "approaching"
ok("map_refresh flight")

# Cause analysis (synthetic: east-med spoofing, baltic steady jamming, crimea moving, iraq-iran intermittent)
r = tool("spoofing_vs_jamming", {"bbox": "32,31,38,36.5"})
a = r["structuredContent"]["analysis"]
assert r["structuredContent"]["mode"] == "analysis" and a["verdict"] == "spoofing" and a["false_positions"], a
fp0 = a["false_positions"][0]; assert abs(fp0["lat"] - 33.82) < 0.1 and abs(fp0["lon"] - 35.49) < 0.1, fp0
assert "who is behind" not in r["content"][0]["text"].lower() and "does not identify" in r["content"][0]["text"]
ok("spoofing_vs_jamming Levant: " + r["content"][0]["text"].splitlines()[0])
r = tool("spoofing_vs_jamming", {"region": "baltic"})
assert r["structuredContent"]["analysis"]["verdict"] == "jamming", r["structuredContent"]["analysis"]
ok("spoofing_vs_jamming baltic: " + r["content"][0]["text"].splitlines()[0])
r = tool("source_estimate", {"region": "baltic"})
srcs = r["structuredContent"]["analysis"]["sources"]
kal = min(srcs, key=lambda s: abs(s["lat"] - 54.7) + abs(s["lon"] - 20.5))
import math
km = 6371 * 2 * math.asin(math.sqrt(math.sin(math.radians(kal["lat"] - 54.7) / 2) ** 2 + math.cos(math.radians(54.7)) * math.cos(math.radians(kal["lat"])) * math.sin(math.radians(kal["lon"] - 20.5) / 2) ** 2))
assert km <= kal["error_radius_km"], (kal, km)
ok(f"source_estimate baltic: synthetic source within {km:.0f} km (error circle {kal['error_radius_km']} km): " + r["content"][0]["text"].splitlines()[1])
r = tool("jam_pattern", {"region": "black-sea"})
pats = r["structuredContent"]["analysis"]["patterns"]; assert pats[0]["kind"] == "moving" and pats[0]["drift_heading"] in ("E", "NE", "SE"), pats[0]
ok("jam_pattern black-sea: " + r["content"][0]["text"].splitlines()[1])
r = tool("jam_pattern", {"region": "middle-east"})
assert r["structuredContent"]["analysis"]["patterns"][0]["kind"] == "intermittent"
ok("jam_pattern middle-east: " + r["content"][0]["text"].splitlines()[1][:150])
r = tool("area_context", {"point": "54.7,20.5", "radius_km": 100})
t = r["content"][0]["text"]; assert "EASA" in t and "do not identify who" in t, t
ok("area_context Kaliningrad: " + t.splitlines()[1][:120])

# Forecast (synthetic: gulf-of-finland is active 18-06 UTC only)
import datetime
tomorrow = (datetime.datetime.now(datetime.UTC) + datetime.timedelta(days=1)).strftime("%Y-%m-%d")
night = tool("jam_forecast", {"bbox": "24,58.5,31,61.5", "start": f"{tomorrow}T21:00Z", "hours": 2})["structuredContent"]
day = tool("jam_forecast", {"bbox": "24,58.5,31,61.5", "start": f"{tomorrow}T12:00Z", "hours": 2})["structuredContent"]
assert night["mode"] == "forecast" and night["forecast"]["reliability"] in ("low", "medium", "high")
assert night["forecast"]["peak"]["max_p_active"] > 0.6 > day["forecast"]["peak"]["max_p_active"], (night["forecast"]["peak"], day["forecast"]["peak"])
ok(f"jam_forecast gulf of finland: 21h {night['forecast']['peak']['max_p_active']} vs 12h {day['forecast']['peak']['max_p_active']}, reliability {night['forecast']['reliability']}")
r = tool("jam_forecast", {"airport": "KGD", "hours": 3})
assert "Reliability" in r["content"][0]["text"]
ok("jam_forecast KGD: " + r["content"][0]["text"].splitlines()[0])
r = tool("route_forecast", {"airports": "HEL,RIX", "depart": f"{tomorrow}T21:00Z"})
rf = r["structuredContent"]; assert rf["mode"] == "route" and rf["forecast"]["route"]["endpoints"][0]["name"] == "HEL" and rf["route"]["samples"], rf["forecast"]
ok("route_forecast HEL-RIX: " + r["content"][0]["text"].splitlines()[0])
r = rpc("tools/call", {"name": "route_forecast", "arguments": {"airports": "HEL,RIX", "depart": "2020-01-01T00:00Z"}})
assert r.get("isError") and "past" in r["content"][0]["text"], r
ok("route_forecast rejects a past departure")
r = tool("watch_add", {"name": "Vilnius airport", "airport": "VNO", "threshold": 10})
assert "Vilnius airport" in r["content"][0]["text"]; tool("watch_remove", {"id": "vilnius-airport"})
ok("watch_add with an airport code")

# Drawn geofences (map tools): polygon areas for the map, trend, watches and comparison.
fence = "54,19;56,19;54,23"  # triangle over the Kaliningrad cluster, lat,lon
r = tool("jam_current", {"polygon": fence, "window_min": 0, "min_level": "low"})
pc = r["structuredContent"]; tri = sum(pc["counts"].values())
r = tool("jam_current", {"bbox": "19,54,23,56", "window_min": 0, "min_level": "low"})
box = sum(r["structuredContent"]["counts"].values())
assert 0 < tri < box and pc["request"]["polygon"] == fence and pc["area"].startswith("drawn area"), (tri, box, pc["request"])
ok(f"jam_current polygon: {tri} hexes inside the triangle vs {box} in its bbox")
r = tool("jam_trend", {"polygon": fence, "days": 7})
assert r["structuredContent"]["area"].startswith("drawn area") and r["structuredContent"]["series"], r["structuredContent"]
ok("jam_trend polygon: " + r["content"][0]["text"].splitlines()[0][:120])
r = tool("watch_add", {"name": "Kaliningrad fence", "polygon": fence, "threshold": 10, "min_hexes": 1})
assert "geofence of 3 points" in r["content"][0]["text"], r
w = [x for x in tool("watch_list_data")["structuredContent"]["watches"] if x["id"] == "kaliningrad-fence"][0]
assert w["polygon"] == [[19, 54], [19, 56], [23, 54]] and w["bbox"] == [19, 54, 23, 56], w
r = tool("area_compare", {"areas": [{"label": "Fence", "watch": "kaliningrad-fence"}, {"label": "Box", "bbox": "19,54,23,56"}], "days": 14})
a = r["structuredContent"]["areas"]
assert len(a) == 2 and a[0]["series"] and a[0]["latest"]["hexes"] < a[1]["latest"]["hexes"], a
assert tools["area_compare"]["_meta"]["ui"]["visibility"] == ["app"]
tool("watch_remove", {"id": "kaliningrad-fence"})
ok("watch_add polygon geofence, watch_list_data polygon, area_compare (app-only): " + r["content"][0]["text"].replace("\n", " | "))
r = rpc("tools/call", {"name": "watch_add", "arguments": {"name": "bad", "polygon": "54,19;56,19"}})
assert r.get("isError") and "3 points" in r["content"][0]["text"], r
ok("watch_add rejects a 2-point polygon")

r = tool("jam_history", {"region": "east-med", "from": "2026-12-01"})
ok("jam_history: " + r["content"][0]["text"][:120])
r = tool("watch_add", {"name": "Cyprus FIR", "bbox": "31,33,36,36.5", "threshold": 10})
ok("watch_add: " + r["content"][0]["text"])
r = tool("watch_list")
ok("watch_list: " + r["content"][0]["text"].replace("\n", " | "))
r = tool("jam_events_since", {"after_seq": 0})
ok("jam_events_since: " + r["content"][0]["text"].replace("\n", " | "))
r = tool("hex_history", {"h3": sc["hexes"][0]["h3"] if False else r["structuredContent"]["events"][0]["data"].get("worst_hex", {}).get("h3") or "831f73fffffffff"})
ok(f"hex_history (app-only): {len(r['structuredContent']['days'])} days")

# Resources
res = rpc("resources/list")["resources"]
uris = [x["uri"] for x in res]
assert any(u.startswith("skill://") for u in uris), uris
ok("resources/list: " + ", ".join(u for u in uris if not u.startswith("ui://")))
tmpl = rpc("resources/templates/list")["resourceTemplates"]
ok("resource templates: " + ", ".join(t["uriTemplate"] for t in tmpl))
r = rpc("resources/read", {"uri": "gpsjam://area/cyprus-fir/latest"})
body = json.loads(r["contents"][0]["text"]); ok(f"area resource: state={body['watch']['state']} direction={body['trend']['direction']}")

# Skills extension
sk = rpc("skills/list")["skills"]
ok("skills/list: " + ", ".join(s["frontmatter"]["name"] for s in sk))
assert {"preflight-briefing", "jamming-cause-analysis", "jamming-forecast"} <= {s["frontmatter"]["name"] for s in sk}
r = rpc("resources/read", {"uri": "skill://jamming-cause-analysis/SKILL.md"})
assert "Never say or imply who is behind" in r["contents"][0]["text"]; ok("read skill://jamming-cause-analysis/SKILL.md")
r = rpc("resources/read", {"uri": "skill://preflight-briefing/SKILL.md"})
t = r["contents"][0]["text"]; assert "airport_status" in t and "route_exposure" in t and "NOT AN OFFICIAL NOTAM" in t
ok("read skill://preflight-briefing/SKILL.md")
r = rpc("resources/read", {"uri": "skill://route-risk-check/SKILL.md"})
assert "route_exposure" in r["contents"][0]["text"]; ok("read skill://route-risk-check/SKILL.md")

# Prompts
pr = [p["name"] for p in rpc("prompts/list")["prompts"]]
assert {"preflight-briefing", "jamming-cause-analysis", "jamming-forecast"} <= set(pr), pr
g = rpc("prompts/get", {"name": "preflight-briefing", "arguments": {"route": "EFHK,EVRA", "alternates": "EYVI"}})
assert "airport_status" in g["messages"][0]["content"]["text"]
ok("prompts: " + ", ".join(pr))

# Events extension
ev = rpc("events/list")["events"]
assert "forecast.risk_rising" in [e["name"] for e in ev], ev
ok("events/list: " + ", ".join(f"{e['name']} {e['delivery']}" for e in ev))
p = rpc("events/poll", {"name": "jamming.threshold_crossed", "arguments": {}, "cursor": None}, {"mcp-name": "jamming.threshold_crossed", "mcp-method": "events/poll"})
ok(f"events/poll bootstrap: cursor={p['cursor']} events={len(p['events'])} nextPollMs={p.get('nextPollMs')}")
print(json.dumps({"cursor": p["cursor"]}))
