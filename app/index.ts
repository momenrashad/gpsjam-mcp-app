import { MCPServer } from "mcp-use";
import { z } from "zod";
import { BASE_URL, cli, feedStatus, flags, regions } from "./src/cli.js";
import { registerEvents, Scheduler } from "./src/events.js";
import { webhookTargets } from "./src/webhooks.js";
import { buildOAuth, oauthEnabled, type GpsjamUser } from "./src/auth.js";

// Docker Compose passes unset variables as "", which mcp-use would read as a (bad) URL.
if (!process.env.MCP_URL) delete process.env.MCP_URL;

// Refuse to serve a public origin with no sign-in at all, unless explicitly allowed.
{
  const pub = process.env.MCP_URL && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(process.env.MCP_URL);
  if (pub && !oauthEnabled() && !process.env.GPSJAM_MCP_TOKEN && process.env.GPSJAM_ALLOW_PUBLIC_NO_AUTH !== "1") {
    throw new Error(`MCP_URL is public (${process.env.MCP_URL}) but no sign-in is configured. Set GPSJAM_GITHUB_CLIENT_ID (+ secret and GPSJAM_ALLOWED_GITHUB_USERS) or GPSJAM_MCP_TOKEN, or GPSJAM_ALLOW_PUBLIC_NO_AUTH=1.`);
  }
}

// GitHub sign-in (OAuth) when GPSJAM_GITHUB_CLIENT_ID is set; see docs/SETUP.md "Public HTTPS".
const oauth = oauthEnabled() ? buildOAuth() : undefined;

const server = new MCPServer<GpsjamUser>({
  // undefined when sign-in is off: mcp-use then serves without OAuth (the type only models the on case).
  oauth: oauth as NonNullable<typeof oauth>,
  name: "gpsjam",
  title: "GPS Jamming Monitor",
  version: "0.1.0",
  description: "GPS/GNSS interference monitoring and analysis from ADS-B integrity data: maps, trends, route checks, watched areas, events and skills.",
  instructions: [
    "GPS interference index on an H3 hex grid, live (the last few minutes of ADS-B sweeps, the default for jam_current and jam_hotspots) and per UTC day (history, trends, routes). A hex's level is the share of aircraft reporting low position integrity: low < 2%, medium 2-10%, high > 10%.",
    "Low integrity is an interference indicator, not proof of jamming (spoofing and avionics faults look the same); say so when reporting, and mention aircraft counts.",
    "Start with jam_hotspots or jam_current for 'where is jamming now', jam_trend for 'what changed', route_exposure for flight routes, airport_status for one airport (ICAO or IATA), flight_check for one flight by ADS-B callsign, and watch_* for alerting.",
    "For alerts, subscribe to the MCP Events jamming.threshold_crossed / jamming.new_hotspot / forecast.risk_rising, or poll jam_events_since.",
    "For causes use spoofing_vs_jamming (type), source_estimate (rough location with an error circle), jam_pattern (steady, intermittent, moving) and area_context (published advisories and GNSS NOTAMs). For the future use jam_forecast and route_forecast, and always quote their reliability.",
    "Never say who is behind interference (a state, military or anyone else): the data shows the effect on aircraft, not the transmitter or its operator.",
    "Skills: jamming-daily-brief, jamming-incident-triage, route-risk-check, preflight-briefing (NOTAM-style brief for a route), jamming-cause-analysis and jamming-forecast describe the standard workflows.",
  ].join(" "),
  icons: [{ src: "icon.svg", mimeType: "image/svg+xml", sizes: ["512x512"] }],
  events: {
    pollIntervalMs: 60_000,
  },
});

// Optional shared-secret auth for the MCP endpoint (Phase 5 hardening).
// Set GPSJAM_MCP_TOKEN and clients must send "Authorization: Bearer <token>".
// View assets and the landing page stay public; only MCP requests are checked.
// For multi-user deployments use an mcp-use OAuth provider instead.
const mcpToken = process.env.GPSJAM_MCP_TOKEN ?? "";
if (mcpToken && oauth) console.warn("[auth] GitHub sign-in is on; GPSJAM_MCP_TOKEN is ignored");
if (mcpToken && !oauth) {
  server.use("/mcp", async (c, next) => {
    if (c.req.method === "POST" && c.req.header("authorization") !== `Bearer ${mcpToken}`) {
      return c.json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null }, 401);
    }
    await next();
  });
}

// ------------------------------------------------------------------ schemas

const level = z.enum(["low", "medium", "high"]);
const bbox = z.array(z.number()).describe("[minLon, minLat, maxLon, maxLat]");
const hex = z.object({
  h3: z.string(),
  date: z.string(),
  lat: z.number(),
  lon: z.number(),
  aircraft: z.number(),
  bad_aircraft: z.number(),
  bad_pct: z.number(),
  level,
});
const hotspot = z.object({
  id: z.string(),
  status: z.enum(["new", "persistent"]),
  lat: z.number(),
  lon: z.number(),
  hexes: z.number(),
  high_hexes: z.number(),
  max_bad_pct: z.number(),
  mean_bad_pct: z.number(),
  aircraft: z.number(),
  first_seen: z.string(),
  days_active_in_lookback: z.number(),
  score: z.number(),
  bbox,
  region: z.string().optional(),
  worst_h3: z.string(),
});
const routeSample = z.object({
  lat: z.number(),
  lon: z.number(),
  km_from_start: z.number(),
  level: z.string(),
  bad_pct: z.number(),
  h3: z.string().optional(),
});
const airportInfo = z.object({
  icao: z.string().optional(),
  iata: z.string().optional(),
  name: z.string(),
  city: z.string().optional(),
  country: z.string().optional(),
  lat: z.number(),
  lon: z.number(),
});
const mapOutput = z.object({
  mode: z.enum(["current", "hotspots", "route", "airport", "flight", "forecast", "analysis"]),
  title: z.string(),
  area: z.string(),
  date: z.string(),
  live: z.boolean().optional().describe("True when the map shows the live window, not a whole UTC day"),
  window_min: z.number().optional().describe("Live window length in minutes"),
  window_from: z.string().optional(),
  window_to: z.string().optional(),
  sweeps: z.number().optional().describe("Collector sweeps inside the live window"),
  note: z.string().optional(),
  refresh_sec: z.number().optional().describe("How often the view reloads a live map"),
  request: z.record(z.string(), z.any()).optional().describe("Arguments the view uses to refresh this map"),
  bbox: bbox.optional(),
  counts: z.object({ low: z.number(), medium: z.number(), high: z.number() }).optional(),
  hexes: z.array(hex),
  hotspots: z.array(hotspot).optional(),
  route: z
    .object({
      names: z.array(z.string()),
      length_km: z.number(),
      affected_route_pct: z.number(),
      risk: z.string(),
      samples: z.array(routeSample),
      segments: z.array(z.record(z.string(), z.any())),
      daily: z.array(z.object({ date: z.string(), affected_route_pct: z.number() })),
    })
    .optional(),
  airport: z
    .object({
      info: airportInfo,
      status: z.string().describe("affected (a high hex within the radius), watch (medium only), clear, no_data"),
      basis: z.string().describe("live or day: which summary the status comes from"),
      radius_km: z.number(),
      approach_km: z.number(),
      approach_level: z.string(),
      live: z.record(z.string(), z.any()).optional(),
      day: z.record(z.string(), z.any()),
      daily: z.array(z.record(z.string(), z.any())),
    })
    .optional(),
  flight: z
    .object({
      query: z.string(),
      verdict: z.string().describe("in_interference, approaching, clear, not_found or unknown"),
      reason: z.string(),
      source: z.string().optional(),
      basis: z.string().optional(),
      ahead_min: z.number(),
      aircraft: z.record(z.string(), z.any()).optional(),
      position: z.object({ lat: z.number(), lon: z.number() }).optional(),
      level_at_position: z.string().optional(),
      around: z.record(z.string(), z.any()).optional(),
      path_ahead: z.array(z.record(z.string(), z.any())),
      first_interference_ahead: z.record(z.string(), z.any()).optional(),
      recent_track: z.array(z.record(z.string(), z.any())),
      others: z.number().describe("Other aircraft that matched the query"),
    })
    .optional(),
  forecast: z
    .object({
      start: z.string(),
      hours: z.number(),
      reliability: z.string().describe("low, medium or high, from days of hourly history"),
      reliability_note: z.string(),
      hourly_history_days: z.number(),
      peak: z.record(z.string(), z.any()).optional(),
      series: z.array(z.record(z.string(), z.any())),
      route: z.record(z.string(), z.any()).optional().describe("route_forecast: departure, arrival, segments, endpoints"),
    })
    .optional()
    .describe("forecast mode: hex colours are probability bands (high = likely >= 60%, medium = possible 30-60%, low = below 30%)"),
  analysis: z
    .object({
      kind: z.enum(["interference_type", "source_estimate", "pattern"]),
      verdict: z.string().optional(),
      confidence: z.string().optional(),
      reason: z.string().optional(),
      sources: z.array(z.record(z.string(), z.any())).optional(),
      false_positions: z.array(z.record(z.string(), z.any())).optional(),
      patterns: z.array(z.record(z.string(), z.any())).optional(),
      indicators: z.record(z.string(), z.number()).optional(),
      caveat: z.string(),
    })
    .optional(),
  synthetic: z.boolean().describe("True when the data comes from the synthetic development feed"),
  basemap_style: z.string().optional().describe("MapLibre style URL for the view's basemap"),
});
const trendDay = z.object({
  date: z.string(),
  hexes: z.number(),
  medium_hexes: z.number(),
  high_hexes: z.number(),
  aircraft: z.number(),
  area_bad_pct: z.number(),
  affected_hex_pct: z.number(),
});
const baseline = z.object({ affected_hex_pct: z.number(), area_bad_pct: z.number(), days: z.number() });
const change = z.object({ affected_hex_pct: z.number().nullable(), area_bad_pct: z.number().nullable() });
const trendOutput = z.object({
  area: z.string(),
  date: z.string(),
  latest: trendDay.optional(),
  direction_vs_7d: z.string().optional(),
  baseline_7d: baseline.optional(),
  baseline_30d: baseline.optional(),
  change_pct_vs_7d: change.optional(),
  change_pct_vs_30d: change.optional(),
  series: z.array(trendDay),
  note: z.string().optional(),
  synthetic: z.boolean(),
});
const watch = z.object({
  id: z.string(),
  name: z.string(),
  bbox,
  polygon: z.array(z.array(z.number())).optional().describe("Geofence ring [[lon,lat],...] when the area was drawn as a polygon"),
  threshold_pct: z.number(),
  min_aircraft: z.number(),
  min_hexes: z.number(),
  created_at: z.string(),
  state: z.string().optional(),
  last_date: z.string().optional(),
  hexes_over: z.number(),
  area_bad_pct: z.number(),
});
const watchListOutput = z.object({
  watches: z.array(watch),
  regions: z.array(z.object({ id: z.string(), name: z.string(), bbox })),
  synthetic: z.boolean(),
});
const eventOut = z.object({
  seq: z.number(),
  eventId: z.string(),
  name: z.string(),
  timestamp: z.string(),
  data: z.record(z.string(), z.any()),
});

