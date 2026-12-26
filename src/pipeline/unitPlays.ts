/**
 * Micro Radar — per-unit "plays".
 *
 * Turns one match's raw gex unit events into a list of individual units worth
 * spectating in third person: who owned it, how it was built, when it was alive, and
 * what it did (damage, kills, XP, movement/idle, orders received).
 *
 * Storing every unit of every match isn't affordable (a large team game creates
 * thousands), so only the *notable* units of each unit type are kept: per definition,
 * the union of the leaders by each metric below. That keeps the best candidates for
 * every sort the Micro Radar UI offers while bounding rows per match.
 *
 * Data semantics worth knowing (verified against gex's widget, gex/gex.lua):
 *  - unitsCreated fires when construction STARTS; `completed` is the frame the
 *    unit_finished event fired (0 = never finished, except frame-0 spawns).
 *  - unit_damage is emitted once per unit, on death or at game end, with cumulative
 *    dealt/taken + final experience.
 *  - unit_position is sampled every 900 frames (30s) and only emitted when the unit's
 *    position CHANGED since the previous sample. So a sample frame where an alive unit
 *    has no position row means it sat still for those 30 seconds. That's what
 *    "idle"/"sleeping" time is built from.
 *  - Commands (orders) are not part of the game-event payload; they come from
 *    /api/match/{id}?includeCommands=true and use `fullGameTime` in seconds *including*
 *    the pregame, so frame = (fullGameTime - match.startOffset) * 30.
 */

const FPS = 30;
const POSITION_SAMPLE_FRAMES = 900;

// Same stun scaling computeMedals.js applies, so damage numbers agree across the site.
const STUN_UNITS = new Set(["corbw", "armemp", "armdfly"]);

/** Units shorter-lived than this are never worth recording. */
const MIN_ALIVE_SECONDS = 45;
/**
 * Per definition, keep the best unit for EACH metric below (the union, typically 2-4
 * units since leaders overlap), capped at MAX_PER_DEF. That's exactly what Micro Radar's
 * default "best unit per match" view needs for every sort it offers, while keeping
 * storage to ~50-150 rows per match (16-player games create thousands of units).
 */
const TOP_PER_METRIC = 1;
const MAX_PER_DEF = 4;

// ---------------------------------------------------------------------------
// Raw gex event shapes (only the fields read here)
// ---------------------------------------------------------------------------

interface RawUnitCreated {
  unitID: number;
  teamID: number;
  definitionID: number;
  definitionName?: string;
  frame: number;
  completed?: number | null;
  unitX?: number;
  unitZ?: number;
}

interface RawUnitKilled {
  unitID: number;
  teamID: number;
  definitionID: number;
  attackerID?: number | null;
  attackerDefinitionID?: number | null;
  attackerTeam?: number | null;
  frame: number;
  killedX?: number | null;
  killedZ?: number | null;
}

interface RawUnitDamage {
  unitID: number;
  frame: number;
  damageDealt?: number;
  damageTaken?: number;
  experience?: number;
  rank?: number;
}

interface RawUnitDef {
  definitionID: number;
  definitionName: string;
  metalCost?: number;
  energyCost?: number;
  speed?: number;
  isCommander?: boolean;
  weaponCount?: number;
}

interface RawUnitPosition {
  unitID: number;
  frame: number;
  x: number;
  z: number;
}

interface RawFactoryUnitCreated {
  unitID: number;
  factoryUnitID: number;
  factoryDefinitionID: number;
  frame: number;
}

interface RawPlayer {
  teamID: number;
  allyTeamID: number;
  name?: string;
  username?: string;
}

/** One gex BarCommand (only the fields read here). */
export interface RawCommand {
  id: number;
  fullGameTime: number;
  playerID?: number;
  unitIDs?: number[];
  unitDefinitionID?: number | null;
  x?: number | null;
  z?: number | null;
}

// ---------------------------------------------------------------------------
// Output shape: one row of the UnitPlay table (minus the denormalized match columns)
// ---------------------------------------------------------------------------

