// Outbound alerts for people: Slack incoming webhooks and generic signed
// webhooks. This is the fallback for MCP clients that do not consume MCP
// Events yet (Claude Desktop and Claude Code, as of Dec 2026).
//
// GPSJAM_SLACK_WEBHOOK_URL  Slack incoming-webhook URL (optional)
// GPSJAM_WEBHOOK_URLS       comma-separated URLs that get the raw event JSON (optional)
// GPSJAM_WEBHOOK_SECRET     HMAC-SHA256 key; adds X-Gpsjam-Signature: sha256=<hex>
//                           and X-Gpsjam-Timestamp to generic webhooks (optional)

import { createHmac } from "node:crypto";
import type { JamEvent } from "./events.js";

const slackUrl = process.env.GPSJAM_SLACK_WEBHOOK_URL ?? "";
const genericUrls = (process.env.GPSJAM_WEBHOOK_URLS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const secret = process.env.GPSJAM_WEBHOOK_SECRET ?? "";

export const webhookTargets = () => ({ slack: Boolean(slackUrl), generic: genericUrls.length });

async function post(url: string, body: string, headers: Record<string, string> = {}) {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return;
      lastErr = new Error(`HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
  console.warn(`[gpsjam] webhook to ${new URL(url).host} failed: ${String(lastErr)}`);
}

function when(d: any): string {
  return d.live && d.window_to ? `in the last ${d.window_min} min (to ${String(d.window_to).slice(11, 16)} UTC)` : `on ${d.date}`;
}

export function describeEvent(e: JamEvent): string {
  const d = e.data as any;
  switch (e.name) {
    case "jamming.threshold_crossed":
      return `:red_circle: GPS interference over threshold in *${d.watch_name}* ${when(d)}: ${d.hexes_over} hexes above ${d.threshold_pct}% bad aircraft (area ${d.area_bad_pct}%, worst ${d.worst_hex?.bad_pct}%).`;
    case "jamming.cleared":
      return `:large_green_circle: GPS interference cleared in *${d.watch_name}* ${when(d)} (area ${d.area_bad_pct}%).`;
    case "forecast.risk_rising":
      return `:crystal_ball: Rising GPS interference risk for *${d.watch_name}*: ${Math.round(d.max_probability * 100)}% chance of medium or high interference around ${String(d.peak_hour_utc).slice(11, 16)} UTC (in about ${d.hours_ahead} h). Forecast reliability ${d.reliability} (${d.hourly_history_days} day(s) of hourly history).`;
    case "jamming.new_hotspot":
      return `:warning: New GPS interference hotspot near ${d.lat}, ${d.lon}${d.region ? ` (${d.region})` : ""}: ${d.hexes} hexes, ${d.high_hexes} high, max ${d.max_bad_pct}% bad aircraft${d.live ? ` ${when(d)}` : ""}. First seen ${d.first_seen}.`;
    case "data.feed_stale":
      return `:hourglass: GPS interference feed is stale: latest day ${d.latest_date}, ${d.hours_since_day_end} h since it ended.`;
    default:
      return `${e.name}: ${JSON.stringify(e.data)}`;
  }
}

export async function deliverWebhooks(events: JamEvent[]) {
  if (!events.length) return;
  const jobs: Promise<void>[] = [];
  if (slackUrl) {
    const text = events.map(describeEvent).join("\n") + "\n_Interference indicator from ADS-B integrity data; confirm before acting._";
    jobs.push(post(slackUrl, JSON.stringify({ text })));
  }
  for (const url of genericUrls) {
    for (const e of events) {
      const body = JSON.stringify(e);
      const headers: Record<string, string> = { "x-gpsjam-event": e.name, "x-gpsjam-event-id": e.eventId };
      if (secret) {
        const ts = Math.floor(Date.now() / 1000).toString();
        headers["x-gpsjam-timestamp"] = ts;
        headers["x-gpsjam-signature"] = "sha256=" + createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
      }
      jobs.push(post(url, body, headers));
    }
  }
  await Promise.all(jobs);
}
