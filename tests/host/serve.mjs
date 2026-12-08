// Serves the harness and proxies /mcp and view assets to the app server.
import http from "node:http"; import fs from "node:fs"; import path from "node:path";
const dir = path.dirname(new URL(import.meta.url).pathname);
const target = process.env.APP ?? "http://localhost:3000";
http.createServer(async (req, res) => {
  if (req.url === "/" || req.url.startsWith("/?") || req.url === "/host.js") {
    const f = req.url === "/host.js" ? "host.js" : "index.html";
    res.writeHead(200, { "content-type": f.endsWith(".js") ? "text/javascript" : "text/html" });
    return res.end(fs.readFileSync(path.join(dir, f)));
  }
  const chunks = []; for await (const c of req) chunks.push(c);
  const r = await fetch(target + req.url, { method: req.method, headers: { ...req.headers, host: new URL(target).host }, body: chunks.length ? Buffer.concat(chunks) : undefined });
  res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => !["content-encoding", "content-length", "transfer-encoding"].includes(k))));
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(4000, () => console.log("harness on http://localhost:4000"));
