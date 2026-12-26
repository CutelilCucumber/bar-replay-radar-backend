import type { FastifyInstance } from "fastify";
import { Prisma } from "../generated/prisma/client";
import { prisma } from "../db/client";
import { MILESTONES } from "../pipeline/raw/milestones";

/**
 * Micro Radar read API.
 *
 *   GET /units                      unit types that have indexed plays (+ counts)
 *   GET /units/:defName/summary     aggregate stats for one unit type
 *   GET /units/:defName/plays       individual unit plays, sortable/filterable, each
 *                                   with the match's headline stats attached
 */

const MILESTONE_KEYS: string[] = MILESTONES.map((m: { key: string }) => m.key);

// Whitelisted sort keys -> column. Raw SQL is used (DISTINCT ON + NULLS LAST aren't
// expressible through Prisma's query builder), so identifiers must never come from
// user input directly.
const SORT_COLUMNS = {
  damageDealt: "damageDealt",
  damagePerCost: "damagePerCost",
  damageTaken: "damageTaken",
  kills: "kills",
  killValue: "killValue",
  experience: "experience",
  apm: "apm",
  idlePct: "idlePct",
  idleSeconds: "idleSeconds",
  aliveSeconds: "aliveSeconds",
  distance: "distance",
  startTime: "startTime",
  matchScore: "matchScore",
  averageOS: "averageOS",
} as const;
type SortKey = keyof typeof SORT_COLUMNS;

const defParams = {
  type: "object",
  required: ["defName"],
  properties: { defName: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_]+$" } },
} as const;

const standardOnlyQuery = {
  type: "object",
  properties: { standardOnly: { type: "boolean", default: true } },
  additionalProperties: false,
} as const;

const playsQuerySchema = {
  type: "object",
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
    offset: { type: "integer", minimum: 0, default: 0 },
    sortBy: { type: "string", enum: Object.keys(SORT_COLUMNS), default: "damageDealt" },
    sortDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
    onePerMatch: { type: "boolean", default: true },
    // Exclude modded / eco-boost / extra-units / PvE games (buffed units, bosses).
    standardOnly: { type: "boolean", default: true },
    gamemode: { type: "integer" },
    playerCountMin: { type: "integer" },
    playerCountMax: { type: "integer" },
    averageOSMin: { type: "number" },
    matchScoreMin: { type: "integer" },
    minAliveSeconds: { type: "integer", minimum: 0 },
    builtBy: { type: "string", enum: ["factory", "constructor", "spawn", "unknown"] },
    survived: { type: "boolean" },
    hasCommands: { type: "boolean" },
    player: { type: "string", maxLength: 64 },
    startTimeAfter: { type: "string", format: "date-time" },
    startTimeBefore: { type: "string", format: "date-time" },
  },
  additionalProperties: false,
} as const;

interface PlaysQuery {
  limit: number;
  offset: number;
  sortBy: SortKey;
  sortDir: "asc" | "desc";
  onePerMatch: boolean;
  standardOnly: boolean;
  gamemode?: number;
  playerCountMin?: number;
  playerCountMax?: number;
  averageOSMin?: number;
  matchScoreMin?: number;
  minAliveSeconds?: number;
  builtBy?: string;
  survived?: boolean;
  hasCommands?: boolean;
  player?: string;
  startTimeAfter?: string;
  startTimeBefore?: string;
}

