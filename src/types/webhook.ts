import type { AllyTeam, GameSettings, Player } from "./gex";

export interface GexWebhookMatch {
  id: string;
  map?: string;
  mapName?: string;
  gamemode?: number;
  playerCount?: number;
  averageOS?: number;
  durationMs: number;
  durationFrameCount?: number;
  startOffset?: number;
  startTime: string;
  players: Player[];
  allyTeams: AllyTeam[];
  // gex puts startingPosition on the teams[] objects, not players[]. Confirmed against
  // the webhook payload documentation: each team carries { gameID, teamID, allyTeamID,
  // startingPosition: { x, z }, ... }.
  teams?: { teamID: number; allyTeamID?: number; startingPosition?: { x: number; z: number } }[];
  teamDeaths?: unknown[];
  spectators?: unknown[];
  mapDraws?: unknown[];
  gameSettings?: GameSettings;
  // Map dimensions in Spring units (1 Spring unit = 512 elmos). Same as matchExample.json's mapData.
  mapData?: { width?: number; height?: number } | undefined;
}

// Confirmed against a real payload — field is `unitDefinitions`, not `unitDefs`
// (types/gex.ts's GameOutput interface still says `unitDefs`; that was an earlier
// guess and is worth correcting there too, since buildSeries.js's raw JS destructures
// `unitDefinitions` directly and has been right about the runtime shape all along).
export interface GexWebhookOutput {
  gameID: string;
  unitDefinitions?: unknown[];
  windUpdates?: unknown[];
  unitsCreated?: unknown[];
  unitsKilled?: unknown[];
  unitsTaken?: unknown[];
  unitsGiven?: unknown[];
  factoryUnitCreated?: unknown[];
  commanderPositionUpdates?: unknown[];
  extraStats?: unknown[];
  transportLoaded?: unknown[];
  transportUnloaded?: unknown[];
  teamDiedEvents?: unknown[];
  unitResources?: unknown[];
  unitDamage?: unknown[];
  unitPosition?: unknown[];
  teamStats?: unknown[] | null;
}

export interface GexWebhookPayload {
  match: GexWebhookMatch;
  output: GexWebhookOutput;
}