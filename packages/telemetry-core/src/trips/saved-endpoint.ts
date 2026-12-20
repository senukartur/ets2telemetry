/** Boundary comparison only: callers establish proof/ownership and credit no progress across the match. */
export interface SavedEndpoint {
  speedMps?: number | null; truck: string | null; odometerM: number | null; fuelL: number | null; gameMinutes?: string | null;
  position?: {x: number; y: number; z: number} | null;
}
export const SAVED_POSITION_METERS = 0.005, SAVED_STATIONARY_POSITION_METERS = 0.05, SAVED_FUEL_LITERS = 0.020;
/** The longest way back, by odometer, that loading an earlier save may take without making the recording partial. */
export const EARLIER_SAVE_ROLLBACK_METERS = 100_000;
/**
 * How far past the last reading, by odometer, a save may be. A fast truck covers about 600 m of the map-scaled odometer
 * between two one-second readings, and a game can save a moment after its last one.
 */
export const UNREAD_DRIVE_METERS = 2_000;
/**
 * Whether a delivered job that a load opened started at its first recording: the game's own job distance exceeds the
 * recorded distance by at most UNREAD_DRIVE_METERS. A save with earlier progress on the job, such as progress driven
 * without the application, shows it in the game's distance. The job minutes are not compared: a save editor such as
 * CargoMan may date a job a few minutes before the load.
 */
export function loadedStartCorroborated(deliveredM: number | null, observedM: number | null): boolean {
  return deliveredM !== null && deliveredM > 0 && observedM !== null && observedM > 0 && deliveredM - observedM <= UNREAD_DRIVE_METERS;
}
/** How far a loaded save may be from the recorded reading before it, besides the odometer distance between them. */
export const LOADED_POSITION_METERS = 250, LOADED_FUEL_LITERS = 10;
/**
 * Whether `loaded` continues the recorded path at or after the reading `point`: the same truck, an odometer not below the
 * reading's, a position no farther than the odometer advanced and a similar tank. A save seldom falls on a one-second
 * reading, and the game restores its odometer, position, clock and tank from slightly different moments, so most loads do
 * not meet matchesSavedEndpoint. The caller chooses the last retained reading at or before the loaded odometer and bounds
 * the odometer distance.
 */
export function continuesReading(point: SavedEndpoint, loaded: SavedEndpoint): boolean {
  if (!point.truck || point.truck !== loaded.truck || point.odometerM === null || loaded.odometerM === null || point.fuelL === null || loaded.fuelL === null
    || !point.position || !loaded.position) return false;
  const ahead = loaded.odometerM - point.odometerM, a = point.position, b = loaded.position;
  return ahead >= 0 && Math.abs(point.fuelL - loaded.fuelL) <= LOADED_FUEL_LITERS
    && Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) <= ahead + LOADED_POSITION_METERS;
}
/** Covers subtraction round-off at the recorded magnitude, not an additional physical allowance. */
export function savedEndpointLimits(point: SavedEndpoint): {position: number; fuel: number} {
  return {position: (point.speedMps!==null && point.speedMps!==undefined && Math.abs(point.speedMps)<=0.05 ? SAVED_STATIONARY_POSITION_METERS : SAVED_POSITION_METERS) + 2 * Number.EPSILON * Math.max(1, ...Object.values(point.position ?? {}).map(Math.abs)),
    fuel: SAVED_FUEL_LITERS + 2 * Number.EPSILON * Math.max(1, Math.abs(point.fuelL ?? 0))};
}
export function matchesSavedEndpoint(a: SavedEndpoint, b: SavedEndpoint, allowBoundaryDifferences = true, confirmedPausedMinute?: string): boolean {
  if (!a.truck || a.truck !== b.truck || a.odometerM === null || a.odometerM < 0 || a.odometerM !== b.odometerM
    || a.fuelL === null || b.fuelL === null || a.fuelL < 0 || b.fuelL < 0 || !a.gameMinutes || !b.gameMinutes || !a.position || !b.position
    || ![a.odometerM,a.fuelL,b.fuelL,...Object.values(a.position),...Object.values(b.position)].every(Number.isFinite)) return false;
  const stationary=a.speedMps!==null && a.speedMps!==undefined && b.speedMps!==null && b.speedMps!==undefined
    && Number.isFinite(a.speedMps) && Number.isFinite(b.speedMps) && Math.max(Math.abs(a.speedMps),Math.abs(b.speedMps))<=0.05;
  if(!/^(0|[1-9][0-9]{0,19})$/.test(a.gameMinutes) || !/^(0|[1-9][0-9]{0,19})$/.test(b.gameMinutes))return false;
  if(a.gameMinutes!==b.gameMinutes && !(allowBoundaryDifferences && confirmedPausedMinute===b.gameMinutes
    && BigInt(b.gameMinutes)===BigInt(a.gameMinutes)+1n && stationary))return false;
  const limits = allowBoundaryDifferences ? savedEndpointLimits(stationary?b:{...b,speedMps:null}) : {fuel:0,position:0};
  return Math.abs(a.fuelL-b.fuelL) <= limits.fuel
    && Math.hypot(a.position.x-b.position.x,a.position.y-b.position.y,a.position.z-b.position.z) <= limits.position;
}