const polygonInput = z
  .string()
  .optional()
  .describe("Drawn area (geofence) as 'lat,lon;lat,lon;...' with 3+ points; hexes whose centre is inside count. Use instead of region/bbox/watch.");

const areaInput = {
  region: z.string().optional().describe("Region id, e.g. baltic, nordic, black-sea, east-med, middle-east, europe (see jam_status)"),
  bbox: z.string().optional().describe("Bounding box 'minLon,minLat,maxLon,maxLat'"),
  watch: z.string().optional().describe("Watched area id (see watch_list)"),
};

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

// The CSP the map view needs. With no tile domains the map draws a bundled
// world outline; set GPSJAM_BASEMAP_STYLE to a MapLibre style URL (for example
// https://tiles.openfreemap.org/styles/positron) and list its hosts here.
const basemapStyle = process.env.GPSJAM_BASEMAP_STYLE ?? "";
const basemapHosts = basemapStyle
  ? [...new Set([new URL(basemapStyle).origin, ...(process.env.GPSJAM_BASEMAP_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean)])]
  : [];
const basemap = () => (basemapStyle ? { basemap_style: basemapStyle } : {});
const mapView = (name: string, description: string) => ({
  name,
  description,
  prefersBorder: true,
  csp: { connectDomains: basemapHosts, resourceDomains: basemapHosts },
});

let syntheticCache: boolean | undefined;
async function isSynthetic() {
  if (syntheticCache === undefined) {
    try {
      syntheticCache = Boolean((await feedStatus()).synthetic);
    } catch {
      return false;
    }
  }
  return syntheticCache;
}

function result<T extends object>(data: T, text: string) {
  return { content: [{ type: "text" as const, text }], structuredContent: data };
}

function fail(e: unknown) {
  return { content: [{ type: "text" as const, text: String((e as Error)?.message ?? e) }], isError: true as const };
}

const levelSummary = (c?: { low: number; medium: number; high: number }) =>
  c ? `${c.high} high, ${c.medium} medium, ${c.low} low hexes` : "";

// ------------------------------------------------------------------ live window
// The feed keeps every collector sweep for a few hours (/v1/live). Maps and
// alerts use the last GPSJAM_LIVE_WINDOW_MIN minutes of it by default, so they
// show what is happening now rather than the whole UTC day so far.

const envNum = (name: string, dflt: number) => {
  const v = Number(process.env[name] ?? "");
  return process.env[name] !== undefined && process.env[name] !== "" && Number.isFinite(v) ? v : dflt;
};
const LIVE_WINDOW_MIN = envNum("GPSJAM_LIVE_WINDOW_MIN", 15);
const LIVE_MIN_AIRCRAFT = envNum("GPSJAM_LIVE_MIN_AIRCRAFT", 3);
const LIVE_CHECK_SEC = envNum("GPSJAM_LIVE_CHECK_SEC", 120);
const ALERTS_FROM_LIVE = LIVE_WINDOW_MIN > 0 && (process.env.GPSJAM_ALERTS_FROM ?? "live") !== "daily";
const LIVE_REFRESH_SEC = envNum("GPSJAM_LIVE_REFRESH_SEC", 60);

const windowInput = z
  .number()
  .int()
  .min(0)
  .max(360)
  .optional()
  .describe(`Live window in minutes. Default ${LIVE_WINDOW_MIN || 0} (${LIVE_WINDOW_MIN ? "the last minutes of collector sweeps" : "live is off"}). 0 = the whole UTC day so far. Ignored when date is given.`);

/** Window to use for a request: undefined = daily. */
function pickWindow(window_min: number | undefined, date: string | undefined) {
  if (date) return undefined;
  const w = window_min ?? LIVE_WINDOW_MIN;
  return w > 0 ? w : undefined;
}

const isLiveUnavailable = (e: unknown) => /no live window/i.test(String((e as Error)?.message ?? e));

/** Run a CLI map command on the live window, falling back to the stored day when the feed has no live data. */
async function liveOrDaily(args: string[], area: Record<string, any>, win: number | undefined) {
  if (win) {
    try {
      const r = await cli([...args, ...flags({ ...area, window_min: win, min_aircraft: LIVE_MIN_AIRCRAFT })]);
      if (r.sweeps > 0) return { r, note: undefined };
      const d = await cli([...args, ...flags(area)]);
      return { r: d, note: `No aircraft in the last ${win} minutes (the collector may be starting or down); showing the whole UTC day instead.` };
    } catch (e) {
      if (!isLiveUnavailable(e)) throw e;
      const d = await cli([...args, ...flags(area)]);
      return { r: d, note: "This feed has no live window; showing the whole UTC day." };
    }
  }
  return { r: await cli([...args, ...flags(area)]), note: undefined };
}

const liveMeta = (r: any) =>
  r.live
    ? { live: true, window_min: r.window_min, window_from: r.window_from, window_to: r.window_to, sweeps: r.sweeps, refresh_sec: LIVE_REFRESH_SEC }
    : { live: false };

const hhmm = (iso?: string) => (iso ? `${iso.slice(11, 16)} UTC` : "");
const whenText = (r: any) => (r.live ? `last ${r.window_min} min (to ${hhmm(r.window_to)}, ${r.sweeps} sweep(s))` : `UTC day ${r.date}`);

interface CurrentArgs { region?: string; bbox?: string; watch?: string; polygon?: string; min_level?: "low" | "medium" | "high"; date?: string; window_min?: number }
async function buildCurrent({ region, bbox, watch, polygon, min_level = "medium", date, window_min }: CurrentArgs) {
  const win = pickWindow(window_min, date);
  // Fetch low too so the map shows coverage; the agent text lists only >= min_level.
  const { r, note } = await liveOrDaily(["jam-current"], { region, bbox, watch, polygon, date, min_level: "low", limit: 0 }, win);
  const synthetic = await isSynthetic();
  const rank = { low: 0, medium: 1, high: 2 } as const;
  const hits = (r.hexes ?? []).filter((h: any) => rank[h.level as keyof typeof rank] >= rank[min_level]);
  const top = hits.slice(0, 15).map((h: any) => `${h.h3} (${h.lat},${h.lon}) ${h.level} ${h.bad_pct}% of ${h.aircraft} aircraft`);
  const data = {
    mode: "current" as const,
    title: `GPS interference, ${r.area}`,
    area: r.area,
    date: r.date,
    ...liveMeta(r),
    ...(note ? { note } : {}),
    request: { region, bbox, watch, polygon, min_level, window_min: win ?? 0, date },
    bbox: r.bbox,
    counts: r.counts,
    hexes: r.hexes ?? [],
    synthetic,
    ...basemap(),
  };
  const text =
    `${r.area}, ${whenText(r)}: ${levelSummary(r.counts)}. ${hits.length} hexes at ${min_level} or above.` +
    (note ? `\n${note}` : "") +
    (top.length ? `\nWorst:\n- ${top.join("\n- ")}` : "") +
    (r.live ? `\nLive window counts are small (hexes need ${r.min_aircraft}+ aircraft); a single bad aircraft can make a hex high.` : "") +
    (synthetic ? "\nNOTE: synthetic development data, not real-world." : "");
  return { data, text };
}

interface HotspotArgs { region?: string; bbox?: string; top?: number; date?: string; window_min?: number }
async function buildHotspots({ region, bbox, top = 10, date, window_min }: HotspotArgs) {
  const win = pickWindow(window_min, date);
  const { r: hs, note } = await liveOrDaily(["hotspots"], { region, bbox, top, date }, win);
  const cur = await cli(["jam-current", ...flags({ region, bbox, date: hs.live ? undefined : hs.date, min_level: "low", limit: 0, window_min: hs.live ? hs.window_min : undefined, min_aircraft: hs.live ? LIVE_MIN_AIRCRAFT : undefined })]);
  const synthetic = await isSynthetic();
  hs.hotspots ??= [];
  const data = {
    mode: "hotspots" as const,
    title: `Hotspots, ${hs.area}`,
    area: hs.area,
    date: hs.date,
    ...liveMeta(hs),
    ...(note ? { note } : {}),
    request: { region, bbox, top, window_min: win ?? 0, date },
    bbox: cur.bbox,
    counts: cur.counts,
    hexes: cur.hexes ?? [],
    hotspots: hs.hotspots,
    synthetic,
    ...basemap(),
  };
  const lines = hs.hotspots.map(
    (h: any, i: number) =>
      `${i + 1}. ${h.region || "?"} near ${h.lat},${h.lon}: ${h.status}, ${h.hexes} hexes (${h.high_hexes} high), max ${h.max_bad_pct}%, first seen ${h.first_seen}`
  );
  const text = `${hs.count} hotspots, ${whenText(hs)} (${hs.area}):\n${lines.join("\n")}` + (note ? `\n${note}` : "") + (synthetic ? "\nNOTE: synthetic development data." : "");
  return { data, text };
}

