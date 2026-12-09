// Live GPS interference feed built from public ADS-B aggregator data.
//
// Every sweep it queries a grid of point+radius circles covering the configured
// areas (1 request per second by default), and for every ADS-B aircraft records
// whether its reported navigation accuracy (NACp) is degraded. Per UTC day, per
// H3 cell, an aircraft counts once: "bad" if any of its reports in that cell
// that day had NACp below the threshold (the gpsjam.org method). The result is
// served with the same API as the synthetic feed (../spec/gpsjam-openapi.yaml).
//
// Data terms: adsb.fi and adsb.lol open data are free for NON-COMMERCIAL use.
// Use a licensed source (ADSB_URL_TEMPLATE) before any commercial delivery.
//
// Env (all optional):
//   PORT=8787  FEED_API_KEY=<key clients must send as Bearer>
//   ADSB_SOURCE=adsbfi | adsblol | airplaneslive        (default adsbfi)
//   ADSB_URL_TEMPLATE=https://host/path/{lat}/{lon}/{dist}  overrides ADSB_SOURCE; {dist} in NM
//   ADSB_HEADERS='{"api-auth":"..."}'                   extra request headers (JSON)
//   ADSB_AREAS=baltic,nordic,black-sea,east-med,middle-east  region ids, or bboxes "minLon,minLat,maxLon,maxLat;..."
//   ADSB_RADIUS_NM=250   ADSB_RATE_MS=1100   ADSB_SWEEP_EVERY_S=300
//   H3_RES=4             NACP_BAD_BELOW=8    COUNT_LOST_POSITION=1
//   ADSB_DB=./data/adsb.sqlite   RETENTION_DAYS=60   INCLUDE_TODAY=1
//   ADSB_SWEEPS=0        stop after N sweeps (tests); 0 = run forever
//   LIVE_RETENTION_MIN=360  minutes of per-sweep observations kept for the live window (/v1/live)
//
// Besides the per-day table, every sweep is also kept with its timestamp for
// LIVE_RETENTION_MIN minutes. /v1/live aggregates the last N minutes the same
// way (an aircraft is "bad" in a cell if any of its reports there in the window
// had low NACp), so clients can show what is happening now, not the whole day.

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { latLngToCell } from "h3-js";
import { REGIONS, makeRow, serve } from "./api.mjs";

const env = process.env;
const PORT = Number(env.PORT || 8787);
const SOURCES = {
  adsbfi: "https://opendata.adsb.fi/api/v2/lat/{lat}/lon/{lon}/dist/{dist}",
  adsblol: "https://api.adsb.lol/v2/point/{lat}/{lon}/{dist}",
  airplaneslive: "https://api.airplanes.live/v2/point/{lat}/{lon}/{dist}",
};
const TEMPLATE = env.ADSB_URL_TEMPLATE || SOURCES[env.ADSB_SOURCE || "adsbfi"];
if (!TEMPLATE) throw new Error(`unknown ADSB_SOURCE ${env.ADSB_SOURCE}; use adsbfi, adsblol, airplaneslive or set ADSB_URL_TEMPLATE`);
const EXTRA_HEADERS = env.ADSB_HEADERS ? JSON.parse(env.ADSB_HEADERS) : {};
const RADIUS_NM = Number(env.ADSB_RADIUS_NM || 250);
const RATE_MS = Number(env.ADSB_RATE_MS || 1100);
const SWEEP_EVERY_S = Number(env.ADSB_SWEEP_EVERY_S || 300);
const RES = Number(env.H3_RES || 4);
const NACP_BAD_BELOW = Number(env.NACP_BAD_BELOW || 8);
const COUNT_LOST = env.COUNT_LOST_POSITION !== "0";
const RETENTION_DAYS = Number(env.RETENTION_DAYS || 60);
const INCLUDE_TODAY = env.INCLUDE_TODAY !== "0";
const MAX_SWEEPS = Number(env.ADSB_SWEEPS || 0);
const DB_PATH = path.resolve(env.ADSB_DB || "./data/adsb.sqlite");
const LIVE_RETENTION_MIN = Number(env.LIVE_RETENTION_MIN || 360);

// ---------------------------------------------------------------- query grid

function parseAreas(spec) {
  return spec.split(/[;]/).flatMap((part) => {
    part = part.trim();
    if (!part) return [];
    if (/^-?\d/.test(part)) {
      const b = part.split(",").map(Number);
      if (b.length !== 4 || b.some((x) => !Number.isFinite(x))) throw new Error(`bad bbox ${part}`);
      return [b];
    }
    return part.split(",").map((id) => {
      const r = REGIONS.find((x) => x.id === id.trim());
      if (!r) throw new Error(`unknown region ${id}`);
      return r.bbox;
    });
  });
}

