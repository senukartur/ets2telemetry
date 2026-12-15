// Versioned distance and fuel engine for logical trips (ET-112c, engine 1). Pure: one step between the last complete
// ledger anchor and the next stored sample, plus the retained run path for a save rollback. Storage records the result
// in logical_progress (schema 10: logical_trips.accounting_engine, logical_progress.quantity_flags); reconstruction folds
// stored samples through the same function with memoryPath(). A break never zeroes a quantity: the subtotal carries and
// a flag bit makes it partial. Only an unproven rollback or truck order makes a quantity unavailable. The rules
// are stated in this file; the owner decisions E1-E7 they cite are in DECISION-LOG.md (ET-112), and docs/storage.md,
// Schema version 10, describes the stored columns.
import {FUEL_NOISE_LITERS} from '../derived';
import {READING_HOLE_SECONDS} from './accounting';
import {ADJACENT_READING_SECONDS, gameDistanceStep} from './game-distance';
import {continuesReading, EARLIER_SAVE_ROLLBACK_METERS, matchesSavedEndpoint, UNREAD_DRIVE_METERS} from './saved-endpoint';

export const QUANTITY_ENGINE_VERSION = 1;
/** The most run ends a rollback searches, as the engine-0 accounting path walk. */
export const QUANTITY_RUN_LIMIT = 256;
/** The most points of one run a rollback compares for its fuel save point. */
export const QUANTITY_POINT_LIMIT = 65;

/** Frozen for engine 1: bits 0-13 are cumulative along the ledger; bits 14 and 15 describe one row. */
export const QUANTITY_FLAGS = Object.freeze({
  distanceTruck: 1 << 0, distanceJump: 1 << 1, distanceTransfer: 1 << 2, distanceHole: 1 << 3, distanceGap: 1 << 4, distanceUnproven: 1 << 5,
  /** Quality, not a break: distance continued across a reading hole inside one connection or to a save just after the last reading. */
  distanceBridged: 1 << 6,
  /** Quality, not a break: distance was restored to a retained run after a rollback. */
  distanceRestored: 1 << 7,
  fuelTruck: 1 << 8, fuelHole: 1 << 9, fuelTransfer: 1 << 10, fuelBoundary: 1 << 11, fuelUnproven: 1 << 12,
  /** Quality, not a break: a refuel was left out of fuel used. */
  fuelRefuelExcluded: 1 << 13,
  /** Row fact: the first point of a ledger or of a spliced member. */
  base: 1 << 14,
  /** Row input: the recorder linked this sample to the previous ledger anchor. */
  linked: 1 << 15
});
const F = QUANTITY_FLAGS;
export const DISTANCE_BREAK_FLAGS = 0x003f, FUEL_BREAK_FLAGS = 0x1f00;
const DISTANCE_FLAGS = 0x00ff, FUEL_FLAGS = 0x3f00, CUMULATIVE_FLAGS = 0x3fff, UNPROVEN_FLAGS = F.distanceUnproven | F.fuelUnproven;

/** One stored sample as the engine reads it. Game minutes are a decimal string; `truck` is the recorder's identity key. */
export interface QuantityAnchor {
  pluginSessionId: string; sourceClockId: string; monotonicNs: string; gameClockId: string | null; gameMinutes: string | null;
  truck: string | null; odometerM: number | null; fuelL: number | null; speedMps: number | null; position: {x: number; y: number; z: number} | null;
}
/** Cumulative quantities at an anchor; null is unavailable (unproven). */
export interface QuantityPoint {anchor: QuantityAnchor; distanceM: number | null; fuelUsedL: number | null; flags: number}
/**
 * How the caller reached this anchor from the previous complete one: another raw member of the trip, a source, capture or
 * game clock change or a non-positive time inside one member, or running time. `seconds` excludes paused time, `transfer`
 * is a ferry or train event in the step, and `linked` is the recorder's link to the previous anchor.
 */
