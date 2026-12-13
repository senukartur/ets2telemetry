import {MAX_PLAUSIBLE_SPEED_MPS, odometerJumpMargin, type OdometerStep} from '../derived';

export const GAME_TIME_JUMP_MINUTES = 30, GAME_TIME_JUMP_RATE = 60;
/**
 * Two readings less than this apart are adjacent: a refuel amount and a save-load or junction proof need adjacent
 * readings, and a refuel between readings that are not adjacent breaks engine-1 fuel.
 */
export const ADJACENT_READING_SECONDS = 5;

export interface GameDistancePoint {
  odometerM: number | null; speedMps: number | null; gameMinutes: string | null;
  position: {x: number; y: number; z: number} | null;
}
/**
 * Callers establish source, truck, game-clock and uninterrupted running ownership before comparing these points.
 * `unobserved` is the running simulation time in seconds that passed between them without a connection: a truck that
 * stands at both points can have driven in that time. With 0 such movement is a jump: the reducer passes 0 inside one
 * connection, and the engine-1 ledger for every step with the recorder link, which a pause also ends.
 */
export function gameDistanceStep(a: GameDistancePoint, b: GameDistancePoint, elapsed: number, unobserved = 0): OdometerStep {
  if (a.odometerM === null || b.odometerM === null || !Number.isFinite(elapsed) || elapsed < 0) return {kind: 'unavailable'};
  const meters = b.odometerM - a.odometerM;
  if (meters < 0) return {kind: 'discontinuity', cause: 'odometer-regressed'};
  if (meters === 0) return {kind: 'continuous', meters};
  if (a.position === null || b.position === null || a.speedMps === null || b.speedMps === null || a.gameMinutes === null || b.gameMinutes === null) return {kind: 'unavailable'};
  if (![a.odometerM, b.odometerM, a.speedMps, b.speedMps, ...Object.values(a.position), ...Object.values(b.position)].every(Number.isFinite)) return {kind: 'unavailable'};
  const motion = Math.hypot(b.position.x - a.position.x, b.position.y - a.position.y, b.position.z - a.position.z);
  const speed = Math.max(Math.abs(a.speedMps), Math.abs(b.speedMps));
  if (motion <= 0 || speed <= 0 && unobserved < ADJACENT_READING_SECONDS || speed > MAX_PLAUSIBLE_SPEED_MPS || motion > MAX_PLAUSIBLE_SPEED_MPS * elapsed + 50) return {kind: 'discontinuity', cause: 'odometer-jump'};
  const minutes = BigInt(b.gameMinutes) - BigInt(a.gameMinutes);
  if (minutes < 0n) return {kind: 'unavailable'};
  if (minutes >= BigInt(GAME_TIME_JUMP_MINUTES) && Number(minutes) * 60 > GAME_TIME_JUMP_RATE * elapsed) return {kind:'discontinuity',cause:'odometer-jump'};
  // SDK local.scale affects both odometer and time-of-day. Whole-minute timestamps leave less than one minute of
  // quantization uncertainty; use that interval, never an inferred/hardcoded map scale or a real-time distance cap.
  const seconds = Number(minutes + 1n) * 60;
  if (meters > MAX_PLAUSIBLE_SPEED_MPS * seconds + odometerJumpMargin(a.odometerM, b.odometerM)) return {kind: 'discontinuity', cause: 'odometer-jump'};
  return {kind: 'continuous', meters};
}
