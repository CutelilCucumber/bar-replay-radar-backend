/**
 * Self-contained checks for pipeline/unitPlays.ts (Micro Radar), on synthetic events
 * so it doesn't depend on the gitignored match-examples/.
 *
 * Usage: npm run test:units
 */
import assert from "node:assert/strict";
import { computeCommandStats, computeUnitPlays } from "./pipeline/unitPlays.js";

const players = [
  { teamID: 0, allyTeamID: 0, name: "Alice" },
  { teamID: 1, allyTeamID: 1, name: "Bob" },
];
const defs = [
  { definitionID: 1, definitionName: "armcom", metalCost: 2700, speed: 37, isCommander: true },
  { definitionID: 2, definitionName: "armpw", metalCost: 54, speed: 87 },
  { definitionID: 3, definitionName: "armlab", metalCost: 650, speed: 0 },
  { definitionID: 4, definitionName: "armllt", metalCost: 90, speed: 0 },
  { definitionID: 5, definitionName: "armsolar", metalCost: 155, speed: 0 },
  { definitionID: 6, definitionName: "corak", metalCost: 45, speed: 90 },
];
const created = (unitID: number, teamID: number, definitionID: number, frame: number, completed: number, x = 100, z = 100) => ({
  unitID, teamID, definitionID, frame, completed, unitX: x, unitZ: z,
});

const DURATION = 9000; // 5 minutes

const base = {
  unitDefinitions: defs,
  players,
  playerColors: { 0: "rgb(1, 2, 3)", 1: null },
  durationFrames: DURATION,
};

// --- lifetime, idle windows, distance, factory attribution ---------------------------
{
  const rows = computeUnitPlays({
    ...base,
    unitsCreated: [
      created(10, 0, 1, 0, 0), // commander, spawned at start
      created(20, 0, 3, 100, 600), // factory
      created(30, 0, 2, 800, 1000), // pawn from the factory, completes at 1000
      created(40, 1, 6, 900, 1100), // enemy corak
      created(50, 0, 5, 700, 900), // solar: immobile, never fights -> dropped
      created(60, 0, 4, 1000, 1200, 500, 500), // LLT built by a constructor
      created(70, 1, 6, 1000, 1000), // instantly completed = script spawn
    ],
    factoryUnitCreated: [{ unitID: 30, factoryUnitID: 20, factoryDefinitionID: 3, frame: 1000 }],
    unitsKilled: [
      // the pawn kills corak 40 at 3000, then is killed by corak 70 at 4500
      { unitID: 40, teamID: 1, definitionID: 6, attackerID: 30, attackerDefinitionID: 2, attackerTeam: 0, frame: 3000 },
      { unitID: 30, teamID: 0, definitionID: 2, attackerID: 70, attackerDefinitionID: 6, attackerTeam: 1, frame: 4500, killedX: 900, killedZ: 950 },
    ],
    unitDamage: [
      { unitID: 30, frame: 4500, damageDealt: 500, damageTaken: 400, experience: 0.2, rank: 1 },
      { unitID: 60, frame: DURATION, damageDealt: 50, damageTaken: 0, experience: 0.01, rank: 0 },
      { unitID: 70, frame: DURATION, damageDealt: 300, damageTaken: 0, experience: 0.1, rank: 0 },
    ],
    // Pawn completes at 1000 -> the windows lying fully inside its life end at 2700,
    // 3600 and 4500 (the one ending 1800 began while it was still a nanoframe).
    // It moved only in the window ending 3600 -> idle 2 of 3 = 60s, 66.7%.
    unitPosition: [
      { unitID: 30, frame: 900, x: 100, z: 100 }, // nanoframe sample (outside window set)
      { unitID: 30, frame: 1800, x: 400, z: 500 },
      { unitID: 30, frame: 3600, x: 400, z: 800 },
    ],
  });

  const byId = new Map(rows.map((r) => [r.unitId, r]));
  assert.ok(!byId.has(50), "immobile non-fighting units (solars) are not kept");
  assert.ok(!byId.has(20), "factories are not kept");

  const pawn = byId.get(30)!;
  assert.equal(pawn.builtBy, "factory");
  assert.equal(pawn.builderDefName, "armlab");
  assert.equal(pawn.builderUnitId, 20);
  assert.equal(pawn.completedFrame, 1000);
  assert.equal(pawn.deathFrame, 4500);
  assert.equal(pawn.aliveSeconds, 117);
  assert.equal(pawn.kills, 1);
  assert.equal(pawn.killValue, 45);
  assert.equal(pawn.topKillDefName, "corak");
  assert.equal(pawn.killedByDefName, "corak");
  assert.equal(pawn.killedByPlayer, "Bob");
  assert.equal(pawn.idleSeconds, 60);
  assert.equal(pawn.idlePct, 0.667);
  assert.equal(pawn.distance, 500 + 300); // (100,100)->(400,500)->(400,800)
  assert.equal(pawn.playerName, "Alice");
  assert.equal(pawn.allyTeam, "A");
  assert.equal(pawn.color, "rgb(1, 2, 3)");
  assert.deepEqual([pawn.deathX, pawn.deathZ], [900, 950]);
  assert.equal(pawn.apm, null, "no commands yet");

  assert.equal(byId.get(10)?.builtBy, "spawn");
  assert.equal(byId.get(10)?.isCommander, true);
  assert.equal(byId.get(60)?.builtBy, "constructor");
  assert.equal(byId.get(60)?.idlePct, null, "idle is meaningless for immobile units");
  assert.equal(byId.get(70)?.builtBy, "spawn", "instantly-completed units are script spawns");
}

