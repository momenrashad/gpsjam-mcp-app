/** Jamming map: deck.gl H3HexagonLayer on MapLibre, with route and hotspot overlays. */
import { ThemeProvider, useCallTool, useToolContext, useViewTheme } from "mcp-use/react";
import { useEffect, useMemo, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { MapboxOverlay } from "@deck.gl/mapbox";
import { Deck, MapView, WebMercatorViewport, type Layer } from "@deck.gl/core";
import { H3HexagonLayer } from "@deck.gl/geo-layers";
import { GeoJsonLayer, LineLayer, ScatterplotLayer, TextLayer } from "@deck.gl/layers";
import { feature } from "topojson-client";
import countriesTopo from "world-atlas/countries-50m.json" with { type: "json" };
import "./view.css";

type Level = "low" | "medium" | "high";
interface Hex { h3: string; lat: number; lon: number; aircraft: number; bad_aircraft: number; bad_pct: number; level: Level; date: string }
interface Hotspot { id: string; status: "new" | "persistent"; lat: number; lon: number; hexes: number; high_hexes: number; max_bad_pct: number; first_seen: string; region?: string }
interface Sample { lat: number; lon: number; km_from_start: number; level: string; bad_pct: number }
interface NearHex extends Hex { distance_km: number; bearing: string }
interface AreaSummary { status: string; counts: Record<Level, number>; aircraft: number; area_bad_pct: number; worst?: NearHex; nearest_active?: NearHex; approach_level: string }
interface AirportData {
  info: { icao?: string; iata?: string; name: string; city?: string; country?: string; lat: number; lon: number };
  status: string;
  basis: string;
  radius_km: number;
  approach_km: number;
  approach_level: string;
  live?: { summary: AreaSummary; window_min: number; min_aircraft: number };
  day: { date: string; summary: AreaSummary };
  daily: { date: string; status: string; worst_bad_pct: number; high_hexes: number; medium_hexes: number }[];
}
interface PathPoint { lat: number; lon: number; km_from_start: number; minutes_ahead: number; level: string; bad_pct: number }
interface FlightData {
  query: string;
  verdict: string;
  reason: string;
  ahead_min: number;
  aircraft?: { hex: string; callsign: string; registration?: string; type?: string; alt_baro?: number | string; gs?: number; track?: number; nac_p?: number; nic?: number; degraded: boolean; position_lost: boolean; on_ground: boolean };
  position?: { lat: number; lon: number };
  level_at_position?: string;
  path_ahead: PathPoint[];
  first_interference_ahead?: PathPoint;
  recent_track: { ts: string; lat: number; lon: number; bad: boolean }[];
  others: number;
}
interface MapData {
  mode: "current" | "hotspots" | "route" | "airport" | "flight";
  title: string;
  area: string;
  date: string;
  bbox?: number[];
  counts?: Record<Level, number>;
  hexes: Hex[];
  hotspots?: Hotspot[];
  route?: { names: string[]; length_km: number; affected_route_pct: number; risk: string; samples: Sample[]; segments: any[]; daily: { date: string; affected_route_pct: number }[] };
  airport?: AirportData;
  flight?: FlightData;
  synthetic: boolean;
  basemap_style?: string;
  live?: boolean;
  window_min?: number;
  window_from?: string;
  window_to?: string;
  sweeps?: number;
  note?: string;
  refresh_sec?: number;
  request?: Record<string, unknown>;
}

const hhmm = (iso?: string) => (iso ? iso.slice(11, 16) : "");

// Status palette (good / warning / critical), always paired with a text label.
const LEVEL_RGB: Record<string, [number, number, number]> = {
  low: [10, 172, 35],
  medium: [251, 179, 21],
  high: [220, 60, 61],
  none: [120, 120, 120],
};
const LEVEL_LABEL: Record<Level, string> = { low: "Low (<2%)", medium: "Medium (2-10%)", high: "High (>10%)" };

const countries = feature(countriesTopo as any, (countriesTopo as any).objects.countries) as any;

function localStyle(dark: boolean): maplibregl.StyleSpecification {
  return {
    version: 8,
    sources: {},
    layers: [{ id: "bg", type: "background", paint: { "background-color": dark ? "#14181f" : "#dfe8f1" } }],
  };
}

function fitView(d: MapData) {
  if (d.airport) {
    const { lat, lon } = d.airport.info;
    const dLat = (d.airport.radius_km * 1.25) / 111, dLon = dLat / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
    return [lon - dLon, lat - dLat, lon + dLon, lat + dLat] as [number, number, number, number];
  }
  if (d.flight?.position) {
    const pts = [d.flight.position, ...d.flight.path_ahead, ...d.flight.recent_track];
    const lons = pts.map((p) => p.lon), lats = pts.map((p) => p.lat);
    return [Math.min(...lons) - 1.5, Math.min(...lats) - 1, Math.max(...lons) + 1.5, Math.max(...lats) + 1] as [number, number, number, number];
  }
  const pts = d.route?.samples.length ? d.route.samples : d.hexes.filter((h) => h.level !== "low");
  let b = d.bbox && d.bbox[0] > -180 ? d.bbox : undefined;
  if (pts.length) {
    const lons = pts.map((p) => p.lon), lats = pts.map((p) => p.lat);
    b = [Math.min(...lons) - 1, Math.min(...lats) - 1, Math.max(...lons) + 1, Math.max(...lats) + 1];
  }
  return (b ?? [-10, 30, 50, 70]) as [number, number, number, number];
}

function landLayer(dark: boolean) {
  return new GeoJsonLayer({
    id: "land",
    data: countries,
    filled: true,
    stroked: true,
    getFillColor: dark ? [38, 43, 51] : [247, 247, 244],
    getLineColor: dark ? [74, 81, 92] : [185, 189, 196],
    lineWidthMinPixels: 0.6,
    updateTriggers: { getFillColor: dark, getLineColor: dark },
  });
}

function useLayers(d: MapData | undefined, selected: string | undefined, onPick: (h: Hex) => void, dark: boolean): Layer[] {
  return useMemo(() => {
    if (!d) return [];
    const layers: Layer[] = [
      ...(d.basemap_style ? [] : [landLayer(dark)]),
      new H3HexagonLayer<Hex>({
        id: "hexes",
        data: d.hexes,
        getHexagon: (h) => h.h3,
        getFillColor: (h) => [...LEVEL_RGB[h.level], h.level === "low" ? 70 : 190] as [number, number, number, number],
        getLineColor: (h) => (h.h3 === selected ? [25, 25, 25, 255] : [255, 255, 255, 120]),
        getLineWidth: (h) => (h.h3 === selected ? 3 : 1),
        lineWidthUnits: "pixels",
        stroked: true,
        extruded: false,
        pickable: true,
        autoHighlight: true,
        highlightColor: [25, 25, 25, 60],
        onClick: (info) => info.object && onPick(info.object),
        updateTriggers: { getLineColor: selected, getLineWidth: selected },
      }),
    ];
    if (d.hotspots?.length) {
      layers.push(
        new ScatterplotLayer<Hotspot>({
          id: "hotspots",
          data: d.hotspots,
          getPosition: (h) => [h.lon, h.lat],
          getRadius: (h) => 30_000 + Math.sqrt(h.hexes) * 25_000,
          filled: false,
          stroked: true,
          getLineColor: (h) => (h.status === "new" ? [120, 40, 200, 255] : [40, 40, 40, 200]),
          getLineWidth: (h) => (h.status === "new" ? 3 : 1.5),
          lineWidthUnits: "pixels",
        }),
        new TextLayer<Hotspot>({
          id: "hotspot-labels",
          data: d.hotspots,
          getPosition: (h) => [h.lon, h.lat],
          getText: (h, { index }) => `${index + 1}${h.status === "new" ? " NEW" : ""}`,
          getSize: 13,
          getColor: [20, 20, 20, 255],
          background: true,
          getBackgroundColor: [255, 255, 255, 220],
          backgroundPadding: [3, 1],
          getPixelOffset: [0, -18],
          fontWeight: 600,
        })
      );
    }
    if (d.route?.samples.length) {
      const s = d.route.samples;
      const segs = s.slice(1).map((p, i) => ({ from: s[i], to: p }));
      layers.push(
        new LineLayer<{ from: Sample; to: Sample }>({
          id: "route-casing",
          data: segs,
          getSourcePosition: (x) => [x.from.lon, x.from.lat],
          getTargetPosition: (x) => [x.to.lon, x.to.lat],
          getColor: [255, 255, 255, 255],
          getWidth: 7,
          widthUnits: "pixels",
        }),
        new LineLayer<{ from: Sample; to: Sample }>({
          id: "route",
          data: segs,
          getSourcePosition: (x) => [x.from.lon, x.from.lat],
          getTargetPosition: (x) => [x.to.lon, x.to.lat],
          getColor: (x) => [...(LEVEL_RGB[x.to.level] ?? LEVEL_RGB.none), 255] as [number, number, number, number],
          getWidth: 4,
          widthUnits: "pixels",
        })
      );
    }
    if (d.airport) {
      const a = d.airport;
      const p: [number, number] = [a.info.lon, a.info.lat];
      layers.push(
        new ScatterplotLayer<{ r: number; w: number }>({
          id: "airport-rings",
          data: [{ r: a.radius_km * 1000, w: 2 }, { r: a.approach_km * 1000, w: 1 }],
          getPosition: () => p,
          getRadius: (x) => x.r,
          filled: false,
          stroked: true,
          getLineColor: dark ? [230, 230, 230, 220] : [30, 30, 30, 200],
          getLineWidth: (x) => x.w,
          lineWidthUnits: "pixels",
        }),
        new ScatterplotLayer({
          id: "airport",
          data: [a.info],
          getPosition: () => p,
          getRadius: 5,
          radiusUnits: "pixels",
          getFillColor: [37, 125, 224, 255],
          getLineColor: [255, 255, 255, 255],
          stroked: true,
          lineWidthMinPixels: 2,
        }),
        new TextLayer({
          id: "airport-label",
          data: [a.info],
          getPosition: () => p,
          getText: () => a.info.icao || a.info.iata || a.info.name,
          getSize: 13,
          getColor: [20, 20, 20, 255],
          background: true,
          getBackgroundColor: [255, 255, 255, 220],
          backgroundPadding: [3, 1],
          getPixelOffset: [0, -16],
          fontWeight: 600,
        })
      );
    }
    if (d.flight?.position) {
      const f = d.flight;
      const pos = f.position!;
      const path = [pos as { lat: number; lon: number; level?: string }, ...f.path_ahead.slice(1)];
      const segs = path.slice(1).map((q, i) => ({ from: path[i], to: q }));
      layers.push(
        new LineLayer<{ from: any; to: any }>({
          id: "path-casing",
          data: segs,
          getSourcePosition: (x) => [x.from.lon, x.from.lat],
          getTargetPosition: (x) => [x.to.lon, x.to.lat],
          getColor: [255, 255, 255, 255],
          getWidth: 6,
          widthUnits: "pixels",
        }),
        new LineLayer<{ from: any; to: any }>({
          id: "path-ahead",
          data: segs,
          getSourcePosition: (x) => [x.from.lon, x.from.lat],
          getTargetPosition: (x) => [x.to.lon, x.to.lat],
          getColor: (x) => [...(LEVEL_RGB[x.to.level] ?? LEVEL_RGB.none), 255] as [number, number, number, number],
          getWidth: 3,
          widthUnits: "pixels",
        }),
        new ScatterplotLayer<{ lat: number; lon: number; bad: boolean }>({
          id: "recent-track",
          data: f.recent_track,
          getPosition: (x) => [x.lon, x.lat],
          getRadius: 4,
          radiusUnits: "pixels",
          getFillColor: (x) => (x.bad ? [220, 60, 61, 230] : [37, 125, 224, 200]),
        }),
        new ScatterplotLayer({
          id: "aircraft",
          data: [pos],
          getPosition: () => [pos.lon, pos.lat],
          getRadius: 7,
          radiusUnits: "pixels",
          getFillColor: f.aircraft?.degraded ? [220, 60, 61, 255] : [37, 125, 224, 255],
          getLineColor: [255, 255, 255, 255],
          stroked: true,
          lineWidthMinPixels: 2,
        }),
        new TextLayer({
          id: "aircraft-label",
          data: [pos],
          getPosition: () => [pos.lon, pos.lat],
          getText: () => f.aircraft?.callsign || f.query,
          getSize: 13,
          getColor: [20, 20, 20, 255],
          background: true,
          getBackgroundColor: [255, 255, 255, 220],
          backgroundPadding: [3, 1],
          getPixelOffset: [0, -18],
          fontWeight: 600,
        })
      );
    }
    return layers;
  }, [d, selected, onPick, dark]);
}

export default function JamMap() {
  const ctx = useToolContext();
  const theme = useViewTheme();
  const dark = theme === "dark";
  const data = ctx.status === "ready" ? (ctx.toolOutput as unknown as MapData) : undefined;
  // Live maps reload themselves; "fresh" holds the latest reload, the map keeps its viewport.
  const [fresh, setFresh] = useState<MapData | undefined>();
  const [refreshError, setRefreshError] = useState<string | undefined>();
  const refresh = useCallTool("map_refresh" as any) as any;
  const shown = fresh ?? data;
  const canToggle = !!shown && shown.mode !== "route" && shown.mode !== "flight" && !!shown.request;
  const reload = useMemo(
    () => (over: Record<string, unknown> = {}) => {
      const d = fresh ?? data;
      if (!d?.request || d.mode === "route") return;
      const req = Object.fromEntries(Object.entries({ ...d.request, ...over }).filter(([, v]) => v !== undefined && v !== null));
      refresh
        .callTool({ mode: d.mode, ...req })
        .then((r: any) => {
          setFresh(r.structuredContent as MapData);
          setRefreshError(undefined);
        })
        .catch((e: Error) => setRefreshError(e.message));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, fresh]
  );
  useEffect(() => {
    if (!shown?.live || !shown.request) return;
    const t = setInterval(() => reload(), Math.max(15, shown.refresh_sec ?? 60) * 1000);
    return () => clearInterval(t);
  }, [shown, reload]);
  const [selected, setSelected] = useState<Hex | undefined>();
  const history = useCallTool("hex_history" as any) as any;
  const pick = useMemo(
    () => (h: Hex) => {
      setSelected(h);
      history.callTool({ h3: h.h3, days: 30 }).catch(() => {});
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const layers = useLayers(shown, selected?.h3, pick, dark);
  const container = useRef<HTMLDivElement>(null);
  const overlay = useRef<{ setProps: (p: any) => void } | null>(null);
  const [engine, setEngine] = useState<"maplibre" | "deck" | undefined>();

  useEffect(() => {
    if (!data || !container.current) return;
    const bounds = fitView(data);
    const style: string | maplibregl.StyleSpecification = data.basemap_style ?? localStyle(dark);
    let map: maplibregl.Map | undefined;
    let deck: Deck<any> | undefined;
    let fellBack = false;
    const fallback = (why: unknown) => {
      if (fellBack) return;
      fellBack = true;
      console.warn("MapLibre unavailable, using deck.gl only:", why);
      try { map?.remove(); } catch { /* ignore */ }
      const el = container.current!;
      el.innerHTML = "";
      el.style.background = dark ? "#14181f" : "#dfe8f1";
      const base = data.basemap_style ? [landLayer(dark)] : [];
      const width = el.clientWidth || 600, height = el.clientHeight || 400;
      const fit = new WebMercatorViewport({ width, height }).fitBounds(
        [[bounds[0], bounds[1]], [bounds[2], bounds[3]]],
        { padding: 24 }
      );
      deck = new Deck({
        parent: el,
        width: "100%",
        height: "100%",
        views: new MapView({ repeat: false }),
        initialViewState: { longitude: fit.longitude, latitude: fit.latitude, zoom: fit.zoom },
        controller: true,
        layers: [...base, ...layers.map((l) => l.clone({}))],
        getTooltip: tooltip,
      });
      overlay.current = { setProps: (p: any) => deck!.setProps({ layers: [...base, ...(p.layers ?? [])] }) };
      setEngine("deck");
    };
    try {
      map = new maplibregl.Map({
        container: container.current,
        style,
        bounds: [[bounds[0], bounds[1]], [bounds[2], bounds[3]]],
        fitBoundsOptions: { padding: 24 },
        attributionControl: false,
        dragRotate: false,
      });
      map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
      if (data.basemap_style) map.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-left");
      const ov = new MapboxOverlay({ interleaved: false, layers, getTooltip: tooltip });
      map.addControl(ov as unknown as maplibregl.IControl);
      overlay.current = ov;
      const timer = setTimeout(() => !map!.loaded() && fallback("load timeout"), 6000);
      map.on("load", () => { clearTimeout(timer); setEngine("maplibre"); });
      map.on("error", (e) => { if (!map!.loaded()) fallback(e.error); });
    } catch (e) {
      fallback(e);
    }
    return () => {
      try { map?.remove(); } catch { /* ignore */ }
      deck?.finalize();
      overlay.current = null;
    };
    // Re-create only when the result or theme changes; layer updates go through setProps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, dark]);

  useEffect(() => {
    overlay.current?.setProps({ layers });
  }, [layers]);

  if (ctx.status === "pending") return <ThemeProvider><div className="jm-shell jm-loading">Loading interference map…</div></ThemeProvider>;
  if (ctx.status === "error") return <ThemeProvider><div className="jm-shell jm-error">Could not load the map: {ctx.error.message}</div></ThemeProvider>;
  const d = shown!;
  const liveWindow = (d.live ? d.window_min : undefined) ?? (d.request?.window_min as number | undefined) ?? 15;
  const hist = history.data?.structuredContent?.days as { date: string; bad_pct: number; level: string; aircraft: number }[] | undefined;

  return (
    <ThemeProvider>
      <div className={`jm-shell ${dark ? "dark" : ""}`}>
        <header className="jm-head">
          <div>
            <h2>{d.title}</h2>
            <p className="jm-sub">
              {d.live ? (
                <>
                  <span className="jm-live" aria-hidden="true" /> Live: last {d.window_min} min, to {hhmm(d.window_to)} UTC ({d.sweeps} sweep{d.sweeps === 1 ? "" : "s"})
                  {refresh.isPending ? " · updating…" : ""}
                </>
              ) : (
                <>UTC day {d.date}{d.request && !d.request.date ? " so far" : ""}</>
              )}
              {engine === "deck" ? " · simplified basemap" : ""}
            </p>
            {d.note && <p className="jm-sub jm-note">{d.note}</p>}
            {refreshError && <p className="jm-sub jm-note">Refresh failed: {refreshError}</p>}
          </div>
          <div className="jm-actions">
            {canToggle && !d.request?.date && (
              <div className="jm-toggle" role="group" aria-label="Time range">
                <button type="button" aria-pressed={!!d.live} disabled={refresh.isPending} onClick={() => reload({ window_min: liveWindow || 15 })}>
                  Last {liveWindow || 15} min
                </button>
                <button type="button" aria-pressed={!d.live} disabled={refresh.isPending} onClick={() => reload({ window_min: 0 })}>
                  Today
                </button>
              </div>
            )}
            {d.synthetic && <span className="jm-badge" title="Development feed: synthetic data, not real-world">Synthetic data</span>}
          </div>
        </header>
        <div className="jm-body">
          <div className="jm-map" ref={container} role="img" aria-label={`Map of GPS interference hexes for ${d.area}`} />
          <aside className="jm-side">
            <ul className="jm-legend" aria-label="Levels: share of aircraft with bad GPS integrity">
              {(["high", "medium", "low"] as Level[]).map((l) => (
                <li key={l}>
                  <span className={`jm-sw ${l}`} />
                  <span>{LEVEL_LABEL[l]}</span>
                  <b>{d.counts?.[l] ?? d.hexes.filter((h) => h.level === l).length}</b>
                </li>
              ))}
            </ul>
            {d.route && (
              <section className="jm-card">
                <h3>Route {d.route.names.join(" → ")}</h3>
                <p><b className={`jm-risk ${d.route.risk}`}>Risk: {d.route.risk}</b> · {d.route.affected_route_pct}% of {d.route.length_km} km affected</p>
                {d.route.segments.length > 0 && (
                  <ul className="jm-list">
                    {d.route.segments.map((s: any, i: number) => (
                      <li key={i}>km {s.from_km}–{s.to_km}: {s.level}, max {s.max_bad_pct}%</li>
                    ))}
                  </ul>
                )}
                <p className="jm-sub">Last days: {d.route.daily.map((x) => `${x.date.slice(5)} ${x.affected_route_pct}%`).join(" · ")}</p>
              </section>
            )}
            {d.airport && <AirportCard a={d.airport} />}
            {d.flight && <FlightCard f={d.flight} />}
            {d.hotspots && (
              <section className="jm-card">
                <h3>Hotspots</h3>
                <ol className="jm-list">
                  {d.hotspots.map((h) => (
                    <li key={h.id}>
                      {h.status === "new" && <span className="jm-new">NEW</span>} {h.region || `${h.lat}, ${h.lon}`}: {h.hexes} hexes ({h.high_hexes} high), max {h.max_bad_pct}%
                    </li>
                  ))}
                </ol>
              </section>
            )}
            <section className="jm-card">
              {selected ? (
                <>
                  <h3>Hex {selected.h3}</h3>
                  <p>
                    <b>{LEVEL_LABEL[selected.level]}</b>: {selected.bad_pct}% ({selected.bad_aircraft} of {selected.aircraft} aircraft)
                  </p>
                  {history.isPending && <p className="jm-sub">Loading 30-day history…</p>}
                  {hist && <Spark days={hist} />}
                </>
              ) : (
                <p className="jm-sub">Click a hex for its 30-day history.{d.live ? " Live counts are small: one bad aircraft can make a hex high." : ""}</p>
              )}
            </section>
            <p className="jm-foot">Interference indicator from ADS-B position integrity, not proof of jamming.</p>
          </aside>
        </div>
      </div>
    </ThemeProvider>
  );
}

const STATUS_LABEL: Record<string, string> = {
  affected: "Affected", watch: "Watch", clear: "Clear", no_data: "No coverage",
  in_interference: "In interference", approaching: "Approaching interference", not_found: "Not found", unknown: "Unknown",
};
const STATUS_CLASS: Record<string, string> = { affected: "high", in_interference: "high", watch: "medium", approaching: "medium", clear: "low" };
const near = (h?: NearHex) => (h ? `${h.bad_pct}% of ${h.aircraft} aircraft, ${h.distance_km} km ${h.bearing}` : "none");

function AirportCard({ a }: { a: AirportData }) {
  const s = a.basis === "live" && a.live ? a.live.summary : a.day.summary;
  return (
    <section className="jm-card">
      <h3>{a.info.name}</h3>
      <p className="jm-sub">{[a.info.icao, a.info.iata, a.info.city, a.info.country].filter(Boolean).join(" · ")}</p>
      <p><b className={`jm-risk ${STATUS_CLASS[a.status] ?? ""}`}>{STATUS_LABEL[a.status] ?? a.status}</b> within {a.radius_km} km ({a.basis === "live" ? "live" : `UTC day ${a.day.date}`})</p>
      <ul className="jm-list">
        <li>Terminal area ({a.approach_km} km): {a.approach_level === "none" ? "no data" : a.approach_level}</li>
        <li>Worst: {near(s.worst)}</li>
        <li>Nearest medium/high: {near(s.nearest_active)}</li>
        {a.live && a.basis === "live" && <li>Today so far: {STATUS_LABEL[a.day.summary.status] ?? a.day.summary.status}</li>}
      </ul>
      {a.daily.length > 0 && (
        <p className="jm-sub" title="● affected · ◐ watch · ○ clear">Last days (● affected, ◐ watch, ○ clear): {a.daily.map((x) => `${x.date.slice(5)} ${x.status === "affected" ? "●" : x.status === "watch" ? "◐" : "○"}`).join(" ")}</p>
      )}
      <p className="jm-sub">Outer ring: {a.radius_km} km. Inner ring: terminal area.</p>
    </section>
  );
}

function FlightCard({ f }: { f: FlightData }) {
  const ac = f.aircraft;
  const alt = ac ? (ac.on_ground ? "on ground" : ac.alt_baro !== undefined ? `FL${Math.round(Number(ac.alt_baro) / 100)}` : "") : "";
  const hit = f.first_interference_ahead;
  return (
    <section className="jm-card">
      <h3>Flight {ac?.callsign || f.query}</h3>
      <p><b className={`jm-risk ${STATUS_CLASS[f.verdict] ?? ""}`}>{STATUS_LABEL[f.verdict] ?? f.verdict}</b></p>
      <p className="jm-sub">{f.reason}</p>
      {ac && (
        <ul className="jm-list">
          <li>{[ac.type, ac.registration, ac.hex].filter(Boolean).join(" · ")}</li>
          <li>{[alt, ac.gs !== undefined ? `${ac.gs} kt` : "", ac.track !== undefined ? `track ${Math.round(ac.track)}°` : ""].filter(Boolean).join(", ")}</li>
          <li>Own integrity: NACp {ac.nac_p ?? "n/a"}{ac.position_lost ? ", position lost" : ac.degraded ? ", degraded" : ", normal"}</li>
          {hit && <li>Ahead: {hit.level} in {hit.km_from_start} km, about {hit.minutes_ahead} min</li>}
        </ul>
      )}
      <p className="jm-sub">Line: next {f.ahead_min} min on current track. Dots: recent positions (red = degraded).{f.others ? ` ${f.others} more aircraft matched.` : ""}</p>
    </section>
  );
}

function tooltip({ object, layer }: any) {
  if (!object || layer?.id !== "hexes") return null;
  const h = object as Hex;
  return { text: `${LEVEL_LABEL[h.level]}\n${h.bad_pct}% of ${h.aircraft} aircraft` };
}

function Spark({ days }: { days: { date: string; bad_pct: number; level: string }[] }) {
  const [hover, setHover] = useState<number | undefined>();
  if (!days.length) return <p className="jm-sub">No history for this hex.</p>;
  const w = 260, h = 70, pad = 4;
  const max = Math.max(12, ...days.map((d) => d.bad_pct));
  const x = (i: number) => pad + (i * (w - 2 * pad)) / Math.max(1, days.length - 1);
  const y = (v: number) => h - pad - (v / max) * (h - 2 * pad);
  const path = days.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(d.bad_pct).toFixed(1)}`).join("");
  const hv = hover !== undefined ? days[hover] : days[days.length - 1];
  return (
    <div className="jm-spark">
      <svg width={w} height={h} role="img" aria-label="Daily share of bad aircraft for this hex"
        onMouseLeave={() => setHover(undefined)}
        onMouseMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const i = Math.round(((e.clientX - r.left - pad) / (w - 2 * pad)) * (days.length - 1));
          setHover(Math.max(0, Math.min(days.length - 1, i)));
        }}>
        <line x1={pad} x2={w - pad} y1={y(10)} y2={y(10)} className="jm-ref" />
        <path d={path} className="jm-line" />
        {hover !== undefined && <circle cx={x(hover)} cy={y(days[hover].bad_pct)} r={4} className="jm-dot" />}
      </svg>
      <p className="jm-sub">{hv.date}: {hv.bad_pct}% ({hv.level}) · dashed line = 10% high threshold</p>
    </div>
  );
}
