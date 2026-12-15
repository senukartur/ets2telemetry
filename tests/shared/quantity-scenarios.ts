// ET-112c engine 1 distance and fuel corpus (REG-008, REG-009), shared by tests/unit/trip-quantities.test.ts and the
// storage engine tests. Origin: synthetic. Base series S_k: t = k s, odometer 1000 + 20k m, fuel 400 - 0.01k L, x = 20k m,
// game minute 600, speed 20 m/s, truck T1, one member and one game clock. Every expected value is written by hand from
// the engine 1 rules (QUANTITY_FLAGS and advanceQuantities in packages/telemetry-core/src/trips/quantities.ts, schema in
// docs/storage.md, Schema version 10); the incident readings come from tests/shared/trip-continuation-incident.ts.
import {INCIDENT_SEGMENTS} from './trip-continuation-incident';

/** One stored reading. A change of `member` is a member junction; a change of `gameClock` inside a member is a boundary. */
export interface QuantityReading {
  member: string; t: number; odometerM: number | null; fuelL: number; x: number; minutes: number; speedMps: number; truck: string; gameClock: string;
  /** The recorder linked this reading to the previous one. */
  linked: boolean;
}
/** A ferry or train event of `member` at `t` seconds. */
export interface QuantityEvent {member: string; t: number; type: 'player.use.ferry' | 'player.use.train'}
export type QuantityFlagName = 'distanceTruck' | 'distanceJump' | 'distanceTransfer' | 'distanceHole' | 'distanceGap' | 'distanceUnproven' | 'distanceBridged'
  | 'distanceRestored' | 'fuelTruck' | 'fuelHole' | 'fuelTransfer' | 'fuelBoundary' | 'fuelUnproven' | 'fuelRefuelExcluded';
export interface QuantityExpectation {
  distanceM: number | null; distance: 'complete' | 'partial' | 'unavailable';
  fuelUsedL: number | null; fuel: 'complete' | 'partial' | 'unavailable';
  /** Exactly the cumulative bits (0-13) of the last point. */
  flags: QuantityFlagName[];
  /** A rollback cut was taken in the trip: storage marks the money totals incomplete. */
  cut: boolean;
  /**
   * The trip distance storage shows and uploads when it differs from the ledger head: the odometer difference from the
   * first run's start covers reading holes and recording gaps (headDistance in packages/storage/src/sqlite/quantities.ts).
   */
  trip?: {distanceM: number; distance: 'complete'};
}
export interface QuantityScenario {id: string; description: string; readings: QuantityReading[]; events?: QuantityEvent[]; expected: QuantityExpectation}

export const T1 = 'T1', T2 = 'T2', CLOCK_A = 'game-clock-a', CLOCK_B = 'game-clock-b';
/** S_k with overrides. */
export function s(k: number, overrides: Partial<QuantityReading> = {}): QuantityReading {
  return {member: 'A', t: k, odometerM: 1000 + 20 * k, fuelL: 400 - 0.01 * k, x: 20 * k, minutes: 600, speedMps: 20, truck: T1, gameClock: CLOCK_A, linked: true, ...overrides};
}
const base = (count: number) => Array.from({length: count}, (_, k) => s(k));
/** S_k taken 52 s late: after k2 (t = 2 s) it leaves 60 s without readings, a reading hole. */
const late = (k: number, overrides: Partial<QuantityReading> = {}) => s(k, {t: k + 52, ...overrides});
const none: QuantityFlagName[] = [];

/**
 * Q8: k3 and k4 stopped at 1060 m with the `stops` fuels (both match a load within 20 ml), driven on to 1100, then a load
 * on a new game clock back to 1060.
 */
