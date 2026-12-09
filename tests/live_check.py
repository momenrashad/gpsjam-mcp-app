"""Live-data check for airport_status and flight_check against a running app on a LIVE ADS-B feed.
Picks real airborne callsigns from a public aggregator near known interference areas, so it needs
network access to that aggregator. Usage:
  MCP_URL=http://127.0.0.1:3900/mcp ADSB_POINT_URL=https://api.adsb.lol/v2/point python3 tests/live_check.py
Read-only: it makes no watch changes."""
import json, os, sys, urllib.request
sys.path.insert(0, os.path.dirname(__file__))
from mcp_smoke_lib import rpc, tool

POINT = os.environ.get("ADSB_POINT_URL", "https://api.adsb.lol/v2/point")
rpc("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "live-check", "version": "1"}})
st = json.loads(tool("jam_status")["content"][0]["text"])
assert st["feed"]["synthetic"] is False, "this check needs the live ADS-B feed"
print(f"feed {st['feed']['source']}, sweeps {st['feed']['collector']['sweeps']}, latest {st['feed']['latest_date']}")

print("\n== airport_status")
for code in ["RIX", "EFHK", "EYVI", "OMDB", "OTHH", "LLBG", "LCLK"]:
    r = tool("airport_status", {"airport": code})
    a = r["structuredContent"]["airport"]
    assert a["status"] in {"affected", "watch", "clear", "no_data"} and a["day"]["date"], a
    print("\n".join(r["content"][0]["text"].splitlines()[:3]))

print("\n== flight_check")
def nearby(lat, lon, n=4):
    req = urllib.request.Request(f"{POINT}/{lat}/{lon}/150", headers={"user-agent": "gpsjam-live-check/0.1"})
    with urllib.request.urlopen(req, timeout=20) as r:
        ac = json.load(r).get("ac", [])
    ac = [a for a in ac if a.get("flight", "").strip() and a.get("alt_baro") not in (None, "ground") and isinstance(a.get("gs"), (int, float)) and a["gs"] > 200]
    bad = [a for a in ac if isinstance(a.get("nac_p"), int) and a["nac_p"] < 8]
    return (bad[:1] + [a for a in ac if a not in bad])[:n]

verdicts = {}
for name, lat, lon in [("Baltic / Kaliningrad", 55.5, 20.5), ("Gulf / Dubai", 25.3, 55.4), ("East Med", 33.8, 34.0)]:
    try:
        picks = nearby(lat, lon)
    except Exception as e:
        print(f"{name}: could not list aircraft ({e})"); continue
    for a in picks:
        cs = a["flight"].strip()
        r = tool("flight_check", {"callsign": cs})
        f = r["structuredContent"]["flight"]
        verdicts[cs] = f["verdict"]
        print(f"[{name}] (aggregator NACp {a.get('nac_p')}) " + " ".join(r["content"][0]["text"].splitlines()[:2]))
found = [v for v in verdicts.values() if v != "not_found"]
assert found, f"no live flight was found: {verdicts}"
r = tool("flight_check", {"callsign": "NOSUCH9"})
assert r["structuredContent"]["flight"]["verdict"] == "not_found"
print(f"\nPASS live check: {len(found)}/{len(verdicts)} live flights found; verdicts {sorted(set(verdicts.values()))}")
