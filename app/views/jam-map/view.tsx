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
interface MapData {
  mode: "current" | "hotspots" | "route";
  title: string;
  area: string;
  date: string;
  bbox?: number[];
  counts?: Record<Level, number>;
  hexes: Hex[];
  hotspots?: Hotspot[];
  route?: { names: string[]; length_km: number; affected_route_pct: number; risk: string; samples: Sample[]; segments: any[]; daily: { date: string; affected_route_pct: number }[] };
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
  const canToggle = !!shown && shown.mode !== "route" && !!shown.request;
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
