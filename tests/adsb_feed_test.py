"""Live-feed adapter test against a mock ADS-B aggregator (no network needed).
Starts tests/mock_adsb.mjs and feed/adsb.mjs, runs one sweep, checks the API."""
import json, os, sqlite3, subprocess, sys, tempfile, time, urllib.error, urllib.request
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
tmp = tempfile.mkdtemp()
procs = []
def start(args, env):
    procs.append(subprocess.Popen(args, cwd=root, env={**os.environ, **env}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
def get(path):
    with urllib.request.urlopen("http://localhost:8799" + path, timeout=10) as r:
        return json.load(r)
# A database from before the per-aircraft columns and the hourly table: the feed
# must add the columns and seed the hourly table from the live rows it keeps.
old = sqlite3.connect(f"{tmp}/adsb.sqlite")
old.executescript("""CREATE TABLE live_obs (ts INTEGER NOT NULL, h3 TEXT NOT NULL, icao TEXT NOT NULL, bad INTEGER NOT NULL);
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);""")
old_ts = int(time.time() * 1000) - 30 * 60_000
old.executemany("INSERT INTO live_obs VALUES (?,?,?,?)", [(old_ts, "841f72bffffffff", f"old{i}", 1 if i < 3 else 0) for i in range(10)])
old.commit(); old.close()
try:
    start(["node", "tests/mock_adsb.mjs"], {"PORT": "9901"})
    time.sleep(1)
    start(["node", "--no-warnings", "feed/adsb.mjs"], {
        "PORT": "8799", "ADSB_URL_TEMPLATE": "http://localhost:9901/point/{lat}/{lon}/{dist}",
        "ADSB_RATE_MS": "20", "ADSB_CALLSIGN_URL_TEMPLATE": "http://localhost:9901/callsign/{callsign}", "ADSB_SWEEPS": "1", "ADSB_AREAS": "baltic", "ADSB_DB": f"{tmp}/adsb.sqlite"})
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
    # /v1/flight: callsign through the lookup endpoint, hex from the last sweep (no hex template here).
    found = None
    for i in range(200):
        fr = get(f"/v1/flight?callsign=MCK{i}&window_min=15")
        assert fr["source"] == "adsb:localhost:9901", fr
        a = fr["aircraft"][0] if fr["aircraft"] else None
        if a and a["lat"] is not None and 9 <= a["lon"] <= 31 and 53 <= a["lat"] <= 61 and a["source_type"] == "adsb_icao":
            found = a
            if a["degraded"]: break
    assert found, "no mock flight inside the swept area"
    assert found["degraded"] == (found["position_lost"] or found["nac_p"] < 8), found
    assert found["recent_track"] and found["recent_track"][0]["bad"] == found["degraded"], found
    by_hex = get(f"/v1/flight?hex={found['hex']}")
    assert by_hex["source"] == "last-sweep" and by_hex["aircraft"][0]["callsign"] == found["callsign"], by_hex
    assert get("/v1/flight?callsign=NOSUCH")["aircraft"] == []
    try:
        get("/v1/flight?callsign=bad%20one"); raise AssertionError("bad callsign accepted")
    except urllib.error.HTTPError as e:
        assert e.code == 400
    # /v1/samples: per-aircraft rows with the reported detail, old rows placed at their cell centre.
    sm = get("/v1/samples?window_min=60&bbox=17,53,24,57&limit=200000")
    assert sm["sweeps"] == 2 and sm["total"] == len(sm["samples"]) > 50, {k: sm[k] for k in ("sweeps", "total")}
    new = [x for x in sm["samples"] if not x.get("approx")]
    olds = [x for x in sm["samples"] if x.get("approx")]
    assert len(olds) == 10 and all(x["nacp"] is None for x in olds), olds[:2]
    assert all(x["alt_geom"] == 35200 and x["alt_baro"] == 35000 for x in new if x["lost"] == 0), new[:2]
    lost = [x for x in new if x["lost"] == 1]
    assert lost and all(x["bad"] == 1 for x in lost), lost[:2]
    assert all(17 <= x["lon"] <= 24 and 53 <= x["lat"] <= 57 for x in sm["samples"])
    # /v1/hourly/profile: the hour of the sweep has the jamming zone active, plus the seeded old hour.
    pr = get("/v1/hourly/profile?bbox=17,53,24,57&days=7")
    hr = time.gmtime().tm_hour
    act = [h for h in pr["hexes"] if h["active"][hr] > 0]
    assert pr["days"] >= 1 and pr["hours_with_sweeps"] >= 1 and len(act) > 10, (pr["days"], len(act))
    assert all(len(h["observed_w"]) == 24 for h in pr["hexes"])
    seeded = [h for h in pr["hexes"] if h["h3"] == "841f72bffffffff"]
    assert seeded and sum(seeded[0]["observed"]) >= 1, seeded
    print(f"PASS adsb samples: {len(new)} detailed rows, {len(olds)} pre-upgrade rows at cell centres; hourly profile {len(pr['hexes'])} hexes, {len(act)} active this hour; old database migrated")
    print(f"PASS adsb flight lookup: {found['callsign']} at {found['lat']:.2f},{found['lon']:.2f} NACp {found['nac_p']} degraded={found['degraded']}, {len(found['recent_track'])} track point(s); hex lookup from last sweep")
    print(f"PASS adsb live window: {live['total']} high hexes in the last 15 min, all around the jamming zone")
    print(f"PASS adsb feed: {allhex['total']} hexes, {len(near)} high around the jamming zone, none elsewhere")
finally:
    for p in procs: p.terminate()
