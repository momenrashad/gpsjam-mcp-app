/** Area trend: one metric at a time against its 7 and 30 day baselines. */
import { ThemeProvider, useToolContext, useViewTheme } from "mcp-use/react";
import { useState } from "react";
import "./view.css";

interface Day { date: string; hexes: number; medium_hexes: number; high_hexes: number; aircraft: number; area_bad_pct: number; affected_hex_pct: number }
interface Trend {
  area: string;
  date: string;
  latest?: Day;
  direction_vs_7d?: string;
  baseline_7d?: { affected_hex_pct: number; area_bad_pct: number };
  baseline_30d?: { affected_hex_pct: number; area_bad_pct: number };
  change_pct_vs_7d?: { affected_hex_pct: number | null; area_bad_pct: number | null };
  change_pct_vs_30d?: { affected_hex_pct: number | null; area_bad_pct: number | null };
  series: Day[];
  note?: string;
  synthetic: boolean;
}
type Metric = "affected_hex_pct" | "area_bad_pct";
const METRICS: Record<Metric, string> = {
  affected_hex_pct: "Hexes at medium or high (%)",
  area_bad_pct: "Aircraft with bad GPS integrity (%)",
};

const fmt = (v: number | null | undefined) => (v === null || v === undefined ? "n/a" : `${v > 0 ? "+" : ""}${v}%`);

export default function AreaTrend() {
  const ctx = useToolContext();
  const dark = useViewTheme() === "dark";
  const [metric, setMetric] = useState<Metric>("affected_hex_pct");
  const [hover, setHover] = useState<number | undefined>();
  const [table, setTable] = useState(false);
  if (ctx.status === "pending") return <ThemeProvider><div className="tr-shell">Loading trend…</div></ThemeProvider>;
  if (ctx.status === "error") return <ThemeProvider><div className="tr-shell tr-error">{ctx.error.message}</div></ThemeProvider>;
  const t = ctx.toolOutput as unknown as Trend;
  if (!t.series.length) return <ThemeProvider><div className="tr-shell">{t.note ?? "No data for this area."}</div></ThemeProvider>;

  const s = t.series;
  const W = 640, H = 240, L = 40, R = 70, T = 12, B = 26;
  const vals = s.map((d) => d[metric]);
  const b7 = t.baseline_7d?.[metric], b30 = t.baseline_30d?.[metric];
  const max = Math.max(5, ...vals, b7 ?? 0, b30 ?? 0) * 1.1;
  const x = (i: number) => L + (i * (W - L - R)) / Math.max(1, s.length - 1);
  const y = (v: number) => T + (1 - v / max) * (H - T - B);
  const path = s.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(d[metric]).toFixed(1)}`).join("");
  const ticks = [0, max / 2, max].map((v) => Math.round(v));
  const hv = hover !== undefined ? s[hover] : undefined;
  const last = s[s.length - 1];
  const dir = t.direction_vs_7d ?? "steady";

  return (
    <ThemeProvider>
      <div className={`tr-shell ${dark ? "dark" : ""}`}>
        <header className="tr-head">
          <div>
            <h2>{t.area}</h2>
            <p className="tr-sub">Daily GPS interference, UTC days to {t.date}</p>
          </div>
          {t.synthetic && <span className="tr-badge">Synthetic data</span>}
        </header>
        <div className="tr-stats">
          <div><span className="tr-big">{last[metric]}%</span><span className="tr-sub">latest</span></div>
          <div><span className="tr-big">{fmt(t.change_pct_vs_7d?.[metric])}</span><span className="tr-sub">vs 7-day baseline</span></div>
          <div><span className="tr-big">{fmt(t.change_pct_vs_30d?.[metric])}</span><span className="tr-sub">vs 30-day baseline</span></div>
          <div><span className={`tr-big tr-dir ${dir}`}>{dir === "rising" ? "▲" : dir === "falling" ? "▼" : "■"} {dir}</span><span className="tr-sub">direction</span></div>
        </div>
        <div className="tr-controls" role="group" aria-label="Metric">
          {(Object.keys(METRICS) as Metric[]).map((m) => (
            <button key={m} className={m === metric ? "on" : ""} onClick={() => setMetric(m)}>{METRICS[m]}</button>
          ))}
          <button className={`tr-table-btn ${table ? "on" : ""}`} onClick={() => setTable(!table)}>{table ? "Chart" : "Table"}</button>
        </div>
        {table ? (
          <div className="tr-table-wrap">
            <table className="tr-table">
              <thead><tr><th>Date</th><th>Hexes</th><th>High</th><th>Medium</th><th>Affected %</th><th>Bad aircraft %</th><th>Aircraft</th></tr></thead>
              <tbody>
                {[...s].reverse().map((d) => (
                  <tr key={d.date}><td>{d.date}</td><td>{d.hexes}</td><td>{d.high_hexes}</td><td>{d.medium_hexes}</td><td>{d.affected_hex_pct}</td><td>{d.area_bad_pct}</td><td>{d.aircraft}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="tr-chart">
            <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${METRICS[metric]} per day for ${t.area}`}
              onMouseLeave={() => setHover(undefined)}
              onMouseMove={(e) => {
                const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
                const px = ((e.clientX - r.left) / r.width) * W;
                const i = Math.round(((px - L) / (W - L - R)) * (s.length - 1));
                setHover(Math.max(0, Math.min(s.length - 1, i)));
              }}>
              {ticks.map((v) => (
                <g key={v}>
                  <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className="tr-grid" />
                  <text x={L - 6} y={y(v) + 4} className="tr-axis" textAnchor="end">{v}%</text>
                </g>
              ))}
              <text x={L} y={H - 6} className="tr-axis">{s[0].date.slice(5)}</text>
              <text x={W - R} y={H - 6} className="tr-axis" textAnchor="end">{last.date.slice(5)}</text>
              {b30 !== undefined && (
                <g><line x1={L} x2={W - R} y1={y(b30)} y2={y(b30)} className="tr-base b30" /><text x={W - R + 4} y={y(b30) + 4} className="tr-axis">30d {b30}%</text></g>
              )}
              {b7 !== undefined && (
                <g><line x1={L} x2={W - R} y1={y(b7)} y2={y(b7)} className="tr-base b7" /><text x={W - R + 4} y={y(b7) + 4} className="tr-axis">7d {b7}%</text></g>
              )}
              <path d={path} className="tr-line" />
              <circle cx={x(s.length - 1)} cy={y(last[metric])} r={4} className="tr-dot" />
              {hv && (
                <g>
                  <line x1={x(hover!)} x2={x(hover!)} y1={T} y2={H - B} className="tr-cross" />
                  <circle cx={x(hover!)} cy={y(hv[metric])} r={4} className="tr-dot" />
                </g>
              )}
            </svg>
            {hv && (
              <div className="tr-tip" style={{ left: `${(x(hover!) / W) * 100}%` }}>
                <b>{hv.date}</b><br />
                {METRICS[metric]}: {hv[metric]}%<br />
                {hv.high_hexes} high · {hv.medium_hexes} medium of {hv.hexes} hexes<br />
                {hv.aircraft.toLocaleString()} aircraft
              </div>
            )}
          </div>
        )}
        <p className="tr-foot">Dashed lines: mean of the previous 7 and 30 days. Interference indicator from ADS-B position integrity, not proof of jamming.</p>
      </div>
    </ThemeProvider>
  );
}
