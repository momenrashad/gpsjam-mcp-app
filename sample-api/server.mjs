// GPS interference sample API.
//
// Serves daily H3 interference data in the shape described by
// ../spec/gpsjam-openapi.yaml. Two data modes:
//
//   1. synthetic (default): deterministic made-up data with a few hotspots,
//      one hotspot that appears in the last 3 days and one that clears.
//      FOR DEVELOPMENT ONLY. It is not real-world data.
//   2. csv: set GPSJAM_CSV_DIR to a folder of gpsjam-style daily files named
//      YYYY-MM-DD-h3_<res>.csv with columns hex,count_good_aircraft,count_bad_aircraft.
//      Use this only with data you are licensed to use.
//
// Env: PORT (default 8787), SAMPLE_DAYS (default 45), SAMPLE_RES (default 3),
//      SAMPLE_END_DATE (default: yesterday UTC), GPSJAM_CSV_DIR,
//      SAMPLE_API_KEY (optional; when set, requests need Authorization: Bearer <key>).
// Dev-only: POST /v1/_dev/advance adds one more day (to exercise the event scheduler).

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { latLngToCell, cellToLatLng, gridDisk, polygonToCells, greatCircleDistance } from "h3-js";

const PORT = Number(process.env.PORT || 8787);
const DAYS = Number(process.env.SAMPLE_DAYS || 45);
const RES = Number(process.env.SAMPLE_RES || 3);
const API_KEY = process.env.SAMPLE_API_KEY || "";
const CSV_DIR = process.env.GPSJAM_CSV_DIR || "";

export const REGIONS = [
  { id: "baltic", name: "Baltic Sea", bbox: [9, 53, 31, 61] },
  { id: "nordic", name: "Nordic / Finnmark", bbox: [4, 61, 32, 72] },
  { id: "black-sea", name: "Black Sea", bbox: [27, 40.5, 42, 47.5] },
  { id: "east-med", name: "Eastern Mediterranean", bbox: [22, 30, 37, 38] },
  { id: "middle-east", name: "Middle East", bbox: [37, 24, 60, 40] },
  { id: "europe", name: "Europe (all)", bbox: [-10, 35, 32, 72] },
];

// Synthetic hotspots. from/to are day offsets from the ORIGINAL end date
// (0 = that day, negative = days added later with /v1/_dev/advance).
// to: null means still active.
const HOTSPOTS = [
  { id: "kaliningrad", lat: 54.7, lon: 20.5, radiusKm: 380, peak: 0.42, from: 999, to: null, rampLastWeek: 0.25 },
  { id: "east-med", lat: 33.9, lon: 35.2, radiusKm: 420, peak: 0.55, from: 999, to: null },
  { id: "crimea", lat: 45.0, lon: 34.0, radiusKm: 350, peak: 0.38, from: 999, to: null },
  { id: "iraq-iran", lat: 33.0, lon: 46.0, radiusKm: 300, peak: 0.18, from: 999, to: null },
  { id: "gulf-of-finland", lat: 59.9, lon: 27.5, radiusKm: 220, peak: 0.3, from: 2, to: null },   // new hotspot in the last 3 days
  { id: "finnmark", lat: 69.7, lon: 29.5, radiusKm: 260, peak: 0.22, from: 30, to: 6 },      // clears 5 days ago
  { id: "crete", lat: 35.3, lon: 24.8, radiusKm: 200, peak: 0.35, from: -1, to: null }, // appears on the first /v1/_dev/advance
];

const BACKGROUND_BBOX = [-10, 24, 60, 72];

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function rand(seed) { // mulberry32 single draw
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const isoDate = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return isoDate(d); };
export const levelOf = (pct) => (pct > 10 ? "high" : pct >= 2 ? "medium" : "low");

// ---- data store: Map<date, Array<row>> ----
const store = new Map();
let refreshedAt = new Date().toISOString();
let source = "synthetic";