export function gridPoints(bboxes, radiusNm) {
  const rKm = radiusNm * 1.852;
  const stepKm = rKm * 1.3; // square grid with spacing < r*sqrt(2) leaves no gaps
  const seen = new Set();
  const pts = [];
  for (const [w, s, e, n] of bboxes) {
    const dLat = stepKm / 111;
    for (let lat = s + dLat / 2; lat < n + dLat / 2; lat += dLat) {
      const dLon = stepKm / (111 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
      for (let lon = w + dLon / 2; lon < e + dLon / 2; lon += dLon) {
        const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
        if (!seen.has(key)) { seen.add(key); pts.push([+lat.toFixed(3), +lon.toFixed(3)]); }
      }
    }
  }
  return pts;
}

const AREAS = parseAreas(env.ADSB_AREAS || "baltic,nordic,black-sea,east-med,middle-east");
const POINTS = gridPoints(AREAS, RADIUS_NM);

// ---------------------------------------------------------------- storage

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS obs (
  date TEXT NOT NULL, h3 TEXT NOT NULL, icao TEXT NOT NULL,
  bad INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (date, h3, icao)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS live_obs (
  ts INTEGER NOT NULL, h3 TEXT NOT NULL, icao TEXT NOT NULL, bad INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS live_obs_ts ON live_obs(ts);`);
const upsert = db.prepare(`INSERT INTO obs (date, h3, icao, bad, n) VALUES (?, ?, ?, ?, 1)
  ON CONFLICT(date, h3, icao) DO UPDATE SET bad = MAX(bad, excluded.bad), n = n + 1`);
const insertLive = db.prepare(`INSERT INTO live_obs (ts, h3, icao, bad) VALUES (?, ?, ?, ?)`);
const setMeta = db.prepare(`INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)`);
const getMeta = (k) => db.prepare(`SELECT v FROM meta WHERE k = ?`).get(k)?.v ?? null;

const today = () => new Date().toISOString().slice(0, 10);
const dayCache = new Map();

function datesWithData() {
  const ds = db.prepare(`SELECT DISTINCT date FROM obs ORDER BY date`).all().map((r) => r.date);
  return INCLUDE_TODAY ? ds : ds.filter((d) => d < today());
}

function dayRows(date) {
  const cached = dayCache.get(date);
  if (cached) return cached;
  const rows = db
    .prepare(`SELECT h3, SUM(bad = 0) AS good, SUM(bad) AS bad, SUM(n) AS n FROM obs WHERE date = ? GROUP BY h3`)
    .all(date)
    .map((r) => makeRow(r.h3, Number(r.good), Number(r.bad), date, Number(r.n)));
  if (!rows.length) return undefined;
  if (date < today()) dayCache.set(date, rows); // only finished days are immutable
  return rows;
}

function hexHistory(h3, from, to) {
  return db
    .prepare(`SELECT date, SUM(bad = 0) AS good, SUM(bad) AS bad, SUM(n) AS n FROM obs WHERE h3 = ? AND date >= ? AND date <= ? GROUP BY date ORDER BY date`)
    .all(h3, from, to)
    .map((r) => makeRow(h3, Number(r.good), Number(r.bad), r.date, Number(r.n)));
}

/** Hexes for the last windowMin minutes of sweeps. */
function liveRows(windowMin) {
  const to = Date.now();
  const from = to - windowMin * 60_000;
  const date = new Date(to).toISOString().slice(0, 10);
  const rows = db
    .prepare(`SELECT h3, SUM(b = 0) AS good, SUM(b) AS bad, SUM(n) AS n
      FROM (SELECT h3, icao, MAX(bad) AS b, COUNT(*) AS n FROM live_obs WHERE ts >= ? GROUP BY h3, icao)
      GROUP BY h3`)
    .all(from)
    .map((r) => makeRow(r.h3, Number(r.good), Number(r.bad), date, Number(r.n)));
  const sweeps = Number(db.prepare(`SELECT COUNT(DISTINCT ts) AS s FROM live_obs WHERE ts >= ?`).get(from).s);
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), sweeps, rows };
}

// ---------------------------------------------------------------- collector

/** Classify one aircraft record from a readsb-style response. Returns [lat, lon, bad] or null. */
export function classify(ac, nacpBadBelow = NACP_BAD_BELOW, countLost = COUNT_LOST) {
  const type = String(ac.type ?? "adsb_icao");
  if (!type.startsWith("adsb")) return null; // MLAT/TIS-B positions carry no meaningful NACp
  if (typeof ac.lat === "number" && typeof ac.lon === "number") {
    if (typeof ac.nac_p !== "number") return null;
    if (typeof ac.seen_pos === "number" && ac.seen_pos > 60) return null;
    return [ac.lat, ac.lon, ac.nac_p < nacpBadBelow ? 1 : 0];
  }
  // Position lost (typical under heavy jamming): count at its last known position.
  const lp = ac.lastPosition;
  if (countLost && lp && typeof lp.lat === "number" && typeof lp.seen_pos === "number" && lp.seen_pos < 120) {
    return [lp.lat, lp.lon, 1];
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = { sweeps: 0, last_sweep_started: null, last_sweep_finished: null, last_sweep_aircraft: 0, last_sweep_errors: 0, last_error: null };

async function fetchPoint(lat, lon) {
  const url = TEMPLATE.replace("{lat}", lat).replace("{lon}", lon).replace("{dist}", RADIUS_NM);
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, {
      headers: { "user-agent": "gpsjam-feed/0.1", accept: "application/json", ...EXTRA_HEADERS },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 429 || res.status >= 500) {
      await sleep(5000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    const body = await res.json();
    return body.ac ?? body.aircraft ?? [];
  }
  throw new Error(`gave up after retries on ${new URL(url).host}`);
}

async function sweep() {
  stats.last_sweep_started = new Date().toISOString();
  const date = today();
  const sweepTs = Date.now(); // live_obs rows carry their sweep's start time
  const seen = new Set(); // icao|h3 already counted in this sweep (overlapping circles)
  let aircraft = 0, errors = 0;
  for (const [lat, lon] of POINTS) {
    const t0 = Date.now();
    try {
      const list = await fetchPoint(lat, lon);
      db.exec("BEGIN");
      for (const ac of list) {
        const c = classify(ac);
        if (!c || !ac.hex) continue;
        const h3 = latLngToCell(c[0], c[1], RES);
        const key = `${ac.hex}|${h3}`;
        if (seen.has(key)) continue;
        seen.add(key);
        upsert.run(date, h3, String(ac.hex).toLowerCase(), c[2]);
        insertLive.run(sweepTs, h3, String(ac.hex).toLowerCase(), c[2]);
        aircraft++;
      }
      db.exec("COMMIT");
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch { /* not in a transaction */ }
      errors++;
      stats.last_error = String(e.message ?? e);
    }
    const wait = RATE_MS - (Date.now() - t0);
    if (wait > 0) await sleep(wait);
  }
  db.prepare(`DELETE FROM obs WHERE date < ?`).run(new Date(Date.now() - RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10));
  db.prepare(`DELETE FROM live_obs WHERE ts < ?`).run(Date.now() - LIVE_RETENTION_MIN * 60_000);
  dayCache.delete(date);
  stats.sweeps++;
  stats.last_sweep_finished = new Date().toISOString();
  stats.last_sweep_aircraft = aircraft;
  stats.last_sweep_errors = errors;
  setMeta.run("last_sweep_finished", stats.last_sweep_finished);
  console.log(`[adsb] sweep ${stats.sweeps}: ${POINTS.length} queries, ${aircraft} aircraft-cells, ${errors} errors`);
}

async function loop() {
  for (;;) {
    const start = Date.now();
    await sweep();
    if (MAX_SWEEPS && stats.sweeps >= MAX_SWEEPS) return;
    const wait = SWEEP_EVERY_S * 1000 - (Date.now() - start);
    if (wait > 0) await sleep(wait);
  }
}

// ---------------------------------------------------------------- serve

if (import.meta.url === `file://${process.argv[1]}`) {
  serve(
    {
      dates: datesWithData,
      day: dayRows,
      history: hexHistory,
      live: liveRows,
      status: () => ({
        source: `adsb:${new URL(TEMPLATE).host}`,
        resolution: RES,
        refreshed_at: stats.last_sweep_finished ?? getMeta("last_sweep_finished"),
        synthetic: false,
        partial_today: INCLUDE_TODAY,
        nacp_bad_below: NACP_BAD_BELOW,
        query_points: POINTS.length,
        collector: stats,
        live: { available: true, max_window_min: LIVE_RETENTION_MIN, sweep_every_s: SWEEP_EVERY_S },
      }),
    },
    { port: PORT, apiKey: env.FEED_API_KEY || "", label: "adsb" }
  );
  console.log(`[adsb] ${POINTS.length} query points per sweep from ${new URL(TEMPLATE).host}, radius ${RADIUS_NM} NM, res ${RES}, NACp < ${NACP_BAD_BELOW} = bad`);
  loop().catch((e) => {
    console.error("[adsb] collector stopped:", e);
    process.exitCode = 1;
  });
}
