// MCP Events (SEP-3415, served by mcp-use in webhook + poll modes) and the
// scheduler that produces them. Detection lives in the Go CLI (`check`), which
// diffs each new day against watched areas and history and dedupes events in
// SQLite; this module fans the new ones out to MCP subscribers and webhooks.

import { z } from "zod";
import type { MCPServer } from "mcp-use";
import { cli, flags } from "./cli.js";
import { deliverWebhooks } from "./webhooks.js";

export interface JamEvent {
  seq: number;
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
}

const bbox = z.array(z.number()).length(4).describe("[minLon, minLat, maxLon, maxLat]");
const worstHex = z.object({ h3: z.string(), bad_pct: z.number(), lat: z.number(), lon: z.number(), aircraft: z.number() });

const watchPayload = z.object({
  watch_id: z.string(),
  watch_name: z.string(),
  date: z.string().describe("UTC day evaluated"),
  threshold_pct: z.number(),
  hexes_over: z.number().describe("Hexes above the threshold"),
  hexes_total: z.number(),
  area_bad_pct: z.number().describe("Share of bad aircraft across the area"),
  bbox,
  worst_hex: worstHex,
});

const watchFilter = z.object({
  watch_id: z.string().optional().describe("Only this watched area (id from watch_list). Omit for all."),
});

export function registerEvents(server: MCPServer<any>) {
  const handles = {
    "jamming.threshold_crossed": server.event({
      name: "jamming.threshold_crossed",
      description: "A watched area goes above its alert threshold (enough hexes over the % of aircraft with bad GPS integrity).",
      inputSchema: watchFilter,
      payloadSchema: watchPayload,
    }),
    "jamming.cleared": server.event({
      name: "jamming.cleared",
      description: "A watched area that was in alert drops back below its threshold.",
      inputSchema: watchFilter,
      payloadSchema: watchPayload,
    }),
    "jamming.new_hotspot": server.event({
      name: "jamming.new_hotspot",
      description: "A cluster of high-interference hexes appears where there was no recent history (first active within the last 3 days).",
      inputSchema: z.object({
        region: z.string().optional().describe("Only hotspots in this region name, e.g. 'Baltic Sea'. Omit for all."),
      }),
      payloadSchema: z.object({
        hotspot_id: z.string(),
        date: z.string(),
        first_seen: z.string(),
        lat: z.number(),
        lon: z.number(),
        region: z.string().optional(),
        hexes: z.number(),
        high_hexes: z.number(),
        max_bad_pct: z.number(),
        mean_bad_pct: z.number(),
        bbox,
      }),
    }),
    "data.feed_stale": server.event({
      name: "data.feed_stale",
      description: "The upstream interference feed missed its daily refresh.",
      payloadSchema: z.object({
        latest_date: z.string(),
        hours_since_day_end: z.number(),
        expected_within_hours: z.number(),
      }),
    }),
  } as const;
  return handles;
}

export type EventHandles = ReturnType<typeof registerEvents>;

export interface CycleResult {
  ran_at: string;
  latest_date?: string;
  synced_days: string[];
  new_events: JamEvent[];
  error?: string;
}

export class Scheduler {
  private timer?: NodeJS.Timeout;
  private running?: Promise<CycleResult>;
  last?: CycleResult;

  constructor(
    private server: MCPServer<any>,
    private handles: EventHandles,
    private opts: { intervalMin: number; days: number }
  ) {}

  start() {
    void this.runOnce();
    if (this.opts.intervalMin > 0) {
      this.timer = setInterval(() => void this.runOnce(), this.opts.intervalMin * 60_000);
      this.timer.unref();
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Sync, detect, deliver. Concurrent callers share one run. */
  runOnce(): Promise<CycleResult> {
    if (!this.running) {
      this.running = this.cycle().finally(() => (this.running = undefined));
    }
    return this.running;
  }

  private async cycle(): Promise<CycleResult> {
    const ran_at = new Date().toISOString();
    try {
      const sync = await cli<{ synced_days: string[]; latest_date: string }>(
        ["history-sync", "--no-cache", ...flags({ days: this.opts.days })],
        10 * 60_000
      );
      const check = await cli<{ date: string; new_events: JamEvent[] }>([
        "check",
        ...flags({
          hotspot_min_aircraft: process.env.GPSJAM_HOTSPOT_MIN_AIRCRAFT,
          stale_after_hours: process.env.GPSJAM_STALE_AFTER_HOURS,
        }),
      ]);
      await this.deliver(check.new_events);
      this.last = { ran_at, latest_date: sync.latest_date, synced_days: sync.synced_days, new_events: check.new_events };
      console.log(`[gpsjam] cycle ok: latest ${sync.latest_date}, synced ${sync.synced_days.length} day(s), ${check.new_events.length} new event(s)`);
    } catch (e) {
      this.last = { ran_at, synced_days: [], new_events: [], error: String((e as Error).message ?? e) };
      console.warn(`[gpsjam] cycle failed: ${this.last.error}`);
    }
    return this.last;
  }

  async deliver(events: JamEvent[]) {
    for (const e of events) {
      const h = (this.handles as Record<string, any>)[e.name];
      if (!h) continue;
      try {
        await h.emit(e.data, { eventId: e.eventId });
      } catch (err) {
        console.warn(`[gpsjam] emit ${e.name} failed: ${String(err)}`);
      }
      const watchId = (e.data as any).watch_id;
      if (watchId) await this.server.notifyResourceUpdated(`gpsjam://area/${watchId}/latest`).catch(() => {});
    }
    if (events.length) {
      await this.server.notifyResourceUpdated("gpsjam://events/recent").catch(() => {});
      await deliverWebhooks(events);
    }
  }
}