/**
 * factory      — rolled out of a factory (builderDefName = the factory)
 * constructor  — built in place by a constructor/commander (defenses, nanos, ...)
 * spawn        — never constructed: start units, and script-spawned units (scenarios,
 *                PvE waves) which complete on the same frame they're created
 * unknown      — mobile unit with no factory record in a match that has no factory
 *                data at all (older/odd replays), so its origin can't be told
 */
export type BuiltBy = "factory" | "constructor" | "spawn" | "unknown";

export interface UnitPlayRow {
  unitId: number;
  lifeIndex: number;
  /** In-memory only (definition ids are per game version) — not persisted. */
  defId: number | null;
  defName: string;
  isCommander: boolean;
  teamId: number;
  playerName: string;
  allyTeam: string; // "A" | "B" (or "C"... in FFA, by sorted allyTeamID)
  color: string | null;
  builtBy: BuiltBy;
  builderUnitId: number | null;
  builderDefName: string | null;
  createdFrame: number;
  completedFrame: number;
  deathFrame: number | null;
  killedByDefName: string | null;
  killedByPlayer: string | null;
  aliveSeconds: number;
  damageDealt: number;
  damageTaken: number;
  damagePerCost: number;
  experience: number;
  rank: number;
  kills: number;
  killValue: number;
  topKillDefName: string | null;
  metalCost: number;
  mobile: boolean;
  distance: number | null;
  idleSeconds: number | null;
  idlePct: number | null;
  commands: number | null;
  apm: number | null;
  builtX: number | null;
  builtZ: number | null;
  deathX: number | null;
  deathZ: number | null;
}

export interface ComputeUnitPlaysInput {
  unitsCreated?: unknown[];
  unitsKilled?: unknown[];
  unitDamage?: unknown[];
  unitDefinitions?: unknown[];
  unitPosition?: unknown[];
  factoryUnitCreated?: unknown[];
  players: RawPlayer[];
  playerColors?: Record<number, string | null>;
  /** Total game length in frames — the "end of life" for units that survived. */
  durationFrames: number;
  /** Optional: when commands are already in hand (backfill path), APM is filled now. */
  commands?: unknown[] | null;
  startOffset?: number | null;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const num = (v: unknown, fallback = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const round = (v: number, digits = 2): number => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};

function playerNameOf(p: RawPlayer | undefined, teamID: number): string {
  return p?.name ?? p?.username ?? `Team ${teamID}`;
}

/** Letter per ally team in ascending allyTeamID order — A/B match the rest of the site. */
function allyLetters(players: RawPlayer[]): Map<number, string> {
  const ids = [...new Set(players.map((p) => p.allyTeamID))].sort((a, b) => a - b);
  return new Map(ids.map((id, i) => [id, String.fromCharCode(65 + i)]));
}

interface Life {
  created: RawUnitCreated;
  lifeIndex: number;
  /** Exclusive upper bound for attributing events to this life (next reuse of the ID). */
  until: number;
}

/**
 * Spring can reuse a unitID after the unit dies. Events are attributed to the life
 * whose [createdFrame, nextCreatedFrame) window contains the event's frame.
 */
class LifeIndex {
  private readonly byUnit = new Map<number, Life[]>();

  constructor(created: RawUnitCreated[]) {
    const grouped = new Map<number, RawUnitCreated[]>();
    for (const c of created) {
      const list = grouped.get(c.unitID);
      if (list) list.push(c);
      else grouped.set(c.unitID, [c]);
    }
    for (const [unitID, list] of grouped) {
      list.sort((a, b) => a.frame - b.frame);
      this.byUnit.set(
        unitID,
        list.map((c, i) => ({
          created: c,
          lifeIndex: i,
          until: list[i + 1]?.frame ?? Number.POSITIVE_INFINITY,
        })),
      );
    }
  }

