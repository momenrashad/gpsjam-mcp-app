"""Live-feed adapter test against a mock ADS-B aggregator (no network needed).
Starts tests/mock_adsb.mjs and feed/adsb.mjs, runs one sweep, checks the API."""
import json, os, subprocess, sys, tempfile, time, urllib.error, urllib.request
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
tmp = tempfile.mkdtemp()
procs = []
def start(args, env):
    procs.append(subprocess.Popen(args, cwd=root, env={**os.environ, **env}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
def get(path):
    with urllib.request.urlopen("http://localhost:8799" + path, timeout=10) as r:
        return json.load(r)
try:
    start(["node", "tests/mock_adsb.mjs"], {"PORT": "9901"})
    time.sleep(1)
    start(["node", "--no-warnings", "feed/adsb.mjs"], {
        "PORT": "8799", "ADSB_URL_TEMPLATE": "http://localhost:9901/point/{lat}/{lon}/{dist}",
        "ADSB_RATE_MS": "20", "ADSB_SWEEPS": "1", "ADSB_AREAS": "baltic", "ADSB_DB": f"{tmp}/adsb.sqlite"})
    for _ in range(50):
        time.sleep(0.3)
        try:
            st = get("/v1/status")
            if st["collector"]["sweeps"] >= 1: break
        except Exception:
            pass
    assert st["collector"]["sweeps"] == 1 and st["collector"]["last_sweep_errors"] == 0, st
    assert st["synthetic"] is False and st["resolution"] == 4
    high = get("/v1/interference?min_level=high&limit=20000")["hexes"]
    near = [h for h in high if abs(h["lat"] - 54.7) < 2.5 and abs(h["lon"] - 20.5) < 4]
    far = [h for h in high if not (abs(h["lat"] - 54.7) < 2.5 and abs(h["lon"] - 20.5) < 4)]
    assert len(near) > 20 and not far, (len(near), far[:3])
    allhex = get("/v1/interference?limit=20000")
    assert allhex["total"] > 200
    hist = get(f"/v1/interference/{near[0]['h3']}/history")
    assert hist["days"] and hist["days"][0]["level"] == "high"
    live = get("/v1/live?window_min=15&min_level=high&limit=20000")
    assert live["window_min"] == 15 and live["sweeps"] == 1, {k: live[k] for k in ("window_min", "sweeps", "total")}
    lnear = [h for h in live["hexes"] if abs(h["lat"] - 54.7) < 2.5 and abs(h["lon"] - 20.5) < 4]
    assert len(lnear) > 20 and len(lnear) == live["total"], (len(lnear), live["total"])
    assert get("/v1/status")["live"]["available"] is True
    try:
        get("/v1/live?window_min=100000"); raise AssertionError("window over retention accepted")
    except urllib.error.HTTPError as e:
        assert e.code == 400
    print(f"PASS adsb live window: {live['total']} high hexes in the last 15 min, all around the jamming zone")
    print(f"PASS adsb feed: {allhex['total']} hexes, {len(near)} high around the jamming zone, none elsewhere")
finally:
    for p in procs: p.terminate()
