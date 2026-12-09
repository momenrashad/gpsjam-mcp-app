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
//   ADSB_CALLSIGN_URL_TEMPLATE=https://host/path/{callsign}   flight lookup by callsign (/v1/flight)
//   ADSB_HEX_URL_TEMPLATE=https://host/path/{hex}             flight lookup by ICAO 24-bit address
//     Both default to the ADSB_SOURCE's own endpoints. With a custom ADSB_URL_TEMPLATE and no
//     lookup template, /v1/flight answers from the aircraft seen in the last sweep.
//
// Besides the per-day table, every sweep is also kept with its timestamp for
// LIVE_RETENTION_MIN minutes. /v1/live aggregates the last N minutes the same
// way (an aircraft is "bad" in a cell if any of its reports there in the window
// had low NACp), so clients can show what is happening now, not the whole day.
//
// Each live row also keeps the aircraft's reported position, NACp, NIC,
// barometric and geometric altitude, speed and track (/v1/samples), which the
// spoofing-vs-jamming, source-estimate and pattern analyses need. Every sweep
// is also added to an hourly per-hex table kept for RETENTION_DAYS
// (/v1/hourly/profile), which the forecast uses for hour-of-day patterns.

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cellToLatLng, latLngToCell } from "h3-js";
import { REGIONS, makeRow, profileFrom, serve } from "./api.mjs";

const env = process.env;
const PORT = Number(env.PORT || 8787);
const SOURCES = {
  adsbfi: "https://opendata.adsb.fi/api/v2/lat/{lat}/lon/{lon}/dist/{dist}",
  adsblol: "https://api.adsb.lol/v2/point/{lat}/{lon}/{dist}",
  airplaneslive: "https://api.airplanes.live/v2/point/{lat}/{lon}/{dist}",
};
const LOOKUPS = {
  adsbfi: { callsign: "https://opendata.adsb.fi/api/v2/callsign/{callsign}", hex: "https://opendata.adsb.fi/api/v2/hex/{hex}" },
  adsblol: { callsign: "https://api.adsb.lol/v2/callsign/{callsign}", hex: "https://api.adsb.lol/v2/hex/{hex}" },
  airplaneslive: { callsign: "https://api.airplanes.live/v2/callsign/{callsign}", hex: "https://api.airplanes.live/v2/hex/{hex}" },
};
const TEMPLATE = env.ADSB_URL_TEMPLATE || SOURCES[env.ADSB_SOURCE || "adsbfi"];
const builtinLookup = env.ADSB_URL_TEMPLATE ? {} : LOOKUPS[env.ADSB_SOURCE || "adsbfi"] ?? {};
const CALLSIGN_TEMPLATE = env.ADSB_CALLSIGN_URL_TEMPLATE || builtinLookup.callsign || "";
const HEX_TEMPLATE = env.ADSB_HEX_URL_TEMPLATE || builtinLookup.hex || "";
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
CREATE INDEX IF NOT EXISTS live_obs_ts ON live_obs(ts);
CREATE TABLE IF NOT EXISTS hourly (
  date TEXT NOT NULL, hour INTEGER NOT NULL, h3 TEXT NOT NULL,
  obs INTEGER NOT NULL, bad INTEGER NOT NULL,
  PRIMARY KEY (date, hour, h3)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS hourly_sweeps (date TEXT NOT NULL, hour INTEGER NOT NULL, sweeps INTEGER NOT NULL, PRIMARY KEY (date, hour)) WITHOUT ROWID;`);
// Per-aircraft detail columns for /v1/samples (added to databases created before them).
const LIVE_DETAIL = { lat: "REAL", lon: "REAL", nacp: "INTEGER", nic: "INTEGER", alt_baro: "INTEGER", alt_geom: "INTEGER", gs: "REAL", track: "REAL", lost: "INTEGER" };
{
  const have = new Set(db.prepare(`PRAGMA table_info(live_obs)`).all().map((c) => c.name));
  for (const [col, type] of Object.entries(LIVE_DETAIL)) if (!have.has(col)) db.exec(`ALTER TABLE live_obs ADD COLUMN ${col} ${type}`);
}
const upsert = db.prepare(`INSERT INTO obs (date, h3, icao, bad, n) VALUES (?, ?, ?, ?, 1)
  ON CONFLICT(date, h3, icao) DO UPDATE SET bad = MAX(bad, excluded.bad), n = n + 1`);
const insertLive = db.prepare(`INSERT INTO live_obs (ts, h3, icao, bad, lat, lon, nacp, nic, alt_baro, alt_geom, gs, track, lost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const upsertHourly = db.prepare(`INSERT INTO hourly (date, hour, h3, obs, bad) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(date, hour, h3) DO UPDATE SET obs = obs + excluded.obs, bad = bad + excluded.bad`);
const bumpHourlySweeps = db.prepare(`INSERT INTO hourly_sweeps (date, hour, sweeps) VALUES (?, ?, 1)
  ON CONFLICT(date, hour) DO UPDATE SET sweeps = sweeps + 1`);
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

/** Per-aircraft observations in the last windowMin minutes inside bbox (for spoofing/source/pattern analysis). */
const cellCentre = new Map();
function centreOf(h3) {
  let c = cellCentre.get(h3);
  if (!c) {
    c = cellToLatLng(h3);
    if (cellCentre.size > 200_000) cellCentre.clear();
    cellCentre.set(h3, c);
  }
  return c;
}
function samples({ windowMin, bbox, limit }) {
  const to = Date.now();
  const from = to - windowMin * 60_000;
  const [w, s, e, n] = bbox ?? [-180, -90, 180, 90];
  // Rows from before the detail columns existed have no position: use the cell centre.
  const rows = db
    .prepare(`SELECT ts, icao, h3, bad, lat, lon, nacp, nic, alt_baro, alt_geom, gs, track, lost FROM live_obs WHERE ts >= ? ORDER BY ts`)
    .all(from);
  const out = [];
  let total = 0;
  for (const r of rows) {
    let lat = r.lat, lon = r.lon, approx = false;
    if (lat === null || lon === null) { [lat, lon] = centreOf(r.h3); approx = true; }
    if (lon < w || lat < s || lon > e || lat > n) continue;
    total++;
    if (out.length >= limit) continue;
    out.push({
      ts: new Date(Number(r.ts)).toISOString(), icao: r.icao, h3: r.h3, bad: Number(r.bad),
      lat: +Number(lat).toFixed(4), lon: +Number(lon).toFixed(4), ...(approx ? { approx: true } : {}),
      nacp: r.nacp, nic: r.nic, alt_baro: r.alt_baro, alt_geom: r.alt_geom, gs: r.gs, track: r.track, lost: r.lost === null ? null : Number(r.lost),
    });
  }
  const sweeps = Number(db.prepare(`SELECT COUNT(DISTINCT ts) AS s FROM live_obs WHERE ts >= ?`).get(from).s);
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), sweeps, total, samples: out };
}