export type QuantityStep = {kind: 'member'} | {kind: 'boundary'} | {kind: 'running'; seconds: number; transfer: boolean; linked: boolean};
/** A retained run: continuous distance on one truck from `startOdometerM` to its end point. */
export interface QuantityRun {startOdometerM: number | null; end: QuantityPoint}
export interface QuantityPath<R extends QuantityRun = QuantityRun> {
  /** Retained run ends, newest first, the current run included, at most QUANTITY_RUN_LIMIT; 'member' stops at another member. */
  runs(scope: 'member' | 'trip'): readonly R[];
  /** At most QUANTITY_POINT_LIMIT self-anchored points of `run` with odometer at most `odometerM`, by odometer, then recency, descending. */
  points(run: R, odometerM: number): readonly QuantityPoint[];
}
export interface QuantityAdvance<R extends QuantityRun = QuantityRun> {
  /** The new point; the previous one unchanged for a hold; null while no complete anchor was seen. */
  point: QuantityPoint | null;
  run: 'continue' | 'new';
  /** A rollback restored to `run` at `odometerM`; the caller records the cut. */
  cut: {run: R; odometerM: number} | null;
  /** This step made a quantity unavailable (a different truck at earlier minutes, or a rollback without a retained run). */
  unproven: boolean;
  /**
   * At a junction or rollback: whether the anchor continues the recorded path, from a save at most
   * EARLIER_SAVE_ROLLBACK_METERS before the last reading or UNREAD_DRIVE_METERS after it; null otherwise.
   */
  savePoint: boolean | null;
  /** Break bits this step newly set. */
  added: number;
}

const MINUTES = /^(0|[1-9][0-9]{0,19})$/;
const finite = (value: number | null): value is number => value !== null && Number.isFinite(value);
/** The hold rule's input: a complete anchor has a truck, odometer, fuel, speed, game minutes and position. */
export function completeAnchor(anchor: QuantityAnchor): boolean {
  const p = anchor.position;
  return !!anchor.truck && finite(anchor.odometerM) && anchor.odometerM >= 0 && finite(anchor.fuelL) && anchor.fuelL >= 0 && finite(anchor.speedMps)
    && anchor.gameMinutes !== null && MINUTES.test(anchor.gameMinutes) && p !== null && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
}

