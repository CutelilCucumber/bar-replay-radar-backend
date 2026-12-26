import type { FastifyInstance } from "fastify";
import { prisma } from "../db/client";
import { processMatch } from "../pipeline/processMatch";
import { MILESTONES } from "../pipeline/raw/milestones";
import type { Prisma } from "../generated/prisma/client";

// Derived from the same MILESTONES list computeScore uses, rather than a fourth
// hand-written copy of the 20 keys — if a milestone is added/removed there, the
// filterable query params and the where-clause builder below follow automatically.
const MILESTONE_KEYS = MILESTONES.map((m: { key: string }) => m.key);

const paramsSchema = {
  type: "object",
  required: ["id"],
  properties: {
    id: { type: "string", minLength: 1 },
  },
} as const;

const listQuerySchema = {
  type: "object",
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 1000, default: 20 },
    offset: { type: "integer", minimum: 0, default: 0 },
    sortBy: { type: "string", enum: ["startTime", "score", "durationMinutes"], default: "startTime" },
    sortDir: { type: "string", enum: ["asc", "desc"], default: "desc" },
    gamemode: { type: "integer" },
    map: { type: "string" },
    playerCountMin: { type: "integer" },
    playerCountMax: { type: "integer" },
    averageOSMin: { type: "number" },
    averageOSMax: { type: "number" },
    scoreMin: { type: "integer" },
    scoreMax: { type: "integer" },
    durationMinutesMin: { type: "integer" },
    durationMinutesMax: { type: "integer" },
    // Inclusive-before / inclusive-after date range on startTime.
    startTimeAfter: { type: "string", format: "date-time" },
    startTimeBefore: { type: "string", format: "date-time" },
    // One boolean query param per milestone, e.g. ?stomp=true&comeback=false
    ...Object.fromEntries(MILESTONE_KEYS.map((key: string) => [key, { type: "boolean" }])),
    // PvE filter
    pve: { type: "boolean" },
  },
  additionalProperties: false,
} as const;

interface ListQuery {
  limit: number;
  offset: number;
  sortBy: "startTime" | "score" | "durationMinutes";
  sortDir: "asc" | "desc";
  gamemode?: number;
  map?: string;
  playerCountMin?: number;
  playerCountMax?: number;
  averageOSMin?: number;
  averageOSMax?: number;
  scoreMin?: number;
  scoreMax?: number;
  durationMinutesMin?: number;
  durationMinutesMax?: number;
  startTimeAfter?: string;
  startTimeBefore?: string;
  pve?: boolean;
  [milestoneKey: string]: unknown;
}

function buildWhere(query: ListQuery): Prisma.MatchWhereInput {
  const where: Prisma.MatchWhereInput = {};

  if (query.gamemode !== undefined) where.gamemode = query.gamemode;

  if (query.map !== undefined) {
  where.map = { contains: query.map, mode: "insensitive" };
}

  if (query.playerCountMin !== undefined || query.playerCountMax !== undefined) {
    where.playerCount = {
      ...(query.playerCountMin !== undefined ? { gte: query.playerCountMin } : {}),
      ...(query.playerCountMax !== undefined ? { lte: query.playerCountMax } : {}),
    };
  }

  if (query.averageOSMin !== undefined || query.averageOSMax !== undefined) {
    where.averageOS = {
      ...(query.averageOSMin !== undefined ? { gte: query.averageOSMin } : {}),
      ...(query.averageOSMax !== undefined ? { lte: query.averageOSMax } : {}),
    };
  }

  if (query.scoreMin !== undefined || query.scoreMax !== undefined) {
    where.score = {
      ...(query.scoreMin !== undefined ? { gte: query.scoreMin } : {}),
      ...(query.scoreMax !== undefined ? { lte: query.scoreMax } : {}),
    };
  }

  if (query.durationMinutesMin !== undefined || query.durationMinutesMax !== undefined) {
    where.durationMinutes = {
      ...(query.durationMinutesMin !== undefined ? { gte: query.durationMinutesMin } : {}),
      ...(query.durationMinutesMax !== undefined ? { lte: query.durationMinutesMax } : {}),
    };
  }

  if (query.startTimeAfter !== undefined || query.startTimeBefore !== undefined) {
    where.startTime = {
      ...(query.startTimeAfter !== undefined ? { gte: new Date(query.startTimeAfter) } : {}),
      ...(query.startTimeBefore !== undefined ? { lte: new Date(query.startTimeBefore) } : {}),
    };
  }

  // Only set a milestone filter when the query param was actually passed — an absent
  // key must mean "don't filter on this", not "filter for false", so this checks
  // `typeof === "boolean"` rather than truthiness.
  for (const key of MILESTONE_KEYS) {
    if (typeof query[key] === "boolean") {
      (where as Record<string, unknown>)[key] = query[key];
    }
  }

  if (typeof query.pve === "boolean") {
    where.pve = query.pve;
  }

  return where;
}