// ------------------------------------------------------------------ airport + flight

interface AirportArgs { airport: string; radius_km?: number; window_min?: number; date?: string; days?: number }
async function buildAirport({ airport, radius_km = 100, window_min, date, days = 7 }: AirportArgs) {
  const win = pickWindow(window_min, date);
  const r = await cli(["airport-status", ...flags({ airport, radius_km, date, days, window_min: win })]);
  const synthetic = await isSynthetic();
  const ap = r.airport;
  const label = [ap.icao, ap.iata].filter(Boolean).join("/") || ap.name;
  const live = r.live;
  const useLive = r.basis === "live";
  const sum = useLive ? live.summary : r.day.summary;
  // The map shows every hex in the box (low too) so coverage is visible.
  const allHexes = (r.hexes ?? []).map(({ distance_km, bearing, ...h }: any) => h);
  const note =
    win && !live ? "This feed has no live window; showing the UTC day." :
    win && live && !useLive ? `No aircraft near the airport in the last ${win} minutes; status is from the UTC day so far.` : undefined;
  const data = {
    mode: "airport" as const,
    title: `${ap.name} (${label})`,
    area: label,
    date: useLive ? live.date : r.day.date,
    ...(useLive ? { live: true, window_min: live.window_min, window_from: live.window_from, window_to: live.window_to, sweeps: live.sweeps, refresh_sec: LIVE_REFRESH_SEC } : { live: false }),
    ...(note ? { note } : {}),
    request: { airport, radius_km, window_min: win ?? 0, date, days },
    bbox: r.bbox,
    counts: sum.counts,
    hexes: allHexes,
    airport: { info: ap, status: r.status, basis: r.basis, radius_km: r.radius_km, approach_km: r.approach_km, approach_level: r.approach_level, ...(live ? { live } : {}), day: r.day, daily: r.daily ?? [] },
    synthetic,
    ...basemap(),
  };
  const fmtHex = (h: any) => (h ? `${h.bad_pct}% of ${h.aircraft} aircraft, ${h.distance_km} km ${h.bearing}` : "none");
  const desc = (s: any) => `${s.status}: ${s.counts.high} high, ${s.counts.medium} medium, ${s.counts.low} low hexes; worst ${fmtHex(s.worst)}; nearest medium/high ${fmtHex(s.nearest_active)}; terminal area (${r.approach_km} km) ${s.approach_level}`;
  const text =
    `${ap.name} (${label}${ap.city ? `, ${ap.city}` : ""}), within ${r.radius_km} km. Status ${r.status.toUpperCase()} (from ${useLive ? `last ${live.window_min} min to ${hhmm(live.window_to)}` : `UTC day ${r.day.date}`}).` +
    (live ? `\nLive, last ${live.window_min} min (${live.sweeps} sweep(s)): ${desc(live.summary)}.` : "") +
    `\nUTC day ${r.day.date}${date ? "" : " so far"}: ${desc(r.day.summary)}.` +
    `\nLast ${(r.daily ?? []).length} days: ${(r.daily ?? []).map((d: any) => `${d.date.slice(5)} ${d.status}${d.worst_bad_pct ? ` (max ${d.worst_bad_pct}%)` : ""}`).join(", ")}. Affected on ${r.affected_days} day(s).` +
    (note ? `\n${note}` : "") +
    (useLive ? `\nLive counts are small (hexes need ${live.min_aircraft}+ aircraft); one bad aircraft can make a hex high.` : "") +
    "\nLow integrity is an interference indicator, not proof of jamming." +
    (synthetic ? "\nNOTE: synthetic development data, not real-world." : "");
  return { data, text };
}

interface FlightArgs { callsign?: string; hex?: string; ahead_min?: number; corridor_km?: number; window_min?: number }
async function buildFlight({ callsign, hex, ahead_min = 30, corridor_km = 30, window_min }: FlightArgs) {
  const win = window_min && window_min > 0 ? window_min : LIVE_WINDOW_MIN || 15;
  const r = await cli(["flight-check", ...flags({ callsign, hex, ahead_min, corridor_km, window_min: win, min_aircraft: LIVE_MIN_AIRCRAFT })]);
  const synthetic = await isSynthetic();
  const f = (r.flights ?? [])[0];
  const ac = f?.aircraft;
  const pos = f?.position;
  const pad = 2.5;
  const pts = [pos, ...(f?.path_ahead ?? [])].filter(Boolean) as { lat: number; lon: number }[];
  const bb = pts.length
    ? [Math.min(...pts.map((p) => p.lon)) - pad * 1.6, Math.min(...pts.map((p) => p.lat)) - pad, Math.max(...pts.map((p) => p.lon)) + pad * 1.6, Math.max(...pts.map((p) => p.lat)) + pad]
    : undefined;
  // Every hex around the aircraft for the map (low included), from the same window.
  let hexes: any[] = [];
  let counts: any;
  if (bb) {
    try {
      const cur = f.basis === "live"
        ? await cli(["jam-current", ...flags({ bbox: bb.map((v) => v.toFixed(3)).join(","), min_level: "low", limit: 0, window_min: win, min_aircraft: LIVE_MIN_AIRCRAFT })])
        : await cli(["jam-current", ...flags({ bbox: bb.map((v) => v.toFixed(3)).join(","), min_level: "low", limit: 0 })]);
      hexes = cur.hexes ?? [];
      counts = cur.counts;
    } catch { /* the verdict does not depend on the map */ }
  }
  const w = f?.window;
  const name = ac?.callsign || r.query;
  const data = {
    mode: "flight" as const,
    title: `Flight ${name}${ac?.type ? ` (${ac.type}${ac.registration ? `, ${ac.registration}` : ""})` : ""}`,
    area: name,
    date: (w?.window_to ?? r.fetched_at ?? new Date().toISOString()).slice(0, 10),
    ...(w ? { live: true, window_min: w.window_min, window_from: w.window_from, window_to: w.window_to, sweeps: w.sweeps, refresh_sec: LIVE_REFRESH_SEC } : { live: false }),
    ...(r.note ? { note: r.note } : {}),
    request: { callsign, hex, ahead_min, corridor_km, window_min: win },
    ...(bb ? { bbox: bb } : {}),
    ...(counts ? { counts } : {}),
    hexes,
    flight: {
      query: r.query,
      verdict: f?.verdict ?? r.verdict,
      reason: f?.reason ?? r.reason,
      source: r.source,
      basis: f?.basis,
      ahead_min,
      ...(ac ? { aircraft: ac } : {}),
      ...(pos ? { position: pos } : {}),
      ...(f?.level_at_position ? { level_at_position: f.level_at_position } : {}),
      ...(f?.around ? { around: f.around } : {}),
      path_ahead: f?.path_ahead ?? [],
      ...(f?.first_interference_ahead ? { first_interference_ahead: f.first_interference_ahead } : {}),
      recent_track: ac?.recent_track ?? [],
      others: Math.max(0, (r.flights ?? []).length - 1),
    },
    synthetic,
    ...basemap(),
  };
  const verdictText: Record<string, string> = { in_interference: "IN INTERFERENCE", approaching: "APPROACHING INTERFERENCE", clear: "CLEAR", not_found: "NOT FOUND", unknown: "UNKNOWN" };
  const lines: string[] = [`${name}: ${verdictText[data.flight.verdict] ?? data.flight.verdict}. ${data.flight.reason}.`];
  if (ac) {
    const alt = ac.on_ground ? "on the ground" : ac.alt_baro !== undefined ? `FL${Math.round(Number(ac.alt_baro) / 100)}` : "altitude n/a";
    lines.push(
      `Aircraft ${ac.hex}${ac.registration ? ` ${ac.registration}` : ""}${ac.type ? ` ${ac.type}` : ""} at ${pos ? `${pos.lat.toFixed(2)},${pos.lon.toFixed(2)}` : "unknown position"}, ${alt}, ${ac.gs ?? "?"} kt, track ${ac.track ?? "?"}. ` +
        `Own integrity: NACp ${ac.nac_p ?? "n/a"}${ac.nic !== undefined ? `, NIC ${ac.nic}` : ""}${ac.position_lost ? " (position lost)" : ""}${ac.degraded ? " (degraded)" : " (normal)"}.`
    );
    if (f?.around) lines.push(`Within 100 km (${f.basis === "live" ? `last ${win} min` : "UTC day"}): ${f.around.counts.high} high, ${f.around.counts.medium} medium, ${f.around.counts.low} low hexes.`);
    if (data.flight.first_interference_ahead) {
      const h = data.flight.first_interference_ahead;
      lines.push(`Ahead (${ahead_min} min, straight line on current track): first ${h.level} hex ${h.km_from_start} km / about ${h.minutes_ahead} min ahead near ${h.lat},${h.lon} (${h.bad_pct}% bad).`);
    } else if ((f?.path_ahead ?? []).length) lines.push(`Ahead (${ahead_min} min, straight line on current track): no medium or high hexes.`);
    if (f?.recent_sweeps) lines.push(`Recent track: degraded in ${f.recent_bad_sweeps} of ${f.recent_sweeps} hex/sweep reports in the last ${win} min.`);
    if (data.flight.others) lines.push(`${data.flight.others} other aircraft also matched; showing the first.`);
  }
  if (r.note) lines.push(r.note);
  lines.push("The path ahead assumes the current track; ADS-B does not carry the flight plan. Low integrity is an interference indicator, not proof of jamming.");
  if (synthetic) lines.push("NOTE: synthetic development data, not real-world.");
  return { data, text: lines.join("\n") };
}