/** Hour-of-day profile per hex over the last `days` days (for the forecast). */
function hourlyProfile({ bbox, days, minObs, halfLifeDays }) {
  const fromDate = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const [w, s, e, n] = bbox ?? [-180, -90, 180, 90];
  const sweeps = db.prepare(`SELECT date, hour, sweeps FROM hourly_sweeps WHERE date >= ? ORDER BY date, hour`).all(fromDate);
  const rows = db.prepare(`SELECT date, hour, h3, obs, bad FROM hourly WHERE date >= ?`).all(fromDate);
  return profileFrom(rows, sweeps, { w, s, e, n, minObs, centre: centreOf, halfLifeDays });
}

// The hourly table starts with this version: seed it once from the live rows still kept.
if (getMeta("hourly_backfilled") === null) {
  const rows = db.prepare(`SELECT ts, h3, COUNT(*) AS obs, SUM(bad) AS bad FROM live_obs GROUP BY ts, h3`).all();
  const tsSeen = new Set();
  db.exec("BEGIN");
  for (const r of rows) {
    const d = new Date(Number(r.ts));
    upsertHourly.run(d.toISOString().slice(0, 10), d.getUTCHours(), r.h3, Number(r.obs), Number(r.bad));
    if (!tsSeen.has(r.ts)) { tsSeen.add(r.ts); bumpHourlySweeps.run(d.toISOString().slice(0, 10), d.getUTCHours()); }
  }
  setMeta.run("hourly_backfilled", new Date().toISOString());
  db.exec("COMMIT");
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

/** Per-aircraft detail kept with each live row (for /v1/samples). */
export function detailOf(ac) {
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const hasPos = typeof ac.lat === "number" && typeof ac.lon === "number";
  const lp = ac.lastPosition;
  const lat = hasPos ? ac.lat : lp?.lat, lon = hasPos ? ac.lon : lp?.lon;
  return {
    lat: typeof lat === "number" ? +lat.toFixed(4) : null,
    lon: typeof lon === "number" ? +lon.toFixed(4) : null,
    nacp: num(ac.nac_p), nic: num(ac.nic),
    alt_baro: num(ac.alt_baro) === null ? null : Math.round(ac.alt_baro),
    alt_geom: num(ac.alt_geom) === null ? null : Math.round(ac.alt_geom),
    gs: num(ac.gs), track: num(ac.track) ?? num(ac.true_heading),
    lost: hasPos ? 0 : 1,
  };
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
  const hourAgg = new Map(); // h3 -> [obs, bad] for the hourly table
  let aircraft = 0, errors = 0;
  for (const [lat, lon] of POINTS) {
    const t0 = Date.now();
    try {
      const list = await fetchPoint(lat, lon);
      db.exec("BEGIN");
      for (const ac of list) {
        remember(ac);
        const c = classify(ac);
        if (!c || !ac.hex) continue;
        const h3 = latLngToCell(c[0], c[1], RES);
        const key = `${ac.hex}|${h3}`;
        if (seen.has(key)) continue;
        seen.add(key);
        upsert.run(date, h3, String(ac.hex).toLowerCase(), c[2]);
        const d = detailOf(ac);
        insertLive.run(sweepTs, h3, String(ac.hex).toLowerCase(), c[2], d.lat, d.lon, d.nacp, d.nic, d.alt_baro, d.alt_geom, d.gs, d.track, d.lost);
        const agg = hourAgg.get(h3) ?? [0, 0];
        agg[0]++; agg[1] += c[2];
        hourAgg.set(h3, agg);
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
  const hour = new Date(sweepTs).getUTCHours();
  db.exec("BEGIN");
  for (const [h3, [obs, bad]] of hourAgg) upsertHourly.run(date, hour, h3, obs, bad);
  bumpHourlySweeps.run(date, hour);
  db.exec("COMMIT");
  const cutDate = new Date(Date.now() - RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
  db.prepare(`DELETE FROM obs WHERE date < ?`).run(cutDate);
  db.prepare(`DELETE FROM hourly WHERE date < ?`).run(cutDate);
  db.prepare(`DELETE FROM hourly_sweeps WHERE date < ?`).run(cutDate);
  db.prepare(`DELETE FROM live_obs WHERE ts < ?`).run(Date.now() - LIVE_RETENTION_MIN * 60_000);
  dayCache.delete(date);
  forgetOld();
  stats.sweeps++;
  stats.last_sweep_finished = new Date().toISOString();
  stats.last_sweep_aircraft = aircraft;
  stats.last_sweep_errors = errors;
  setMeta.run("last_sweep_finished", stats.last_sweep_finished);
  console.log(`[adsb] sweep ${stats.sweeps}: ${POINTS.length} queries, ${aircraft} aircraft-cells, ${errors} errors`);
}

// ---------------------------------------------------------------- flight lookup (/v1/flight)

// Aircraft seen in recent sweeps, by hex and by callsign. Fallback for /v1/flight
// when the source has no lookup endpoint or the lookup fails.
const recent = new Map(); // hex -> { ac, at }
function remember(ac) {
  if (ac?.hex) recent.set(String(ac.hex).toLowerCase(), { ac, at: Date.now() });
}
function forgetOld(maxAgeMs = 15 * 60_000) {
  const cut = Date.now() - maxAgeMs;
  for (const [k, v] of recent) if (v.at < cut) recent.delete(k);
}

/** Normalise a readsb-style aircraft record for /v1/flight. */
export function flightState(ac, nacpBadBelow = NACP_BAD_BELOW, extraAgeS = 0) {
  const hasPos = typeof ac.lat === "number" && typeof ac.lon === "number";
  const lp = ac.lastPosition;
  const lost = !hasPos && !!lp && typeof lp.lat === "number";
  const nacp = typeof ac.nac_p === "number" ? ac.nac_p : null;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const isAdsb = String(ac.type ?? "adsb_icao").startsWith("adsb");
  return {
    hex: String(ac.hex ?? "").toLowerCase(),
    callsign: String(ac.flight ?? "").trim().toUpperCase(),
    registration: ac.r || undefined,
    type: ac.t || undefined,
    lat: hasPos ? ac.lat : lost ? lp.lat : null,
    lon: hasPos ? ac.lon : lost ? lp.lon : null,
    position_age_s: hasPos ? (num(ac.seen_pos) ?? 0) + extraAgeS : lost ? (num(lp.seen_pos) ?? 0) + extraAgeS : undefined,
    position_lost: lost,
    alt_baro: ac.alt_baro,
    gs: num(ac.gs),
    track: num(ac.track) ?? num(ac.true_heading) ?? num(ac.mag_heading),
    nac_p: nacp ?? undefined,
    nic: num(ac.nic),
    source_type: ac.type,
    degraded: lost || (isAdsb && nacp !== null && nacp < nacpBadBelow),
    on_ground: ac.alt_baro === "ground",
    squawk: ac.squawk || undefined,
  };
}

async function lookupUpstream(template, key, value) {
  const url = template.replace(`{${key}}`, encodeURIComponent(value));
  const res = await fetch(url, {
    headers: { "user-agent": "gpsjam-feed/0.1", accept: "application/json", ...EXTRA_HEADERS },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  const body = await res.json();
  return body.ac ?? body.aircraft ?? [];
}

const lookupCache = new Map(); // key -> { at, value }
const recentTrack = db.prepare(`SELECT ts, h3, MAX(bad) AS bad FROM live_obs WHERE icao = ? AND ts >= ? GROUP BY ts, h3 ORDER BY ts`);

async function flight({ callsign, hex, windowMin }) {
  const key = callsign ? `c:${callsign}` : `h:${hex}`;
  const hit = lookupCache.get(key);
  let found, source, note;
  if (hit && Date.now() - hit.at < 10_000) ({ found, source, note } = hit.value);
  else {
    const template = callsign ? CALLSIGN_TEMPLATE : HEX_TEMPLATE;
    if (template) {
      try {
        found = (await lookupUpstream(template, callsign ? "callsign" : "hex", callsign || hex)).map((ac) => flightState(ac));
        source = `adsb:${new URL(template).host}`;
      } catch (e) {
        note = `live lookup failed (${e.message}); answered from the last sweep`;
      }
    }
    if (!found) {
      found = [...recent.values()]
        .filter(({ ac }) => (callsign ? String(ac.flight ?? "").trim().toUpperCase() === callsign : String(ac.hex).toLowerCase() === hex.replace("~", "")))
        .map(({ ac, at }) => flightState(ac, NACP_BAD_BELOW, Math.round((Date.now() - at) / 1000)));
      source = "last-sweep";
      if (!template) note = "no lookup endpoint for this source; answered from aircraft seen in the last sweep (covered areas only)";
    }
    lookupCache.set(key, { at: Date.now(), value: { found, source, note } });
    if (lookupCache.size > 500) lookupCache.delete(lookupCache.keys().next().value);
  }
  const from = Date.now() - windowMin * 60_000;
  const aircraft = found.map((a) => ({
    ...a,
    recent_track: recentTrack.all(a.hex, from).map((r) => {
      const [lat, lon] = cellToLatLng(r.h3);
      return { ts: new Date(Number(r.ts)).toISOString(), h3: r.h3, lat: +lat.toFixed(4), lon: +lon.toFixed(4), bad: !!Number(r.bad) };
    }),
  }));
  return { source, aircraft, ...(note ? { note } : {}) };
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
      flight,
      samples,
      hourlyProfile,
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
        samples: { available: true, max_window_min: LIVE_RETENTION_MIN },
        hourly: { available: true, retention_days: RETENTION_DAYS },
        flight_lookup: { callsign: CALLSIGN_TEMPLATE ? new URL(CALLSIGN_TEMPLATE).host : "last-sweep", hex: HEX_TEMPLATE ? new URL(HEX_TEMPLATE).host : "last-sweep" },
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
