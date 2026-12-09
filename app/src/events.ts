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

// Present when the event was judged on the live window instead of a whole day.
const liveFields = {
  live: z.boolean().optional().describe("True when judged on the live window of recent sweeps"),
  window_min: z.number().optional().describe("Live window length in minutes"),
  window_from: z.string().optional(),
  window_to: z.string().optional(),
  sweeps: z.number().optional().describe("Collector sweeps inside the window"),
};

const watchPayload = z.object({
  watch_id: z.string(),
  watch_name: z.string(),
  date: z.string().describe("UTC day evaluated (the day the live window ends in, for live events)"),
  threshold_pct: z.number(),
  hexes_over: z.number().describe("Hexes above the threshold"),
  hexes_total: z.number(),
  area_bad_pct: z.number().describe("Share of bad aircraft across the area"),
  bbox,
  worst_hex: worstHex,
  ...liveFields,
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
        ...liveFields,
      }),
    }),
    "forecast.risk_rising": server.event({
      name: "forecast.risk_rising",
      description: "A watched area that is not in alert is forecast to reach the probability threshold (default 50%) of medium or high interference within the next hours. Carries the peak hour, probability and the forecast's reliability.",
      inputSchema: watchFilter,
      payloadSchema: z.object({
        watch_id: z.string(),
        watch_name: z.string(),
        bbox,
        max_probability: z.number().describe("Highest chance (0-1) of medium+ interference in any hex of the area"),
        max_probability_high: z.number(),
        peak_hour_utc: z.string(),
        hours_ahead: z.number(),
        horizon_hours: z.number(),
        threshold: z.number(),
        expected_risk: z.string().describe("likely, possible, unlikely or very_unlikely"),
        reliability: z.string().describe("low, medium or high, from days of hourly history"),
        reliability_note: z.string(),
        hourly_history_days: z.number(),
        top_hexes: z.array(z.record(z.string(), z.any())),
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

export interface SchedulerOptions {
  intervalMin: number;
  days: number;
  /** Judge alerts on the live window of this many minutes (0 = whole stored day). */
  liveWindowMin: number;
  /** How often to re-check alerts against the live window, in seconds (0 = only with each sync). */
  liveCheckSec: number;
  liveMinAircraft: number;
  /** Fire forecast.risk_rising for the next N hours (0 = off). */
  forecastHours: number;
  forecastThreshold: number;
}

export class Scheduler {
  private timer?: NodeJS.Timeout;
  private liveTimer?: NodeJS.Timeout;
  private running?: Promise<CycleResult>;
  private checkChain: Promise<unknown> = Promise.resolve();
  last?: CycleResult;
  lastLiveCheck?: { ran_at: string; window_min: number; live_hexes?: number; new_events: number; note?: string; error?: string };

  constructor(
    private server: MCPServer<any>,
    private handles: EventHandles,
    private opts: SchedulerOptions
  ) {}

  start() {
    void this.runOnce();
    if (this.opts.intervalMin > 0) {
      this.timer = setInterval(() => void this.runOnce(), this.opts.intervalMin * 60_000);
      this.timer.unref();
    }
    if (this.opts.liveWindowMin > 0 && this.opts.liveCheckSec > 0) {
      this.liveTimer = setInterval(() => void this.liveCheck(), this.opts.liveCheckSec * 1000);
      this.liveTimer.unref();
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.liveTimer) clearInterval(this.liveTimer);
  }

  /** Run `check` (live window when configured). Calls are serialised so two checks never race on watch state. */
  check(): Promise<{ date: string; new_events: JamEvent[]; live_hexes?: number; note?: string }> {
    const run = this.checkChain.then(() =>
      cli<{ date: string; new_events: JamEvent[]; live_hexes?: number; note?: string }>([
        "check",
        ...flags({
          hotspot_min_aircraft: process.env.GPSJAM_HOTSPOT_MIN_AIRCRAFT,
          stale_after_hours: process.env.GPSJAM_STALE_AFTER_HOURS,
          window_min: this.opts.liveWindowMin || undefined,
          live_min_aircraft: this.opts.liveWindowMin ? this.opts.liveMinAircraft : undefined,
          forecast_hours: this.opts.forecastHours || undefined,
          forecast_threshold: this.opts.forecastHours ? this.opts.forecastThreshold : undefined,
        }),
      ])
    );
    this.checkChain = run.catch(() => {});
    return run;
  }

  /** Re-check watches and hotspots on the live window and deliver new events (between full syncs). */
  async liveCheck() {
    // Wait for a completed sync: until the daily history is in, every live
    // hotspot would look new and the feed would look stale.
    if (this.running || !this.last || this.last.error) return;
    const ran_at = new Date().toISOString();
    try {
      const c = await this.check();
      await this.deliver(c.new_events);
      this.lastLiveCheck = { ran_at, window_min: this.opts.liveWindowMin, live_hexes: c.live_hexes, new_events: c.new_events.length, note: c.note };
      if (c.new_events.length) console.log(`[gpsjam] live check: ${c.new_events.length} new event(s)`);
    } catch (e) {
      this.lastLiveCheck = { ran_at, window_min: this.opts.liveWindowMin, new_events: 0, error: String((e as Error).message ?? e) };
      console.warn(`[gpsjam] live check failed: ${this.lastLiveCheck.error}`);
    }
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
      const check = await this.check();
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
