import { Prisma } from "../generated/prisma/client";
import { prisma } from "./client";
import { computeCommandStats, type UnitPlayRow } from "../pipeline/unitPlays";

/** The Match columns copied onto every UnitPlay row (so unit queries never join). */
export interface UnitPlayMatchInfo {
  id: string;
  gamemode: number;
  playerCount: number;
  averageOS: number;
  startTime: Date;
  durationMinutes: number;
  score: number;
  /** Not modded / ecoBoost / extraUnits / PvE — see UnitPlay.standardGame. */
  standardGame: boolean;
}

/** The match flags that make a game non-standard for Micro Radar's purposes. */
export function isStandardGame(m: { modded?: boolean; ecoBoost?: boolean; extraUnits?: boolean; pve?: boolean }): boolean {
  return !m.modded && !m.ecoBoost && !m.extraUnits && !m.pve;
}

/**
 * Replaces a match's UnitPlay rows and stamps Match.unitPlaysAt (and unitCommandsAt,
 * when the rows already carry command stats — the backfill path fetches both at once).
 * Delete + insert in one transaction, so it's idempotent: a retry (or a webhook racing
 * the backfill for the same match) can never leave duplicate rows behind.
 */
export async function insertUnitPlays(
  match: UnitPlayMatchInfo,
  rows: UnitPlayRow[],
  opts: { commandsApplied: boolean },
): Promise<number> {
  const data: Prisma.UnitPlayCreateManyInput[] = rows.map(({ defId: _defId, ...r }) => ({
    ...r,
    matchId: match.id,
    gamemode: match.gamemode,
    playerCount: match.playerCount,
    averageOS: match.averageOS,
    startTime: match.startTime,
    durationMinutes: match.durationMinutes,
    matchScore: match.score,
    standardGame: match.standardGame,
  }));

  const now = new Date();
  const [, created] = await prisma.$transaction([
    prisma.unitPlay.deleteMany({ where: { matchId: match.id } }),
    prisma.unitPlay.createMany({ data }),
    prisma.match.update({
      where: { id: match.id },
      data: { unitPlaysAt: now, ...(opts.commandsApplied ? { unitCommandsAt: now } : {}) },
    }),
  ]);
  return created.count;
}

/**
 * Fills commands/apm (and the builder of constructor-built units) on a match's already
 * stored UnitPlay rows, then stamps Match.unitCommandsAt. One UPDATE ... FROM (VALUES)
 * statement rather than one round trip per row.
 */
export async function applyCommandsToMatch(
  matchId: string,
  commands: unknown[],
  startOffset: number,
  durationFrames: number,
): Promise<number> {
  const rows = await prisma.unitPlay.findMany({
    where: { matchId },
    select: {
      unitId: true,
      lifeIndex: true,
      defName: true,
      createdFrame: true,
      completedFrame: true,
      deathFrame: true,
      builtBy: true,
      builtX: true,
      builtZ: true,
      builderUnitId: true,
      builderDefName: true,
    },
  });

  let updated = 0;
  if (rows.length > 0) {
    const stats = computeCommandStats(
      rows.map((r) => ({ ...r, builtBy: r.builtBy as UnitPlayRow["builtBy"] })),
      commands,
      startOffset,
      durationFrames,
    );
    // The builder is often itself a stored play (commanders nearly always are), which
    // is the only place its definition name can come from at this point.
    const defByUnit = new Map(rows.map((r) => [r.unitId, r.defName]));

    const values = rows.map((r) => {
      const s = stats.get(`${r.unitId}:${r.lifeIndex}`);
      const builderUnitId = r.builderUnitId ?? s?.builderUnitId ?? null;
      const builderDefName = r.builderDefName ?? (builderUnitId != null ? defByUnit.get(builderUnitId) ?? null : null);
      return Prisma.sql`(${r.unitId}::int, ${r.lifeIndex}::int, ${s?.commands ?? 0}::int, ${s?.apm ?? 0}::float8, ${builderUnitId}::int, ${builderDefName}::text)`;
    });

    updated = await prisma.$executeRaw`
      UPDATE "UnitPlay" AS u SET
        "commands" = v.commands,
        "apm" = v.apm,
        "builderUnitId" = v.builder_unit_id,
        "builderDefName" = v.builder_def_name
      FROM (VALUES ${Prisma.join(values)}) AS v(unit_id, life_index, commands, apm, builder_unit_id, builder_def_name)
      WHERE u."matchId" = ${matchId} AND u."unitId" = v.unit_id AND u."lifeIndex" = v.life_index
    `;
  }

  await markCommandsDone(matchId);
  return updated;
}

export async function markCommandsDone(matchId: string): Promise<void> {
  await prisma.match.update({ where: { id: matchId }, data: { unitCommandsAt: new Date() } });
}

/** For matches whose unit data can't be obtained at all — stop the sweeper retrying them. */
export async function markUnitPlaysUnavailable(matchId: string): Promise<void> {
  const now = new Date();
  await prisma.match.update({ where: { id: matchId }, data: { unitPlaysAt: now, unitCommandsAt: now } });
}