function rollback(load: {member?: string; fuel: [number, number, number]; stops?: [number, number]}): QuantityReading[] {
  const member = load.member ?? 'A', t = member === 'A' ? 7 : 0, [k3, k4] = load.stops ?? [399.970, 399.969];
  return [s(0), s(1), s(2), s(3, {fuelL: k3, speedMps: 0}), s(4, {odometerM: 1060, fuelL: k4, x: 60, speedMps: 0}),
    s(5, {odometerM: 1080, fuelL: 399.959, x: 80}), s(6, {odometerM: 1100, fuelL: 399.949, x: 100}),
    s(7, {member, t, odometerM: 1060, fuelL: load.fuel[0], x: 60, speedMps: 0, gameClock: CLOCK_B, linked: false}),
    s(8, {member, t: t + 1, odometerM: 1080, fuelL: load.fuel[1], x: 80, gameClock: CLOCK_B}),
    s(9, {member, t: t + 2, odometerM: 1100, fuelL: load.fuel[2], x: 100, gameClock: CLOCK_B})];
}
/** Q11: A on T1 to 1060 at minute 600, then B on T2 from 50,000 m at `minutes`, driving 40 m. */
/** Binary-exact stop fuels 1/128 L apart (fuel used 0.03125 and 0.0390625 L), so that equal fuel distances are exact. */
const EXACT_STOPS: [number, number] = [399.96875, 399.9609375];
/** k0-k3, then member B starting a new run at 3100 m (a forward gap of more than 2 km) and driving to 3140 m. */
const forwardGap = () => [...base(4), ...[0, 1, 2].map(k => s(k, {member: 'B', odometerM: 3100 + 20 * k, fuelL: 399.96 - 0.01 * k, x: 100 + 20 * k, linked: k > 0}))];
function otherTruck(minutes: number): QuantityReading[] {
  return [...base(4), ...[0, 1, 2].map(k => s(k, {member: 'B', odometerM: 50_000 + 20 * k, fuelL: 300 - 0.01 * k, x: 5_000 + 20 * k, minutes, truck: T2, linked: k > 0}))];
}

