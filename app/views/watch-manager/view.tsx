/** Watch manager: list, add and remove watched areas. Saves through tools. */
import { ThemeProvider, useCallTool, useToolContext, useViewTheme } from "mcp-use/react";
import { useState } from "react";
import "./view.css";

interface Watch { id: string; name: string; bbox: number[]; threshold_pct: number; min_aircraft: number; min_hexes: number; state?: string; last_date?: string; hexes_over: number; area_bad_pct: number }
interface Data { watches: Watch[]; regions: { id: string; name: string; bbox: number[] }[]; synthetic: boolean }

type AreaKind = "center" | "region" | "bbox";

export default function WatchManager() {
  const ctx = useToolContext();
  const dark = useViewTheme() === "dark";
  const add = useCallTool("watch_add" as any) as any;
  const remove = useCallTool("watch_remove" as any) as any;
  const reload = useCallTool("watch_list_data" as any) as any;
  const [kind, setKind] = useState<AreaKind>("center");
  const [form, setForm] = useState({ name: "", center: "", radius_km: "150", region: "", bbox: "", threshold: "10", min_hexes: "2" });
  const [msg, setMsg] = useState<string>("");

  if (ctx.status === "pending") return <ThemeProvider><div className="wm-shell">Loading watched areas…</div></ThemeProvider>;
  if (ctx.status === "error") return <ThemeProvider><div className="wm-shell wm-error">{ctx.error.message}</div></ThemeProvider>;
  const data: Data = (reload.data?.structuredContent as Data) ?? (ctx.toolOutput as unknown as Data);

  const refresh = () => reload.callTool({}).catch(() => {});
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg("");
    const args: Record<string, unknown> = { name: form.name.trim(), threshold: Number(form.threshold), min_hexes: Number(form.min_hexes) };
    if (kind === "center") { args.center = form.center.trim(); args.radius_km = Number(form.radius_km); }
    if (kind === "region") args.region = form.region;
    if (kind === "bbox") args.bbox = form.bbox.trim();
    try {
      const r = await add.callTool(args);
      setMsg(textOf(r) || "Saved.");
      setForm({ ...form, name: "" });
      await refresh();
    } catch (err) {
      setMsg(`Could not save: ${(err as Error).message}`);
    }
  };
  const del = async (id: string) => {
    try {
      await remove.callTool({ id });
      await refresh();
    } catch (err) {
      setMsg(`Could not remove: ${(err as Error).message}`);
    }
  };

  return (
    <ThemeProvider>
      <div className={`wm-shell ${dark ? "dark" : ""}`}>
        <header className="wm-head">
          <h2>Watched areas</h2>
          {data.synthetic && <span className="wm-badge">Synthetic data</span>}
        </header>
        {data.watches.length === 0 ? (
          <p className="wm-sub">Nothing watched yet. Add an area below; it is checked on every data refresh.</p>
        ) : (
          <table className="wm-table">
            <thead><tr><th>Area</th><th>Threshold</th><th>State</th><th>Hexes over</th><th>Area %</th><th /></tr></thead>
            <tbody>
              {data.watches.map((w) => (
                <tr key={w.id}>
                  <td><b>{w.name}</b><br /><span className="wm-sub">{w.id}</span></td>
                  <td>{w.threshold_pct}% · ≥{w.min_hexes} hexes</td>
                  <td>
                    <span className={`wm-state ${w.state || "unknown"}`}>
                      {w.state === "alert" ? "▲ Alert" : w.state === "normal" ? "● Normal" : "○ Not checked"}
                    </span>
                    {w.last_date && <span className="wm-sub"> {w.last_date}</span>}
                  </td>
                  <td>{w.hexes_over}</td>
                  <td>{w.area_bad_pct}</td>
                  <td><button className="wm-del" disabled={remove.isPending} onClick={() => del(w.id)} aria-label={`Remove ${w.name}`}>Remove</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <form className="wm-form" onSubmit={submit}>
          <h3>Add an area</h3>
          <label>Name<input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Helsinki approach" /></label>
          <div className="wm-kinds" role="radiogroup" aria-label="Area type">
            {(["center", "region", "bbox"] as AreaKind[]).map((k) => (
              <label key={k} className={kind === k ? "on" : ""}>
                <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} />
                {k === "center" ? "Centre + radius" : k === "region" ? "Region" : "Bounding box"}
              </label>
            ))}
          </div>
          {kind === "center" && (
            <div className="wm-row">
              <label>Centre (lat,lon)<input required value={form.center} onChange={(e) => setForm({ ...form, center: e.target.value })} placeholder="60.32,24.96" /></label>
              <label>Radius km<input required type="number" min="10" max="2000" value={form.radius_km} onChange={(e) => setForm({ ...form, radius_km: e.target.value })} /></label>
            </div>
          )}
          {kind === "region" && (
            <label>Region
              <select required value={form.region} onChange={(e) => setForm({ ...form, region: e.target.value })}>
                <option value="">Choose…</option>
                {data.regions.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </label>
          )}
          {kind === "bbox" && (
            <label>Bounding box (minLon,minLat,maxLon,maxLat)<input required value={form.bbox} onChange={(e) => setForm({ ...form, bbox: e.target.value })} placeholder="31,33,36,36.5" /></label>
          )}
          <div className="wm-row">
            <label>Alert at % bad aircraft<input type="number" min="1" max="100" value={form.threshold} onChange={(e) => setForm({ ...form, threshold: e.target.value })} /></label>
            <label>Min hexes over<input type="number" min="1" max="50" value={form.min_hexes} onChange={(e) => setForm({ ...form, min_hexes: e.target.value })} /></label>
          </div>
          <button type="submit" disabled={add.isPending}>{add.isPending ? "Saving…" : "Save area"}</button>
          {msg && <p className="wm-msg" role="status">{msg}</p>}
        </form>
      </div>
    </ThemeProvider>
  );
}

function textOf(r: any): string {
  const c = r?.content?.find?.((x: any) => x.type === "text");
  return c?.text ?? "";
}