let backgroundCells = null;
function background() {
  if (backgroundCells) return backgroundCells;
  const [w, s, e, n] = BACKGROUND_BBOX;
  const ring = [[s, w], [s, e], [n, e], [n, w], [s, w]];
  const all = polygonToCells(ring, RES);
  // Sparse coverage: keep ~55% of cells so the map looks like flight coverage, not a solid block.
  backgroundCells = all.filter((c) => rand(hashStr("bg" + c)) < 0.55);
  return backgroundCells;
}

function syntheticDay(date, offset) {
  const cells = new Map();
  for (const c of background()) cells.set(c, 0);
  for (const hs of HOTSPOTS) {
    if (offset > hs.from || (hs.to !== null && offset < hs.to)) continue;
    const center = latLngToCell(hs.lat, hs.lon, RES);
    const k = Math.ceil(hs.radiusKm / (RES === 3 ? 60 : 23)) + 1;
    for (const c of gridDisk(center, k)) {
      const [la, lo] = cellToLatLng(c);
      const d = greatCircleDistance([la, lo], [hs.lat, hs.lon], "km");
      if (d > hs.radiusKm) continue;
      let peak = hs.peak;
      if (hs.rampLastWeek && offset < 7) peak += hs.rampLastWeek * Math.min(1.5, (7 - offset) / 7);
      const daily = 0.75 + 0.5 * rand(hashStr(hs.id + date));
      const v = peak * daily * (1 - (d / hs.radiusKm) ** 1.5);
      cells.set(c, Math.max(cells.get(c) || 0, v));
    }
  }
  const rows = [];
  for (const [h3, frac] of cells) {
    const r1 = rand(hashStr(h3 + date));
    const r2 = rand(hashStr(date + h3 + "x"));
    const aircraft = Math.round(8 + r1 * 140);
    const noise = r2 < 0.04 ? 0.03 * r2 * 25 : 0.012 * r2; // occasional isolated noisy cell
    const badFrac = Math.min(0.95, frac + noise);
    const bad = Math.round(aircraft * badFrac);
    rows.push(makeRow(h3, aircraft - bad, bad, date, 1 + Math.round(r1 * 40)));
  }
  return rows;
}

function makeRow(h3, good, bad, date, samplesPerAircraft = 20) {
  const aircraft = good + bad;
  const pct = aircraft ? +(100 * bad / aircraft).toFixed(2) : 0;
  const [lat, lon] = cellToLatLng(h3);
  return {
    h3, date, lat: +lat.toFixed(4), lon: +lon.toFixed(4),
    aircraft, bad_aircraft: bad, good_aircraft: good, bad_pct: pct,
    level: levelOf(pct),
    np_avg: +(8 - 7 * Math.min(1, pct / 60)).toFixed(2),
    samples: aircraft * samplesPerAircraft,
  };
}

function loadCsvDir(dir) {
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}-h3_\d+\.csv$/.test(f)).sort();
  for (const f of files) {
    const date = f.slice(0, 10);
    const lines = fs.readFileSync(path.join(dir, f), "utf8").trim().split(/\r?\n/);
    const header = lines.shift().split(",");
    const iH = header.indexOf("hex"), iG = header.indexOf("count_good_aircraft"), iB = header.indexOf("count_bad_aircraft");
    store.set(date, lines.map((l) => { const p = l.split(","); return makeRow(p[iH], +p[iG], +p[iB], date); }));
  }
  source = `csv:${dir}`;
}

const originalEnd = process.env.SAMPLE_END_DATE || addDays(isoDate(new Date()), -1);
let endDate = originalEnd;
const offsetOf = (date) => Math.round((Date.parse(originalEnd) - Date.parse(date)) / 86400000);
function buildSynthetic() {
  store.clear();
  for (let i = DAYS - 1; i >= 0; i--) {
    const date = addDays(endDate, -i);
    store.set(date, syntheticDay(date, offsetOf(date)));
  }
  refreshedAt = new Date().toISOString();
}

