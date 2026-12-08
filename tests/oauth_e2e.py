"""GitHub sign-in end to end against a running app with sign-in on and tests/mock_github.mjs on :9902.

App env: GPSJAM_GITHUB_CLIENT_ID=cid GPSJAM_GITHUB_CLIENT_SECRET=csec GPSJAM_GITHUB_BASE_URL=http://127.0.0.1:9902
         GPSJAM_ALLOWED_GITHUB_USERS=octo MCP_URL=http://localhost:3000 MCP_USE_OAUTH_SECRET=<32+ chars>
Checks: 401 + discovery without a token; DCR, consent, GitHub round trip, PKCE token exchange; tools work with the
token; a GitHub user not on the allowlist gets no code; a bad token is refused; refresh works.
"""
import base64, hashlib, os, re, secrets, sys
from urllib.parse import parse_qs, urljoin, urlparse
import requests

BASE = os.environ.get("APP", "http://localhost:3000")
GH = os.environ.get("MOCK_GH", "http://127.0.0.1:9902")
REDIRECT = "http://127.0.0.1:65530/callback"
MCP_H = {"content-type": "application/json", "accept": "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25"}

def ok(m): print("PASS", m)

def rpc(method, params, token):
    h = dict(MCP_H)
    if token: h["authorization"] = f"Bearer {token}"
    return requests.post(f"{BASE}/mcp", json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params}, headers=h, timeout=120)

def result(r):
    for line in r.text.splitlines():
        if line.startswith("data: "):
            import json; return json.loads(line[6:])
    return r.json()

# 1. unauthenticated: 401 with resource metadata, discovery documents
r = rpc("tools/list", {}, None)
assert r.status_code == 401 and "resource_metadata=" in r.headers["www-authenticate"], (r.status_code, r.headers)
prm_url = re.search(r'resource_metadata="([^"]+)"', r.headers["www-authenticate"]).group(1)
prm = requests.get(prm_url).json()
asm = requests.get(urljoin(prm["authorization_servers"][0] + "/", ".well-known/oauth-authorization-server")).json()
ok(f"401 + discovery: resource {prm['resource']}, authorize {asm['authorization_endpoint']}")

# 2. dynamic client registration
reg = requests.post(asm["registration_endpoint"], json={"client_name": "gpsjam e2e", "redirect_uris": [REDIRECT],
      "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"], "token_endpoint_auth_method": "none"})
assert reg.status_code in (200, 201), reg.text
client_id = reg.json()["client_id"]
ok("registered client " + client_id[:16] + "…")

def sign_in(login):
    """Runs authorize -> consent -> GitHub -> callback. Returns (code or None, final response)."""
    requests.get(f"{GH}/_as", params={"login": login})
    s = requests.Session()
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(12)
    r = s.get(asm["authorization_endpoint"], params={"response_type": "code", "client_id": client_id, "redirect_uri": REDIRECT,
              "code_challenge": challenge, "code_challenge_method": "S256", "state": state, "resource": prm["resource"]}, allow_redirects=False)
    assert r.status_code == 200 and "<form" in r.text, (r.status_code, r.text[:300])
    action = re.search(r'<form[^>]*action="([^"]+)"', r.text).group(1).replace("&amp;", "&")
    r = s.post(urljoin(r.url, action), data={"decision": "allow"}, allow_redirects=False)
    assert r.status_code in (302, 303), (r.status_code, r.text[:300])
    gh = r.headers["location"]; assert gh.startswith(GH), gh
    r = s.get(gh, allow_redirects=False)                       # mock GitHub -> /mcp/oauth/callback
    r = s.get(r.headers["location"], allow_redirects=False)    # callback -> client redirect (or error page)
    loc = r.headers.get("location", "")
    if loc.startswith(REDIRECT):
        q = parse_qs(urlparse(loc).query)
        assert q.get("state") == [state], q
        return q.get("code", [None])[0], verifier, r
    return None, verifier, r

# 3. allowed user
code, verifier, _ = sign_in("octo")
assert code, "allowed user got no code"
tok = requests.post(asm["token_endpoint"], data={"grant_type": "authorization_code", "code": code, "redirect_uri": REDIRECT,
      "client_id": client_id, "code_verifier": verifier, "resource": prm["resource"]})
assert tok.status_code == 200, tok.text
tok = tok.json()
ok(f"signed in as allowed GitHub user: {tok['token_type']} token, expires in {tok.get('expires_in')}s, refresh={'refresh_token' in tok}")

r = rpc("tools/call", {"name": "jam_status", "arguments": {}}, tok["access_token"])
assert r.status_code == 200, (r.status_code, r.text[:200])
res = result(r)["result"]; assert not res.get("isError"), res
ok("jam_status with token: " + res["content"][0]["text"].splitlines()[0][:100])

# 4. user not on the allowlist
code, _, r = sign_in("mallory")
assert code is None, "refused user got a code"
ok(f"GitHub user not on the allowlist refused (HTTP {r.status_code}, {r.headers.get('location', '')[:60] or 'error page'})")

# 5. bad token
r = rpc("tools/list", {}, "not-a-token")
assert r.status_code == 401, r.status_code
ok("invalid token refused with 401")

# 6. refresh
if "refresh_token" in tok:
    r = requests.post(asm["token_endpoint"], data={"grant_type": "refresh_token", "refresh_token": tok["refresh_token"], "client_id": client_id, "resource": prm["resource"]})
    assert r.status_code == 200, r.text
    r2 = rpc("tools/list", {}, r.json()["access_token"]); assert r2.status_code == 200
    ok("refresh token works")
print("PASS oauth end to end")