  find(unitID: number, frame: number): Life | undefined {
    const lives = this.byUnit.get(unitID);
    if (!lives) return undefined;
    if (lives.length === 1) return lives[0];
    for (let i = lives.length - 1; i >= 0; i--) {
      const life = lives[i]!;
      if (frame >= life.created.frame) return life;
    }
    return lives[0];
  }

  *all(): Iterable<Life> {
    for (const lives of this.byUnit.values()) yield* lives;
  }
}

const key = (unitID: number, lifeIndex: number) => `${unitID}:${lifeIndex}`;

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

export function computeUnitPlays(input: ComputeUnitPlaysInput): UnitPlayRow[] {
  const created = (input.unitsCreated ?? []) as RawUnitCreated[];
  const killed = (input.unitsKilled ?? []) as RawUnitKilled[];
  const damage = (input.unitDamage ?? []) as RawUnitDamage[];
  const defsList = (input.unitDefinitions ?? []) as RawUnitDef[];
  const positions = (input.unitPosition ?? []) as RawUnitPosition[];
  const factoryCreated = (input.factoryUnitCreated ?? []) as RawFactoryUnitCreated[];
  const durationFrames = Math.max(1, num(input.durationFrames));
  if (created.length === 0) return [];

  const defs = new Map<number, RawUnitDef>();
  for (const d of defsList) defs.set(d.definitionID, d);

  const players = new Map<number, RawPlayer>();
  for (const p of input.players) players.set(p.teamID, p);
  const letters = allyLetters(input.players);

  const lives = new LifeIndex(created);

  // --- deaths, and kills credited to attackers -------------------------------------
  const death = new Map<string, RawUnitKilled>();
  const killStats = new Map<string, { kills: number; value: number; top: string | null; topCost: number }>();
  for (const k of killed) {
    const victim = lives.find(k.unitID, k.frame);
    if (victim && !death.has(key(k.unitID, victim.lifeIndex))) {
      death.set(key(k.unitID, victim.lifeIndex), k);
    }

    if (k.attackerID == null) continue;
    const attacker = lives.find(k.attackerID, k.frame);
    if (!attacker) continue;
    // Only enemy kills count — teamkills/self-d chains shouldn't rank a unit up.
    const attackerAlly = players.get(attacker.created.teamID)?.allyTeamID;
    const victimAlly = players.get(k.teamID)?.allyTeamID;
    if (attackerAlly !== undefined && attackerAlly === victimAlly) continue;

    const victimDef = defs.get(k.definitionID);
    const cost = num(victimDef?.metalCost);
    const s =
      killStats.get(key(k.attackerID, attacker.lifeIndex)) ??
      { kills: 0, value: 0, top: null, topCost: -1 };
    s.kills += 1;
    s.value += cost;
    if (cost > s.topCost) {
      s.topCost = cost;
      s.top = victimDef?.definitionName ?? null;
    }
    killStats.set(key(k.attackerID, attacker.lifeIndex), s);
  }

  // --- final damage/xp snapshot per life ---------------------------------------------
  const dmg = new Map<string, RawUnitDamage>();
  for (const d of damage) {
    const life = lives.find(d.unitID, d.frame);
    if (!life) continue;
    const k = key(d.unitID, life.lifeIndex);
    const prev = dmg.get(k);
    if (!prev || d.frame > prev.frame) dmg.set(k, d);
  }

  // --- factory that produced the unit ------------------------------------------------
  const factory = new Map<string, RawFactoryUnitCreated>();
  const hasFactoryData = factoryCreated.length > 0;
  for (const f of factoryCreated) {
    const life = lives.find(f.unitID, f.frame);
    if (life) factory.set(key(f.unitID, life.lifeIndex), f);
  }

  // --- position samples (moved-at frames) -----------------------------------------
  const moves = new Map<string, RawUnitPosition[]>();
  for (const p of positions) {
    const life = lives.find(p.unitID, p.frame);
    if (!life) continue;
    const k = key(p.unitID, life.lifeIndex);
    const list = moves.get(k);
    if (list) list.push(p);
    else moves.set(k, [p]);
  }

  // --- build every candidate row -------------------------------------------------
  const rows: UnitPlayRow[] = [];
  for (const life of lives.all()) {
    const c = life.created;
    const def = defs.get(c.definitionID);
    const defName = def?.definitionName ?? c.definitionName ?? "unknown";
    const atStart = c.frame === 0;
    const completedFrame = atStart ? 0 : num(c.completed);
    // Never finished construction (cancelled, or killed as a nanoframe).
    if (!atStart && completedFrame <= 0) continue;
    // Completed within a frame of being created = spawned by script, not built.
    const isSpawn = atStart || completedFrame - c.frame <= 1;

    const k = key(c.unitID, life.lifeIndex);
    const d = death.get(k);
    const end = Math.min(d?.frame ?? durationFrames, durationFrames);
    const aliveFrames = Math.max(0, end - completedFrame);
    const aliveSeconds = Math.round(aliveFrames / FPS);
    if (aliveSeconds < MIN_ALIVE_SECONDS) continue;

    const dm = dmg.get(k);
    const rawDealt = num(dm?.damageDealt);
    const damageDealt = STUN_UNITS.has(defName) ? rawDealt / 60 : rawDealt;
    const damageTaken = num(dm?.damageTaken);
    const metalCost = num(def?.metalCost);
    const ks = killStats.get(k);
    const mobile = num(def?.speed) > 0;
    const player = players.get(c.teamID);

    // Movement: distance between consecutive samples, and idle 30s windows.
    let distance: number | null = null;
    let idleSeconds: number | null = null;
    let idlePct: number | null = null;
    if (mobile) {
      const samples = (moves.get(k) ?? []).sort((a, b) => a.frame - b.frame);
      let dist = 0;
      let px = num(c.unitX, NaN);
      let pz = num(c.unitZ, NaN);
      const movedAt = new Set<number>();
      for (const s of samples) {
        if (Number.isFinite(px) && Number.isFinite(pz)) dist += Math.hypot(s.x - px, s.z - pz);
        px = s.x;
        pz = s.z;
        movedAt.add(s.frame);
      }
      distance = Math.round(dist);

      // Only windows that lie entirely inside the unit's completed lifetime count:
      // sample frames S with S - 900 >= completedFrame and S <= end.
      const firstSample = Math.ceil((completedFrame + POSITION_SAMPLE_FRAMES) / POSITION_SAMPLE_FRAMES) * POSITION_SAMPLE_FRAMES;
      let windows = 0;
      let idle = 0;
      for (let s = firstSample; s <= end; s += POSITION_SAMPLE_FRAMES) {
        windows += 1;
        if (!movedAt.has(s)) idle += 1;
      }
      if (windows > 0) {
        idleSeconds = idle * (POSITION_SAMPLE_FRAMES / FPS);
        idlePct = round(idle / windows, 3);
      }
    }

    const fac = factory.get(k);
    const builtBy: BuiltBy = fac
      ? "factory"
      : isSpawn
        ? "spawn"
        : mobile && !hasFactoryData
          ? "unknown"
          : "constructor";
    const killerLife = d?.attackerID != null ? lives.find(d.attackerID, d.frame) : undefined;
    const killerDef = d?.attackerDefinitionID != null ? defs.get(d.attackerDefinitionID) : undefined;
    const killerTeam = d?.attackerTeam ?? killerLife?.created.teamID ?? null;

    rows.push({
      unitId: c.unitID,
      lifeIndex: life.lifeIndex,
      defId: c.definitionID ?? null,
      defName,
      isCommander: Boolean(def?.isCommander),
      teamId: c.teamID,
      playerName: playerNameOf(player, c.teamID),
      allyTeam: (player && letters.get(player.allyTeamID)) ?? "?",
      color: input.playerColors?.[c.teamID] ?? null,
      builtBy,
      builderUnitId: fac?.factoryUnitID ?? null,
      builderDefName: fac ? (defs.get(fac.factoryDefinitionID)?.definitionName ?? null) : null,
      createdFrame: c.frame,
      completedFrame,
      deathFrame: d && d.frame <= durationFrames ? d.frame : null,
      killedByDefName: killerDef?.definitionName ?? null,
      killedByPlayer: killerTeam != null ? playerNameOf(players.get(killerTeam), killerTeam) : null,
      aliveSeconds,
      damageDealt: round(damageDealt, 1),
      damageTaken: round(damageTaken, 1),
      damagePerCost: metalCost > 0 ? round(damageDealt / metalCost, 3) : 0,
      experience: round(num(dm?.experience), 4),
      rank: num(dm?.rank),
      kills: ks?.kills ?? 0,
      killValue: Math.round(ks?.value ?? 0),
      topKillDefName: ks?.top ?? null,
      metalCost: Math.round(metalCost),
      mobile,
      distance,
      idleSeconds,
      idlePct,
      commands: null,
      apm: null,
      builtX: Number.isFinite(num(c.unitX, NaN)) ? Math.round(num(c.unitX)) : null,
      builtZ: Number.isFinite(num(c.unitZ, NaN)) ? Math.round(num(c.unitZ)) : null,
      deathX: d?.killedX != null ? Math.round(num(d.killedX)) : null,
      deathZ: d?.killedZ != null ? Math.round(num(d.killedZ)) : null,
    });
  }

  if (input.commands && input.commands.length > 0) {
    applyCommands(rows, input.commands, input.startOffset ?? 0, durationFrames);
  }

  return selectNotable(rows);
}

// ---------------------------------------------------------------------------
// selection
// ---------------------------------------------------------------------------

type Metric = (r: UnitPlayRow) => number | null;

const COMBAT_METRICS: Metric[] = [
  (r) => r.damageDealt,
  (r) => r.kills,
  (r) => r.experience,
  (r) => r.damagePerCost,
];
const ACTIVITY_METRICS: Metric[] = [
  (r) => r.apm,
  (r) => r.distance,
  (r) => (r.idlePct != null ? (1 - r.idlePct) * r.aliveSeconds : null), // active seconds
];

/**
 * Keeps, per definition, the union of the top TOP_PER_METRIC unit(s) by each metric
 * (only counting units with a positive value). Commanders are always kept — they're
 * the most-requested third-person subject and there's at most one per player.
 * Immobile units (defenses) are only kept if they actually fought.
 */
export function selectNotable(rows: UnitPlayRow[]): UnitPlayRow[] {
  const byDef = new Map<string, UnitPlayRow[]>();
  for (const r of rows) {
    if (!r.mobile && !r.isCommander && r.damageDealt <= 0 && r.kills <= 0) continue;
    const list = byDef.get(r.defName);
    if (list) list.push(r);
    else byDef.set(r.defName, [r]);
  }

  const kept: UnitPlayRow[] = [];
  for (const list of byDef.values()) {
    if (list[0]?.isCommander) {
      kept.push(...list);
      continue;
    }
    const score = new Map<UnitPlayRow, number>();
    const metrics = list[0]?.mobile ? [...COMBAT_METRICS, ...ACTIVITY_METRICS] : COMBAT_METRICS;
    for (const metric of metrics) {
      const top = list
        .filter((r) => (metric(r) ?? 0) > 0)
        .sort((a, b) => (metric(b) ?? 0) - (metric(a) ?? 0))
        .slice(0, TOP_PER_METRIC);
      // A unit leading several metrics ranks first when trimming to MAX_PER_DEF;
      // ties fall back to damage dealt.
      top.forEach((r, i) => score.set(r, (score.get(r) ?? 0) + (TOP_PER_METRIC - i)));
    }
    kept.push(
      ...[...score.entries()]
        .sort((a, b) => b[1] - a[1] || b[0].damageDealt - a[0].damageDealt)
        .slice(0, MAX_PER_DEF)
        .map(([r]) => r),
    );
  }
  return kept;
}

// ---------------------------------------------------------------------------
// commands → per-unit orders, APM, and constructor attribution
// ---------------------------------------------------------------------------

export type CommandStatsInput = Pick<
  UnitPlayRow,
  "unitId" | "lifeIndex" | "completedFrame" | "createdFrame" | "deathFrame" | "builtBy" | "builtX" | "builtZ"
> & { defId?: number | null };

export interface CommandStats {
  commands: number;
  apm: number;
  builderUnitId: number | null;
}

/** Spring build orders use a negative command id; gex normalizes them to -1. */
const isBuildCommand = (c: RawCommand) => c.id < 0 && c.unitDefinitionID != null;

/**
 * Computes, for each given unit life, the orders it received while alive (→ APM), and
 * for constructor-built units, which unit was ordered to build it (the latest build
 * order for the same definition at the same spot, issued before construction began).
 * Pure: returns a map keyed by `${unitId}:${lifeIndex}`.
 */
export function computeCommandStats(
  rows: CommandStatsInput[],
  rawCommands: unknown[],
  startOffset: number,
  durationFrames: number,
): Map<string, CommandStats> {
  const commands = rawCommands as RawCommand[];
  const frameOf = (c: RawCommand) => Math.round((num(c.fullGameTime) - num(startOffset)) * FPS);

  // unitID -> frames it was ordered at
  const ordersByUnit = new Map<number, number[]>();
  const buildOrders: { frame: number; defId: number; x: number; z: number; builder: number }[] = [];
  for (const c of commands) {
    const frame = frameOf(c);
    const ids = c.unitIDs ?? [];
    for (const id of ids) {
      const list = ordersByUnit.get(id);
      if (list) list.push(frame);
      else ordersByUnit.set(id, [frame]);
    }
    if (isBuildCommand(c) && c.x != null && c.z != null && ids.length > 0) {
      buildOrders.push({ frame, defId: num(c.unitDefinitionID), x: num(c.x), z: num(c.z), builder: ids[0]! });
    }
  }

  const out = new Map<string, CommandStats>();
  for (const r of rows) {
    const start = r.completedFrame - FPS; // orders queued right as it rolls out count
    const end = Math.min(r.deathFrame ?? durationFrames, durationFrames);
    const frames = ordersByUnit.get(r.unitId) ?? [];
    let count = 0;
    for (const f of frames) if (f >= start && f <= end) count += 1;
    const minutes = Math.max(0.5, (end - r.completedFrame) / FPS / 60);

    let builderUnitId: number | null = null;
    if (r.builtBy === "constructor" && r.builtX != null && r.builtZ != null) {
      // defId is unknown when re-reading rows from the DB; position + timing alone
      // is still a strong match (a build order at that exact spot just before it began).
      const defId = r.defId ?? null;
      let best: (typeof buildOrders)[number] | undefined;
      for (const b of buildOrders) {
        if (defId != null && b.defId !== defId) continue;
        if (b.frame > r.createdFrame + FPS) continue;
        if (Math.abs(b.x - r.builtX) > 48 || Math.abs(b.z - r.builtZ) > 48) continue;
        if (!best || b.frame > best.frame) best = b;
      }
      builderUnitId = best?.builder ?? null;
    }

    out.set(key(r.unitId, r.lifeIndex), { commands: count, apm: round(count / minutes, 2), builderUnitId });
  }
  return out;
}

/** In-place variant used when the full event data (and def ids) are still in hand. */
function applyCommands(rows: UnitPlayRow[], commands: unknown[], startOffset: number, durationFrames: number) {
  const stats = computeCommandStats(rows, commands, startOffset, durationFrames);
  for (const r of rows) {
    const s = stats.get(key(r.unitId, r.lifeIndex));
    if (!s) continue;
    r.commands = s.commands;
    r.apm = s.apm;
    if (r.builtBy === "constructor" && s.builderUnitId != null) r.builderUnitId = s.builderUnitId;
  }
}