// ------------------------------------------------------------------ tools

export const jamStatus = server.tool(
  {
    name: "jam_status",
    title: "Feed status",
    description: "Feed freshness, grid resolution, available regions, scheduler state and alert delivery targets. Call first if unsure what data exists.",
    annotations: readOnly,
  },
  async () => {
    try {
      const [status, regs] = await Promise.all([feedStatus(), regions()]);
      const data = {
        feed: status,
        regions: regs,
        live: { window_min: LIVE_WINDOW_MIN, min_aircraft: LIVE_MIN_AIRCRAFT, alerts_from: ALERTS_FROM_LIVE ? "live" : "daily", check_every_s: ALERTS_FROM_LIVE ? LIVE_CHECK_SEC : null, last_check: scheduler.lastLiveCheck ?? null },
        scheduler: scheduler.last ?? null,
        webhooks: webhookTargets(),
        base_url: BASE_URL,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      };
    } catch (e) {
      return fail(e);
    }
  }
);

export const jamCurrent = server.tool(
  {
    name: "jam_current",
    title: "Jamming map",
    description:
      "Where GPS interference is now: hexes at or above a level in a region, bbox, watched area or drawn polygon, shown on an interactive map. By default it covers the live window (the last few minutes of collector sweeps); window_min=0 gives the whole UTC day so far, and date gives a past day. The map has tools for the user to draw geofences (polygon, box, circle), measure point to point, drop pins, compare areas and save an area as a watch; what they draw is shared with you.",
    inputSchema: z.object({
      ...areaInput,
      polygon: polygonInput,
      min_level: level.default("medium").describe("Lowest level to return"),
      window_min: windowInput,
      date: z.string().optional().describe("UTC day YYYY-MM-DD; default: live window (or latest day when live is off)"),
    }),
    outputSchema: mapOutput,
    view: mapView("jam-map", "H3 interference map coloured by level; click a hex for its history"),
    annotations: readOnly,
  },
  async (args) => {
    try {
      const { data, text } = await buildCurrent(args);
      return result(data, text);
    } catch (e) {
      return fail(e);
    }
  }
);

export const jamHotspots = server.tool(
  {
    name: "jam_hotspots",
    title: "Jamming hotspots",
    description:
      "Top N interference hotspots (clusters of medium/high hexes), each marked new or persistent against daily history, on a map. By default it clusters the live window (the last few minutes); window_min=0 gives the whole UTC day so far, and date gives a past day.",
    inputSchema: z.object({
      region: areaInput.region,
      bbox: areaInput.bbox,
      top: z.number().int().min(1).max(50).default(10),
      window_min: windowInput,
      date: z.string().optional().describe("UTC day YYYY-MM-DD; default: live window (or latest day when live is off)"),
    }),
    outputSchema: mapOutput,
    view: mapView("hotspot-map", "H3 interference map with numbered hotspots"),
    annotations: readOnly,
  },
  async (args) => {
    try {
      const { data, text } = await buildHotspots(args);
      return result(data, text);
    } catch (e) {
      return fail(e);
    }
  }
);

// App-only: the map view calls this to auto-refresh the live window and to
// switch between the live window and the whole day.
export const mapRefresh = server.tool(
  {
    name: "map_refresh",
    description: "Reload a jam_current, jam_hotspots, airport_status or flight_check map (map view helper)",
    inputSchema: z.object({
      mode: z.enum(["current", "hotspots", "airport", "flight"]),
      region: z.string().optional(),
      airport: z.string().optional(),
      radius_km: z.number().optional(),
      days: z.number().int().optional(),
      callsign: z.string().optional(),
      hex: z.string().optional(),
      ahead_min: z.number().optional(),
      corridor_km: z.number().optional(),
      bbox: z.string().optional(),
      watch: z.string().optional(),
      polygon: z.string().optional(),
      min_level: level.optional(),
      top: z.number().int().min(1).max(50).optional(),
      window_min: z.number().int().min(0).max(360).optional(),
      date: z.string().optional(),
    }),
    outputSchema: mapOutput,
    visibility: "app",
    annotations: readOnly,
  },
  async ({ mode, ...args }) => {
    try {
      const { data, text } =
        mode === "hotspots" ? await buildHotspots(args)
        : mode === "airport" ? await buildAirport({ ...args, airport: args.airport ?? "" })
        : mode === "flight" ? await buildFlight(args)
        : await buildCurrent(args);
      return result(data, text);
    } catch (e) {
      return fail(e);
    }
  }
);

export const jamTrend = server.tool(
  {
    name: "jam_trend",
    title: "Area trend",
    description: "How interference in an area changed: daily series with the latest day compared to its 7 and 30 day baselines. Answers 'what changed this week over X'. The area can be a region, bbox, watch or drawn polygon.",
    inputSchema: z.object({
      ...areaInput,
      polygon: polygonInput,
      days: z.number().int().min(7).max(120).default(30),
      date: z.string().optional().describe("End day YYYY-MM-DD; default latest"),
    }),
    outputSchema: trendOutput,
    view: { name: "area-trend", description: "Line chart of an area's interference against its baseline", prefersBorder: true },
    annotations: readOnly,
  },
  async ({ region, bbox, watch, polygon, days, date }) => {
    try {
      const r = await cli(["trend", ...flags({ region, bbox, watch, polygon, days, date })]);
      const synthetic = await isSynthetic();
      const data = { ...r, synthetic };
      delete (data as any).bbox;
      const l = r.latest;
      const text = l
        ? `${r.area}, ${r.date}: ${l.affected_hex_pct}% of hexes affected (${l.high_hexes} high, ${l.medium_hexes} medium), ${l.area_bad_pct}% of aircraft with bad integrity. ` +
          `vs 7-day baseline ${r.baseline_7d.affected_hex_pct}% (${fmtPct(r.change_pct_vs_7d.affected_hex_pct)}), vs 30-day ${r.baseline_30d.affected_hex_pct}% (${fmtPct(r.change_pct_vs_30d.affected_hex_pct)}). Direction: ${r.direction_vs_7d}.` +
          (synthetic ? "\nNOTE: synthetic development data." : "")
        : r.note ?? "No data";
      return result(data, text);
    } catch (e) {
      return fail(e);
    }
  }
);

function fmtPct(v: number | null) {
  return v === null || v === undefined ? "n/a" : `${v > 0 ? "+" : ""}${v}%`;
}

export const jamHistory = server.tool(
  {
    name: "jam_history",
    title: "Interference history",
    description: "Daily interference index for an area over a date range, or for one H3 hex when h3 is given.",
    inputSchema: z.object({
      ...areaInput,
      h3: z.string().optional().describe("One H3 cell id; overrides the area"),
      from: z.string().optional().describe("Start day YYYY-MM-DD"),
      to: z.string().optional().describe("End day YYYY-MM-DD; default latest"),
    }),
    annotations: readOnly,
  },
  async ({ region, bbox, watch, h3, from, to }) => {
    try {
      if (h3) {
        const r = await cli(["interference", "history", "get-hex", h3, ...flags({ from, to }), "--json"]);
        return { content: [{ type: "text" as const, text: JSON.stringify(r.results ?? r) }] };
      }
      let days = 30;
      if (from) {
        const end = to ? new Date(to) : new Date();
        days = Math.max(1, Math.round((end.getTime() - new Date(from).getTime()) / 86_400_000) + 1);
      }
      const r = await cli(["trend", ...flags({ region, bbox, watch, date: to, days })]);
      const series = from ? r.series.filter((d: any) => d.date >= from) : r.series;
      return { content: [{ type: "text" as const, text: JSON.stringify({ area: r.area, series }) }] };
    } catch (e) {
      return fail(e);
    }
  }
);