/** One engine-1 step. Rules apply in order: hold, start, junction or boundary, truck, transfer, hole, ordinary step. */
export function advanceQuantities<R extends QuantityRun>(previous: QuantityPoint | null, anchor: QuantityAnchor, step: QuantityStep, path: QuantityPath<R>): QuantityAdvance<R> {
  if (!completeAnchor(anchor)) return {point: previous, run: 'continue', cut: null, unproven: false, savePoint: null, added: 0};
  if (!previous) return {point: {anchor, distanceM: 0, fuelUsedL: 0, flags: F.base}, run: 'new', cut: null, unproven: false, savePoint: null, added: 0};
  const e = previous.anchor, x = anchor.odometerM!, fuelDelta = anchor.fuelL! - e.fuelL!;
  let distance = previous.distanceM, fuel = previous.fuelUsedL, flags = previous.flags & CUMULATIVE_FLAGS;
  let run: 'continue' | 'new' = 'continue', cut: QuantityAdvance<R>['cut'] = null, unproven = false, savePoint: boolean | null = null;
  const credit = (meters: number) => { if (distance !== null) distance += meters; };
  const consume = () => { if (fuel !== null) fuel -= fuelDelta; };
  /** Fuel used at the loaded anchor: what was used at `point` and what the tank lost from there. A fuller tank adds nothing, as a refuel does. */
  const fuelFrom = (point: QuantityPoint) => point.fuelUsedL === null ? null : point.fuelUsedL + Math.max(0, point.anchor.fuelL! - anchor.fuelL!);
  /** Continues from the last reading, which the load does not undo. */
  const resume = () => { savePoint = true; fuel = fuel === null ? null : fuelFrom(previous); };
  /** Continues from the retained run that holds the loaded odometer; with `sameStop` only when a reading there matches. */
  const restore = (scope: 'member' | 'trip', sameStop = false) => {
    const retained = path.runs(scope).slice(0, QUANTITY_RUN_LIMIT).find(r => r.end.anchor.truck === anchor.truck && r.startOdometerM !== null
      && r.startOdometerM <= x && x <= r.end.anchor.odometerM! && r.end.distanceM !== null);
    const points = retained ? path.points(retained, x).slice(0, QUANTITY_POINT_LIMIT) : [];
    /** The accepted point with the closest tank, the newest of equal ones: a refuel leaves several levels at one odometer. */
    const closest = (accepts: (point: QuantityAnchor) => boolean) => points.filter(point => accepts(point.anchor)).reduce<QuantityPoint | undefined>((best, point) =>
      best && Math.abs(best.anchor.fuelL! - anchor.fuelL!) <= Math.abs(point.anchor.fuelL! - anchor.fuelL!) ? best : point, undefined);
    const same = closest(point => point.odometerM === x && matchesSavedEndpoint(point, anchor, true, anchor.gameMinutes!));
    const match = same ?? closest(point => point.odometerM === points[0].anchor.odometerM && continuesReading(point, anchor));
    if (sameStop && !match) return;
    if (sameStop && match!.anchor.sourceClockId === e.sourceClockId && match!.anchor.monotonicNs === e.monotonicNs) { resume(); return; }
    run = 'new'; savePoint = false;
    // ET-112 E7: no retained run holds the loaded point, so neither quantity can be supported for the rest of the trip.
    if (!retained) { distance = null; fuel = null; flags |= UNPROVEN_FLAGS; unproven = true; return; }
    cut = {run: retained, odometerM: x};
    const kept = match ?? points[0];
    let fuelFlags = kept ? kept.flags & FUEL_FLAGS : F.fuelUnproven;
    if (!match && kept) fuelFlags |= F.fuelBoundary;
    if (!kept) unproven = true;
    savePoint = !!match && e.odometerM! - x <= EARLIER_SAVE_ROLLBACK_METERS;
    distance = previous.distanceM === null ? null : retained.end.distanceM! - (retained.end.anchor.odometerM! - x);
    fuel = previous.fuelUsedL === null || !kept ? null : match && match !== same ? fuelFrom(match) : kept.fuelUsedL;
    flags = (retained.end.flags & DISTANCE_FLAGS) | F.distanceRestored | (previous.flags & UNPROVEN_FLAGS) | fuelFlags;
  };
  if (step.kind !== 'running') {
    if (anchor.truck !== e.truck) {
      // ET-112 E3: a different truck is a member gap only when the game clock moved on; otherwise the order is unknown.
      run = 'new'; savePoint = false;
      if (BigInt(anchor.gameMinutes!) > BigInt(e.gameMinutes!)) flags |= F.distanceTruck | F.fuelTruck;
      else { distance = null; fuel = null; flags |= UNPROVEN_FLAGS; unproven = true; }
    } else if (x === e.odometerM) {
      // At the same save point no credit is given across the comparison. A later game minute undoes nothing; an earlier
      // one can be a save from before a refuel or a wait at this stop.
      savePoint = matchesSavedEndpoint(e, anchor, true, anchor.gameMinutes!);
      if (!savePoint) {
        if (BigInt(anchor.gameMinutes!) <= BigInt(e.gameMinutes!) + 1n) restore('trip', true);
        else if (continuesReading(e, anchor)) resume();
      }
      if (!savePoint) flags |= F.fuelBoundary;
    } else if (x < e.odometerM!) restore('trip');
    else if (x - e.odometerM! <= UNREAD_DRIVE_METERS && continuesReading(e, anchor)) { credit(x - e.odometerM!); resume(); flags |= F.distanceBridged; }
    else { run = 'new'; savePoint = false; flags |= F.distanceGap | F.fuelBoundary; }
  } else if (anchor.truck !== e.truck) { run = 'new'; flags |= F.distanceTruck | F.fuelTruck; }
  else if (step.transfer) {
    if (x !== e.odometerM) { run = 'new'; flags |= F.distanceTransfer; }
    if (Math.abs(fuelDelta) <= FUEL_NOISE_LITERS) consume(); else flags |= F.fuelTransfer;
  } else if (step.seconds >= READING_HOLE_SECONDS) {
    // ET-112 E4 and REG-008: distance bridges a hole only inside one recorder connection. A step across the hole that is
    // not continuous movement is also a jump, so the trip's odometer difference never covers it.
    const moved = gameDistanceStep(e, anchor, step.seconds, step.linked ? 0 : step.seconds);
    if (step.linked && moved.kind === 'continuous') { credit(moved.meters); flags |= F.distanceBridged; }
    else { run = 'new'; flags |= F.distanceHole | (moved.kind === 'continuous' ? 0 : F.distanceJump); }
    flags |= F.fuelHole;
  } else {
    const moved = gameDistanceStep(e, anchor, step.seconds, step.linked ? 0 : step.seconds);
    if (moved.kind === 'continuous') credit(moved.meters);
    else if (moved.kind === 'discontinuity' && moved.cause === 'odometer-regressed') restore('member');
    else { run = 'new'; flags |= F.distanceJump; }
    // A decrease adds, an increase within the noise band is subtracted, and a refuel adds nothing. A refuel between
    // readings that are not adjacent hides the consumption before it, so it breaks fuel as a hole does.
    if (!cut && !unproven) {
      if (fuelDelta <= FUEL_NOISE_LITERS) consume();
      else flags |= F.fuelRefuelExcluded | (step.seconds >= ADJACENT_READING_SECONDS ? F.fuelHole : 0);
    }
  }
  if (step.kind === 'running' && step.linked) flags |= F.linked;
  return {point: {anchor, distanceM: distance, fuelUsedL: fuel, flags}, run, cut, unproven, savePoint,
    added: flags & ~previous.flags & (DISTANCE_BREAK_FLAGS | FUEL_BREAK_FLAGS)};
}