function buildWhere(defName: string, q: PlaysQuery): Prisma.Sql {
  const c: Prisma.Sql[] = [Prisma.sql`"defName" = ${defName}`];
  if (q.standardOnly) c.push(Prisma.sql`"standardGame" = true`);
  if (q.gamemode !== undefined) c.push(Prisma.sql`"gamemode" = ${q.gamemode}`);
  if (q.playerCountMin !== undefined) c.push(Prisma.sql`"playerCount" >= ${q.playerCountMin}`);
  if (q.playerCountMax !== undefined) c.push(Prisma.sql`"playerCount" <= ${q.playerCountMax}`);
  if (q.averageOSMin !== undefined) c.push(Prisma.sql`"averageOS" >= ${q.averageOSMin}`);
  if (q.matchScoreMin !== undefined) c.push(Prisma.sql`"matchScore" >= ${q.matchScoreMin}`);
  if (q.minAliveSeconds !== undefined) c.push(Prisma.sql`"aliveSeconds" >= ${q.minAliveSeconds}`);
  if (q.builtBy !== undefined) c.push(Prisma.sql`"builtBy" = ${q.builtBy}`);
  if (q.survived === true) c.push(Prisma.sql`"deathFrame" IS NULL`);
  if (q.survived === false) c.push(Prisma.sql`"deathFrame" IS NOT NULL`);
  if (q.hasCommands === true) c.push(Prisma.sql`"commands" IS NOT NULL`);
  if (q.player) c.push(Prisma.sql`"playerName" ILIKE ${"%" + q.player.replace(/[%_\\]/g, "\\$&") + "%"}`);
  if (q.startTimeAfter) c.push(Prisma.sql`"startTime" >= ${new Date(q.startTimeAfter)}`);
  if (q.startTimeBefore) c.push(Prisma.sql`"startTime" <= ${new Date(q.startTimeBefore)}`);
  return Prisma.join(c, " AND ");
}

// Small TTL cache for the aggregate endpoints — they scan every play of a unit type.
const cache = new Map<string, { at: number; value: unknown }>();
async function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return value;
}

