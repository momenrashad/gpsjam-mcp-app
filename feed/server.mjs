// GPS interference feed: synthetic (default) or gpsjam-style CSV files.
// For live data from public ADS-B aggregators use adsb.mjs instead.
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

import fs from "node:fs";
import path from "node:path";
import { latLngToCell, cellToLatLng, gridDisk, polygonToCells, greatCircleDistance } from "h3-js";
import { makeRow, serve } from "./api.mjs";

const PORT = Number(process.env.PORT || 8787);
const DAYS = Number(process.env.SAMPLE_DAYS || 45);
const RES = Number(process.env.SAMPLE_RES || 3);
const API_KEY = process.env.SAMPLE_API_KEY || "";
const CSV_DIR = process.env.GPSJAM_CSV_DIR || "";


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

// ---- data store: Map<date, Array<row>> ----
const store = new Map();
let refreshedAt = new Date().toISOString();
let source = "synthetic";
let csvRes = null;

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
    rows.push(makeRow(h3, aircraft - bad, bad, date, aircraft * (1 + Math.round(r1 * 40))));
  }
  return rows;
}


function loadCsvDir(dir) {
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}-h3_\d+\.csv$/.test(f)).sort();
  for (const f of files) {
    const date = f.slice(0, 10);
    csvRes = Number(f.match(/h3_(\d+)/)[1]);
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

// Synthetic live window: the latest day's pattern with aircraft counts scaled to
// the window length (busy cells keep a few aircraft even in short windows).
function syntheticLive(windowMin) {
  const to = Date.now();
  const latest = dates().at(-1);
  const scale = Math.min(1, windowMin / 240);
  const rows = (store.get(latest) ?? []).map((r) => {
    const aircraft = Math.max(1, Math.round(r.aircraft * scale));
    const bad = Math.round((aircraft * r.bad_pct) / 100);
    return makeRow(r.h3, aircraft - bad, bad, new Date(to).toISOString().slice(0, 10), aircraft * 4);
  });
  return { from: new Date(to - windowMin * 60_000).toISOString(), to: new Date(to).toISOString(), sweeps: Math.max(1, Math.round(windowMin / 5)), rows };
}

// Synthetic flights for /v1/flight (development only): one heading into the
// Kaliningrad hotspot, one inside it with degraded integrity, one in clear air.
const SYN_FLIGHTS = [
  { hex: "5f0101", flight: "SYN101", r: "SY-NAA", t: "A320", lat: 58.6, lon: 23.4, alt_baro: 36000, gs: 450, track: 212, nac_p: 9, nic: 8, type: "adsb_icao", seen_pos: 1 },
  { hex: "5f0102", flight: "SYN102", r: "SY-NAB", t: "B738", lat: 54.8, lon: 20.4, alt_baro: 34000, gs: 430, track: 30, nac_p: 3, nic: 0, type: "adsb_icao", seen_pos: 1 },
  { hex: "5f0103", flight: "SYN103", r: "SY-NAC", t: "A321", lat: 47.0, lon: 0.5, alt_baro: 38000, gs: 460, track: 270, nac_p: 10, nic: 8, type: "adsb_icao", seen_pos: 1 },
];
async function syntheticFlight({ callsign, hex }) {
  const aircraft = SYN_FLIGHTS.filter((a) => (callsign ? a.flight === callsign : a.hex === hex.replace("~", ""))).map((a) => ({
    hex: a.hex, callsign: a.flight, registration: a.r, type: a.t, lat: a.lat, lon: a.lon, position_age_s: 1, position_lost: false,
    alt_baro: a.alt_baro, gs: a.gs, track: a.track, nac_p: a.nac_p, nic: a.nic, source_type: a.type, degraded: a.nac_p < 8, on_ground: false, recent_track: [],
  }));
  return { source: "synthetic", aircraft, note: "synthetic development flights: SYN101, SYN102, SYN103" };
}

// ---- HTTP ----
const dates = () => [...store.keys()].sort();
serve(
  {
    dates,
    day: (d) => store.get(d),
    live: CSV_DIR ? undefined : syntheticLive,
    flight: CSV_DIR ? undefined : syntheticFlight,
    status: () => ({
      source, resolution: CSV_DIR ? csvRes : RES, refreshed_at: refreshedAt, synthetic: source === "synthetic",
      live: { available: !CSV_DIR, max_window_min: 1440 },
    }),
    dev: CSV_DIR ? {} : { "/v1/_dev/advance": () => { advanceOneDay(); return { ok: true, latest_date: endDate }; } },
  },
  { port: PORT, apiKey: API_KEY, label: source }
);
