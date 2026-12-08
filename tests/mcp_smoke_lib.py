"""End-to-end smoke test against the running mcp-use server (stateless Streamable HTTP)."""
import json, sys, urllib.request

URL = __import__("os").environ.get("MCP_URL", "http://localhost:3000/mcp")
_id = 0

def rpc(method, params=None, headers=None):
    global _id
    _id += 1
    body = json.dumps({"jsonrpc": "2.0", "id": _id, "method": method, "params": params or {}}).encode()
    h = {"content-type": "application/json", "accept": "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25"}
    h.update(headers or {})
    req = urllib.request.Request(URL, data=body, headers=h)
    with urllib.request.urlopen(req, timeout=120) as r:
        raw = r.read().decode()
    msgs = []
    for line in raw.splitlines():
        if line.startswith("data: "):
            msgs.append(json.loads(line[6:]))
    if not msgs:
        msgs = [json.loads(raw)]
    final = [m for m in msgs if m.get("id") == _id][-1]
    if "error" in final:
        raise RuntimeError(f"{method}: {final['error']}")
    return final["result"]

def tool(name, args=None):
    r = rpc("tools/call", {"name": name, "arguments": args or {}})
    assert not r.get("isError"), f"{name} failed: {r['content']}"
    return r