export default async function unitsRoutes(fastify: FastifyInstance) {
  fastify.get("/units", { schema: { querystring: standardOnlyQuery } }, async (request, reply) => {
    const { standardOnly } = request.query as { standardOnly: boolean };
    const units = await cached(`units:${standardOnly}`, 10 * 60 * 1000, () =>
      prisma.$queryRaw<{ defName: string; plays: number; bestDamage: number }[]>`
        SELECT "defName", count(*)::int AS plays, max("damageDealt")::float8 AS "bestDamage"
        FROM "UnitPlay"
        ${standardOnly ? Prisma.sql`WHERE "standardGame" = true` : Prisma.empty}
        GROUP BY "defName"
        ORDER BY plays DESC
      `,
    );
    const status = await cached("units-status", 60 * 1000, async () => {
      const [withPlays, pendingCommands] = await Promise.all([
        prisma.match.count({ where: { unitPlaysAt: { not: null } } }),
        prisma.match.count({ where: { unitPlaysAt: { not: null }, unitCommandsAt: null } }),
      ]);
      return { matchesIndexed: withPlays, matchesPendingCommands: pendingCommands };
    });
    return reply.send({ units, ...status });
  });

  fastify.get(
    "/units/:defName/summary",
    { schema: { params: defParams, querystring: standardOnlyQuery } },
    async (request, reply) => {
      const { defName } = request.params as { defName: string };
      const { standardOnly } = request.query as { standardOnly: boolean };
      const where = standardOnly
        ? Prisma.sql`"defName" = ${defName} AND "standardGame" = true`
        : Prisma.sql`"defName" = ${defName}`;
      const summary = await cached(`summary:${defName}:${standardOnly}`, 5 * 60 * 1000, async () => {
        const [agg] = await prisma.$queryRaw<Record<string, number | null>[]>`
          SELECT
            count(*)::int AS plays,
            count(DISTINCT "matchId")::int AS matches,
            avg("damageDealt")::float8 AS "avgDamage",
            max("damageDealt")::float8 AS "maxDamage",
            avg("kills")::float8 AS "avgKills",
            max("kills")::int AS "maxKills",
            avg("experience")::float8 AS "avgExperience",
            max("experience")::float8 AS "maxExperience",
            avg("apm")::float8 AS "avgApm",
            max("apm")::float8 AS "maxApm",
            avg("idlePct")::float8 AS "avgIdlePct",
            avg("aliveSeconds")::float8 AS "avgAliveSeconds",
            avg(CASE WHEN "deathFrame" IS NULL THEN 1.0 ELSE 0.0 END)::float8 AS "survivalRate",
            avg("damagePerCost")::float8 AS "avgDamagePerCost",
            max("metalCost")::int AS "metalCost"
          FROM "UnitPlay" WHERE ${where}
        `;
        const [builtBy, topVictims, topKillers] = await Promise.all([
          prisma.$queryRaw<{ name: string | null; via: string; count: number }[]>`
            SELECT "builderDefName" AS name, "builtBy" AS via, count(*)::int AS count
            FROM "UnitPlay" WHERE ${where}
            GROUP BY 1, 2 ORDER BY count DESC LIMIT 5
          `,
          prisma.$queryRaw<{ name: string; count: number }[]>`
            SELECT "topKillDefName" AS name, count(*)::int AS count
            FROM "UnitPlay" WHERE ${where} AND "topKillDefName" IS NOT NULL
            GROUP BY 1 ORDER BY count DESC LIMIT 5
          `,
          prisma.$queryRaw<{ name: string; count: number }[]>`
            SELECT "killedByDefName" AS name, count(*)::int AS count
            FROM "UnitPlay" WHERE ${where} AND "killedByDefName" IS NOT NULL
            GROUP BY 1 ORDER BY count DESC LIMIT 5
          `,
        ]);
        return { defName, ...agg, builtBy, topVictims, topKillers };
      });
      return reply.send(summary);
    },
  );

  fastify.get(
    "/units/:defName/plays",
    { schema: { params: defParams, querystring: playsQuerySchema } },
    async (request, reply) => {
      const { defName } = request.params as { defName: string };
      const q = request.query as PlaysQuery;
      const where = buildWhere(defName, q);
      const col = Prisma.raw(`"${SORT_COLUMNS[q.sortBy]}"`);
      const dir = Prisma.raw(q.sortDir === "asc" ? "ASC" : "DESC");

      // onePerMatch: keep only each match's best unit by the chosen sort, so one huge
      // game can't fill the whole page with its own units.
      const [plays, [count]] = q.onePerMatch
        ? await Promise.all([
            prisma.$queryRaw<Record<string, unknown>[]>`
              SELECT * FROM (
                SELECT DISTINCT ON ("matchId") * FROM "UnitPlay"
                WHERE ${where}
                ORDER BY "matchId", ${col} ${dir} NULLS LAST, "damageDealt" DESC
              ) best
              ORDER BY ${col} ${dir} NULLS LAST, "damageDealt" DESC, "matchId"
              LIMIT ${q.limit} OFFSET ${q.offset}
            `,
            prisma.$queryRaw<{ total: number }[]>`
              SELECT count(DISTINCT "matchId")::int AS total FROM "UnitPlay" WHERE ${where}
            `,
          ])
        : await Promise.all([
            prisma.$queryRaw<Record<string, unknown>[]>`
              SELECT * FROM "UnitPlay"
              WHERE ${where}
              ORDER BY ${col} ${dir} NULLS LAST, "damageDealt" DESC, "matchId", "unitId"
              LIMIT ${q.limit} OFFSET ${q.offset}
            `,
            prisma.$queryRaw<{ total: number }[]>`
              SELECT count(*)::int AS total FROM "UnitPlay" WHERE ${where}
            `,
          ]);

      // Attach each play's match headline (no heavy series/facts blobs — the UI fetches
      // GET /matches/:id when a play is expanded).
      const matchIds = [...new Set(plays.map((p) => p.matchId as string))];
      const matches = await prisma.match.findMany({
        where: { id: { in: matchIds } },
        select: {
          id: true,
          map: true,
          mapName: true,
          gamemode: true,
          playerCount: true,
          averageOS: true,
          durationMinutes: true,
          startTime: true,
          score: true,
          winner: true,
          mapWidth: true,
          mapHeight: true,
          pve: true,
          ...Object.fromEntries(MILESTONE_KEYS.filter((k) => k !== "pve").map((k) => [k, true])),
        },
      });
      const matchById = new Map(
        matches.map((m) => {
          const { durationMinutes, startTime, gamemode, ...rest } = m as typeof m & Record<string, unknown>;
          return [
            m.id,
            { ...rest, gamemode: String(gamemode), durationMin: durationMinutes, startTime: startTime.toISOString() },
          ];
        }),
      );

      return reply.send({
        defName,
        plays: plays.map((p) => ({
          ...p,
          id: String(p.id), // BIGSERIAL — BigInt isn't JSON-serializable
          startTime: (p.startTime as Date).toISOString(),
          match: matchById.get(p.matchId as string) ?? null,
        })),
        total: count?.total ?? 0,
        limit: q.limit,
        offset: q.offset,
      });
    },
  );
}
