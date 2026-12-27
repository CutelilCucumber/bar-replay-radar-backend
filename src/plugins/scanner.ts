import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { runBackfillSweep } from "../scanner/backfillSweeper";
import { runRecentSweep } from "../scanner/recentSweeper";
import { runUnitSweepStep } from "../scanner/unitSweeper";

const BACKFILL_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
const RECENT_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

const ENABLE_BACKFILL = process.env.ENABLE_BACKFILL !== "false";
const ENABLE_RECENT = process.env.ENABLE_RECENT !== "false";

// Micro Radar unit sweeper. The commands pass (one gex call per newly ingested match)
// is on by default; the historical backfill is opt-in because of its disk footprint.
const ENABLE_UNIT_SWEEPER = process.env.ENABLE_UNIT_SWEEPER !== "false";
const UNIT_SWEEP_OPTS = {
  backfill: process.env.ENABLE_UNIT_BACKFILL === "true",
  backfillOrder: (process.env.UNIT_BACKFILL_ORDER === "recent" ? "recent" : "score") as "score" | "recent",
  backfillMinScore: Number(process.env.UNIT_BACKFILL_MIN_SCORE ?? 0),
};
// Pause between steps while there is work (each step is 1-2 gex calls), and between
// polls when there's none. Keeps the sweeper well under gex's refill rate so on-demand
// lookups and webhook fallbacks always have tokens available.
const UNIT_SWEEP_BUSY_MS = Number(process.env.UNIT_SWEEP_DELAY_MS ?? 3000);
const UNIT_SWEEP_IDLE_MS = 60 * 1000;
// Separate (usually much longer) pause after a BACKFILL step, so the historical backfill
// can be throttled well below gex's limit without delaying APM for newly ingested games.
const UNIT_BACKFILL_DELAY_MS = Number(process.env.UNIT_BACKFILL_DELAY_MS ?? UNIT_SWEEP_BUSY_MS);

// Must be registered AFTER plugins/gexClient.ts — this plugin reads fastify.gex,
// which only exists once that decorator has run.
export default fp(async function scannerPlugin(fastify: FastifyInstance) {
  let stopping = false;
  let backfillTimer: NodeJS.Timeout | undefined;
  let recentTimer: NodeJS.Timeout | undefined;
  let unitTimer: NodeJS.Timeout | undefined;

  // Recursive scheduling, deliberately NOT setInterval: a sweep can take well over 5s
  // (each fetch inside it is rate-limited to ~1/sec), so setInterval would stack
  // overlapping sweeps against the same rate limiter and DB. Scheduling the next run
  // only after the current one's `await` fully resolves guarantees they never overlap.
  async function scheduleBackfill(): Promise<void> {
    if (stopping) return;
    try {
      await runBackfillSweep(fastify.gex, fastify.log);
    } catch (err) {
      fastify.log.error({ err }, "[backfill] sweep threw");
    }
    if (!stopping) backfillTimer = setTimeout(scheduleBackfill, BACKFILL_INTERVAL_MS);
  }

  async function scheduleRecent(): Promise<void> {
    if (stopping) return;
    try {
      await runRecentSweep(fastify.gex, fastify.log);
    } catch (err) {
      fastify.log.error({ err }, "[recent] sweep threw");
    }
    if (!stopping) recentTimer = setTimeout(scheduleRecent, RECENT_INTERVAL_MS);
  }

  async function scheduleUnits(): Promise<void> {
    if (stopping) return;
    let delay = UNIT_SWEEP_IDLE_MS;
    try {
      const result = await runUnitSweepStep(fastify.gex, fastify.log, UNIT_SWEEP_OPTS);
      if (result === "commands") delay = UNIT_SWEEP_BUSY_MS;
      else if (result === "backfill") delay = UNIT_BACKFILL_DELAY_MS;
    } catch (err) {
      fastify.log.error({ err }, "[units] sweep step threw");
    }
    if (!stopping) unitTimer = setTimeout(scheduleUnits, delay);
  }

  fastify.addHook("onReady", async () => {
    // Backfill is disabled on deployment to preserve supabase's limited disk space
    // TODO: make a permanent solution to limited disk space
    if (ENABLE_BACKFILL) {
      void scheduleBackfill();
    }
    if (ENABLE_RECENT) {
      void scheduleRecent();
    }
    if (ENABLE_UNIT_SWEEPER) {
      fastify.log.info(
        { ...UNIT_SWEEP_OPTS, busyDelayMs: UNIT_SWEEP_BUSY_MS, backfillDelayMs: UNIT_BACKFILL_DELAY_MS },
        "[units] sweeper starting",
      );
      void scheduleUnits();
    }
  });

  fastify.addHook("onClose", async () => {
    // Stops SCHEDULING further sweeps. Does not abort a sweep already in-flight — its
    // current await (a single gex fetch, rate-limited to one at a time) is left to
    // finish naturally rather than being killed mid-request, per the migration plan.
    stopping = true;
    if (backfillTimer) clearTimeout(backfillTimer);
    if (recentTimer) clearTimeout(recentTimer);
    if (unitTimer) clearTimeout(unitTimer);
  });
});