export const routeExposure = server.tool(
  {
    name: "route_exposure",
    title: "Route check",
    description: "Interference along a flight route: jammed segments, share of route affected, risk, and the last 7 days. Give airports by ICAO or IATA code (EFHK,EVRA or HEL,RIX) or points 'lat,lon;lat,lon'.",
    inputSchema: z.object({
      airports: z.string().optional().describe("ICAO or IATA codes in order, e.g. 'EFHK,EVRA,EPWA' or 'HEL,RIX,WAW'"),
      points: z.string().optional().describe("Waypoints 'lat,lon;lat,lon;...'"),
      corridor_km: z.number().min(5).max(200).default(30).describe("Half-width of the corridor"),
      date: z.string().optional(),
    }),
    outputSchema: mapOutput,
    view: mapView("route-map", "Route drawn on the interference map with jammed segments highlighted"),
    annotations: readOnly,
  },
  async ({ airports, points, corridor_km, date }) => {
    try {
      const r = await cli(["route-exposure", ...flags({ airports, points, corridor_km, date })]);
      const lats = (r.samples ?? []).map((s: any) => s.lat);
      const lons = (r.samples ?? []).map((s: any) => s.lon);
      const pad = 3;
      const bb = [Math.min(...lons) - pad, Math.min(...lats) - pad, Math.max(...lons) + pad, Math.max(...lats) + pad];
      const cur = await cli(["jam-current", ...flags({ bbox: bb.map((v) => v.toFixed(3)).join(","), date: r.date, min_level: "low", limit: 0 })]);
      const synthetic = await isSynthetic();
      const data = {
        mode: "route" as const,
        title: `Route ${r.route.join(" > ")}`,
        area: r.route.join(" > "),
        date: r.date,
        bbox: bb,
        counts: cur.counts,
        hexes: (cur.hexes ?? []),
        route: {
          names: r.route,
          length_km: r.length_km,
          affected_route_pct: r.affected_route_pct,
          risk: r.risk,
          samples: r.samples,
          segments: r.segments ?? [],
          daily: r.daily ?? [],
        },
        synthetic,
        ...basemap(),
      };
      const segs = (r.segments ?? []).map((s: any) => `km ${s.from_km}-${s.to_km} ${s.level} (max ${s.max_bad_pct}%)`);
      const text =
        `Route ${r.route.join(" > ")} (${r.length_km} km) on ${r.date}: ${r.affected_route_pct}% of the route in medium/high interference, risk ${r.risk}.` +
        (segs.length ? `\nAffected segments: ${segs.join("; ")}` : "") +
        `\nLast days: ${(r.daily ?? []).map((d: any) => `${d.date} ${d.affected_route_pct}%`).join(", ")}` +
        (synthetic ? "\nNOTE: synthetic development data." : "");
      return result(data, text);
    } catch (e) {
      return fail(e);
    }
  }
);

export const airportStatus = server.tool(
  {
    name: "airport_status",
    title: "Airport interference",
    description:
      "GPS interference around an airport, e.g. 'Is DXB affected now?'. Give an ICAO (OMDB) or IATA (DXB) code. Reports a status (affected = a high hex within the radius, watch = medium only, clear, no_data), the worst and nearest medium/high hexes with distance and bearing, the terminal area (50 km) level, the live window (last few minutes), the UTC day so far, and the last days, on a map.",
    inputSchema: z.object({
      airport: z.string().min(3).max(4).describe("ICAO (OMDB, EFHK) or IATA (DXB, HEL) code"),
      radius_km: z.number().min(10).max(500).default(100).describe("Radius around the airport"),
      window_min: windowInput,
      date: z.string().optional().describe("UTC day YYYY-MM-DD instead of now"),
      days: z.number().int().min(1).max(60).default(7).describe("Days of history"),
    }),
    outputSchema: mapOutput,
    view: mapView("airport-map", "Interference hexes around an airport with its radius and terminal area"),
    annotations: readOnly,
  },
  async (args) => {
    try {
      const { data, text } = await buildAirport(args);
      return result(data, text);
    } catch (e) {
      return fail(e);
    }
  }
);

