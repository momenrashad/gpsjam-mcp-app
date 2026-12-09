import json, sys
sys.path.insert(0, __import__("os").path.dirname(__file__))
from mcp_smoke_lib import rpc, tool

ok = lambda m: print("PASS", m)

rpc("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "smoke", "version": "1"}})
tools = {t["name"]: t for t in rpc("tools/list")["tools"]}
expected = {"airport_status", "flight_check", "jam_status", "jam_current", "jam_hotspots", "jam_trend", "jam_history", "route_exposure", "watch_add", "watch_list", "watch_remove", "jam_events_since", "jam_sync", "hex_history"}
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
assert "preflight-briefing" in [s["frontmatter"]["name"] for s in sk]
r = rpc("resources/read", {"uri": "skill://preflight-briefing/SKILL.md"})
t = r["contents"][0]["text"]; assert "airport_status" in t and "route_exposure" in t and "NOT AN OFFICIAL NOTAM" in t
ok("read skill://preflight-briefing/SKILL.md")
r = rpc("resources/read", {"uri": "skill://route-risk-check/SKILL.md"})
assert "route_exposure" in r["contents"][0]["text"]; ok("read skill://route-risk-check/SKILL.md")

# Prompts
pr = [p["name"] for p in rpc("prompts/list")["prompts"]]
assert "preflight-briefing" in pr, pr
g = rpc("prompts/get", {"name": "preflight-briefing", "arguments": {"route": "EFHK,EVRA", "alternates": "EYVI"}})
assert "airport_status" in g["messages"][0]["content"]["text"]
ok("prompts: " + ", ".join(pr))

# Events extension
ev = rpc("events/list")["events"]
ok("events/list: " + ", ".join(f"{e['name']} {e['delivery']}" for e in ev))
p = rpc("events/poll", {"name": "jamming.threshold_crossed", "arguments": {}, "cursor": None}, {"mcp-name": "jamming.threshold_crossed", "mcp-method": "events/poll"})
ok(f"events/poll bootstrap: cursor={p['cursor']} events={len(p['events'])} nextPollMs={p.get('nextPollMs')}")
print(json.dumps({"cursor": p["cursor"]}))
