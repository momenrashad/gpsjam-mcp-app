/**
 * Map tools for the jamming map: draw geofences (polygon, rectangle, circle),
 * measure point to point, drop pins, compare areas, save an area as a watch,
 * and share drawings with the model.
 *
 * Everything here is client-side except: watch_add (save a geofence),
 * area_compare (daily trend for drawn areas), route_exposure (full route check
 * for a measured path) and watch_list_data (show watched areas).
 */
import { useCallTool, useModelContext, useSendFollowUp, useViewTool } from "mcp-use/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Layer, PickingInfo } from "@deck.gl/core";
import { PathLayer, PolygonLayer, ScatterplotLayer, TextLayer } from "@deck.gl/layers";
import { getResolution, latLngToCell } from "h3-js";
import { z } from "zod";

// ------------------------------------------------------------------ types

type LonLat = [number, number];
type RGB = [number, number, number];
export type Tool = "select" | "polygon" | "rect" | "circle" | "measure" | "pin";
type Level = "low" | "medium" | "high";

export interface ToolHex { h3: string; lat: number; lon: number; aircraft: number; bad_aircraft: number; bad_pct: number; level: Level }
interface Shape { id: string; label: string; kind: "polygon" | "rect" | "circle"; ring: LonLat[]; center?: LonLat; radius_km?: number; color: RGB; compare: boolean; watchId?: string }
interface Pin { id: string; label: string; pos: LonLat }
interface WatchArea { id: string; name: string; bbox: number[]; polygon?: LonLat[]; state?: string }
interface TrendDay { date: string; affected_hex_pct: number; area_bad_pct: number; high_hexes: number; medium_hexes: number }
interface CompareRow { label: string; latest?: TrendDay; baseline_7d?: { affected_hex_pct: number }; direction_vs_7d?: string; series: TrendDay[]; note?: string }

export interface ToolsInput {
  hexes: ToolHex[];
  /** Polygon the map was opened with (jam_current polygon=...), as 'lat,lon;...'. */
  initialPolygon?: string;
  forecast?: boolean;
  /** Show a tool result (for example route_exposure) in the map. */
  onShowResult: (structured: unknown) => void;
  /** Ask the map to fit these bounds [minLon, minLat, maxLon, maxLat]. */
  onFit: (b: [number, number, number, number]) => void;
}

// ------------------------------------------------------------------ geodesy

const R = 6371.0088;
const rad = Math.PI / 180;
const NM = 1.852;

export function distKm(a: LonLat, b: LonLat) {
  const dLat = (b[1] - a[1]) * rad, dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearingDeg(a: LonLat, b: LonLat) {
  const y = Math.sin((b[0] - a[0]) * rad) * Math.cos(b[1] * rad);
  const x = Math.cos(a[1] * rad) * Math.sin(b[1] * rad) - Math.sin(a[1] * rad) * Math.cos(b[1] * rad) * Math.cos((b[0] - a[0]) * rad);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const compass = (deg: number) => COMPASS[Math.round(deg / 45) % 8];

function destination(p: LonLat, brg: number, km: number): LonLat {
  const d = km / R, t = brg * rad, la = p[1] * rad, lo = p[0] * rad;
  const la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(t));
  const lo2 = lo + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
  return [((lo2 / rad + 540) % 360) - 180, la2 / rad];
}

/** Point a fraction f of the way along the great circle from a to b. */
function along(a: LonLat, b: LonLat, f: number): LonLat {
  const d = distKm(a, b) / R;
  if (d < 1e-9) return a;
  const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
  const [la1, lo1, la2, lo2] = [a[1] * rad, a[0] * rad, b[1] * rad, b[0] * rad];
  const x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2);
  const y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2);
  const z = A * Math.sin(la1) + B * Math.sin(la2);
  return [Math.atan2(y, x) / rad, Math.atan2(z, Math.sqrt(x * x + y * y)) / rad];
}

function circleRing(c: LonLat, km: number, n = 72): LonLat[] {
  return Array.from({ length: n }, (_, i) => destination(c, (360 * i) / n, km));
}

function rectRing(a: LonLat, b: LonLat): LonLat[] {
  const [x0, x1] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])];
  const [y0, y1] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}

export function inPolygon(p: LonLat, ring: LonLat[]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function areaKm2(ring: LonLat[]) {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    s += (b[0] - a[0]) * rad * (2 + Math.sin(a[1] * rad) + Math.sin(b[1] * rad));
  }
  return Math.abs((s * R * R) / 2);
}

const centroid = (ring: LonLat[]): LonLat => [ring.reduce((s, p) => s + p[0], 0) / ring.length, ring.reduce((s, p) => s + p[1], 0) / ring.length];
const bounds = (pts: LonLat[]): [number, number, number, number] => [
  Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1])),
];
/** 'lat,lon;lat,lon;...' as the server tools take it. */
const toLatLon = (pts: LonLat[]) => pts.map(([lo, la]) => `${la.toFixed(4)},${lo.toFixed(4)}`).join(";");
function parseLatLon(s: string): LonLat[] {
  return s.split(";").map((x) => x.split(",").map(Number)).filter((x) => x.length === 2 && x.every(Number.isFinite)).map(([la, lo]) => [lo, la] as LonLat);
}

// ------------------------------------------------------------------ formatting

export type Units = "km" | "nm";
const fmtDist = (km: number, u: Units) => (u === "nm" ? `${(km / NM).toFixed(km / NM < 10 ? 1 : 0)} NM` : `${km.toFixed(km < 10 ? 1 : 0)} km`);
const fmtArea = (km2: number) => (km2 >= 10000 ? `${Math.round(km2 / 1000).toLocaleString()}k km²` : `${Math.round(km2).toLocaleString()} km²`);
const fmtPos = (p: LonLat) => `${p[1].toFixed(3)}, ${p[0].toFixed(3)}`;