/**
 * Reassembles a DB row into the full record shape the frontend consumes (matching
 * matchData.js's old buildMatchRecord output), pulling map/winner straight off their
 * own columns and everything else out of the JSON blobs already stored.
 */
function toRecord(row: Prisma.MatchGetPayload<Record<string, never>>) {
  const r = row as Record<string, unknown>;
  return {
    id: row.id,
    map: r.map ?? null,
    mapName: r.mapName ?? null,
    gamemode: String(row.gamemode),
    playerCount: row.playerCount,
    averageOS: row.averageOS,
    durationMin: row.durationMinutes,
    startTime: row.startTime.toISOString(),
    teamA: { name: "Ally Team A", players: [] as unknown[], facts: r.teamAFacts },
    teamB: { name: "Ally Team B", players: [] as unknown[], facts: r.teamBFacts },
    winner: r.winner ?? null,
    series: r.series,
    score: row.score,
    analysis: r.analysis,
    medals: r.medals ?? null,
    pve: r.pve ?? false,
    mapWidth: row.mapWidth ?? null,
    mapHeight: row.mapHeight ?? null,
    ...Object.fromEntries(MILESTONE_KEYS.map((key: string) => [key, r[key]])),
  };
}

export default async function matchesRoutes(fastify: FastifyInstance) {
  fastify.get("/matches", { schema: { querystring: listQuerySchema } }, async (request, reply) => {
    const query = request.query as ListQuery;
    const where = buildWhere(query);

    const [rows, total] = await Promise.all([
      prisma.match.findMany({
        where,
        orderBy: { [query.sortBy]: query.sortDir },
        take: query.limit,
        skip: query.offset,
      }),
      prisma.match.count({ where }),
    ]);

    return reply.code(200).send({
      matches: rows.map(toRecord),
      total,
      limit: query.limit,
      offset: query.offset,
    });
  });

  // Single stored match in the same record shape as GET /matches — Micro Radar uses it
  // to expand a unit play into the full match detail view. DB only, never hits gex.
  fastify.get("/matches/:id", { schema: { params: paramsSchema } }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = await prisma.match.findUnique({ where: { id } });
    if (!row) return reply.code(404).send({ error: "match not found" });
    return reply.code(200).send(toRecord(row));
  });

  fastify.post(
    "/matches/:id/analyze",
    { schema: { params: paramsSchema } },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      // DB-first: cheap read before ever touching gex.
      const existing = await prisma.match.findUnique({ where: { id } });
      if (existing) {
        return reply.code(200).send(existing);
      }

      // Not in the DB — look it up directly by id, NOT via /api/match/search (that
      // endpoint is for paging through many matches; this is a single, on-demand fetch).
      const summary = await fastify.gex.getMatchById(id);
      if (!summary) {
        return reply.code(404).send({ error: "gex has no match with this id" });
      }

      const result = await processMatch(fastify.gex, summary);

      switch (result) {
        case "inserted": {
          // Re-fetch rather than hand-assemble the response: guarantees what's
          // returned is exactly what's in the DB, not a second, possibly-diverging
          // copy of the same data.
          const created = await prisma.match.findUnique({ where: { id } });
          return reply.code(201).send(created);
        }
        case "notProcessedYet":
          return reply
            .code(202)
            .send({ status: "processing", message: "gex hasn't finished processing this match yet — try again shortly" });
        case "insufficientData":
          // No prior discussion pinned this one down — 422 felt like the closest
          // standard fit ("request was understood, but the match itself can't be
          // analyzed": no team stats, or too short a series). Flag if you'd rather
          // this be a 200 with a null/explanatory body instead.
          return reply
            .code(422)
            .send({ error: "gex hasn't finished processing this match yet, or match doesn't have enough data to analyze" });
        case "alreadyExists": {
          // Race: another request/sweeper inserted it between our findUnique above
          // and processMatch's own check. Just return what's there now.
          const created = await prisma.match.findUnique({ where: { id } });
          return reply.code(200).send(created);
        }
      }
    },
  );
}