/** A member-local point (counted from the member's own base) placed after `base`, the member's junction point in the trip. */
export function composeOffset(base: QuantityPoint, local: QuantityPoint): QuantityPoint {
  return {anchor: local.anchor, distanceM: base.distanceM === null || local.distanceM === null ? null : base.distanceM + local.distanceM,
    fuelUsedL: base.fuelUsedL === null || local.fuelUsedL === null ? null : base.fuelUsedL + local.fuelUsedL,
    flags: (base.flags & CUMULATIVE_FLAGS) | (local.flags & (CUMULATIVE_FLAGS | F.linked))};
}

export type QuantityStatus = 'complete' | 'partial' | 'unavailable';
/** From the value and the flags only: null is unavailable, a break bit is partial, and quality bits never make a quantity partial. */
export function quantityStatus(value: number | null, flags: number, quantity: 'distance' | 'fuel'): QuantityStatus {
  if (value === null) return 'unavailable';
  return flags & (quantity === 'distance' ? DISTANCE_BREAK_FLAGS : FUEL_BREAK_FLAGS) ? 'partial' : 'complete';
}

/** A run of the in-memory path; `member` is any stable key of the raw member whose sample ended the run. */
export interface MemoryRun extends QuantityRun {readonly member: string}
export interface MemoryPath extends QuantityPath<MemoryRun> {
  /** The latest recorded point: the `previous` of the next advance. */
  readonly head: QuantityPoint | null;
  /** Records one advance of `anchor` by a sample of `member`, as storage records its ledger row. */
  record(member: string, anchor: QuantityAnchor, advance: QuantityAdvance<MemoryRun>): void;
}
interface Run extends MemoryRun {member: string; end: QuantityPoint; points: QuantityPoint[]; prefix: Run | null}
/** The ledger of one logical trip in memory, for reconstruction and tests. Holds add no point. */
export function memoryPath(): MemoryPath {
  let current: Run | null = null, head: QuantityPoint | null = null;
  return {
    get head() { return head; },
    runs(scope) {
      const runs: Run[] = [];
      for (let run = current; run && runs.length < QUANTITY_RUN_LIMIT; run = run.prefix) {
        if (scope === 'member' && run.member !== current!.member) break;
        runs.push(run);
      }
      return runs;
    },
    points(run, odometerM) {
      return (run as Run).points.map((point, index) => ({point, index})).filter(({point}) => point.anchor.odometerM! <= odometerM)
        .sort((a, b) => b.point.anchor.odometerM! - a.point.anchor.odometerM! || b.index - a.index).slice(0, QUANTITY_POINT_LIMIT).map(({point}) => point);
    },
    record(member, anchor, advance) {
      const point = advance.point;
      if (!point || point.anchor !== anchor) return;
      head = point;
      if (advance.cut) {
        // The retained part of the restored run ends at the cut, and the abandoned newer runs leave the path.
        const restored = advance.cut.run as Run;
        const kept: Run = {member: restored.member, startOdometerM: restored.startOdometerM, end: point, points: restored.points, prefix: restored.prefix};
        current = {member, startOdometerM: anchor.odometerM, end: point, points: [point], prefix: kept};
      } else if (advance.run === 'new' || !current) current = {member, startOdometerM: anchor.odometerM, end: point, points: [point], prefix: current};
      else { current.end = point; current.points.push(point); current.member = member; }
    }
  };
}