export const flightCheck = server.tool(
  {
    name: "flight_check",
    title: "Flight check",
    description:
      "Is a specific flight crossing GPS interference right now? Give the callsign as broadcast in ADS-B (ICAO airline code + number, e.g. QTR1, UAE5, FIN1EA, not the IATA flight number QR1) or the ICAO 24-bit hex. Uses the live ADS-B feed: the aircraft's own position integrity (NACp), the live window around it, and the straight-ahead path on its current track and speed. Verdict: in_interference, approaching (with km and minutes), clear, or not_found. Shown on a map.",
    inputSchema: z.object({
      callsign: z.string().optional().describe("ADS-B callsign, e.g. QTR1, UAE5, FIN1EA"),
      hex: z.string().optional().describe("ICAO 24-bit address, e.g. 06a0a5"),
      ahead_min: z.number().min(5).max(120).default(30).describe("Minutes of path ahead to check"),
      corridor_km: z.number().min(5).max(100).default(30).describe("Half-width of the path corridor"),
    }),
    outputSchema: mapOutput,
    view: mapView("flight-map", "Aircraft position, recent track and path ahead on the live interference map"),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  async (args) => {
    try {
      if (!args.callsign && !args.hex) return fail("Give callsign (e.g. QTR1) or hex.");
      const { data, text } = await buildFlight(args);
      return result(data, text);
    } catch (e) {
      return fail(e);
    }
  }
);

async function watchListData() {
  const [w, regs, synthetic] = await Promise.all([cli(["watch", "list"]), regions(), isSynthetic()]);
  return { watches: w.watches, regions: regs, synthetic };
}

export const watchList = server.tool(
  {
    name: "watch_list",
    title: "Watched areas",
    description: "List watched areas with thresholds and current alert state, in an editable manager view.",
    outputSchema: watchListOutput,
    view: { name: "watch-manager", description: "Add, edit and remove watched areas", prefersBorder: true },
    annotations: readOnly,
  },
  async () => {
    try {
      const data = await watchListData();
      const lines = (data.watches ?? []).map((w: any) => `- ${w.id} "${w.name}": threshold ${w.threshold_pct}%, state ${w.state || "not checked yet"}, ${w.hexes_over} hexes over`);
      return result(data, (data.watches ?? []).length ? `Watched areas:\n${lines.join("\n")}` : "No watched areas yet. Add one with watch_add.");
    } catch (e) {
      return fail(e);
    }
  }
);

export const watchAdd = server.tool(
  {
    name: "watch_add",
    title: "Add watched area",
    description: "Add or replace a watched area (region, bbox, drawn polygon geofence, airport, or centre + radius) with an alert threshold. The area is checked on every refresh and fires jamming.threshold_crossed / jamming.cleared events, and forecast.risk_rising when its forecast for the next hours rises.",
    inputSchema: z.object({
      name: z.string().min(1).describe("Display name; its slug becomes the id"),
      region: z.string().optional(),
      bbox: z.string().optional().describe("'minLon,minLat,maxLon,maxLat'"),
      polygon: polygonInput,
      center: z.string().optional().describe("'lat,lon' (with radius_km)"),
      airport: z.string().optional().describe("ICAO or IATA airport code as the centre (radius_km default 100)"),
      radius_km: z.number().positive().optional(),
      threshold: z.number().min(1).max(100).default(10).describe("% of bad aircraft in a hex that counts as over"),
      min_aircraft: z.number().int().min(1).default(10),
      min_hexes: z.number().int().min(1).default(2).describe("Hexes over the threshold needed to alert"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async (args) => {
    try {
      const w = await cli(["watch", "add", ...flags(args)]);
      await scheduler.check().then((c) => scheduler.deliver(c.new_events)).catch(() => {});
      return { content: [{ type: "text" as const, text: `Watching "${w.name}" (id ${w.id}), threshold ${w.threshold_pct}%, ${w.polygon ? `geofence of ${w.polygon.length} points` : `bbox ${JSON.stringify(w.bbox)}`}.` }] };
    } catch (e) {
      return fail(e);
    }
  }
);

export const watchRemove = server.tool(
  {
    name: "watch_remove",
    title: "Remove watched area",
    description: "Stop watching an area.",
    inputSchema: z.object({ id: z.string().describe("Watch id from watch_list") }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async ({ id }) => {
    try {
      const r = await cli(["watch", "remove", id]);
      return { content: [{ type: "text" as const, text: `Removed ${r.removed}.` }] };
    } catch (e) {
      return fail(e);
    }
  }
);

export const jamEventsSince = server.tool(
  {
    name: "jam_events_since",
    title: "Recent jamming events",
    description: "Events recorded by the monitor (threshold crossed, cleared, new hotspot, forecast risk rising, feed stale) after a sequence number or time. Polling fallback for clients without MCP Events: pass next_after_seq from the previous call.",
    inputSchema: z.object({
      after_seq: z.number().int().min(0).default(0),
      since: z.string().optional().describe("RFC 3339 time"),
      name: z.string().optional().describe("Filter by event name"),
      limit: z.number().int().min(1).max(500).default(50),
    }),
    outputSchema: z.object({ count: z.number(), next_after_seq: z.number(), events: z.array(eventOut) }),
    annotations: readOnly,
  },
  async ({ after_seq, since, name, limit }) => {
    try {
      const r = await cli(["events-since", ...flags({ after_seq, since, name, limit })]);
      const lines = (r.events ?? []).map((e: any) => `#${e.seq} ${e.name} ${e.data.watch_name ?? e.data.region ?? ""} ${e.data.date ?? e.data.latest_date ?? ""}`);
      return result(r, r.count ? `${r.count} event(s):\n${lines.join("\n")}\nnext_after_seq=${r.next_after_seq}` : `No new events. next_after_seq=${r.next_after_seq}`);
    } catch (e) {
      return fail(e);
    }
  }
);

export const jamSync = server.tool(
  {
    name: "jam_sync",
    title: "Refresh data now",
    description: "Pull new days from the feed, re-check watched areas and deliver any new events. Runs automatically on a schedule; use when the user asks for the latest.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async () => {
    const r = await scheduler.runOnce();
    if (r.error) return fail(r.error);
    return { content: [{ type: "text" as const, text: `Latest day ${r.latest_date}; synced ${r.synced_days.length} day(s); ${(r.new_events ?? []).length} new event(s).` }] };
  }
);

// App-only helpers used by the views (hidden from the model).

// Map tools: daily trend for up to 6 drawn areas side by side.
export const areaCompare = server.tool(
  {
    name: "area_compare",
    description: "Daily interference series for several drawn areas or watches, for side-by-side comparison (map view helper)",
    inputSchema: z.object({
      areas: z
        .array(z.object({ label: z.string(), polygon: z.string().optional(), bbox: z.string().optional(), watch: z.string().optional(), region: z.string().optional() }))
        .min(1)
        .max(6),
      days: z.number().int().min(7).max(90).default(30),
    }),
    outputSchema: z.object({
      areas: z.array(
        z.object({
          label: z.string(),
          latest: trendDay.optional(),
          baseline_7d: baseline.optional(),
          direction_vs_7d: z.string().optional(),
          series: z.array(trendDay),
          note: z.string().optional(),
        })
      ),
    }),
    visibility: "app",
    annotations: readOnly,
  },
  async ({ areas, days }) => {
    try {
      const rows = await Promise.all(
        areas.map(async ({ label, polygon, bbox, watch, region }) => {
          try {
            const r = await cli(["trend", ...flags({ polygon, bbox, watch, region, days })]);
            return { label, latest: r.latest, baseline_7d: r.baseline_7d, direction_vs_7d: r.direction_vs_7d, series: (r.series ?? []).slice(-days), note: r.note };
          } catch (e) {
            return { label, series: [], note: String((e as Error)?.message ?? e) };
          }
        })
      );
      const text = rows.map((r) => (r.latest ? `${r.label}: ${r.latest.affected_hex_pct}% affected on ${r.latest.date}, ${r.direction_vs_7d ?? "n/a"} vs 7 days` : `${r.label}: ${r.note ?? "no data"}`)).join("\n");
      return result({ areas: rows }, text);
    } catch (e) {
      return fail(e);
    }
  }
);
export const hexHistory = server.tool(
  {
    name: "hex_history",
    description: "Daily history for one hex (map view helper)",
    inputSchema: z.object({ h3: z.string(), days: z.number().int().min(1).max(90).default(30) }),
    outputSchema: z.object({ h3: z.string(), days: z.array(z.object({ date: z.string(), aircraft: z.number(), bad_aircraft: z.number(), bad_pct: z.number(), level: z.string() })) }),
    visibility: "app",
    annotations: readOnly,
  },
  async ({ h3, days }) => {
    try {
      const status = await feedStatus();
      const from = new Date(new Date(status.latest_date).getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
      const r = await cli(["interference", "history", "get-hex", h3, "--from", from, "--json"]);
      const res = r.results ?? r;
      return result({ h3, days: res.days ?? [] }, `${(res.days ?? []).length} days`);
    } catch (e) {
      return fail(e);
    }
  }
);

export const watchListApp = server.tool(
  {
    name: "watch_list_data",
    description: "Watched areas for the manager view (view helper)",
    outputSchema: watchListOutput,
    visibility: "app",
    annotations: readOnly,
  },
  async () => {
    try {
      return result(await watchListData(), "ok");
    } catch (e) {
      return fail(e);
    }
  }
);

// ------------------------------------------------------------------ cause analysis

const placeInput = {
  ...areaInput,
  airport: z.string().optional().describe("ICAO or IATA airport code, with radius_km"),
  point: z.string().optional().describe("Centre 'lat,lon', with radius_km"),
  radius_km: z.number().min(10).max(1000).optional().describe("Radius around airport or point"),
};
const NO_ATTRIBUTION = "This analysis shows the effect on aircraft, not the transmitter or its operator; it does not say who is behind it.";

async function hexesForMap(bb: number[], win?: number) {
  try {
    const cur = await cli(["jam-current", ...flags({ bbox: bb.map((v) => v.toFixed(3)).join(","), min_level: "low", limit: 0, window_min: win, min_aircraft: win ? LIVE_MIN_AIRCRAFT : undefined })]);
    return { hexes: cur.hexes ?? [], counts: cur.counts };
  } catch {
    return { hexes: [], counts: undefined };
  }
}

export const spoofingVsJamming = server.tool(
  {
    name: "spoofing_vs_jamming",
    title: "Jamming or spoofing?",
    description:
      "Is interference in an area jamming (signal blocked: aircraft lose position integrity) or spoofing (false signals: aircraft report wrong positions)? Reads per-aircraft ADS-B reports for the last window_min minutes and counts spoofing indicators: impossible position jumps, GNSS altitude far from barometric altitude, and several aircraft reported at the same spot (the false position is marked on the map). Verdict: jamming, spoofing, mixed, none or insufficient_data. Heuristic, and it never identifies who is responsible.",
    inputSchema: z.object({ ...placeInput, window_min: z.number().int().min(5).max(360).default(60).describe("Minutes of aircraft reports") }),
    outputSchema: mapOutput,
    view: mapView("spoofing-map", "Interference hexes coloured by level, with false-position clusters"),
    annotations: readOnly,
  },
  async ({ region, bbox, watch, airport, point, radius_km, window_min }) => {
    try {
      const r = await cli(["interference-type", ...flags({ region, bbox, watch, airport, point, radius_km, window_min })]);
      const res = r.result;
      const synthetic = await isSynthetic();
      const fp = res.false_position_clusters ?? [];
      const data = {
        mode: "analysis" as const,
        title: `Jamming or spoofing, ${r.area}`,
        area: r.area,
        date: String(r.window_to ?? "").slice(0, 10),
        live: true, window_min: r.window_min, window_from: r.window_from, window_to: r.window_to, sweeps: r.sweeps,
        ...(r.note ? { note: r.note } : {}),
        bbox: r.bbox,
        hexes: (res.hexes ?? []).map((h: any) => ({ ...h, date: String(r.window_to ?? "").slice(0, 10) })),
        analysis: { kind: "interference_type" as const, verdict: res.verdict, confidence: res.confidence, reason: res.reason, false_positions: fp, indicators: res.indicators, caveat: r.caveat },
        synthetic,
        ...basemap(),
      };
      const text =
        `${r.area}, last ${r.window_min} min (${r.sweeps} sweeps, ${res.aircraft} aircraft): ${String(res.verdict).toUpperCase().replace("_", " ")} (confidence ${res.confidence}). ${res.reason}.` +
        `\nIndicators: ${res.indicators.integrity_loss} integrity loss, ${res.indicators.position_jump} position jumps, ${res.indicators.altitude_split} GNSS/baro altitude splits, ${res.indicators.colocated} reported on top of others.` +
        (fp.length ? `\nFalse-position clusters (where spoofed aircraft were reported, not where they were): ${fp.slice(0, 3).map((c: any) => `${c.lat},${c.lon} (${c.aircraft} aircraft)`).join("; ")}.` : "") +
        `\n${r.caveat}` +
        (synthetic ? "\nNOTE: synthetic development data, not real-world." : "");
      return result(data, text);
    } catch (e) {
      return fail(e);
    }
  }
);

export const sourceEstimate = server.tool(
  {
    name: "source_estimate",
    title: "Interference source estimate",
    description:
      "Rough location of each interference source in an area, with an error circle (expect tens of km), drawn on a map. Clusters the affected hexes (live window by default) and takes their weighted centre, refined with degraded reports from low-flying aircraft; the circle grows when traffic around the area is uneven. Gives the nearest airport for orientation and whether it looks like jamming or spoofing. A location estimate only: it does not identify who or what transmits.",
    inputSchema: z.object({
      ...placeInput,
      window_min: z.number().int().min(0).max(360).default(60).describe("Live window in minutes; 0 = latest stored day"),
      date: z.string().optional().describe("Stored UTC day instead of the live window"),
      top: z.number().int().min(1).max(20).default(5),
    }),
    outputSchema: mapOutput,
    view: mapView("source-map", "Interference hexes with estimated source locations and error circles"),
    annotations: readOnly,
  },
  async ({ region, bbox, watch, airport, point, radius_km, window_min, date, top }) => {
    try {
      const r = await cli(["source-estimate", ...flags({ region, bbox, watch, airport, point, radius_km, window_min, date, top })]);
      const synthetic = await isSynthetic();
      const srcs = r.sources ?? [];
      const data = {
        mode: "analysis" as const,
        title: `Source estimates, ${r.area}`,
        area: r.area,
        date: r.date ?? "",
        ...(r.live ? { live: true, window_min: r.window_min, window_from: r.window_from, window_to: r.window_to, sweeps: r.sweeps } : { live: false }),
        bbox: r.bbox,
        hexes: r.hexes ?? [],
        analysis: { kind: "source_estimate" as const, sources: srcs, caveat: r.caveat },
        synthetic,
        ...basemap(),
      };
      const lines = srcs.map(
        (s: any) =>
          `${s.rank}. ${s.lat}, ${s.lon} ±${s.error_radius_km} km (${s.confidence} confidence${s.coverage_limited ? ", traffic missing on some sides" : ""}), ${s.near}${s.region ? `, ${s.region}` : ""}: ${s.hexes} hexes (${s.high_hexes} high), affected radius about ${s.affected_radius_km} km${s.type ? `, looks like ${s.type}` : ""}.`
      );
      const text =
        (srcs.length ? `${srcs.length} estimated source(s), ${r.live ? `last ${r.window_min} min` : `UTC day ${r.date}`}:\n${lines.join("\n")}` : `No interference cluster to locate in ${r.area}.`) +
        `\n${r.caveat}` + (synthetic ? "\nNOTE: synthetic development data, not real-world." : "");
      return result(data, text);
    } catch (e) {
      return fail(e);
    }
  }
);

export const jamPattern = server.tool(
  {
    name: "jam_pattern",
    title: "Interference pattern",
    description:
      "Behaviour fingerprint of each hotspot in an area over the last hours: steady (on all the time), intermittent (switches on and off), moving (the affected area drifts, e.g. a source on a ship or vehicle, with km/h and heading) or sporadic; plus days active in recent history and the hours of day it is usually active.",
    inputSchema: z.object({ ...placeInput, window_min: z.number().int().min(30).max(360).default(360).describe("Minutes of aircraft reports (up to the feed's 6 hours)"), days: z.number().int().min(3).max(60).default(14) }),
    outputSchema: mapOutput,
    view: mapView("pattern-map", "Hotspots labelled with their pattern"),
    annotations: readOnly,
  },
  async ({ region, bbox, watch, airport, point, radius_km, window_min, days }) => {
    try {
      const r = await cli(["pattern", ...flags({ region, bbox, watch, airport, point, radius_km, window_min, days })]);
      const synthetic = await isSynthetic();
      const pats = (r.hotspots ?? []).map(({ series, ...p }: any) => ({ ...p, series: (series ?? []).map((x: any) => ({ ts: x.ts, active: x.active, degraded: x.degraded, aircraft: x.aircraft })) }));
      const { hexes, counts } = await hexesForMap(r.bbox, LIVE_WINDOW_MIN || 15);
      const data = {
        mode: "analysis" as const,
        title: `Interference patterns, ${r.area}`,
        area: r.area,
        date: String(r.window_to ?? "").slice(0, 10),
        live: true, window_min: r.window_min, window_from: r.window_from, window_to: r.window_to, sweeps: r.sweeps,
        bbox: r.bbox,
        counts,
        hexes,
        analysis: { kind: "pattern" as const, patterns: pats, caveat: r.caveat },
        synthetic,
        ...basemap(),
      };
      const text =
        (pats.length ? `Patterns over the last ${Math.round(r.window_min / 60)} h:\n${pats.map((p: any) => `${p.rank}. ${p.region || ""} near ${p.lat},${p.lon} (${p.near}): ${p.summary}.`).join("\n")}` : `No active hotspot in ${r.area} over the last ${r.window_min} min.`) +
        (r.hourly_history_days !== undefined && r.hourly_history_days < 7 ? `\nHours of day come from only ${r.hourly_history_days} day(s) of hourly history.` : "") +
        `\n${r.caveat}` + (synthetic ? "\nNOTE: synthetic development data, not real-world." : "");
      return result(data, text);
    } catch (e) {
      return fail(e);
    }
  }
);

export const areaContext = server.tool(
  {
    name: "area_context",
    title: "Area context",
    description:
      "Public information near a hotspot, as context only: areas named in EASA's GNSS outage bulletin, FIRs on EASA's list of reported GNSS interference, any conflict-zone bulletins the operator has added, and current NOTAMs that mention GNSS for nearby airports (when a NOTAM API is configured). Every item has its source and date. It never says who causes the interference, and you must not either.",
    inputSchema: z.object({
      ...placeInput,
      lat: z.number().optional(),
      lon: z.number().optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  async ({ region, bbox, watch, airport, point, radius_km, lat, lon }) => {
    try {
      const r = await cli(["area-context", ...flags({ region, bbox, watch, airport, point, radius_km, lat, lon })]);
      const items = r.items ?? [];
      const n = r.notams ?? {};
      const text =
        `Context for ${r.area} (within ${r.radius_km} km):` +
        (items.length ? "\n" + items.map((i: any) => `- ${i.name} (${i.source}, ${i.as_of}${i.stale ? ", may be out of date" : ""}${i.expired ? ", EXPIRED" : ""}): ${i.within_approx_area ? "covers the area (approximate box)" : `${i.distance_km} km away`}`).join("\n") : "\n- No listed advisories nearby.") +
        (n.gnss_notams ? `\nGNSS NOTAMs at ${(n.airports_checked ?? []).join(", ") || "no airport"}: ${n.gnss_notams.length ? n.gnss_notams.map((x: any) => `${x.location} ${x.id}: ${String(x.text).slice(0, 160)}`).join(" | ") : "none"}` : `\nNOTAMs: ${n.note ?? "not configured"}`) +
        `\n${r.disclaimer}`;
      return result(r, text);
    } catch (e) {
      return fail(e);
    }
  }
);

// ------------------------------------------------------------------ forecast

const FORECAST_HOURS = envNum("GPSJAM_FORECAST_HOURS", 6);
const FORECAST_THRESHOLD = envNum("GPSJAM_FORECAST_THRESHOLD", 0.5);

const pctOf = (p: number) => `${Math.round(p * 100)}%`;

export const jamForecast = server.tool(
  {
    name: "jam_forecast",
    title: "Jamming forecast",
    description:
      "Chance of GPS interference in an area (region, bbox, watch, or airport/point + radius) for each coming UTC hour, on a map coloured by probability. Built from hour-of-day patterns in recent history and what is active now (which dominates the first few hours). Always report its reliability: it depends on how many days of hourly history exist. A probability, not a confirmation.",
    inputSchema: z.object({
      ...placeInput,
      hours: z.number().int().min(1).max(72).default(12),
      start: z.string().optional().describe("First UTC hour, e.g. 2026-12-10T06:00Z; default the next hour"),
    }),
    outputSchema: mapOutput,
    view: mapView("forecast-map", "Hexes coloured by the chance of interference"),
    annotations: readOnly,
  },
  async ({ region, bbox, watch, airport, point, radius_km, hours, start }) => {
    try {
      const r = await cli(["forecast", ...flags({ region, bbox, watch, airport, point, radius_km, hours, start })]);
      const synthetic = await isSynthetic();
      const date = String(r.start).slice(0, 10);
      const hexes = (r.hexes ?? []).map((h: any) => ({ h3: h.h3, date, lat: h.lat, lon: h.lon, aircraft: 0, bad_aircraft: 0, bad_pct: Math.round(h.p_active * 100), level: h.level }));
      const counts = { low: 0, medium: 0, high: 0 } as Record<string, number>;
      for (const h of hexes) counts[h.level]++;
      const data = {
        mode: "forecast" as const,
        title: `Interference forecast, ${r.area}`,
        area: r.area,
        date,
        live: false,
        ...(r.note ? { note: r.note } : {}),
        bbox: r.bbox,
        counts: counts as any,
        hexes,
        forecast: { start: r.start, hours: r.hours, reliability: r.reliability, reliability_note: r.reliability_note, hourly_history_days: r.hourly_history_days, peak: r.peak, series: (r.series ?? []).map(({ top, ...x }: any) => x) },
        synthetic,
        ...basemap(),
      };
      const p = r.peak ?? {};
      const text =
        `${r.area}, next ${r.hours} h from ${String(r.start).slice(11, 16)} UTC ${date}: highest chance ${pctOf(p.max_p_active ?? 0)} (${String(p.risk ?? "").replace("_", " ")}) at ${String(p.hour_utc ?? "").slice(11, 16)} UTC.` +
        `\nBy hour: ${(r.series ?? []).map((h: any) => `${h.hour_utc.slice(11, 13)}h ${pctOf(h.max_p_active)}`).join(", ")}.` +
        `\nReliability: ${String(r.reliability).toUpperCase()}, ${r.reliability_note}` +
        (r.note ? `\n${r.note}` : "") +
        `\n${r.caveat}` + (synthetic ? "\nNOTE: synthetic development data, not real-world." : "");
      return result(data, text);
    } catch (e) {
      return fail(e);
    }
  }
);

export const routeForecast = server.tool(
  {
    name: "route_forecast",
    title: "Future route check",
    description:
      "Chance of GPS interference on a future flight, e.g. 'DXB to BEY tomorrow at 06:00 UTC'. Give airports (ICAO or IATA) or points and the departure time in UTC; the route is flown as great-circle legs at speed_kt, and each point gets the forecast for the hour the flight passes it. Reports likely/possible segments with times, expected minutes in interference, and the departure and arrival airports. Always quote the reliability.",
    inputSchema: z.object({
      airports: z.string().optional().describe("Codes in order, e.g. 'DXB,BEY' or 'EFHK,EVRA'"),
      points: z.string().optional().describe("Waypoints 'lat,lon;lat,lon'"),
      depart: z.string().optional().describe("Departure time UTC, e.g. 2026-12-10T06:00Z; default the next hour"),
      speed_kt: z.number().min(100).max(700).default(450),
      corridor_km: z.number().min(5).max(200).default(30),
    }),
    outputSchema: mapOutput,
    view: mapView("route-forecast-map", "Route coloured by the chance of interference at the time the flight passes"),
    annotations: readOnly,
  },
  async ({ airports, points, depart, speed_kt, corridor_km }) => {
    try {
      const r = await cli(["route-forecast", ...flags({ airports, points, depart, speed_kt, corridor_km })]);
      const synthetic = await isSynthetic();
      const date = String(r.depart_utc).slice(0, 10);
      const samples = (r.samples ?? []).map((s: any) => ({ lat: s.lat, lon: s.lon, km_from_start: s.km_from_start, level: s.level, bad_pct: Math.round(s.p_active * 100), h3: s.h3 }));
      const segs = (r.segments ?? []).map((s: any) => ({ from_km: s.from_km, to_km: s.to_km, level: s.risk, max_bad_pct: Math.round(s.max_p_active * 100) }));
      const data = {
        mode: "route" as const,
        title: `Route ${r.route.join(" > ")}, departing ${String(r.depart_utc).slice(11, 16)} UTC ${date}`,
        area: r.route.join(" > "),
        date,
        live: false,
        ...(r.note ? { note: r.note } : {}),
        bbox: r.bbox,
        hexes: [],
        route: { names: r.route, length_km: r.length_km, affected_route_pct: 0, risk: r.risk, samples, segments: segs, daily: [] },
        forecast: {
          start: r.depart_utc, hours: 0, reliability: r.reliability, reliability_note: r.reliability_note, hourly_history_days: r.hourly_history_days, series: [],
          route: { depart_utc: r.depart_utc, arrive_utc: r.arrive_utc, max_p_active: r.max_p_active, expected_minutes_in_interference: r.expected_minutes_in_interference, endpoints: r.endpoints, segments: r.segments },
        },
        synthetic,
        ...basemap(),
      };
      const text =
        `${r.route.join(" > ")} (${r.length_km} km), departing ${String(r.depart_utc).slice(11, 16)} UTC ${date}, arriving about ${String(r.arrive_utc).slice(11, 16)} UTC: highest chance of interference ${pctOf(r.max_p_active)} (${String(r.risk).replace("_", " ")}), about ${r.expected_minutes_in_interference} min expected in interference.` +
        ((r.segments ?? []).length ? `\nSegments: ${r.segments.map((s: any) => `km ${s.from_km}-${s.to_km} (${s.from_eta.slice(11, 16)}-${s.to_eta.slice(11, 16)} UTC) ${s.risk} ${pctOf(s.max_p_active)}`).join("; ")}` : "\nNo segment at 30% or more.") +
        `\n${(r.endpoints ?? []).map((e: any) => `${e.role} ${e.name} at ${e.time_utc.slice(11, 16)} UTC: ${pctOf(e.p_active)}`).join("; ")}` +
        `\nReliability: ${String(r.reliability).toUpperCase()}, ${r.reliability_note}` +
        (r.note ? `\n${r.note}` : "") +
        `\n${r.caveat}` + (synthetic ? "\nNOTE: synthetic development data, not real-world." : "");
      return result(data, text);
    } catch (e) {
      return fail(e);
    }
  }
);

// ------------------------------------------------------------------ resources

server.resourceTemplate(
  {
    name: "area-latest",
    uriTemplate: "gpsjam://area/{id}/latest",
    title: "Watched area: latest snapshot",
    description: "Latest state of one watched area: alert state, trend vs baselines and worst hexes (in the live window when alerts use it). Updated (notifications/resources/updated) when it changes.",
    mimeType: "application/json",
  },
  async (uri, { id }) => {
    const watchId = String(id);
    const [list, trend, cur] = await Promise.all([
      cli(["watch", "list"]),
      cli(["trend", "--watch", watchId, "--days", "7"]),
      liveOrDaily(["jam-current"], { watch: watchId, min_level: "medium", limit: 10 }, ALERTS_FROM_LIVE ? LIVE_WINDOW_MIN : undefined).then((x) => x.r),
    ]);
    const w = list.watches.find((x: any) => x.id === watchId);
    const body = { watch: w, date: cur.date, ...liveMeta(cur), counts: cur.counts, worst_hexes: (cur.hexes ?? []), trend: { latest: trend.latest, baseline_7d: trend.baseline_7d, change_pct_vs_7d: trend.change_pct_vs_7d, direction: trend.direction_vs_7d } };
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(body, null, 2) }] };
  }
);

server.resource(
  {
    name: "events-recent",
    uri: "gpsjam://events/recent",
    title: "Recent jamming events",
    description: "The last 50 events recorded by the monitor.",
    mimeType: "application/json",
  },
  async (uri) => {
    const r = await cli(["events-since", "--limit", "500"]);
    const events = r.events.slice(-50);
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(events, null, 2) }] };
  }
);

// ------------------------------------------------------------------ prompts
// Prompt versions of the skills, for clients that do not load Skills over MCP.

server.prompt(
  {
    name: "jamming-daily-brief",
    title: "Daily jamming brief",
    description: "Write a short daily GPS interference brief for a region",
    schema: z.object({ region: z.string().optional().describe("Region id, default all") }),
  },
  async ({ region }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `Write today's GPS interference brief${region ? ` for region ${region}` : ""}. Read the skill skill://jamming-daily-brief/SKILL.md if available and follow it. Otherwise: call jam_status, then jam_hotspots${region ? ` with region=${region}` : ""}, then jam_trend for the top 3 hotspot regions, and jam_events_since for the last 24 h. Lead with what changed, list new hotspots first, give aircraft counts, and say that low integrity is an interference indicator, not proof of jamming.`,
        },
      },
    ],
  })
);

server.prompt(
  {
    name: "jamming-incident-triage",
    title: "Triage a jamming alert",
    description: "Confirm and summarise a jamming event",
    schema: z.object({ event_id: z.string().optional().describe("eventId from jam_events_since; default the latest") }),
  },
  async ({ event_id }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `Triage jamming event ${event_id ?? "(the most recent one)"}. Follow skill://jamming-incident-triage/SKILL.md if available. Otherwise: get it from jam_events_since, confirm it on jam_current for that area and day, compare with jam_trend's 7 and 30 day baselines, check aircraft counts, and finish with a verdict (confirmed / likely noise / needs more data) and what to watch next.`,
        },
      },
    ],
  })
);