// --- teamkills don't count; never-completed units and short lives are dropped ---------
{
  const rows = computeUnitPlays({
    ...base,
    unitsCreated: [
      created(30, 0, 2, 0, 0),
      created(31, 0, 2, 100, 200), // ally pawn, teamkilled by 30
      created(32, 0, 2, 100, 0), // never completed
      created(33, 0, 2, 100, 300), // dies after 10s
    ],
    unitsKilled: [
      { unitID: 31, teamID: 0, definitionID: 2, attackerID: 30, attackerTeam: 0, frame: 3000 },
      { unitID: 33, teamID: 0, definitionID: 2, attackerID: null, frame: 600 },
    ],
    unitDamage: [{ unitID: 30, frame: DURATION, damageDealt: 10 }],
  });
  const byId = new Map(rows.map((r) => [r.unitId, r]));
  assert.equal(byId.get(30)?.kills, 0, "teamkills are not credited");
  assert.ok(!byId.has(32), "never-completed units are dropped");
  assert.ok(!byId.has(33), "units alive < MIN_ALIVE_SECONDS are dropped");
}

// --- mobile units in a match with no factory data at all -> unknown -------------------
{
  const rows = computeUnitPlays({
    ...base,
    unitsCreated: [created(30, 0, 2, 100, 400)],
    unitDamage: [{ unitID: 30, frame: DURATION, damageDealt: 10 }],
  });
  assert.equal(rows[0]?.builtBy, "unknown");
}

// --- reused unit IDs are separate lives -----------------------------------------------
{
  const rows = computeUnitPlays({
    ...base,
    unitsCreated: [created(30, 0, 2, 0, 0), created(30, 1, 6, 5000, 5000)],
    unitsKilled: [{ unitID: 30, teamID: 0, definitionID: 2, attackerID: null, frame: 4000 }],
    unitDamage: [
      { unitID: 30, frame: 4000, damageDealt: 111 },
      { unitID: 30, frame: DURATION, damageDealt: 222 },
    ],
  });
  const lives = rows.filter((r) => r.unitId === 30).sort((a, b) => a.lifeIndex - b.lifeIndex);
  assert.equal(lives.length, 2);
  assert.deepEqual(
    lives.map((r) => [r.defName, r.damageDealt, r.deathFrame]),
    [["armpw", 111, 4000], ["corak", 222, null]],
  );
}

// --- per-definition cap ---------------------------------------------------------------
{
  const unitsCreated = Array.from({ length: 40 }, (_, i) => created(100 + i, 0, 2, 0, 0));
  const unitDamage = unitsCreated.map((c, i) => ({ unitID: c.unitID, frame: DURATION, damageDealt: i, experience: (i * 7) % 40 }));
  const rows = computeUnitPlays({ ...base, unitsCreated, unitDamage });
  assert.ok(rows.length >= 2 && rows.length <= 4, `kept ${rows.length} of 40 pawns`);
  assert.ok(rows.some((r) => r.damageDealt === 39), "top damage pawn is kept");
}

// --- commands: APM window, pregame offset, constructor attribution --------------------
{
  const startOffset = 90; // seconds of pregame included in fullGameTime
  const t = (frame: number) => startOffset + frame / 30;
  const stats = computeCommandStats(
    [
      { unitId: 30, lifeIndex: 0, createdFrame: 800, completedFrame: 1000, deathFrame: 4600, builtBy: "factory", builtX: 100, builtZ: 100 },
      { unitId: 60, lifeIndex: 0, createdFrame: 1000, completedFrame: 1200, deathFrame: null, builtBy: "constructor", builtX: 500, builtZ: 500, defId: 4 },
    ],
    [
      { id: 10, fullGameTime: t(500), unitIDs: [30] }, // before it existed: ignored
      { id: 10, fullGameTime: t(1500), unitIDs: [30, 31] },
      { id: 20, fullGameTime: t(2000), unitIDs: [30] },
      { id: 10, fullGameTime: t(4700), unitIDs: [30] }, // after death: ignored
      { id: -1, fullGameTime: t(300), unitIDs: [10], unitDefinitionID: 4, x: 504, z: 496 }, // queued early by the commander
      { id: -1, fullGameTime: t(900), unitIDs: [11], unitDefinitionID: 5, x: 500, z: 500 }, // different def
    ],
    startOffset,
    DURATION,
  );
  const pawn = stats.get("30:0")!;
  assert.equal(pawn.commands, 2);
  assert.equal(pawn.apm, 1); // 2 orders over 2.0 minutes alive
  assert.equal(stats.get("60:0")?.builderUnitId, 10);
}

console.log("unitPlays: all checks passed");