const PALETTE: RGB[] = [[37, 125, 224], [120, 40, 200], [0, 150, 150], [214, 90, 30], [200, 40, 120], [90, 110, 20]];
const LEVEL_RGB: Record<string, RGB> = { low: [10, 172, 35], medium: [251, 179, 21], high: [220, 60, 61], none: [140, 140, 140] };
const rgb = (c: RGB, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

// ------------------------------------------------------------------ analysis

export interface AreaStats { hexes: number; counts: Record<Level, number>; aircraft: number; bad_pct: number; worst?: ToolHex; area_km2: number }

export function areaStats(ring: LonLat[], hexes: ToolHex[]): AreaStats {
  const inside = hexes.filter((h) => inPolygon([h.lon, h.lat], ring));
  const counts: Record<Level, number> = { low: 0, medium: 0, high: 0 };
  let ac = 0, bad = 0;
  let worst: ToolHex | undefined;
  for (const h of inside) {
    counts[h.level]++;
    ac += h.aircraft;
    bad += h.bad_aircraft;
    if (!worst || h.bad_pct > worst.bad_pct) worst = h;
  }
  return { hexes: inside.length, counts, aircraft: ac, bad_pct: ac ? Math.round((1000 * bad) / ac) / 10 : 0, worst, area_km2: areaKm2(ring) };
}

const statusOf = (s: AreaStats) => (s.hexes === 0 ? "no data" : s.counts.high > 0 ? "high" : s.counts.medium > 0 ? "medium" : "low");

export interface PathStats { km: number; legs: { km: number; brg: number }[]; affected_km: number; covered_km: number; segments: { from_km: number; to_km: number; level: Level }[] }

/** Walk a path in ~2 km steps and look up the hex under each step. */
export function pathStats(pts: LonLat[], index: Map<string, ToolHex>, res: number | undefined): PathStats {
  const legs = pts.slice(1).map((p, i) => ({ km: distKm(pts[i], p), brg: bearingDeg(pts[i], p) }));
  const km = legs.reduce((s, l) => s + l.km, 0);
  let affected = 0, covered = 0, at = 0;
  const segments: PathStats["segments"] = [];
  if (res !== undefined) {
    legs.forEach((l, i) => {
      const steps = Math.max(1, Math.ceil(l.km / 2));
      for (let k = 0; k < steps; k++) {
        const p = along(pts[i], pts[i + 1], (k + 0.5) / steps);
        const h = index.get(latLngToCell(p[1], p[0], res));
        const step = l.km / steps;
        if (h) covered += step;
        if (h && h.level !== "low") {
          affected += step;
          const last = segments[segments.length - 1];
          if (last && last.level === h.level && Math.abs(last.to_km - at) < 0.01) last.to_km = at + step;
          else segments.push({ from_km: at, to_km: at + step, level: h.level });
        }
        at += step;
      }
    });
  }
  return { km, legs, affected_km: affected, covered_km: covered, segments };
}

function nearestActive(p: LonLat, hexes: ToolHex[]) {
  let best: { h: ToolHex; km: number } | undefined;
  for (const h of hexes) {
    if (h.level === "low") continue;
    const km = distKm(p, [h.lon, h.lat]);
    if (!best || km < best.km) best = { h, km };
  }
  return best;
}

// ------------------------------------------------------------------ hook

export function useMapTools({ hexes, initialPolygon, forecast, onShowResult, onFit }: ToolsInput) {
  const [tool, setTool] = useState<Tool>("select");
  const [shapes, setShapes] = useState<Shape[]>([]);
  const [pins, setPins] = useState<Pin[]>([]);
  const [measure, setMeasure] = useState<LonLat[]>([]);
  const [measuring, setMeasuring] = useState(false);
  const [draft, setDraft] = useState<LonLat[]>([]);
  const [hover, setHover] = useState<LonLat | undefined>();
  const [units, setUnits] = useState<Units>("km");
  const [showWatches, setShowWatches] = useState(false);
  const [watches, setWatches] = useState<WatchArea[]>([]);
  const [message, setMessage] = useState<string | undefined>();
  const counter = useRef(0);

  const index = useMemo(() => new Map(hexes.map((h) => [h.h3, h])), [hexes]);
  const res = useMemo(() => (hexes.length ? getResolution(hexes[0].h3) : undefined), [hexes]);

  const watchAdd = useCallTool("watch_add" as any) as any;
  const watchData = useCallTool("watch_list_data" as any) as any;
  const compare = useCallTool("area_compare" as any) as any;
  const route = useCallTool("route_exposure" as any) as any;
  const sendFollowUp = useSendFollowUp();
  const modelCtx = useModelContext();

  const nextLabel = () => String.fromCharCode(65 + (counter.current++ % 26));
  const addShape = useCallback((kind: Shape["kind"], ring: LonLat[], extra: Partial<Shape> = {}) => {
    const n = counter.current;
    const s: Shape = { id: `s${Date.now()}${n}`, label: extra.label ?? `Area ${nextLabel()}`, kind, ring, color: PALETTE[n % PALETTE.length], compare: true, ...extra };
    setShapes((xs) => [...xs, s]);
    return s;
  }, []);

  // A map opened with polygon=... starts with that polygon drawn.
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || !initialPolygon) return;
    const ring = parseLatLon(initialPolygon);
    if (ring.length >= 3) {
      seeded.current = true;
      addShape("polygon", ring, { label: "Requested area" });
    }
  }, [initialPolygon, addShape]);

  const cancelDraft = useCallback(() => { setDraft([]); }, []);
  const finishPolygon = useCallback(() => {
    setDraft((d) => {
      if (d.length >= 3) addShape("polygon", d);
      return [];
    });
  }, [addShape]);
  const finishMeasure = useCallback(() => setMeasuring(false), []);

  const choose = useCallback((t: Tool) => {
    setDraft([]);
    setMeasuring(false);
    setTool((cur) => (cur === t ? "select" : t));
  }, []);

  /** deck.gl onClick for the whole map (hex clicks too). */
  const onClick = useCallback(
    (info: PickingInfo) => {
      const c = info.coordinate as LonLat | undefined;
      if (!c || tool === "select") return;
      const p: LonLat = [c[0], c[1]];
      if (tool === "polygon") {
        setDraft((d) => {
          if (d.length >= 3 && info.viewport) {
            const [x0, y0] = info.viewport.project(d[0]);
            if (Math.hypot(x0 - info.x, y0 - info.y) < 12) {
              addShape("polygon", d);
              return [];
            }
          }
          return [...d, p];
        });
      } else if (tool === "rect" || tool === "circle") {
        setDraft((d) => {
          if (!d.length) return [p];
          if (tool === "rect") addShape("rect", rectRing(d[0], p));
          else {
            const km = distKm(d[0], p);
            if (km > 1) addShape("circle", circleRing(d[0], km), { center: d[0], radius_km: km });
          }
          return [];
        });
      } else if (tool === "measure") {
        setMeasure((m) => (measuring ? [...m, p] : [p]));
        setMeasuring(true);
      } else if (tool === "pin") {
        setPins((ps) => [...ps, { id: `p${Date.now()}`, label: `P${ps.length + 1}`, pos: p }]);
      }
    },
    [tool, measuring, addShape]
  );

  const onHover = useCallback((info: PickingInfo) => {
    const c = info.coordinate as LonLat | undefined;
    setHover(c ? [c[0], c[1]] : undefined);
  }, []);

  // Keyboard: Enter finishes, Escape cancels, Backspace removes the last point.
  useEffect(() => {
    if (tool === "select") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.("input,textarea,select")) return;
      if (e.key === "Escape") {
        if (draft.length) cancelDraft();
        else if (measuring) finishMeasure();
        else setTool("select");
      } else if (e.key === "Enter") {
        if (tool === "polygon") finishPolygon();
        if (tool === "measure") finishMeasure();
      } else if (e.key === "Backspace") {
        if (draft.length) setDraft((d) => d.slice(0, -1));
        else if (measuring) setMeasure((m) => m.slice(0, -1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tool, draft.length, measuring, cancelDraft, finishPolygon, finishMeasure]);

  // Watched areas overlay.
  const loadWatches = useCallback(() => {
    watchData
      .callTool({})
      .then((r: any) => setWatches((r.structuredContent?.watches ?? []) as WatchArea[]))
      .catch((e: Error) => setMessage(`Could not load watched areas: ${e.message}`));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { if (showWatches) loadWatches(); }, [showWatches, loadWatches]);

  // ---------------------------------------------------------------- derived

  const stats = useMemo(() => new Map(shapes.map((s) => [s.id, areaStats(s.ring, hexes)])), [shapes, hexes]);
  const mPts = measuring && hover && tool === "measure" ? [...measure, hover] : measure;
  const mStats = useMemo(() => pathStats(measure, index, res), [measure, index, res]);

  // ---------------------------------------------------------------- model context

  const summary = useMemo(() => {
    const lines: string[] = [];
    for (const s of shapes) {
      const st = stats.get(s.id)!;
      const geo = s.kind === "circle" && s.center ? `circle centre ${fmtPos(s.center)} radius ${s.radius_km!.toFixed(0)} km` : `${s.kind} polygon (lat,lon) ${toLatLon(s.ring)}`;
      lines.push(
        `- ${s.label}: ${geo}; ${fmtArea(st.area_km2)}; ${st.hexes} hexes on the map (${st.counts.high} high, ${st.counts.medium} medium, ${st.counts.low} low), ${st.bad_pct}% of ${st.aircraft} aircraft with bad integrity` +
          (st.worst ? `; worst ${st.worst.bad_pct}% at ${st.worst.lat},${st.worst.lon}` : "") +
          (s.watchId ? `; saved as watch ${s.watchId}` : "")
      );
    }
    if (measure.length >= 2) {
      lines.push(`- Measured path (lat,lon) ${toLatLon(measure)}: ${fmtDist(mStats.km, units)}, ${mStats.affected_km.toFixed(0)} km in medium/high interference`);
    }
    for (const p of pins) {
      const h = res !== undefined ? index.get(latLngToCell(p.pos[1], p.pos[0], res)) : undefined;
      const n = nearestActive(p.pos, hexes);
      lines.push(`- Pin ${p.label} at ${fmtPos(p.pos)}: ${h ? `${h.level} (${h.bad_pct}% of ${h.aircraft} aircraft)` : "no data"}` + (n ? `; nearest medium/high ${n.km.toFixed(0)} km ${compass(bearingDeg(p.pos, [n.h.lon, n.h.lat]))}` : ""));
    }
    return lines.length ? `The user drew on the GPS interference map${forecast ? " (forecast: levels are probability bands)" : ""}:\n${lines.join("\n")}\nHex counts cover only the hexes loaded in this map view.` : "";
  }, [shapes, stats, measure, mStats, pins, index, res, hexes, units, forecast]);

  // Keep the model informed of what is drawn (hosts without model context ignore this).
  useEffect(() => {
    const t = setTimeout(() => {
      const op = summary ? modelCtx.add("gpsjam-map-drawings", { type: "text", text: summary }) : modelCtx.remove("gpsjam-map-drawings");
      Promise.resolve(op).catch(() => {});
    }, 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary]);

  // ---------------------------------------------------------------- view tools (model -> map)

  useViewTool(
    {
      name: "map_draw_area",
      description:
        "Draw an area on the open GPS jamming map so the user can see it, compare it or save it as a watch. Give polygon 'lat,lon;lat,lon;...' (3+ points) or center 'lat,lon' with radius_km. Returns the area's stats from the hexes on the map.",
      inputSchema: z.object({
        label: z.string().optional(),
        polygon: z.string().optional(),
        center: z.string().optional(),
        radius_km: z.number().positive().max(2000).optional(),
      }),
    },
    async ({ label, polygon, center, radius_km }: { label?: string; polygon?: string; center?: string; radius_km?: number }) => {
      let s: Shape | undefined;
      if (polygon) {
        const ring = parseLatLon(polygon);
        if (ring.length < 3) return { content: [{ type: "text" as const, text: "polygon needs 3+ points as 'lat,lon;lat,lon;lat,lon'" }], isError: true };
        s = addShape("polygon", ring, label ? { label } : {});
      } else if (center && radius_km) {
        const c = parseLatLon(center)[0];
        if (!c) return { content: [{ type: "text" as const, text: "center must be 'lat,lon'" }], isError: true };
        s = addShape("circle", circleRing(c, radius_km), { center: c, radius_km, ...(label ? { label } : {}) });
      } else {
        return { content: [{ type: "text" as const, text: "Give polygon, or center with radius_km." }], isError: true };
      }
      onFit(bounds(s.ring));
      const st = areaStats(s.ring, hexes);
      return { content: [{ type: "text" as const, text: `Drew ${s.label}: ${fmtArea(st.area_km2)}, ${st.hexes} hexes on the map (${st.counts.high} high, ${st.counts.medium} medium), ${st.bad_pct}% of ${st.aircraft} aircraft with bad integrity.` }] };
    }
  );

  useViewTool(
    {
      name: "map_get_drawings",
      description: "Read what the user drew on the open GPS jamming map: areas (geofences) with their stats, the measured path and pins.",
      inputSchema: z.object({}),
    },
    async () => ({ content: [{ type: "text" as const, text: summary || "Nothing is drawn on the map." }] })
  );

  // ---------------------------------------------------------------- actions

  const saveWatch = useCallback(
    async (s: Shape, form: { name: string; threshold: number; min_hexes: number }) => {
      try {
        await watchAdd.callTool({ name: form.name, polygon: toLatLon(s.ring), threshold: form.threshold, min_hexes: form.min_hexes });
        const id = form.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        setShapes((xs) => xs.map((x) => (x.id === s.id ? { ...x, watchId: id, label: form.name } : x)));
        setMessage(`Watching "${form.name}". Alerts fire when ${form.min_hexes}+ hexes are over ${form.threshold}%.`);
        if (showWatches) loadWatches();
      } catch (e) {
        setMessage(`Could not save the watch: ${(e as Error).message}`);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showWatches, loadWatches]
  );

  const runCompare = useCallback(() => {
    const sel = shapes.filter((s) => s.compare);
    if (!sel.length) return;
    compare.callTool({ areas: sel.map((s) => ({ label: s.label, polygon: toLatLon(s.ring) })), days: 30 }).catch((e: Error) => setMessage(`Compare failed: ${e.message}`));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shapes]);

  const routeCheck = useCallback(() => {
    if (measure.length < 2) return;
    route
      .callTool({ points: toLatLon(measure), corridor_km: 30 })
      .then((r: any) => r.structuredContent && onShowResult(r.structuredContent))
      .catch((e: Error) => setMessage(`Route check failed: ${e.message}`));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measure, onShowResult]);

  const ask = useCallback(() => {
    if (!summary) return;
    sendFollowUp({ prompt: `${summary}\n\nAnalyse these areas for GPS interference: what is affected now, how it compares with the last days, and whether any should be watched.` }).catch((e: Error) =>
      setMessage(`This chat app does not accept messages from the map (${e.message}). Copy the GeoJSON instead.`)
    );
  }, [summary, sendFollowUp]);

  const geojson = useCallback(() => {
    const fc = {
      type: "FeatureCollection",
      features: [
        ...shapes.map((s) => ({ type: "Feature", properties: { name: s.label, kind: s.kind, ...(s.radius_km ? { radius_km: +s.radius_km.toFixed(2) } : {}) }, geometry: { type: "Polygon", coordinates: [[...s.ring, s.ring[0]].map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)])] } })),
        ...(measure.length >= 2 ? [{ type: "Feature", properties: { name: "Measured path", length_km: +mStats.km.toFixed(1) }, geometry: { type: "LineString", coordinates: measure.map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)]) } }] : []),
        ...pins.map((p) => ({ type: "Feature", properties: { name: p.label }, geometry: { type: "Point", coordinates: [+p.pos[0].toFixed(5), +p.pos[1].toFixed(5)] } })),
      ],
    };
    return JSON.stringify(fc);
  }, [shapes, measure, mStats, pins]);

  const copyGeojson = useCallback(() => {
    const text = geojson();
    navigator.clipboard?.writeText(text).then(
      () => setMessage("GeoJSON copied."),
      () => setMessage(`Copy is blocked here. GeoJSON: ${text.slice(0, 400)}${text.length > 400 ? "…" : ""}`)
    ) ?? setMessage(`GeoJSON: ${text.slice(0, 400)}`);
  }, [geojson]);

  const clearAll = useCallback(() => {
    setShapes([]);
    setPins([]);
    setMeasure([]);
    setDraft([]);
    setMeasuring(false);
    setMessage(undefined);
  }, []);

  // ---------------------------------------------------------------- layers

  const layers = useMemo(() => {
    const out: Layer[] = [];
    if (showWatches && watches.length) {
      const rings = watches.map((w) => ({
        w,
        ring: (w.polygon && w.polygon.length >= 3 ? w.polygon : rectRing([w.bbox[0], w.bbox[1]], [w.bbox[2], w.bbox[3]])) as LonLat[],
      }));
      out.push(
        new PolygonLayer<(typeof rings)[number]>({
          id: "tool-watches",
          data: rings,
          getPolygon: (x) => x.ring,
          filled: false,
          stroked: true,
          getLineColor: (x) => (x.w.state === "alert" ? [220, 60, 61, 230] : [60, 60, 60, 200]),
          getLineWidth: 2,
          lineWidthUnits: "pixels",
        }),
        new TextLayer<(typeof rings)[number]>({
          characterSet: "auto", id: "tool-watch-labels",
          data: rings,
          getPosition: (x) => x.ring.reduce((a, p) => (p[1] > a[1] ? p : a), x.ring[0]),
          getText: (x) => `◎ ${x.w.name}${x.w.state === "alert" ? " (alert)" : ""}`,
          getSize: 11,
          getColor: [30, 30, 30, 255],
          background: true,
          getBackgroundColor: [255, 255, 255, 210],
          backgroundPadding: [3, 1],
          getPixelOffset: [0, -10],
        })
      );
    }
    if (shapes.length) {
      out.push(
        new PolygonLayer<Shape>({
          id: "tool-shapes",
          data: shapes,
          getPolygon: (s) => s.ring,
          filled: true,
          stroked: true,
          getFillColor: (s) => [...s.color, 35] as [number, number, number, number],
          getLineColor: (s) => [...s.color, 255] as [number, number, number, number],
          getLineWidth: 2.5,
          lineWidthUnits: "pixels",
          pickable: false,
        }),
        new TextLayer<Shape>({
          characterSet: "auto", id: "tool-shape-labels",
          data: shapes,
          getPosition: (s) => centroid(s.ring),
          getText: (s) => s.label,
          getSize: 13,
          fontWeight: 700,
          getColor: (s) => [...s.color, 255] as [number, number, number, number],
          background: true,
          getBackgroundColor: [255, 255, 255, 220],
          backgroundPadding: [4, 2],
        })
      );
    }
    // Shape being drawn, with a preview to the pointer.
    let preview: LonLat[] = [];
    if (draft.length && hover) {
      if (tool === "polygon") preview = [...draft, hover];
      else if (tool === "rect") preview = [...rectRing(draft[0], hover), rectRing(draft[0], hover)[0]];
      else if (tool === "circle") {
        const ring = circleRing(draft[0], Math.max(0.1, distKm(draft[0], hover)));
        preview = [...ring, ring[0]];
      }
    } else if (draft.length) preview = draft;
    if (preview.length) {
      out.push(
        new PathLayer<LonLat[]>({ id: "tool-draft", data: [preview], getPath: (x) => x, getColor: [37, 125, 224, 255], getWidth: 2, widthUnits: "pixels" }),
        new ScatterplotLayer<LonLat>({ id: "tool-draft-pts", data: tool === "polygon" ? draft : draft.slice(0, 1), getPosition: (x) => x, getRadius: 4, radiusUnits: "pixels", getFillColor: [255, 255, 255, 255], getLineColor: [37, 125, 224, 255], stroked: true, lineWidthMinPixels: 2 })
      );
      if (tool === "circle" && hover) {
        out.push(new TextLayer({ characterSet: "auto", id: "tool-draft-r", data: [hover], getPosition: (x: LonLat) => x, getText: () => fmtDist(distKm(draft[0], hover), units), getSize: 12, background: true, getBackgroundColor: [255, 255, 255, 230], getPixelOffset: [0, -14], getColor: [20, 20, 20, 255] }));
      }
    }
    if (mPts.length) {
      const legs = mPts.slice(1).map((p, i) => ({ a: mPts[i], b: p, km: distKm(mPts[i], p) }));
      // Great-circle path, densified so long legs curve correctly.
      const path = mPts.length > 1 ? legs.flatMap((l, i) => Array.from({ length: 33 }, (_, k) => along(l.a, l.b, k / 32)).slice(i ? 1 : 0)) : mPts;
      out.push(
        new PathLayer<LonLat[]>({ id: "tool-measure-casing", data: [path], getPath: (x) => x, getColor: [255, 255, 255, 255], getWidth: 6, widthUnits: "pixels" }),
        new PathLayer<LonLat[]>({ id: "tool-measure", data: [path], getPath: (x) => x, getColor: [20, 20, 20, 255], getWidth: 2.5, widthUnits: "pixels" }),
        new ScatterplotLayer<LonLat>({ id: "tool-measure-pts", data: mPts, getPosition: (x) => x, getRadius: 4, radiusUnits: "pixels", getFillColor: [255, 255, 255, 255], getLineColor: [20, 20, 20, 255], stroked: true, lineWidthMinPixels: 2 }),
        new TextLayer<(typeof legs)[number]>({
          characterSet: "auto", id: "tool-measure-labels",
          data: legs,
          getPosition: (l) => along(l.a, l.b, 0.5),
          getText: (l) => `${fmtDist(l.km, units)} · ${Math.round(bearingDeg(l.a, l.b))}°`,
          getSize: 11,
          getColor: [20, 20, 20, 255],
          background: true,
          getBackgroundColor: [255, 255, 255, 230],
          backgroundPadding: [3, 1],
          updateTriggers: { getText: units },
        })
      );
    }
    if (pins.length) {
      out.push(
        new ScatterplotLayer<Pin>({ id: "tool-pins", data: pins, getPosition: (p) => p.pos, getRadius: 6, radiusUnits: "pixels", getFillColor: [20, 20, 20, 255], getLineColor: [255, 255, 255, 255], stroked: true, lineWidthMinPixels: 2 }),
        new TextLayer<Pin>({ characterSet: "auto", id: "tool-pin-labels", data: pins, getPosition: (p) => p.pos, getText: (p) => p.label, getSize: 12, fontWeight: 700, getColor: [20, 20, 20, 255], background: true, getBackgroundColor: [255, 255, 255, 230], backgroundPadding: [3, 1], getPixelOffset: [0, -15] })
      );
    }
    return out;
  }, [showWatches, watches, shapes, draft, hover, tool, mPts, units, pins]);

  // ---------------------------------------------------------------- UI

  const hint =
    tool === "polygon" ? (draft.length < 3 ? "Click to add corners." : "Click the first corner, or press Enter, to close the area. Backspace undoes, Esc cancels.")
    : tool === "rect" ? (draft.length ? "Click the opposite corner." : "Click one corner of the rectangle.")
    : tool === "circle" ? (draft.length ? "Click to set the radius." : "Click the centre of the circle.")
    : tool === "measure" ? (measuring ? "Click to add points. Enter or Esc to finish." : "Click a start point. Each click adds a leg.")
    : tool === "pin" ? "Click to drop a pin." : undefined;

  const toolbar = (
    <div className="jt-bar" role="toolbar" aria-label="Map tools">
      {([
        ["select", "Pan", "Pan and click hexes"],
        ["polygon", "Polygon", "Draw a geofence polygon"],
        ["rect", "Box", "Draw a rectangle"],
        ["circle", "Circle", "Draw a circle by centre and radius"],
        ["measure", "Measure", "Measure distance point to point"],
        ["pin", "Pin", "Drop pins to check a point"],
      ] as [Tool, string, string][]).map(([t, label, title]) => (
        <button key={t} type="button" title={title} aria-pressed={tool === t} onClick={() => choose(t)}>
          {label}
        </button>
      ))}
      {tool === "polygon" && draft.length >= 3 && <button type="button" className="jt-go" onClick={finishPolygon}>Finish</button>}
      {tool === "measure" && measuring && <button type="button" className="jt-go" onClick={finishMeasure}>Done</button>}
      {hint && <span className="jt-hint">{hint}</span>}
    </div>
  );

  const any = shapes.length + pins.length + (measure.length >= 2 ? 1 : 0) > 0;
  const compareData = compare.data?.structuredContent?.areas as CompareRow[] | undefined;
  const compared = shapes.filter((s) => s.compare);

  const panel = (
    <>
      <section className="jm-card jt-card">
        <div className="jt-row">
          <h3>Map tools</h3>
          <div className="jt-mini">
            <label title="Show watched areas on the map"><input type="checkbox" checked={showWatches} onChange={(e) => setShowWatches(e.target.checked)} /> Watches</label>
            <button type="button" className="jt-link" onClick={() => setUnits(units === "km" ? "nm" : "km")} title="Switch distance units" aria-label={`Distance units: ${units === "km" ? "km" : "NM"}`}>{units === "km" ? "km" : "NM"}</button>
          </div>
        </div>
        {!any && <p className="jm-sub">Draw an area to see what is inside, compare areas, or save one as a watched geofence. Measure to check a path point to point. Drop pins to check a spot.</p>}
        {message && <p className="jm-sub jt-msg" role="status">{message}</p>}
        {any && (
          <div className="jt-actions">
            <button type="button" onClick={ask} title="Send the drawings to the chat and ask for an analysis">Ask about these</button>
            <button type="button" onClick={copyGeojson}>Copy GeoJSON</button>
            <button type="button" onClick={clearAll}>Clear</button>
          </div>
        )}
      </section>

      {shapes.map((s) => (
        <ShapeCard
          key={s.id}
          s={s}
          st={stats.get(s.id)!}
          forecast={forecast}
          onToggleCompare={() => setShapes((xs) => xs.map((x) => (x.id === s.id ? { ...x, compare: !x.compare } : x)))}
          onRemove={() => setShapes((xs) => xs.filter((x) => x.id !== s.id))}
          onZoom={() => onFit(bounds(s.ring))}
          onSave={(f) => saveWatch(s, f)}
          saving={watchAdd.isPending}
        />
      ))}

      {compared.length >= 2 && (
        <section className="jm-card">
          <h3>Compare areas</h3>
          <table className="jt-table">
            <thead>
              <tr><th></th>{compared.map((s) => <th key={s.id} style={{ color: rgb(s.color) }}>{s.label}</th>)}</tr>
            </thead>
            <tbody>
              {([
                ["Area", (st: AreaStats) => fmtArea(st.area_km2)],
                [forecast ? "Likely" : "High", (st: AreaStats) => st.counts.high],
                [forecast ? "Possible" : "Medium", (st: AreaStats) => st.counts.medium],
                ["Hexes", (st: AreaStats) => st.hexes],
                ...(forecast ? [] : [["Bad aircraft", (st: AreaStats) => (st.aircraft ? `${st.bad_pct}%` : "–")], ["Worst hex", (st: AreaStats) => (st.worst ? `${st.worst.bad_pct}%` : "–")]]),
              ] as [string, (st: AreaStats) => string | number][]).map(([name, f]) => (
                <tr key={name}><td>{name}</td>{compared.map((s) => <td key={s.id}>{f(stats.get(s.id)!)}</td>)}</tr>
              ))}
            </tbody>
          </table>
          {!forecast && (
            <button type="button" className="jt-wide" disabled={compare.isPending} onClick={runCompare}>
              {compare.isPending ? "Loading 30 days…" : "Compare last 30 days"}
            </button>
          )}
          {compareData && <CompareChart rows={compareData} colors={compared.map((s) => s.color)} />}
        </section>
      )}
      {compared.length === 1 && !forecast && (
        <section className="jm-card">
          <button type="button" className="jt-wide" disabled={compare.isPending} onClick={runCompare}>
            {compare.isPending ? "Loading 30 days…" : `30-day trend for ${compared[0].label}`}
          </button>
          {compareData && <CompareChart rows={compareData} colors={compared.map((s) => s.color)} />}
        </section>
      )}

      {measure.length >= 2 && (
        <section className="jm-card">
          <div className="jt-row">
            <h3>Measured path</h3>
            <button type="button" className="jt-link" onClick={() => { setMeasure([]); setMeasuring(false); }}>Remove</button>
          </div>
          <p><b>{fmtDist(mStats.km, units)}</b> in {mStats.legs.length} leg{mStats.legs.length === 1 ? "" : "s"}</p>
          <ol className="jm-list">
            {mStats.legs.map((l, i) => <li key={i}>{fmtDist(l.km, units)}, bearing {Math.round(l.brg)}° ({compass(l.brg)})</li>)}
          </ol>
          {!forecast && res !== undefined && (
            <p>
              {mStats.covered_km > 0 ? (
                <>
                  <b className={`jm-risk ${mStats.segments.some((x) => x.level === "high") ? "high" : mStats.affected_km > 0 ? "medium" : "low"}`}>
                    {Math.round((100 * mStats.affected_km) / mStats.km)}% in medium/high
                  </b>{" "}
                  ({fmtDist(mStats.affected_km, units)}); {Math.round((100 * mStats.covered_km) / mStats.km)}% of the path has data
                </>
              ) : (
                <span className="jm-sub">No hexes with data under this path on this map.</span>
              )}
            </p>
          )}
          {mStats.segments.length > 0 && (
            <ul className="jm-list">
              {mStats.segments.slice(0, 8).map((x, i) => <li key={i}>{fmtDist(x.from_km, units)}–{fmtDist(x.to_km, units)}: {x.level}</li>)}
            </ul>
          )}
          {!forecast && (
            <button type="button" className="jt-wide" disabled={route.isPending} onClick={routeCheck} title="Run the full route check with a 30 km corridor and 7-day history">
              {route.isPending ? "Checking route…" : "Full route check (7 days)"}
            </button>
          )}
        </section>
      )}

      {pins.length > 0 && (
        <section className="jm-card">
          <div className="jt-row">
            <h3>Pins</h3>
            <button type="button" className="jt-link" onClick={() => setPins([])}>Remove all</button>
          </div>
          <ul className="jt-pins">
            {pins.map((p, i) => {
              const h = res !== undefined ? index.get(latLngToCell(p.pos[1], p.pos[0], res)) : undefined;
              const n = nearestActive(p.pos, hexes);
              const prev = i > 0 ? pins[i - 1] : undefined;
              return (
                <li key={p.id}>
                  <b>{p.label}</b> <span className="jm-sub">{fmtPos(p.pos)}</span>
                  <div>{h ? <><span className={`jm-risk ${h.level}`}>{h.level}</span> here, {h.bad_pct}% of {h.aircraft} aircraft</> : <span className="jm-sub">No data in this hex</span>}</div>
                  {n && <div className="jm-sub">Nearest medium/high: {fmtDist(n.km, units)} {compass(bearingDeg(p.pos, [n.h.lon, n.h.lat]))} ({n.h.level}, {n.h.bad_pct}%)</div>}
                  {prev && <div className="jm-sub">From {prev.label}: {fmtDist(distKm(prev.pos, p.pos), units)}, {Math.round(bearingDeg(prev.pos, p.pos))}°</div>}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </>
  );

  return { tool, busy: tool !== "select", layers, onClick, onHover, toolbar, panel };
}

// ------------------------------------------------------------------ components

function ShapeCard({ s, st, forecast, onToggleCompare, onRemove, onZoom, onSave, saving }: {
  s: Shape; st: AreaStats; forecast?: boolean; onToggleCompare: () => void; onRemove: () => void; onZoom: () => void;
  onSave: (f: { name: string; threshold: number; min_hexes: number }) => void; saving: boolean;
}) {
  const [form, setForm] = useState<{ name: string; threshold: number; min_hexes: number } | undefined>();
  const status = statusOf(st);
  return (
    <section className="jm-card jt-shape" style={{ borderLeftColor: rgb(s.color) }}>
      <div className="jt-row">
        <h3 style={{ color: rgb(s.color) }}>{s.label}</h3>
        <div className="jt-mini">
          <label title="Include in the comparison"><input type="checkbox" checked={s.compare} onChange={onToggleCompare} /> Compare</label>
          <button type="button" className="jt-link" onClick={onZoom}>Zoom</button>
          <button type="button" className="jt-link" onClick={onRemove} aria-label={`Remove ${s.label}`}>✕</button>
        </div>
      </div>
      <p className="jm-sub">
        {s.kind === "circle" && s.center ? `Circle, radius ${s.radius_km!.toFixed(0)} km` : s.kind === "rect" ? "Box" : `Polygon, ${s.ring.length} corners`} · {fmtArea(st.area_km2)}
      </p>
      {st.hexes ? (
        <>
          <p>
            <b className={`jm-risk ${status}`}>{forecast ? { high: "Likely", medium: "Possible", low: "Unlikely" }[status as Level] ?? status : status === "low" ? "Clear" : `${status[0].toUpperCase()}${status.slice(1)}`}</b>
            {" · "}{st.counts.high} {forecast ? "likely" : "high"}, {st.counts.medium} {forecast ? "possible" : "medium"}, {st.counts.low} {forecast ? "unlikely" : "low"} of {st.hexes} hexes
          </p>
          {!forecast && <p className="jm-sub">{st.bad_pct}% of {st.aircraft} aircraft with bad integrity{st.worst ? `; worst hex ${st.worst.bad_pct}%` : ""}</p>}
          <LevelBar counts={st.counts} />
        </>
      ) : (
        <p className="jm-sub">No hexes loaded inside this area on this map.</p>
      )}
      {s.watchId ? (
        <p className="jm-sub">Saved as watch <code>{s.watchId}</code>.</p>
      ) : form ? (
        <form
          className="jt-form"
          onSubmit={(e) => {
            e.preventDefault();
            onSave(form);
            setForm(undefined);
          }}
        >
          <label>Name <input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <label>Alert above <input type="number" min={1} max={100} value={form.threshold} onChange={(e) => setForm({ ...form, threshold: +e.target.value })} /> % bad aircraft</label>
          <label>in at least <input type="number" min={1} max={500} value={form.min_hexes} onChange={(e) => setForm({ ...form, min_hexes: +e.target.value })} /> hexes</label>
          <div className="jt-actions">
            <button type="submit" className="jt-go" disabled={saving}>Save watch</button>
            <button type="button" onClick={() => setForm(undefined)}>Cancel</button>
          </div>
        </form>
      ) : (
        <button type="button" className="jt-wide" onClick={() => setForm({ name: s.label, threshold: 10, min_hexes: 2 })}>Watch this area…</button>
      )}
    </section>
  );
}

function LevelBar({ counts }: { counts: Record<Level, number> }) {
  const total = counts.low + counts.medium + counts.high || 1;
  return (
    <div className="jt-levelbar" aria-hidden="true">
      {(["high", "medium", "low"] as Level[]).map((l) => counts[l] > 0 && <span key={l} className={l} style={{ width: `${(100 * counts[l]) / total}%`, background: rgb(LEVEL_RGB[l], l === "low" ? 0.5 : 1) }} />)}
    </div>
  );
}

function CompareChart({ rows, colors }: { rows: CompareRow[]; colors: RGB[] }) {
  const [hover, setHover] = useState<number | undefined>();
  const dates = [...new Set(rows.flatMap((r) => r.series.map((d) => d.date)))].sort();
  if (!dates.length) return <p className="jm-sub">No daily history for these areas.</p>;
  const w = 256, h = 110, pad = 6;
  const max = Math.max(10, ...rows.flatMap((r) => r.series.map((d) => d.affected_hex_pct)));
  const x = (i: number) => pad + (i * (w - 2 * pad)) / Math.max(1, dates.length - 1);
  const y = (v: number) => h - pad - (v / max) * (h - 2 * pad);
  const hd = hover !== undefined ? dates[hover] : dates[dates.length - 1];
  return (
    <div className="jt-compare">
      <svg width={w} height={h} role="img" aria-label="Share of affected hexes per day for each area"
        onMouseLeave={() => setHover(undefined)}
        onMouseMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          setHover(Math.max(0, Math.min(dates.length - 1, Math.round(((e.clientX - r.left - pad) / (w - 2 * pad)) * (dates.length - 1)))));
        }}>
        <line x1={pad} x2={w - pad} y1={h - pad} y2={h - pad} className="jt-axis" />
        {rows.map((r, k) => {
          const pts = r.series.map((d) => `${x(dates.indexOf(d.date)).toFixed(1)},${y(d.affected_hex_pct).toFixed(1)}`);
          return pts.length ? <polyline key={k} points={pts.join(" ")} fill="none" stroke={rgb(colors[k] ?? [80, 80, 80])} strokeWidth={2} /> : null;
        })}
        {hover !== undefined && <line x1={x(hover)} x2={x(hover)} y1={pad} y2={h - pad} className="jt-axis" />}
      </svg>
      <p className="jm-sub">Share of hexes at medium or high, per UTC day (max {Math.round(max)}%).</p>
      <ul className="jt-legend">
        {rows.map((r, k) => {
          const d = r.series.find((s) => s.date === hd);
          return (
            <li key={k}>
              <span className="jt-sw" style={{ background: rgb(colors[k] ?? [80, 80, 80]) }} />
              <b>{r.label}</b>{" "}
              {d ? `${hd.slice(5)}: ${d.affected_hex_pct}% affected, ${d.area_bad_pct}% bad aircraft` : r.note ?? `${hd.slice(5)}: no data`}
              {hover === undefined && r.direction_vs_7d && r.baseline_7d ? ` · ${r.direction_vs_7d} vs 7-day (${r.baseline_7d.affected_hex_pct}%)` : ""}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
