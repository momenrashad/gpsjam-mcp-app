// Minimal GitHub OAuth emulator for tests/oauth_e2e.py. Usage: node mock_github.mjs <port> <login>
// /login/oauth/authorize redirects straight back with a code; /_as?login=x picks who signs in next.
import http from "node:http";
const port = Number(process.argv[2] ?? 9902);
const codes = new Map(), tokens = new Map();
let n = 0, nextLogin = process.env.MOCK_GH_LOGIN || "octo";
http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${port}`);
  let body = "";
  for await (const c of req) body += c;
  if (u.pathname === "/login/oauth/authorize") {
    const code = `code${++n}`;
    codes.set(code, nextLogin);
    const back = new URL(u.searchParams.get("redirect_uri"));
    back.searchParams.set("code", code);
    back.searchParams.set("state", u.searchParams.get("state"));
    res.writeHead(302, { location: back.href }).end();
  } else if (u.pathname === "/_as") {
    nextLogin = u.searchParams.get("login");
    res.writeHead(204).end();
  } else if (u.pathname === "/login/oauth/access_token") {
    const p = new URLSearchParams(body);
    const login = codes.get(p.get("code"));
    if (!login) return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "bad_verification_code" }));
    codes.delete(p.get("code"));
    const tok = `gho_${++n}`;
    tokens.set(tok, login);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: tok, token_type: "bearer", scope: "read:user" }));
  } else if (u.pathname === "/user" || u.pathname === "/api/v3/user") {
    const login = tokens.get((req.headers.authorization ?? "").replace(/^(Bearer|token) /i, ""));
    if (!login) return res.writeHead(401).end();
    const id = login === "octo" ? 1001 : 2002;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, login, name: login }));
  } else {
    console.error("mock_github: unhandled", req.method, u.pathname);
    res.writeHead(404).end();
  }
}).listen(port, "127.0.0.1", () => console.log(`mock github on ${port}`));
