// Shared HTTP layer for every feed backend (synthetic, CSV, live ADS-B).
// Implements the contract in ../spec/gpsjam-openapi.yaml.

import http from "node:http";
import { cellToLatLng } from "h3-js";

export const REGIONS = [
  { id: "baltic", name: "Baltic Sea", bbox: [9, 53, 31, 61] },
  { id: "nordic", name: "Nordic / Finnmark", bbox: [4, 61, 32, 72] },
  { id: "black-sea", name: "Black Sea", bbox: [27, 40.5, 42, 47.5] },
  { id: "east-med", name: "Eastern Mediterranean", bbox: [22, 30, 37, 38] },
  { id: "middle-east", name: "Middle East", bbox: [37, 24, 60, 40] },
  { id: "europe", name: "Europe (all)", bbox: [-10, 35, 32, 72] },
];

export const levelOf = (pct) => (pct > 10 ? "high" : pct >= 2 ? "medium" : "low");

export function makeRow(h3, good, bad, date, samples) {
  const aircraft = good + bad;
  const pct = aircraft ? +((100 * bad) / aircraft).toFixed(2) : 0;
  const [lat, lon] = cellToLatLng(h3);
  return {
    h3, date, lat: +lat.toFixed(4), lon: +lon.toFixed(4),
    aircraft, bad_aircraft: bad, good_aircraft: good, bad_pct: pct,
    level: levelOf(pct),
    np_avg: +(8 - 7 * Math.min(1, pct / 60)).toFixed(2),
    samples: samples ?? aircraft * 20,
  };
}

const LEVEL_RANK = { low: 0, medium: 1, high: 2 };
const inBbox = (r, b) => r.lon >= b[0] && r.lat >= b[1] && r.lon <= b[2] && r.lat <= b[3];
function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }
function parseBbox(s) {
  const p = String(s).split(",").map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isFinite(x))) throw httpErr(400, "bbox must be minLon,minLat,maxLon,maxLat");
  return p;
}

function filterRows(rows, q, regions) {
  let out = rows;
  if (q.get("region")) {
    const reg = regions.find((r) => r.id === q.get("region"));
    if (!reg) throw httpErr(404, `unknown region ${q.get("region")}`);
    out = out.filter((r) => inBbox(r, reg.bbox));
  }
  if (q.get("bbox")) { const b = parseBbox(q.get("bbox")); out = out.filter((r) => inBbox(r, b)); }
  if (q.get("min_level")) {
    const m = LEVEL_RANK[q.get("min_level")];
    if (m === undefined) throw httpErr(400, "min_level must be low, medium or high");
    out = out.filter((r) => LEVEL_RANK[r.level] >= m);
  }
  const minAc = Number(q.get("min_aircraft") || 0);
  if (minAc) out = out.filter((r) => r.aircraft >= minAc);
  return out;
}

/**
 * backend: {
 *   dates(): string[]                       sorted UTC days with data
 *   day(date): row[] | undefined            rows from makeRow
 *   status(): object                        extra status fields (source, resolution, refreshed_at, synthetic, ...)
 *   history?(h3, from, to): row[]           optional fast path
 *   live?(windowMin): { from, to, sweeps, rows }   optional rolling window (/v1/live)
 *   flight?({ callsign, hex, windowMin }): Promise<{ source, aircraft: [...], note? }>   optional live flight lookup (/v1/flight)
 *   dev?: { [path]: () => object }          extra POST endpoints (dev only)
 * }
 */
