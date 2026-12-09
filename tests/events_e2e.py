"""Event pipeline test: MCP Events (webhook + poll) and plain webhooks, driven by a
new synthetic day. Needs: sample API on :8787, app on :3000 started with
MCP_USE_EVENTS_INSECURE=1 and GPSJAM_WEBHOOK_URLS=http://127.0.0.1:9911/generic
GPSJAM_WEBHOOK_SECRET=testsecret."""
import base64, hashlib, hmac, json, os, sys, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
sys.path.insert(0, os.path.dirname(__file__))
from mcp_smoke_lib import rpc, tool

SECRET_BYTES = os.urandom(32)
WHSEC = "whsec_" + base64.b64encode(SECRET_BYTES).decode()
received = {"mcp": [], "generic": []}

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        body = self.rfile.read(int(self.headers["content-length"]))
        msg = json.loads(body)
        if self.path == "/mcp-hook":
            wid, ts, sig = self.headers["webhook-id"], self.headers["webhook-timestamp"], self.headers["webhook-signature"]
            expect = base64.b64encode(hmac.new(SECRET_BYTES, f"{wid}.{ts}.".encode() + body, hashlib.sha256).digest()).decode()
            valid = any(s == "v1," + expect for s in sig.split())
            if msg.get("type") == "verification":
                out = json.dumps({"challenge": msg["challenge"]}).encode()
                self.send_response(200); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(out)
                received["mcp"].append(("verification", valid)); return
            received["mcp"].append((msg.get("name") or msg.get("type"), valid, msg))
        else:
            ts, sig = self.headers.get("x-gpsjam-timestamp"), self.headers.get("x-gpsjam-signature")
            expect = "sha256=" + hmac.new(b"testsecret", f"{ts}.".encode() + body, hashlib.sha256).hexdigest()
            received["generic"].append((msg["name"], sig == expect))
        self.send_response(200); self.end_headers()

srv = HTTPServer(("127.0.0.1", 9911), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()

# Forecast event: a watch over steady Kaliningrad jamming with a 95% threshold never
# goes into alert, while its forecast for the next hours is near certain.
fpoll = rpc("events/poll", {"name": "forecast.risk_rising", "arguments": {}, "cursor": None}, {"mcp-name": "forecast.risk_rising"})
print(tool("watch_add", {"name": "Kaliningrad forecast", "center": "54.7,20.5", "radius_km": 150, "threshold": 95})["content"][0]["text"])

# A watch over Crete, where the next synthetic day adds a hotspot.
print(tool("watch_add", {"name": "Crete", "center": "35.3,24.8", "radius_km": 220, "threshold": 10})["content"][0]["text"])
tool("jam_sync")

# MCP Events: webhook subscription (verified with a challenge) and a poll cursor.
sub = rpc("events/subscribe", {"name": "jamming.threshold_crossed", "arguments": {"watch_id": "crete"},
          "delivery": {"mode": "webhook", "url": "http://127.0.0.1:9911/mcp-hook", "secret": WHSEC}, "cursor": None},
          {"mcp-name": "jamming.threshold_crossed"})
print("subscribed:", sub["id"], "refreshBefore", sub.get("refreshBefore"))
poll = rpc("events/poll", {"name": "jamming.new_hotspot", "arguments": {}, "cursor": None}, {"mcp-name": "jamming.new_hotspot"})
cursor = poll["cursor"]

# New day arrives upstream; the scheduler (forced here) syncs, detects and delivers.
urllib.request.urlopen(urllib.request.Request("http://localhost:8787/v1/_dev/advance", method="POST"))
print(tool("jam_sync")["content"][0]["text"])
time.sleep(3)

poll2 = rpc("events/poll", {"name": "jamming.new_hotspot", "arguments": {}, "cursor": cursor}, {"mcp-name": "jamming.new_hotspot"})
print("poll new_hotspot:", [(e["name"], e["data"]["region"], e["data"]["lat"], e["data"]["lon"]) for e in poll2["events"]])
print("mcp webhook deliveries:", [(r[0], "sig ok" if r[1] else "SIG BAD") for r in received["mcp"]])
print("generic webhook deliveries:", [(n, "sig ok" if v else "SIG BAD") for n, v in received["generic"]])
ev = tool("jam_events_since", {"after_seq": 0})["content"][0]["text"]
print(ev)
fpoll2 = rpc("events/poll", {"name": "forecast.risk_rising", "arguments": {}, "cursor": fpoll["cursor"]}, {"mcp-name": "forecast.risk_rising"})
fe = [e for e in fpoll2["events"] if e["data"]["watch_id"] == "kaliningrad-forecast"]
assert fe and fe[0]["data"]["max_probability"] >= 0.5 and fe[0]["data"]["reliability"] in ("low", "medium", "high"), fpoll2
print("poll forecast.risk_rising:", [(e["data"]["watch_id"], e["data"]["max_probability"], e["data"]["peak_hour_utc"], e["data"]["reliability"]) for e in fe])
assert "forecast.risk_rising" in ev
assert any(r[0] == "jamming.threshold_crossed" and r[1] for r in received["mcp"]), "no signed MCP webhook event"
assert poll2["events"], "poll returned nothing"
assert received["generic"] and all(v for _, v in received["generic"]), "generic webhook missing or bad signature"
rpc("events/unsubscribe", {"name": "jamming.threshold_crossed", "arguments": {"watch_id": "crete"}, "delivery": {"mode": "webhook", "url": "http://127.0.0.1:9911/mcp-hook", "secret": WHSEC}}, {"mcp-name": "jamming.threshold_crossed"})
print("PASS events end to end")
