import type { FastifyBaseLogger } from "fastify";
import type { GexClient } from "../gex/client";
import { prisma } from "../db/client";
import {
  applyCommandsToMatch,
  insertUnitPlays,
  isStandardGame,
  markCommandsDone,
  markUnitPlaysUnavailable,
} from "../db/unitPlays";
import { computeUnitPlays } from "../pipeline/unitPlays";
import { assignPlayerColors } from "../pipeline/playerColors";
import type { Player } from "../types/gex";

/**
 * Micro Radar's background worker. One step does ONE unit of work, so the caller can
 * pace it (see plugins/scanner.ts):
 *
 *  1. commands — matches that already have UnitPlay rows (inserted at ingest, from the
 *     webhook) but no command stats yet. One gex call (/api/match/{id}?includeCommands)
 *     fills per-unit orders/APM and constructor attribution. Newest first.
 *  2. backfill (opt-in, ENABLE_UNIT_BACKFILL=true) — matches ingested before Micro Radar
 *     existed. Two gex calls (unit events + commands). Highest score first by default,
 *     since those are the games worth recording; UNIT_BACKFILL_MIN_SCORE bounds how far
 *     down it goes (each match adds ~50-200 rows, so backfilling all of history is a
 *     real disk cost — see README).
 *
 * Failures are counted in memory; a match that fails MAX_FAILURES times is marked done
 * so the sweeper never hot-loops on one bad match.
 */

const MAX_FAILURES = 3;
const failures = new Map<string, number>();

const FPS = 30;

export interface UnitSweepOptions {
  backfill: boolean;
  backfillOrder: "score" | "recent";
  backfillMinScore: number;
}

export type UnitSweepResult = "commands" | "backfill" | "idle";

function failedIds(): string[] {
  return [...failures.keys()];
}

async function recordFailure(matchId: string, log: FastifyBaseLogger, err: unknown, giveUp: () => Promise<void>) {
  const n = (failures.get(matchId) ?? 0) + 1;
  failures.set(matchId, n);
  log.warn({ err, matchId, attempt: n }, "[units] step failed");
  if (n >= MAX_FAILURES) {
    await giveUp().catch((e) => log.error({ err: e, matchId }, "[units] could not mark match done"));
    failures.delete(matchId);
  }
}

function durationFramesOf(m: { durationFrameCount?: number; durationMs?: number }, fallbackMinutes: number) {
  if (m.durationFrameCount) return m.durationFrameCount;
  if (m.durationMs) return Math.round((m.durationMs / 1000) * FPS);
  return fallbackMinutes * 60 * FPS;
}

async function commandsStep(gex: GexClient, log: FastifyBaseLogger): Promise<boolean> {
  const next = await prisma.match.findFirst({
    where: { unitPlaysAt: { not: null }, unitCommandsAt: null, id: { notIn: failedIds() } },
    orderBy: { processedAt: "desc" },
    select: { id: true, durationMinutes: true },
  });
  if (!next) return false;

  try {
    const match = await gex.getMatchWithCommands(next.id);
    if (!match) {
      await markCommandsDone(next.id);
      return true;
    }
    const updated = await applyCommandsToMatch(
      next.id,
      match.commands ?? [],
      Number(match.startOffset ?? 0),
      durationFramesOf(match, next.durationMinutes),
    );
    failures.delete(next.id);
    log.debug({ matchId: next.id, commands: match.commands?.length ?? 0, updated }, "[units] commands applied");
  } catch (err) {
    await recordFailure(next.id, log, err, () => markCommandsDone(next.id));
  }
  return true;
}

async function backfillStep(gex: GexClient, log: FastifyBaseLogger, opts: UnitSweepOptions): Promise<boolean> {
  const next = await prisma.match.findFirst({
    where: {
      unitPlaysAt: null,
      score: { gte: opts.backfillMinScore },
      id: { notIn: failedIds() },
    },
    orderBy: opts.backfillOrder === "recent" ? { startTime: "desc" } : { score: "desc" },
    select: {
      id: true,
      gamemode: true,
      playerCount: true,
      averageOS: true,
      startTime: true,
      durationMinutes: true,
      score: true,
      modded: true,
      ecoBoost: true,
      extraUnits: true,
      pve: true,
    },
  });
  if (!next) return false;
  const matchInfo = {
    id: next.id,
    gamemode: next.gamemode,
    playerCount: next.playerCount,
    averageOS: next.averageOS,
    startTime: next.startTime,
    durationMinutes: next.durationMinutes,
    score: next.score,
    standardGame: isStandardGame(next),
  };

  try {
    const events = await gex.getUnitEvents(next.id);
    if (events.status === "notProcessed") {
      // An already-analyzed match whose events gex no longer serves — nothing to do.
      await markUnitPlaysUnavailable(next.id);
      return true;
    }
    const match = await gex.getMatchWithCommands(next.id);
    if (!match) {
      await markUnitPlaysUnavailable(next.id);
      return true;
    }

    const players = (match.players ?? []) as Player[];
    const allyIds = [...new Set((match.allyTeams ?? []).map((a) => a.allyTeamID))].sort((a, b) => a - b);
    const playerColors = assignPlayerColors(players, allyIds[0], allyIds[1]);

    const rows = computeUnitPlays({
      unitsCreated: events.data.unitsCreated ?? [],
      unitsKilled: events.data.unitsKilled ?? [],
      unitDamage: events.data.unitDamage ?? [],
      unitDefinitions: events.data.unitDefinitions ?? [],
      unitPosition: events.data.unitPosition ?? [],
      factoryUnitCreated: events.data.factoryUnitCreated ?? [],
      players,
      playerColors,
      durationFrames: durationFramesOf(match, next.durationMinutes),
      commands: match.commands ?? [],
      startOffset: Number(match.startOffset ?? 0),
    });

    const inserted = await insertUnitPlays(matchInfo, rows, { commandsApplied: true });
    failures.delete(next.id);
    log.debug({ matchId: next.id, inserted }, "[units] backfilled match");
  } catch (err) {
    await recordFailure(next.id, log, err, () => markUnitPlaysUnavailable(next.id));
  }
  return true;
}

export async function runUnitSweepStep(
  gex: GexClient,
  log: FastifyBaseLogger,
  opts: UnitSweepOptions,
): Promise<UnitSweepResult> {
  if (await commandsStep(gex, log)) return "commands";
  if (opts.backfill && (await backfillStep(gex, log, opts))) return "backfill";
  return "idle";
}