server.prompt(
  {
    name: "route-risk-check",
    title: "Check a route for jamming",
    description: "Check a planned flight route against current and recent jamming",
    schema: z.object({ route: z.string().describe("ICAO airports in order, e.g. EFHK,EVRA,EPWA") }),
  },
  async ({ route }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `Check route ${route} for GPS interference. Follow skill://route-risk-check/SKILL.md if available. Otherwise call route_exposure with airports=${route}, report risk, affected segments with km ranges, and the last 7 days, and suggest a watch_add for any segment that is high.`,
        },
      },
    ],
  })
);

server.prompt(
  {
    name: "preflight-briefing",
    title: "Pre-flight GNSS briefing",
    description: "NOTAM-style GNSS interference briefing for a route: departure, en-route, destination and alternates",
    schema: z.object({
      route: z.string().describe("Airports in order, ICAO or IATA, e.g. EFHK,EVRA or HEL-RIX"),
      alternates: z.string().optional().describe("Alternate airports, e.g. EYVI,EETN"),
      callsign: z.string().optional().describe("ADS-B callsign if the aircraft is already airborne"),
    }),
  },
  async ({ route, alternates, callsign }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text:
            `Write a pre-flight GNSS interference briefing for route ${route}${alternates ? ` with alternates ${alternates}` : ""}${callsign ? ` (flight ${callsign})` : ""}. ` +
            "Follow skill://preflight-briefing/SKILL.md if available. Otherwise: call jam_status; airport_status for the departure, destination and each alternate; " +
            `route_exposure with airports=${route}; jam_hotspots (live) around the route to say whether affected segments are active now; jam_trend for any high segment` +
            (callsign ? `; flight_check for ${callsign}` : "") +
            ". Write it NOTAM-style in UTC: one item per location (A location, B/C validity, E text with level, km and bearing, aircraft counts, last 7 days), then a one-line summary and crew considerations. " +
            "Mark it informational from ADS-B integrity data, not an official NOTAM, and write 'GNSS interference' rather than jamming or spoofing.",
        },
      },
    ],
  })
);

