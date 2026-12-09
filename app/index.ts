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
    "Start with jam_hotspots or jam_current for 'where is jamming now', jam_trend for 'what changed', route_exposure for flight routes, and watch_* for alerting.",
    "For alerts, subscribe to the MCP Events jamming.threshold_crossed / jamming.new_hotspot, or poll jam_events_since.",
    "Skills: jamming-daily-brief, jamming-incident-triage and route-risk-check describe the standard workflows.",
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
const mapOutput = z.object({
  mode: z.enum(["current", "hotspots", "route"]),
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

interface CurrentArgs { region?: string; bbox?: string; watch?: string; min_level?: "low" | "medium" | "high"; date?: string; window_min?: number }
async function buildCurrent({ region, bbox, watch, min_level = "medium", date, window_min }: CurrentArgs) {
  const win = pickWindow(window_min, date);
  // Fetch low too so the map shows coverage; the agent text lists only >= min_level.
  const { r, note } = await liveOrDaily(["jam-current"], { region, bbox, watch, date, min_level: "low", limit: 0 }, win);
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
    request: { region, bbox, watch, min_level, window_min: win ?? 0, date },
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
      "Where GPS interference is now: hexes at or above a level in a region, bbox or watched area, shown on an interactive map. By default it covers the live window (the last few minutes of collector sweeps); window_min=0 gives the whole UTC day so far, and date gives a past day.",
    inputSchema: z.object({
      ...areaInput,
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
    description: "Reload a jam_current or jam_hotspots map (map view helper)",
    inputSchema: z.object({
      mode: z.enum(["current", "hotspots"]),
      region: z.string().optional(),
      bbox: z.string().optional(),
      watch: z.string().optional(),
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
      const { data, text } = mode === "hotspots" ? await buildHotspots(args) : await buildCurrent(args);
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
    description: "How interference in an area changed: daily series with the latest day compared to its 7 and 30 day baselines. Answers 'what changed this week over X'.",
    inputSchema: z.object({
      ...areaInput,
      days: z.number().int().min(7).max(120).default(30),
      date: z.string().optional().describe("End day YYYY-MM-DD; default latest"),
    }),
    outputSchema: trendOutput,
    view: { name: "area-trend", description: "Line chart of an area's interference against its baseline", prefersBorder: true },
    annotations: readOnly,
  },
  async ({ region, bbox, watch, days, date }) => {
    try {
      const r = await cli(["trend", ...flags({ region, bbox, watch, days, date })]);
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
    description: "Interference along a flight route: jammed segments, share of route affected, risk, and the last 7 days. Give ICAO airports (EFHK,EVRA) or points 'lat,lon;lat,lon'.",
    inputSchema: z.object({
      airports: z.string().optional().describe("ICAO codes in order, e.g. 'EFHK,EVRA,EPWA'"),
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
    description: "Add or replace a watched area (region, bbox, or centre + radius) with an alert threshold. The area is checked on every refresh and fires jamming.threshold_crossed / jamming.cleared events.",
    inputSchema: z.object({
      name: z.string().min(1).describe("Display name; its slug becomes the id"),
      region: z.string().optional(),
      bbox: z.string().optional().describe("'minLon,minLat,maxLon,maxLat'"),
      center: z.string().optional().describe("'lat,lon' (with radius_km)"),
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
      return { content: [{ type: "text" as const, text: `Watching "${w.name}" (id ${w.id}), threshold ${w.threshold_pct}%, bbox ${JSON.stringify(w.bbox)}.` }] };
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
    description: "Events recorded by the monitor (threshold crossed, cleared, new hotspot, feed stale) after a sequence number or time. Polling fallback for clients without MCP Events: pass next_after_seq from the previous call.",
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

// ------------------------------------------------------------------ events + scheduler

const handles = registerEvents(server);
const scheduler = new Scheduler(server, handles, {
  intervalMin: Number(process.env.GPSJAM_SYNC_INTERVAL_MIN ?? 60),
  days: Number(process.env.GPSJAM_HISTORY_DAYS ?? 60),
  liveWindowMin: ALERTS_FROM_LIVE ? LIVE_WINDOW_MIN : 0,
  liveCheckSec: LIVE_CHECK_SEC,
  liveMinAircraft: LIVE_MIN_AIRCRAFT,
});
if (process.env.GPSJAM_SCHEDULER !== "off") scheduler.start();

export default server;