// Add one day (dev only). Hotspot timing stays anchored to the original end date.
function advanceOneDay() {
  endDate = addDays(endDate, 1);
  store.set(endDate, syntheticDay(endDate, offsetOf(endDate)));
  const first = [...store.keys()].sort()[0];
  if (store.size > DAYS) store.delete(first);
  refreshedAt = new Date().toISOString();
}

if (CSV_DIR) loadCsvDir(CSV_DIR); else buildSynthetic();

// ---- HTTP ----
const dates = () => [...store.keys()].sort();
function inBbox(r, b) { return r.lon >= b[0] && r.lat >= b[1] && r.lon <= b[2] && r.lat <= b[3]; }
function parseBbox(s) {
  const p = String(s).split(",").map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isFinite(x))) throw httpErr(400, "bbox must be minLon,minLat,maxLon,maxLat");
  return p;
}
function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }
const LEVEL_RANK = { low: 0, medium: 1, high: 2 };

function filterRows(rows, q) {
  let out = rows;
  if (q.get("region")) {
    const reg = REGIONS.find((r) => r.id === q.get("region"));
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

function route(req, url) {
  const q = url.searchParams;
  const p = url.pathname.replace(/\/+$/, "");
  if (req.method === "POST" && p === "/v1/_dev/advance") {
    if (CSV_DIR) throw httpErr(400, "advance only works in synthetic mode");
    advanceOneDay();
    return { ok: true, latest_date: endDate };
  }
  if (req.method !== "GET") throw httpErr(405, "method not allowed");
  if (p === "/v1/status") {
    const ds = dates();
    return { source, resolution: RES, latest_date: ds.at(-1), earliest_date: ds[0], days: ds.length, refreshed_at: refreshedAt,
      thresholds: { medium_pct: 2, high_pct: 10 }, synthetic: source === "synthetic" };
  }
  if (p === "/v1/regions") return { regions: REGIONS };
  if (p === "/v1/dates") return { dates: dates().map((d) => ({ date: d, hexes: store.get(d).length })) };
  if (p === "/v1/interference") {
    const date = q.get("date") || dates().at(-1);
    const rows = store.get(date);
    if (!rows) throw httpErr(404, `no data for ${date}`);
    const out = filterRows(rows, q);
    const limit = Math.min(Number(q.get("limit") || 5000), 20000);
    const offset = Number(q.get("offset") || 0);
    const page = out.slice(offset, offset + limit);
    return { date, resolution: RES, total: out.length, offset, limit, has_more: offset + limit < out.length, hexes: page };
  }
  const m = p.match(/^\/v1\/interference\/([0-9a-f]{15})\/history$/);
  if (m) {
    const h3 = m[1];
    const ds = dates();
    const from = q.get("from") || ds[0], to = q.get("to") || ds.at(-1);
    const days = ds.filter((d) => d >= from && d <= to).map((d) => store.get(d).find((r) => r.h3 === h3)).filter(Boolean)
      .map(({ date, aircraft, bad_aircraft, bad_pct, level }) => ({ date, aircraft, bad_aircraft, bad_pct, level }));
    return { h3, from, to, days };
  }
  throw httpErr(404, "not found");
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  let status = 200, body;
  try {
    if (API_KEY && req.headers.authorization !== `Bearer ${API_KEY}`) throw httpErr(401, "missing or bad API key");
    body = route(req, url);
  } catch (e) {
    status = e.status || 500;
    body = { error: e.message };
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
});

server.listen(PORT, () => {
  const ds = dates();
  console.log(`gpsjam sample API on http://localhost:${PORT} source=${source} res=${RES} days=${ds.length} (${ds[0]}..${ds.at(-1)}) hexes/day=${store.get(ds.at(-1))?.length}`);
});