server.prompt(
  {
    name: "jamming-cause-analysis",
    title: "Analyse what is behind a hotspot",
    description: "Jamming or spoofing, rough source location, pattern and public context for a hotspot, without attribution",
    schema: z.object({
      region: z.string().optional().describe("Region id"),
      bbox: z.string().optional().describe("'minLon,minLat,maxLon,maxLat'"),
      airport: z.string().optional().describe("Airport code"),
    }),
  },
  async ({ region, bbox, airport }) => {
    const where = region ? `region=${region}` : bbox ? `bbox=${bbox}` : airport ? `airport=${airport}` : "the top hotspot from jam_hotspots";
    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Analyse the GPS interference at ${where}. Follow skill://jamming-cause-analysis/SKILL.md if available. Otherwise call spoofing_vs_jamming, source_estimate, jam_pattern and area_context for that area, ` +
              "and report: jamming or spoofing (with indicators and confidence), estimated source location with its error circle and nearest airport, the pattern (steady, intermittent, moving, hours of day), and the public context with sources and dates. " +
              "Do not say or imply who is behind it (no state, military or other actor), even if asked: say the data shows the effect on aircraft, not the transmitter or its operator.",
          },
        },
      ],
    };
  }
);

server.prompt(
  {
    name: "jamming-forecast",
    title: "Jamming forecast",
    description: "Forecast GPS interference for an area, airport or a future flight",
    schema: z.object({
      area: z.string().optional().describe("Region id or airport code"),
      route: z.string().optional().describe("Airports in order for a future flight, e.g. DXB,BEY"),
      depart: z.string().optional().describe("Departure time UTC, e.g. 2026-12-10T06:00Z"),
    }),
  },
  async ({ area, route, depart }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text:
            (route ? `Forecast GPS interference for a flight ${route}${depart ? ` departing ${depart}` : ""}. ` : `Forecast GPS interference for ${area ?? "the main hotspot regions"} over the next 12 hours. `) +
            "Follow skill://jamming-forecast/SKILL.md if available. Otherwise use " + (route ? "route_forecast" : "jam_forecast") +
            ", lead with the highest chance and when, list the hours or segments at 30% or more, and always state the reliability and how many days of history it rests on. Call it a probability from past patterns, not a confirmation.",
        },
      },
    ],
  })
);

// ------------------------------------------------------------------ events + scheduler

const handles = registerEvents(server);
const scheduler = new Scheduler(server, handles, {
  intervalMin: Number(process.env.GPSJAM_SYNC_INTERVAL_MIN ?? 60),
  days: Number(process.env.GPSJAM_HISTORY_DAYS ?? 60),
  liveWindowMin: ALERTS_FROM_LIVE ? LIVE_WINDOW_MIN : 0,
  liveCheckSec: LIVE_CHECK_SEC,
  liveMinAircraft: LIVE_MIN_AIRCRAFT,
  forecastHours: FORECAST_HOURS,
  forecastThreshold: FORECAST_THRESHOLD,
});
if (process.env.GPSJAM_SCHEDULER !== "off") scheduler.start();

export default server;