export const QUANTITY_SCENARIOS: readonly QuantityScenario[] = [
  {id: 'Q1', description: 'a reading without its recorder link (a coalesced snapshot) is an ordinary step', readings: [s(0), s(1), s(2, {linked: false}), s(3)],
    expected: {distanceM: 60, distance: 'complete', fuelUsedL: 0.03, fuel: 'complete', flags: none, cut: false}},
  // Fuel: 0.02 L to k2, 0.08 L across the stretch and 0.01 L after it. Distance: 40 + 160 + 20 m.
  {id: 'Q2-stall', description: '59 s without readings is an ordinary step, with or without the recorder link',
    readings: [...base(3), s(10, {t: 61, fuelL: 399.90, linked: false}), s(11, {t: 62, fuelL: 399.89})],
    expected: {distanceM: 220, distance: 'complete', fuelUsedL: 0.11, fuel: 'complete', flags: none, cut: false}},
  // The t32 reading has k2's position after 160 odometer metres: a jump, as in an ordinary step (Q13).
  {id: 'Q2-stall-jump', description: '30 s without readings whose step is not continuous breaks distance as a jump; fuel stays complete',
    readings: [...base(3), s(10, {t: 32, fuelL: 399.90, x: 40}), s(11, {t: 33, fuelL: 399.89, x: 60})],
    expected: {distanceM: 60, distance: 'partial', fuelUsedL: 0.11, fuel: 'complete', flags: ['distanceJump'], cut: false}},
  {id: 'Q2-linked', description: 'a 60 s hole inside one connection bridges distance; fuel carries with the hole bit',
    readings: [...base(3), late(10, {fuelL: 399.90}), late(11, {fuelL: 399.89})],
    expected: {distanceM: 220, distance: 'complete', fuelUsedL: 0.03, fuel: 'partial', flags: ['distanceBridged', 'fuelHole'], cut: false}},
  // The linked k10 reading has k2's position after 160 odometer metres: a jump, not continuous movement.
  // The step is also a jump, so the trip keeps the ledger's partial subtotal instead of the odometer difference.
  {id: 'Q2-jump', description: 'a linked 60 s hole whose step is not continuous breaks distance as a jump and starts a new run',
    readings: [...base(3), late(10, {fuelL: 399.90, x: 40}), late(11, {fuelL: 399.89, x: 60})],
    expected: {distanceM: 60, distance: 'partial', fuelUsedL: 0.03, fuel: 'partial', flags: ['distanceJump', 'distanceHole', 'fuelHole'], cut: false}},
  {id: 'Q2-unlinked', description: 'a 60 s hole without the recorder link breaks distance; both subtotals carry',
    readings: [...base(3), late(10, {fuelL: 399.90, linked: false}), late(11, {fuelL: 399.89})],
    expected: {distanceM: 60, distance: 'partial', fuelUsedL: 0.03, fuel: 'partial', flags: ['distanceHole', 'fuelHole'], cut: false, trip: {distanceM: 220, distance: 'complete'}}},
  // As Q2-jump without the link: a teleport while the recorder was disconnected is a jump too.
  {id: 'Q2-unlinked-jump', description: 'a 60 s hole without the recorder link whose step is not continuous breaks distance as a jump',
    readings: [...base(3), late(10, {fuelL: 399.90, x: 40, linked: false}), late(11, {fuelL: 399.89, x: 60})],
    expected: {distanceM: 60, distance: 'partial', fuelUsedL: 0.03, fuel: 'partial', flags: ['distanceJump', 'distanceHole', 'fuelHole'], cut: false}},
  {id: 'Q3', description: 'a stationary refuel of 200 L counts consumption only',
    readings: [100.00, 99.99, 299.99, 299.98].map((fuelL, k) => s(k, {odometerM: 1000, x: 0, speedMps: 0, fuelL})),
    expected: {distanceM: 0, distance: 'complete', fuelUsedL: 0.02, fuel: 'complete', flags: ['fuelRefuelExcluded'], cut: false}},
  // As Q3 with 30 s without readings around the refuel: what was consumed before the pump filled the tank was not seen.
  {id: 'Q3-stall', description: 'a refuel across 30 s without readings counts the seen consumption only and breaks fuel',
    readings: [100.00, 99.99, 299.99, 299.98].map((fuelL, k) => s(k, {t: k < 2 ? k : k + 29, odometerM: 1000, x: 0, speedMps: 0, fuelL})),
    expected: {distanceM: 0, distance: 'complete', fuelUsedL: 0.02, fuel: 'partial', flags: ['fuelHole', 'fuelRefuelExcluded'], cut: false}},
  {id: 'Q4', description: 'a fuel increase of 4 ml within the noise band is subtracted',
    readings: [400, 399.99, 399.994, 399.984].map((fuelL, k) => s(k, {fuelL})),
    expected: {distanceM: 60, distance: 'complete', fuelUsedL: 0.016, fuel: 'complete', flags: none, cut: false}},
  {id: 'Q5', description: 'a truck change while running keeps both subtotals and breaks both',
    readings: [s(0), s(1), s(2, {truck: T2, odometerM: 50_000, fuelL: 300.00}), s(3, {truck: T2, odometerM: 50_020, fuelL: 299.99})],
    expected: {distanceM: 40, distance: 'partial', fuelUsedL: 0.02, fuel: 'partial', flags: ['distanceTruck', 'fuelTruck'], cut: false}},
  {id: 'Q6', description: 'a ferry crossing with an unchanged odometer adds nothing and keeps both complete',
    readings: [s(0), s(1), s(2, {odometerM: 1020, fuelL: 399.99, x: 90_000, minutes: 900}), s(3, {odometerM: 1040, fuelL: 399.98, x: 90_020, minutes: 900})],
    events: [{member: 'A', t: 1.5, type: 'player.use.ferry'}],
    expected: {distanceM: 40, distance: 'complete', fuelUsedL: 0.02, fuel: 'complete', flags: none, cut: false}},
  {id: 'Q6-odometer', description: 'a ferry crossing that moved the odometer breaks distance only',
    readings: [s(0), s(1), s(2, {odometerM: 1500, fuelL: 399.99, x: 90_000, minutes: 900}), s(3, {odometerM: 1520, fuelL: 399.98, x: 90_020, minutes: 900})],
    events: [{member: 'A', t: 1.5, type: 'player.use.ferry'}],
    expected: {distanceM: 40, distance: 'partial', fuelUsedL: 0.02, fuel: 'complete', flags: ['distanceTransfer'], cut: false}},
  // Fuel as in Q6 (k2 unchanged at 399.99, k3 399.98): the hand-written 0.02 L needs the teleported reading to keep its fuel.
  // A 40 ml drop during the crossing is beyond the 10 ml noise band: it is carried, not consumed.
  {id: 'Q6-fuel', description: 'a ferry crossing that changed the fuel by more than the noise band breaks fuel only',
    readings: [s(0), s(1), s(2, {odometerM: 1020, fuelL: 399.95, x: 90_000, minutes: 900}), s(3, {odometerM: 1040, fuelL: 399.94, x: 90_020, minutes: 900})],
    events: [{member: 'A', t: 1.5, type: 'player.use.ferry'}],
    expected: {distanceM: 40, distance: 'complete', fuelUsedL: 0.02, fuel: 'partial', flags: ['fuelTransfer'], cut: false}},
  {id: 'Q7', description: 'a road-service teleport with an unchanged odometer adds nothing',
    readings: [s(0), s(1), s(2, {odometerM: 1020, fuelL: 399.99, x: 5_020}), s(3, {odometerM: 1040, fuelL: 399.98, x: 5_040})],
    expected: {distanceM: 40, distance: 'complete', fuelUsedL: 0.02, fuel: 'complete', flags: none, cut: false}},
  {id: 'Q8', description: 'a save load back to 1060 m restores the retained run and the k4 fuel save point',
    readings: rollback({fuel: [399.9692, 399.9592, 399.9492]}),
    expected: {distanceM: 100, distance: 'complete', fuelUsedL: 0.051, fuel: 'complete', flags: ['distanceRestored'], cut: true}},
  {id: 'Q8-member', description: 'the same load as the first reading of the next member searches the whole trip',
    readings: rollback({member: 'B', fuel: [399.9692, 399.9592, 399.9492]}),
    expected: {distanceM: 100, distance: 'complete', fuelUsedL: 0.051, fuel: 'complete', flags: ['distanceRestored'], cut: true}},
  {id: 'Q8-fuel', description: 'a load whose tank is more than 10 L from every reading at its odometer keeps the newest retained fuel with the boundary bit',
    readings: rollback({fuel: [389.90, 389.89, 389.88]}),
    expected: {distanceM: 100, distance: 'complete', fuelUsedL: 0.051, fuel: 'partial', flags: ['distanceRestored', 'fuelBoundary'], cut: true}},
  // The load shows a tank 69 ml below k4: those count from k4's 0.031 L, then 0.02 L after the load.
  {id: 'Q8-tank', description: 'an earlier save whose tank is not a recorded level continues fuel by the tank difference',
    readings: rollback({fuel: [399.90, 399.89, 399.88]}),
    expected: {distanceM: 100, distance: 'complete', fuelUsedL: 0.12, fuel: 'complete', flags: ['distanceRestored'], cut: true}},
  // The load is between k2 (1040 m, 399.98 L) and k3: 10 m past k2, 4 m of position away, 5 ml below its tank and at a
  // later minute. Distance: 50 m to the load and 20 m after it. Fuel: k2's 0.02 L, 5 ml to the load and 10 ml after it.
  ...(['A', 'B'] as const).map((member): QuantityScenario => ({id: `Q8-between-${member}`, description: `an earlier save between two readings continues both quantities (member ${member})`,
    readings: [...base(5), s(5, {member, t: 5, odometerM: 1050, fuelL: 399.975, x: 44, minutes: 603, speedMps: 0, gameClock: CLOCK_B, linked: false}),
      s(6, {member, t: 6, odometerM: 1070, fuelL: 399.965, x: 64, minutes: 603, gameClock: CLOCK_B})],
    expected: {distanceM: 70, distance: 'complete', fuelUsedL: 0.035, fuel: 'complete', flags: ['distanceRestored'], cut: true}})),
  // Load fuel 399.96875 equals the older stop k3 (0.03125 L used) and is 7.8 ml from k4: the closer, older k3 is kept.
  {id: 'Q8-closest', description: 'a load matching two stopped save points keeps the closer fuel even when it is the older point',
    readings: rollback({stops: EXACT_STOPS, fuel: [399.96875, 399.95875, 399.94875]}),
    expected: {distanceM: 100, distance: 'complete', fuelUsedL: 0.05125, fuel: 'complete', flags: ['distanceRestored'], cut: true}},
  // Load fuel 399.96484375 is exactly 3.90625 ml from both stops: the newer k4 (0.0390625 L used) is kept.
  {id: 'Q8-tie', description: 'a load equally close to two stopped save points keeps the newer one',
    readings: rollback({stops: EXACT_STOPS, fuel: [399.96484375, 399.95484375, 399.94484375]}),
    expected: {distanceM: 100, distance: 'complete', fuelUsedL: 0.0590625, fuel: 'complete', flags: ['distanceRestored'], cut: true}},
  // Q8 after the Q2-unlinked hole: k0-k2 to 1040 m, the hole to k10 at 1200 m, k11 and k12 stopped at 1220 m, driven to
  // 1260 m, a load back to k12 (0.2 ml from its fuel) and driven to 1260 m again. The ledger keeps 40 + 20 + 40 = 100 m
  // with the hole; the trip is the odometer difference 1260 - 1000 = 260 m, which includes the hole's 160 m and counts the
  // driving undone by the load once, not twice. Fuel: 0.02 L before the hole, 0.011 L to k12, then 0.02 L after the load.
  {id: 'Q8-hole', description: 'a save load after a reading hole restores the run after the hole; the trip is the odometer difference',
    readings: [...base(3), late(10, {fuelL: 399.90, linked: false}), late(11, {odometerM: 1220, fuelL: 399.89, x: 220, speedMps: 0}),
      late(12, {odometerM: 1220, fuelL: 399.889, x: 220, speedMps: 0}), late(13, {odometerM: 1240, fuelL: 399.879, x: 240}), late(14, {odometerM: 1260, fuelL: 399.869, x: 260}),
      late(15, {odometerM: 1220, fuelL: 399.8892, x: 220, speedMps: 0, gameClock: CLOCK_B, linked: false}), late(16, {odometerM: 1240, fuelL: 399.8792, x: 240, gameClock: CLOCK_B}),
      late(17, {odometerM: 1260, fuelL: 399.8692, x: 260, gameClock: CLOCK_B})],
    expected: {distanceM: 100, distance: 'partial', fuelUsedL: 0.051, fuel: 'partial', flags: ['distanceHole', 'distanceRestored', 'fuelHole'], cut: true, trip: {distanceM: 260, distance: 'complete'}}},
  // k4 drives back to k2's odometer, position and fuel on the same game clock; k2 is the moving save point (0.02 L).
  {id: 'Q8-running', description: 'an odometer regression inside a running step restores the run of its member like a load',
    readings: [...base(4), s(4, {odometerM: 1040, fuelL: 399.98, x: 40}), s(5, {odometerM: 1060, fuelL: 399.97, x: 60})],
    expected: {distanceM: 60, distance: 'complete', fuelUsedL: 0.03, fuel: 'complete', flags: ['distanceRestored'], cut: true}},
  {id: 'Q8-running-member', description: 'an odometer regression inside a running step searches only its own member',
    readings: [...forwardGap(), s(3, {member: 'B', odometerM: 1040, fuelL: 399.98, x: 40})],
    expected: {distanceM: null, distance: 'unavailable', fuelUsedL: null, fuel: 'unavailable', flags: ['distanceGap', 'fuelBoundary', 'distanceUnproven', 'fuelUnproven'], cut: false}},
  {id: 'Q9', description: 'a load before the first retained run makes both unavailable for the rest of the trip',
    readings: [...base(4), s(4, {odometerM: 950, fuelL: 399.5, x: -50, gameClock: CLOCK_B, linked: false}), s(5, {odometerM: 970, fuelL: 399.49, x: -30, gameClock: CLOCK_B})],
    expected: {distanceM: null, distance: 'unavailable', fuelUsedL: null, fuel: 'unavailable', flags: ['distanceUnproven', 'fuelUnproven'], cut: false}},
  // B's own fuel starts at 399.96 (any start: nothing is credited across the junction) and drops 0.01 L per reading.
  {id: 'Q10', description: 'a forward member gap keeps both subtotals and breaks both',
    readings: forwardGap(),
    expected: {distanceM: 100, distance: 'partial', fuelUsedL: 0.05, fuel: 'partial', flags: ['distanceGap', 'fuelBoundary'], cut: false, trip: {distanceM: 2140, distance: 'complete'}}},
  // A leaves the game 40 m after its last reading: the odometer and the tank measure the unread drive (10 ml).
  {id: 'Q10-unread', description: 'a save just after the last reading continues both quantities',
    readings: [...base(4), ...[0, 1, 2].map(k => s(k, {member: 'B', odometerM: 1100 + 20 * k, fuelL: 399.96 - 0.01 * k, x: 100 + 20 * k, linked: k > 0}))],
    expected: {distanceM: 140, distance: 'complete', fuelUsedL: 0.06, fuel: 'complete', flags: ['distanceBridged'], cut: false}},
  {id: 'Q11', description: 'a different truck at a later game minute is a member gap',
    readings: otherTruck(610),
    expected: {distanceM: 100, distance: 'partial', fuelUsedL: 0.05, fuel: 'partial', flags: ['distanceTruck', 'fuelTruck'], cut: false}},
  ...[600, 590].map(minutes => ({id: `Q11-${minutes}`, description: `a different truck at game minute ${minutes} has no known order`, readings: otherTruck(minutes),
    expected: {distanceM: null, distance: 'unavailable' as const, fuelUsedL: null, fuel: 'unavailable' as const, flags: ['distanceUnproven', 'fuelUnproven'] as QuantityFlagName[], cut: false}})),
  {id: 'Q12', description: 'readings without an odometer are holds',
    readings: [s(0), s(1, {odometerM: null}), s(2, {odometerM: null}), s(3)],
    expected: {distanceM: 60, distance: 'complete', fuelUsedL: 0.03, fuel: 'complete', flags: none, cut: false}},
  {id: 'Q13', description: 'an odometer step without movement is a jump',
    readings: [s(0), s(1, {x: 0}), s(2, {odometerM: 1040, x: 20})],
    expected: {distanceM: 20, distance: 'partial', fuelUsedL: 0.02, fuel: 'complete', flags: ['distanceJump'], cut: false}}
];