export function serve(backend, { port = 8787, apiKey = "", regions = REGIONS, label = "feed" } = {}) {
  async function route(req, url) {
    const q = url.searchParams;
    const p = url.pathname.replace(/\/+$/, "");
    if (req.method === "POST" && backend.dev?.[p]) return backend.dev[p]();
    if (req.method !== "GET") throw httpErr(405, "method not allowed");
    const ds = backend.dates();
    if (p === "/v1/status") {
      return { latest_date: ds.at(-1) ?? null, earliest_date: ds[0] ?? null, days: ds.length, thresholds: { medium_pct: 2, high_pct: 10 }, ...backend.status() };
    }
    if (p === "/v1/regions") return { regions };
    if (p === "/v1/dates") return { dates: ds.map((d) => ({ date: d, hexes: backend.day(d)?.length ?? 0 })) };
    if (p === "/v1/interference") {
      const date = q.get("date") || ds.at(-1);
      const rows = date && backend.day(date);
      if (!rows) throw httpErr(404, `no data for ${date ?? "any day yet"}`);
      const out = filterRows(rows, q, regions);
      const limit = Math.min(Number(q.get("limit") || 5000), 20000);
      const offset = Number(q.get("offset") || 0);
      return { date, resolution: backend.status().resolution, total: out.length, offset, limit, has_more: offset + limit < out.length, hexes: out.slice(offset, offset + limit) };
    }
    if (p === "/v1/live") {
      if (!backend.live) throw httpErr(404, "this feed has no live window; use /v1/interference");
      const max = backend.status().live?.max_window_min ?? 1440;
      const windowMin = Number(q.get("window_min") || 15);
      if (!Number.isFinite(windowMin) || windowMin <= 0 || windowMin > max) throw httpErr(400, `window_min must be between 1 and ${max}`);
      const w = backend.live(windowMin);
      const out = filterRows(w.rows, q, regions);
      const limit = Math.min(Number(q.get("limit") || 5000), 20000);
      const offset = Number(q.get("offset") || 0);
      return {
        window_min: windowMin, from: w.from, to: w.to, sweeps: w.sweeps,
        resolution: backend.status().resolution, total: out.length, offset, limit, has_more: offset + limit < out.length,
        hexes: out.slice(offset, offset + limit),
      };
    }
    if (p === "/v1/flight") {
      if (!backend.flight) throw httpErr(404, "this feed has no flight lookup");
      const callsign = (q.get("callsign") || "").trim().toUpperCase();
      const hex = (q.get("hex") || "").trim().toLowerCase();
      if (!callsign && !hex) throw httpErr(400, "give callsign or hex");
      if (callsign && !/^[A-Z0-9]{2,8}$/.test(callsign)) throw httpErr(400, "callsign must be 2-8 letters or digits");
      if (hex && !/^~?[0-9a-f]{6}$/.test(hex)) throw httpErr(400, "hex must be a 6-digit ICAO 24-bit address");
      const windowMin = Math.min(Math.max(1, Number(q.get("window_min") || 15) || 15), 360);
      const r = await backend.flight({ callsign, hex, windowMin });
      return { query: callsign || hex, fetched_at: new Date().toISOString(), nacp_bad_below: backend.status().nacp_bad_below ?? 8, ...r };
    }
    const m = p.match(/^\/v1\/interference\/([0-9a-f]{15})\/history$/);
    if (m) {
      const h3 = m[1];
      const from = q.get("from") || ds[0], to = q.get("to") || ds.at(-1);
      const rows = backend.history
        ? backend.history(h3, from, to)
        : ds.filter((d) => d >= from && d <= to).map((d) => backend.day(d).find((r) => r.h3 === h3)).filter(Boolean);
      return { h3, from, to, days: rows.map(({ date, aircraft, bad_aircraft, bad_pct, level }) => ({ date, aircraft, bad_aircraft, bad_pct, level })) };
    }
    throw httpErr(404, "not found");
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    let status = 200, body;
    try {
      if (apiKey && req.headers.authorization !== `Bearer ${apiKey}` && url.pathname !== "/healthz") throw httpErr(401, "missing or bad API key");
      body = url.pathname === "/healthz" ? { ok: true } : await route(req, url);
    } catch (e) {
      status = e.status || 500;
      body = { error: e.message };
    }
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server.listen(port, () => {
    const ds = backend.dates();
    console.log(`[${label}] API on http://localhost:${port} days=${ds.length}${ds.length ? ` (${ds[0]}..${ds.at(-1)})` : ""}`);
  });
  return server;
}
