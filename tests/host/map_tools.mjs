// End-to-end check of the map tools in a real browser, through the MCP Apps harness.
// Needs the feed, the app (http://localhost:3000) and `node serve.mjs` running, and
// host.js built from host.ts. Usage: node map_tools.mjs [outDir] [theme]
// Draws a box, a polygon and a circle; compares them; measures a path; drops pins;
// saves a geofence watch; checks model context, follow-up messages and the view tools.
import { chromium } from "/opt/node-tools/node_modules/playwright/index.mjs";
import fs from "node:fs";

const [outDir = "/tmp/map-tools", theme = "light"] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
const page = await browser.newPage({ viewport: { width: 1000, height: 1000 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};
const shot = (name) => page.screenshot({ path: `${outDir}/${name}.png` });

await page.goto(`http://localhost:4000/?tool=jam_current&args=${encodeURIComponent(JSON.stringify({ region: "baltic", min_level: "low", window_min: 0 }))}&theme=${theme}`);
const frame = page.frameLocator("iframe");
await frame.locator(".jm-map canvas").first().waitFor({ timeout: 20000 });
await page.waitForTimeout(3000);
const box = await frame.locator(".jm-map").boundingBox();
const at = (fx, fy) => [box.x + box.width * fx, box.y + box.height * fy];
const click = async (fx, fy) => { const [x, y] = at(fx, fy); await page.mouse.move(x, y); await page.mouse.click(x, y); await page.waitForTimeout(250); };
const tool = (name) => frame.getByRole("toolbar", { name: "Map tools" }).getByRole("button", { name, exact: true }).click();
const side = frame.locator(".jm-side");

// Box over the main jamming cluster.
await tool("Box");
await click(0.3, 0.45);
await click(0.65, 0.85);
// Polygon on the north-east cluster, closed by clicking the first corner.
await tool("Polygon");
await click(0.62, 0.12);
await click(0.95, 0.15);
await click(0.92, 0.42);
await click(0.68, 0.40);
await click(0.62, 0.12);
// Circle in the green west.
await tool("Circle");
await click(0.25, 0.25);
await click(0.33, 0.25);
await tool("Pan");
await page.waitForTimeout(500);
const sideText = await side.innerText();
check(/Area A/.test(sideText) && /Area B/.test(sideText) && /Area C/.test(sideText), "three areas drawn");
check(/Compare areas/.test(sideText), "comparison table shown");
check(/High ·|High/.test(sideText) && /of \d+ hexes/.test(sideText), "area stats computed");
await shot("1-draw-compare");

await frame.getByRole("button", { name: "Compare last 30 days" }).click();
await frame.locator(".jt-compare svg").waitFor({ timeout: 15000 });
check((await frame.locator(".jt-compare polyline").count()) >= 2, "30-day comparison chart has a line per area");
await frame.locator(".jm-card", { hasText: "Compare areas" }).evaluate((el) => el.scrollIntoView({ block: "end" }));
await shot("2-compare-trend");

// Measure a 3-point path across the jamming.
await tool("Measure");
await click(0.15, 0.6);
await click(0.5, 0.65);
await click(0.85, 0.5);
await page.keyboard.press("Enter");
await tool("Pin");
await click(0.45, 0.7);
await click(0.2, 0.3);
await tool("Pan");
await page.waitForTimeout(400);
const t2 = await side.innerText();
check(/Measured path/.test(t2) && /2 legs/.test(t2) && /bearing \d+°/.test(t2), "measured path with legs and bearings");
check(/% in medium\/high/.test(t2), "measured path interference share");
check(/P1/.test(t2) && /P2/.test(t2) && /From P1:/.test(t2), "pins with distance between them");
await frame.locator(".jm-card", { hasText: "Measured path" }).scrollIntoViewIfNeeded();
await shot("3-measure-pins");

// Units toggle.
await frame.getByRole("button", { name: /Distance units/ }).click();
check(/NM/.test(await side.innerText()), "nautical miles toggle");

// Save Area A as a geofence watch.
const cardA = frame.locator(".jt-shape", { hasText: "Area A" });
await cardA.getByRole("button", { name: "Watch this area…" }).click();
await cardA.getByLabel("Name").fill("Baltic box fence");
await cardA.getByRole("button", { name: "Save watch" }).click();
await frame.locator(".jt-msg", { hasText: "Watching" }).waitFor({ timeout: 15000 });
check(true, "watch saved from the map");
const watches = await page.evaluate(async () => {
  const r = await fetch("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "watch_list_data", arguments: {} } }) });
  const t = await r.text();
  const line = t.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(line ? line.slice(6) : t).result.structuredContent.watches;
});
const saved = watches.find((w) => w.id === "baltic-box-fence");
check(!!saved && Array.isArray(saved.polygon) && saved.polygon.length === 4, "watch stored with its 4-corner geofence");
await frame.getByRole("checkbox", { name: "Watches" }).check();
await page.waitForTimeout(1500);
await side.evaluate((el) => (el.scrollTop = 0));
await shot("4-watch-saved");

// Model context and follow-up message.
const ctx = await page.evaluate(() => JSON.stringify(window.__modelContext ?? null));
check(/Area A|Baltic box fence/.test(ctx) && /Measured path/.test(ctx) && /Pin P1/.test(ctx), "drawings shared as model context");
await frame.getByRole("button", { name: "Ask about these" }).click();
await page.waitForTimeout(500);
const msgs = await page.evaluate(() => window.__messages);
check(msgs.length === 1 && /Analyse these areas/.test(JSON.stringify(msgs[0])), "follow-up message sent to the chat");

// The model can draw on the map and read the drawings (view tools).
const drew = await page.evaluate(() => window.__bridge.callTool({ name: "map_draw_area", arguments: { label: "Gdansk 80 km", center: "54.5,18.6", radius_km: 80 } }));
check(/Drew Gdansk 80 km/.test(JSON.stringify(drew)), "map_draw_area view tool");
const got = await page.evaluate(() => window.__bridge.callTool({ name: "map_get_drawings", arguments: {} }));
check(/Gdansk 80 km/.test(JSON.stringify(got)) && /Baltic box fence/.test(JSON.stringify(got)), "map_get_drawings view tool");
await page.waitForTimeout(1500);
await shot("5-model-drew");

// Full route check from the measured path replaces the map with the route result.
await frame.locator(".jm-card", { hasText: "Measured path" }).getByRole("button", { name: /Full route check/ }).click();
await frame.locator(".jm-head h2", { hasText: "Route" }).waitFor({ timeout: 20000 });
check(true, "full route check from the measured path");
await page.waitForTimeout(1500);
await side.evaluate((el) => (el.scrollTop = 0));
await shot("6-route-check");

check(errors.filter((e) => !/WebGL|GPU stall|favicon/i.test(e)).length === 0, `no page errors ${errors.slice(0, 3).join(" | ")}`);
await browser.close();
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