/** The ET-112 incident: each game process is a member; every reading is linked to the one before it in its process. */
export function incidentReadings(fuelShiftL = 0): QuantityReading[] {
  return INCIDENT_SEGMENTS.flatMap((segment, index) => segment.readings.map((reading, k) => ({member: segment.session, t: reading.atMs / 1000, odometerM: reading.odometerM,
    fuelL: reading.fuelL + (index === 2 ? fuelShiftL : 0), x: reading.x, minutes: reading.gameMinutes, speedMps: reading.speedMps, truck: T1, gameClock: `clock-${index}`, linked: k > 0})));
}
/** 40 m + 40 m + 100 m and 0.02 L + 0.02 L + 0.05 L; both junctions are the same save point (equal minute, 4.5 ml and 2 mm at the second). */
export const INCIDENT_QUANTITIES: QuantityExpectation = {distanceM: 180, distance: 'complete', fuelUsedL: 0.09, fuel: 'complete', flags: none, cut: false};
/** The last process starts 25 ml below the last reading at the same place: the tank difference is fuel used, distance is unchanged. */
export const INCIDENT_25ML_QUANTITIES: QuantityExpectation = {distanceM: 180, distance: 'complete', fuelUsedL: 0.115, fuel: 'complete', flags: [], cut: false};
export const INCIDENT_25ML_SHIFT_L = -0.0205;
