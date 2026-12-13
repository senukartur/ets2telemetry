import type {JobConfiguration} from '../../../contracts/src/protocol-v1';
// The pure trip lifecycle and completeness reducer (ET-014 PR-1). It turns committed protocol v1 events and gaps,
// session changes and checkpoint hydration into storage TripEffect lists. It is deterministic and never mutates its
// inputs; the caller adopts the returned state only after storage reports the commit (T3). Rules, evidence and the
// caller contract are in docs/trips.md; readings accounting (T16, T17, PR-2) builds on accounting.ts.
import type {Available, EventRecord, Money, Uint64} from '../../../contracts/src/protocol-v1';
import type {CompletenessInterval} from '../../../storage/src/api';
import type {StepSample} from '../derived';
import {liveTruckPowertrain} from '../truck-powertrain';
import {
  accumulate, advanceGameTime, classifyStep, accountingUpdate, isFastAdvance, isLongRun, isReadingHole, jumpLabel, newAccounting, odometerDeltaM, readingPoint, REFUEL_READING_LIMIT,
  roadsideRelocation, runningNsAt, startRunClock, switchRunClock,
  type GameTimeJump, type ReadingPoint, type ReadingStep
} from './accounting';
import {attachTripUuidFor, canonicalJson, jobKey, tripUuidFor} from './identity';
import {
  MAX_ANNOTATIONS_PER_COMMIT, MAX_EFFECTS, type AttachRequest, type ClosedTrip, type ContinuationCandidate, type EventMessage, type GameModeEvidence, type GameSlot, type GapMessage,
  type ConnectionLoss, type MoneyTotals, type OpenTrip, type PendingReconnect, type ReconnectRefusal, type RecordingCompleteness, type SessionState, type TripEffect, type TripGame, type TripInput, type TripSeed, type TripState,
  type TripStepResult, type WelcomeMessage, type CheckpointMessage
} from './types';

const TRAILER_SLOTS = 10;
const emptySlot = (): GameSlot => ({sessionId: null, trip: null, lastClosed: null, continuation: null, pending: [], pendingAnnotations: []});
const emptyMoney = (): MoneyTotals => ({byCurrency: [], unavailable: 0});

/** The state before any input: no connection, no session and every game idle. */
export function initialTripState(): TripState {
  return {version: 1, connection: null, sessions: {}, games: {ets2: emptySlot(), ats: emptySlot()}};
}

/**
 * Applies one input. Effects are non-empty only for `event` and `gap` inputs that carry new coverage, which belong in
 * that message's storage commit, and for an `attach` input, whose effects belong in the storage command
 * openAttachedTrip (J9). Other inputs only change state, and any effects they decide (a restart close, a not-connected
 * interval) wait in the game's queue for its next commit carrier. A duplicate item (eventSeq at or below the processed
 * point) returns the same state object and no effects.
 */
export function stepTrip(state: TripState, input: TripInput): TripStepResult {
  const result = stepInput(state, input);
  if (!result.ok) return result;
  for (const session of Object.values(result.state.sessions)) {
    if (session.reconnectRefused === undefined) continue;
    // Only this step's own draft can carry the mark, so removing it never changes the caller's state.
    const reconnectRefused = session.reconnectRefused;
    delete session.reconnectRefused;
    return {...result, reconnectRefused};
  }
  return result;
}
function stepInput(state: TripState, input: TripInput): TripStepResult {
  switch (input.kind) {
    case 'session': return stepSession(state, input.welcome, input.coveredThrough, input.openTrips);
    case 'checkpoint': return stepCheckpoint(state, input.message, input.receivedUtcMs, input.staleJob);
    case 'attach': return stepAttach(state, input.receivedUtcMs);
    case 'event': return stepEvent(state, input.message, input.coveredThrough, input.receivedUtcMs);
    case 'gap': return stepGap(state, input.message, input.coveredThrough, input.receivedUtcMs);
    case 'reading': return stepReading(state, input.sample, input.currentJob,input.profileScope);
    case 'disconnected': return stepDisconnected(state);
  }
}

const has = (sessions: TripState['sessions'], id: string) => Object.hasOwn(sessions, id);
const modeOf = (mode: GameModeEvidence): GameModeEvidence => ({mode: mode.mode, method: mode.method, confidence: mode.confidence});
const sameMode = (a: GameModeEvidence, b: GameModeEvidence) => a.mode === b.mode && a.method === b.method && a.confidence === b.confidence;
const plain = <T>(input: Available<T> & {unit?: string}): Available<T> => input.available ? {available: true, value: input.value} : {available: false, reason: input.reason};
/** A UTC label in safe-integer milliseconds, or null when the wire value is unavailable or too large for a label. */
function utcOf(input: Available<Uint64>): number | null {
  if (!input.available) return null;
  const n = Number(input.value);
  return Number.isSafeInteger(n) ? n : null;
}
/** The value key of a truck or trailer configuration record: equal keys are an identical re-send. */
const valueKey = (record: Extract<EventRecord, {type: 'truck.configured' | 'trailer.configured'}>) => canonicalJson(record);
/** A shallow copy without the given keys. */
function omit<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Omit<T, K> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !(keys as readonly PropertyKey[]).includes(key))) as Omit<T, K>;
}

function freshSession(welcome: WelcomeMessage, coveredThrough: Uint64): SessionState {
  return {
    pluginSessionId: welcome.source.pluginSessionId, game: welcome.source.game, processedThrough: coveredThrough,
    // A session first seen at coverage 0 starts with the load burst of O1; joining later, the load state is unknown.
    prestartBlocked: coveredThrough !== '0',
    load: coveredThrough === '0' ? 'loading' : 'unknown', gameMode: modeOf(welcome.data.gameMode), clockId: welcome.capture.clockId,
    lastUtcMs: null, lastMonotonicNs: null, truck: null, trailers: new Array<null>(TRAILER_SLOTS).fill(null), untrackedJob: null, pendingAttach: null, attachedFromEventSeq: null, disconnected: null,
    lastReading: null, connectionSinceNs: null, lastTransfer: null, runClock: null, gameTimeWindow: null, jumpEpisode: null, bridge: null, reconnect: null, simulation: 'unavailable'
  };
}
function seedTrip(seed: TripSeed): OpenTrip {
  return {
    ...(seed.profileScope?{profileScope:seed.profileScope}:{}),tripUuid: seed.tripUuid, pluginSessionId: seed.pluginSessionId, jobKey: seed.jobKey, jobEventSeq: null, phase: seed.awaitingOutcome === true ? 'awaiting-outcome' : 'active', reloadEventSeq: null, loadCheck: null, loadCoverage: null,
    completeness: seed.recordingCompleteness, gameMode: {mode: 'unknown', method: 'none', confidence: 'none'}, gameModeAmbiguous: false,
    startedUtcMs: seed.startedUtcMs, startedMonotonicNs: null, clockId: null, market: null, cargoLoaded: null, truckKey: null,
    trailerKeys: new Array<null>(TRAILER_SLOTS).fill(null), plannedDistance: null, expectedIncome: null,
    fines: emptyMoney(), finesBeforeLoaded: emptyMoney(), tolls: emptyMoney(), transfers: emptyMoney(), accounting: newAccounting(seed.observedDistanceM ?? null, seed.fuelUsedL ?? null)
  };
}
function closedFrom(trip: OpenTrip, close: Pick<ClosedTrip, 'outcome' | 'closeReason' | 'endedUtcMs' | 'endedMonotonicNs' | 'completeness'>,
  extra: Partial<Pick<ClosedTrip, 'revenue' | 'penalty' | 'deliveredDistance'>> = {}): ClosedTrip {
  const rest = omit(trip, ['phase', 'reloadEventSeq', 'loadCheck']);
  return {...rest, ...close, revenue: extra.revenue ?? null, penalty: extra.penalty ?? null, deliveredDistance: extra.deliveredDistance ?? null};
}
/** An annotation (T13): recorded as a discontinuity interval that never downgrades completeness. */
function annotation(tripUuid: string, detail: Record<string, unknown>): TripEffect {
  return {kind: 'completeness.add', interval: {tripUuid, kind: 'discontinuity', detail: {annotation: true, ...detail}}};
}
/**
 * Queues annotations; consecutive ones of the same trip, cause and label merge into one with a count (T18). The first
 * keeps its values; the merged one adds the last position (`lastAtEventSeq`, or `lastAtMonotonicNs` for a reading).
 * Reconnections, refuels, game-time jumps and roadside relocations keep their own amount or range. Refuels and jumps may still grow
 * in place, so merging would lend one episode's growth to another. This only lengthens the waiting queue; the
 * per-carrier cap of MAX_ANNOTATIONS_PER_COMMIT still holds, and episodes are bounded by real refuels and jumps.
 */
function queueAnnotations(slot: GameSlot, annotations: TripEffect[]) {
  for (const effect of annotations) {
    const last = slot.pendingAnnotations.at(-1);
    if (last?.kind === 'completeness.add' && effect.kind === 'completeness.add' && last.interval.tripUuid === effect.interval.tripUuid &&
      last.interval.detail?.cause === effect.interval.detail?.cause && last.interval.detail?.label === effect.interval.detail?.label &&
      effect.interval.detail?.cause !== 'refuel' && effect.interval.detail?.cause !== 'game-time-jump' &&
      effect.interval.detail?.cause !== 'short-reconnect' && effect.interval.detail?.cause !== 'possible-roadside-assistance') {
      const detail = last.interval.detail!, next = effect.interval.detail!;
      last.interval.detail = {...detail, count: (typeof detail.count === 'number' ? detail.count : 1) + 1,
        ...(next.atMonotonicNs !== undefined ? {lastAtMonotonicNs: next.atMonotonicNs} : {lastAtEventSeq: next.atEventSeq})};
    } else slot.pendingAnnotations.push(effect);
  }
}
/**
 * The effects of one commit carrier (T18): queued lifecycle effects first, then the carrier's own effects, then at most
 * eight annotations, never more than MAX_EFFECTS in total. The carrier's own effects always fit (at most six by
 * construction: one update of observed distance and fuel used and a close, then an open with three cause intervals)
 * because they may reference `this-event`; queued effects never do, so they can wait.
 */
function assemble(slot: GameSlot, own: TripEffect[], annotations: TripEffect[]): TripEffect[] {
  if (own.length > MAX_EFFECTS) throw new Error('Trip reducer invariant: too many effects for one event');
  const lifecycle = slot.pending.splice(0, MAX_EFFECTS - own.length);
  queueAnnotations(slot, annotations);
  const notes = slot.pendingAnnotations.splice(0, Math.min(MAX_ANNOTATIONS_PER_COMMIT, MAX_EFFECTS - own.length - lifecycle.length));
  return [...lifecycle, ...own, ...notes];
}

interface Carrier {
  prestartAcceptance?: boolean;
  provenFirstStart?: boolean;
  state: TripState; session: SessionState; slot: GameSlot; game: TripGame;
  own: TripEffect[]; annotations: TripEffect[];
  /** UTC label (T15): occurred.utcUnixMs, else the session's last label, else the receipt time. */
  label: number; monotonicNs: Uint64 | null; eventSeq: Uint64 | null; simulation: 'running' | 'paused' | 'unavailable' | null;
  gameTime: {minutes: string; clockId: string} | null;
}

/** Closes the open trip of the carrier's game. A non-outcome close is always partial; an outcome close is complete only after a clean window (T13). */
function closeTrip(c: Carrier, outcome: ClosedTrip['outcome'], closeReason: ClosedTrip['closeReason'], extra: Partial<Pick<ClosedTrip, 'revenue' | 'penalty' | 'deliveredDistance'>> = {}) {
  const trip = c.slot.trip!, lost = c.session.reconnect;
  // A retained event closes the trip during a connection loss, which then ends here for this trip.
  if (lost !== null && lost.tripUuid === trip.tripUuid && c.monotonicNs !== null) { decideReconnect(c.session, c.slot, lost, c.monotonicNs, null); lost.tripUuid = null; }
  // The observed distance and fuel used are persisted before every close (T16, J8).
  const totals = accountingUpdate(trip.tripUuid, trip.accounting);
  if (totals !== null) c.own.push(totals);
  let ended = c.label;
  // UTC is a label and can be set back; the schema requires ended >= started, so clamp and annotate (T15).
  if (ended < trip.startedUtcMs) {
    c.annotations.push(annotation(trip.tripUuid, {cause: 'utc-label-jump', labelUtcMs: ended, clampedToUtcMs: trip.startedUtcMs, atEventSeq: c.eventSeq}));
    ended = trip.startedUtcMs;
  }
  const completeness: RecordingCompleteness = outcome !== 'none' && trip.completeness === 'unknown' ? 'complete' : 'partial';
  c.own.push({kind: 'trip.close', tripUuid: trip.tripUuid, outcome, closeReason, ...(outcome !== 'none' ? {outcomeEvent: 'this-event' as const} : {}),
    recordingCompleteness: completeness, endedUtcMs: ended});
  const endedMonotonicNs = trip.clockId !== null && trip.clockId === c.session.clockId ? c.monotonicNs ?? c.session.lastMonotonicNs : null;
  c.slot.lastClosed = closedFrom(trip, {outcome, closeReason, endedUtcMs: ended, endedMonotonicNs, completeness}, extra);
  c.slot.continuation = outcome === 'none' ? {tripUuid: trip.tripUuid, jobKey: trip.jobKey, cause: closeReason} : null;
  c.slot.trip = null;
}

interface OpenOptions {
  /** The job configuration event of the trip; `this-event` unless a reload check opens from its re-send (T8). */
  jobEventSeq: Uint64; jobRef: 'this-event' | {eventSeq: Uint64}; key: string;
  job: Pick<OpenTrip, 'market' | 'cargoLoaded' | 'plannedDistance' | 'expectedIncome'>;
  /** A reload-check continuation replaces the load, late-attach and continuation causes (T8). */
  reloadOf?: string; loadCheck: OpenTrip['loadCheck'];
}
/** An event replayed from the producer's retention: it happened before the current connection's checkpoint. */
const replayed = (c: Carrier) => c.eventSeq !== null && c.session.attachedFromEventSeq !== null && BigInt(c.eventSeq) < BigInt(c.session.attachedFromEventSeq);
/** The untracked job that applies to the carrier's event. A checkpoint job describes the checkpoint, so it applies only from it on. */
function untrackedFor(c: Carrier): SessionState['untrackedJob'] {
  const job = c.session.untrackedJob;
  return job !== null && job.source === 'checkpoint' && replayed(c) ? null : job;
}
/** Ends the untracked job at a clear, an outcome or a new trip, unless the event is replayed from before its checkpoint. */
function endUntracked(c: Carrier) { if (untrackedFor(c) !== null) c.session.untrackedJob = null; }
/** Opens a trip at the carrier event with its cause intervals (T9, T11, T12, T8). */
function openTrip(c: Carrier, o: OpenOptions) {
  const s = c.session, uuid = tripUuidFor(s.pluginSessionId, o.jobEventSeq);
  // Decide at the actual open, after closing any previous job. A timer belongs to exactly one start.
  const proof = s.firstReplay;
  if (proof && replayed(c)) {
    s.reconnect = c.provenFirstStart && c.monotonicNs !== null && s.clockId !== null
      ? {utcMs: c.label, monotonicNs: c.monotonicNs, clockId: s.clockId, tripUuid: null,
        openedEventSeq: null, reading: null, active: false, undecided: false, endNs: proof.endNs,
        through: proof.through, read: proof.read,
        runClock: {clockId: s.clockId, running: c.simulation === 'running', markNs: c.monotonicNs, runningNs: '0'}}
      : null;
  }
  const menuAcceptance = c.prestartAcceptance === true && o.reloadOf === undefined;
  const causes: CompletenessInterval[] = [];
  const continuation: ContinuationCandidate | null = c.slot.continuation;
  c.slot.continuation = null;
  if (o.reloadOf !== undefined) causes.push({kind: 'discontinuity', detail: {cause: 'reload', continuationOf: o.reloadOf, decision: 'not-merged'}});
  else {
    if (s.load === 'loading' && !menuAcceptance) causes.push({kind: 'discontinuity', detail: {cause: 'opened-at-load', annotation: true}});
    if (menuAcceptance) causes.push({kind: 'discontinuity', detail: {cause: 'menu-job-acceptance', version: 1, annotation: true}});
    // A configuration replayed from before the checkpoint is a real start, but the consumer was not attached then and has
    // no readings for that time; after a connection loss, the loss is decided first. A checkpoint job without its
    // configuration event is a late attach (T9).
    const untracked = untrackedFor(c);
    if (replayed(c)) { if (s.reconnect === null) causes.push({kind: 'not-connected', detail: {cause: 'opened-before-attach'}}); }
    else if (untracked?.source === 'checkpoint' && untracked.key === o.key) causes.push({kind: 'not-connected', detail: {cause: 'late-attach'}});
    if (continuation !== null && continuation.jobKey !== null && continuation.jobKey === o.key) {
      causes.push({kind: 'discontinuity', detail: {cause: continuation.cause, continuationOf: continuation.tripUuid, decision: 'not-merged'}});
    }
  }
  // The untracked job is now tracked; a replayed different job leaves the later checkpoint job in place.
  if (s.untrackedJob?.key === o.key) s.untrackedJob = null; else endUntracked(c);
  const completeness: RecordingCompleteness = causes.some(cause => cause.detail?.annotation !== true) ? 'partial' : 'unknown';
  // Proven losses retain their original cause records; a load is pending evidence only in an otherwise clean window.
  if (completeness === 'partial') for (const cause of causes) if (cause.detail?.cause === 'opened-at-load') delete cause.detail.annotation;
  const trailers = s.trailers.flatMap(t => t === null ? [] : [{eventSeq: t.eventSeq}]);
  c.own.push({kind: 'trip.open', tripUuid: uuid, game: c.game, gameMode: modeOf(s.gameMode), jobConfiguration: o.jobRef,
    ...(s.truck !== null ? {truckConfiguration: {eventSeq: s.truck.eventSeq}} : {}), ...(trailers.length ? {trailerConfigurations: trailers} : {}),
    recordingCompleteness: completeness, startedUtcMs: c.label});
  for (const interval of causes) c.own.push({kind: 'completeness.add', interval: {tripUuid: uuid, ...interval, detail: {...interval.detail, atEventSeq: c.eventSeq}}});
  c.slot.trip = {
    ...(s.profileScope?{profileScope:s.profileScope}:{}),tripUuid: uuid, pluginSessionId: s.pluginSessionId, jobKey: o.key, jobEventSeq: o.jobEventSeq, phase: 'active', reloadEventSeq: null, loadCheck: o.loadCheck,
    loadCoverage: s.load === 'loading' && !menuAcceptance ? {start: null} : null,
    completeness, gameMode: modeOf(s.gameMode), gameModeAmbiguous: false, startedUtcMs: c.label, startedMonotonicNs: c.monotonicNs, clockId: s.clockId,
    ...o.job, truckKey: s.truck?.key ?? null, trailerKeys: s.trailers.map(t => t?.key ?? null),
    fines: emptyMoney(), finesBeforeLoaded: emptyMoney(), tolls: emptyMoney(), transfers: emptyMoney(), accounting: newAccounting()
  };
  // The trip opened during a connection loss: for this trip the loss starts here.
  if (s.reconnect !== null && c.monotonicNs !== null) Object.assign(s.reconnect, {utcMs: c.label, monotonicNs: c.monotonicNs, tripUuid: uuid, openedEventSeq: o.jobEventSeq, reading: null, active: false,
    runClock: {clockId: s.reconnect.runClock.clockId, running: c.simulation === 'running', markNs: c.monotonicNs, runningNs: '0'}} satisfies Partial<PendingReconnect>);
}
const jobFields = (record: Extract<EventRecord, {type: 'job.configured'}>): OpenOptions['job'] => ({
  market: plain(record.market), cargoLoaded: plain(record.cargoLoaded), plannedDistance: plain(record.plannedDistance), expectedIncome: plain(record.expectedIncome)
});
/** Opens a trip at a job.configured event. A job configured outside a running simulation starts in its load window. */
function openFromEvent(c: Carrier, record: Extract<EventRecord, {type: 'job.configured'}>, key: string) {
  openTrip(c, {jobEventSeq: c.eventSeq!, jobRef: 'this-event', key, job: jobFields(record), loadCheck: c.simulation === 'running' ? null : 'before-start'});
}
/** Marks the open trip partial once, with the cause interval (T13). */
function downgrade(c: Carrier, kind: CompletenessInterval['kind'], detail: Record<string, unknown>) {
  const trip = c.slot.trip!;
  if (trip.completeness !== 'partial') { c.own.push({kind: 'trip.update', tripUuid: trip.tripUuid, set: {recordingCompleteness: 'partial'}}); trip.completeness = 'partial'; }
  c.own.push({kind: 'completeness.add', interval: {tripUuid: trip.tripUuid, kind, detail: {...detail, atEventSeq: c.eventSeq}}});
}
/**
 * Resolves a reload check (T8) at a decisive event that is not a game-time regression: the old trip closes as
 * configuration-cleared and a new trip opens from the identical re-send, marked as a not-merged continuation. A timer
 * restart belongs to the same load, so the new trip keeps its load window.
 */
function resolveReload(c: Carrier, decisive: 'restart' | 'other') {
  const old = c.slot.trip!, resend = old.reloadEventSeq!;
  closeTrip(c, 'none', 'configuration-cleared');
  openTrip(c, {jobEventSeq: resend, jobRef: {eventSeq: resend}, key: old.jobKey!, reloadOf: old.tripUuid, loadCheck: decisive === 'restart' ? 'before-start' : null,
    job: {market: old.market, cargoLoaded: old.cargoLoaded, plannedDistance: old.plannedDistance, expectedIncome: old.expectedIncome}});
}
function attribute(c: Carrier, tripUuid: string | null, attribution: 'trip' | 'trip-before-loaded' | 'free-driving' | 'ambiguous') {
  c.own.push({kind: 'event.attribute', tripUuid, attribution});
}
/** T14: an event of an active cargo-market job whose cargo is known not to be loaded yet. */
const beforeLoaded = (trip: OpenTrip) => trip.market?.available === true && trip.market.value === 'cargo_market' && trip.cargoLoaded?.available === true && !trip.cargoLoaded.value;
function tally(totals: MoneyTotals, amount: Available<Money>) {
  if (!amount.available) { totals.unavailable += 1; return; }
  const money = amount.value, key = canonicalJson([money.currency, money.sdkType]);
  const entry = totals.byCurrency.find(t => canonicalJson([t.currency, t.sdkType]) === key);
  if (entry) { entry.total = (BigInt(entry.total) + BigInt(money.raw)).toString(); entry.count += 1; }
  else totals.byCurrency.push({currency: {...money.currency}, sdkType: money.sdkType, total: BigInt(money.raw).toString(), count: 1});
}

function onJobConfigured(c: Carrier, record: Extract<EventRecord, {type: 'job.configured'}>) {
  const key = jobKey(record), trip = c.slot.trip;
  if (trip === null) { openFromEvent(c, record, key); return; }
  if (trip.jobKey === key) {
    const loaded = plain(record.cargoLoaded);
    // The same job while active: a re-send, such as the cargo-market pickup that changes only cargoLoaded (O3).
    if (trip.phase === 'active') { trip.cargoLoaded = loaded; return; }
    // After a clear, a re-send continues the trip only when every attribute, cargoLoaded included, is identical
    // (DESIGN-DECISIONS.md, October 14, 2026); a reload check then decides (T8).
    if (canonicalJson(loaded) === canonicalJson(trip.cargoLoaded)) {
      if (trip.phase === 'awaiting-outcome') { trip.phase = 'reload-check'; trip.reloadEventSeq = c.eventSeq; }
      return;
    }
    // A changed cargoLoaded, such as a save from before the pickup, is a not-merged continuation. The closed trip keeps its value.
    closeTrip(c, 'none', 'configuration-cleared');
    openTrip(c, {jobEventSeq: c.eventSeq!, jobRef: 'this-event', key, job: jobFields(record), reloadOf: trip.tripUuid, loadCheck: c.simulation === 'running' ? null : 'before-start'});
    return;
  }
  // A different job closes the trip: without a clear it replaced the job, after a clear the configuration was cleared.
  closeTrip(c, 'none', trip.phase === 'active' ? 'different-job' : 'configuration-cleared');
  openFromEvent(c, record, key);
}
function onOutcome(c: Carrier, record: Extract<EventRecord, {type: 'job.delivered' | 'job.cancelled'}>) {
  const trip = c.slot.trip;
  if (trip === null) {
    // No attachable trip, or the outcome of a job that hydration showed or a gap hid, which no trip tracks (T9, T14).
    // The job has ended, so it is neither untracked nor a continuation candidate any more.
    attribute(c, null, 'ambiguous'); endUntracked(c); c.slot.continuation = null; return;
  }
  if (trip.phase === 'reload-check') {
    // An outcome right after an identical re-send may belong to either trip (T8, T14). The old trip closes and no new
    // trip opens, because the outcome ended whichever job it was.
    closeTrip(c, 'none', 'configuration-cleared'); c.slot.continuation = null; attribute(c, null, 'ambiguous'); return;
  }
  // T14: after a replaced or loaded configuration, an outcome before the first start may belong to the earlier job.
  if (trip.phase === 'active' && trip.loadCheck === 'before-start') { attribute(c, null, 'ambiguous'); return; }
  if (trip.loadCoverage !== null && trip.completeness !== 'partial') {
    const start = trip.loadCoverage.start, time = c.gameTime;
    const observed = trip.accounting.observedDistanceM;
    // Compare elapsed job minutes and actual distance, never the planned route. Whole-kilometre reports have a
    // bounded half-kilometre rounding allowance; fractional reports use a 1 m allowance.
    const distance = record.type === 'job.delivered' && record.distance.available ? record.distance.value : null;
    const duration = record.type === 'job.delivered' && record.deliveryDuration.available ? record.deliveryDuration.value : null;
    const tolerance = distance !== null && distance % 1000 === 0 ? 500 : 1;
    const verified = duration !== null && start !== null && time !== null &&
      start.clockId === time.clockId && BigInt(time.minutes) - BigInt(start.minutes) === BigInt(duration) &&
      distance !== null && distance > 0 && observed !== null && observed > 0 && Math.abs(distance - observed) <= tolerance;
    if (!verified) downgrade(c, 'discontinuity', {cause: 'loaded-job-unverified'});
    else c.annotations.push(annotation(trip.tripUuid, {cause: 'loaded-job-coverage-confirmed', atEventSeq: c.eventSeq,
      observedDistanceM: observed, deliveredDistanceM: distance, distanceToleranceM: tolerance, durationMinutes: duration}));
  }
  attribute(c, trip.tripUuid, trip.phase === 'active' && beforeLoaded(trip) ? 'trip-before-loaded' : 'trip');
  if (record.type === 'job.delivered') closeTrip(c, 'delivered', 'outcome', {revenue: plain(record.revenue), deliveredDistance: plain(record.distance)});
  else closeTrip(c, 'cancelled', 'outcome', {penalty: plain(record.penalty)});
}
function onGameplay(c: Carrier, record: Extract<EventRecord, {type: 'player.fined' | 'player.tollgate.paid' | 'player.use.ferry' | 'player.use.train'}>) {
  const trip = c.slot.trip;
  // Free driving only outside any active job (DESIGN-DECISIONS.md, October 13, 2026): a job that is known or likely
  // active but untracked makes the event ambiguous.
  if (trip === null) { attribute(c, null, untrackedFor(c) !== null ? 'ambiguous' : 'free-driving'); return; }
  if (trip.phase === 'awaiting-outcome') { attribute(c, null, 'free-driving'); return; }
  if (trip.phase === 'reload-check') { resolveReload(c, 'other'); attribute(c, null, 'ambiguous'); return; }
  const early = beforeLoaded(trip);
  attribute(c, trip.tripUuid, early ? 'trip-before-loaded' : 'trip');
  if (record.type === 'player.fined') tally(early ? trip.finesBeforeLoaded : trip.fines, record.amount);
  else if (record.type === 'player.tollgate.paid') tally(trip.tolls, record.amount);
  else tally(trip.transfers, record.amount);
}
/** timers.restart (T7, T12): closes the trip as a discontinuity unless it is the load that restored this job. */
function onTimersRestart(c: Carrier) {
  const trip = c.slot.trip;
  c.session.load = 'loading';
  if (trip === null) return;
  if (trip.phase === 'reload-check') { resolveReload(c, 'restart'); return; }
  if (trip.phase === 'active' && trip.loadCheck !== null) {
    if (trip.loadCoverage === null && trip.completeness !== 'partial') {
      trip.loadCoverage = {start: null};
      c.annotations.push(annotation(trip.tripUuid, {cause: 'opened-at-load', atEventSeq: c.eventSeq}));
    }
    trip.loadCheck = 'before-start';
    return;
  }
  closeTrip(c, 'none', 'discontinuity');
  if (trip.phase==='active' && trip.jobKey!==null) c.session.untrackedJob={key:trip.jobKey,source:'recovery'};
}
/** A live reload of the same job can be verified by storage against the retained sample path. */
function onRegression(c: Carrier, record: Extract<EventRecord, {type: 'gameTime.regression'}>, live: boolean) {
  const trip = c.slot.trip;
  // A regression follows the start of the load it ends (O10), so it never starts a load (T12).
  if (c.simulation === 'running') c.session.load = 'running';
  if (trip === null) return;
  const detail = {cause: 'save-load', fromClockId: record.from.clockId, toClockId: record.to.clockId};
  if (trip.phase === 'reload-check') {
    trip.phase = 'active'; trip.reloadEventSeq = null; trip.loadCheck = null;
    downgrade(c, 'discontinuity', live && c.simulation === 'running' ? {...detail, annotation: true, rollbackVersion: 1} : detail);
    return;
  }
  if (trip.phase === 'active' && trip.loadCheck !== null) {
    if (trip.completeness === 'unknown' && (trip.accounting.observedDistanceM === null || trip.accounting.observedDistanceM === 0)) {
      // A just-configured job can belong to this load (including a save-created job). The new clock, not the old
      // profile/save's game time, starts its terminal corroboration. A reload of an existing job takes the branch above.
      trip.loadCoverage = {start: null};
      c.annotations.push(annotation(trip.tripUuid, {...detail, atEventSeq: c.eventSeq}));
    } else downgrade(c, 'discontinuity', detail);
    trip.loadCheck = trip.loadCheck === 'before-start' ? 'before-start' : null;
    return;
  }
  closeTrip(c, 'none', 'discontinuity');
  if (trip.phase==='active' && trip.jobKey!==null) c.session.untrackedJob={key:trip.jobKey,source:'recovery'};
}
function onTruck(c: Carrier, record: Extract<EventRecord, {type: 'truck.configured'}>) {
  const key = valueKey(record);
  c.session.truck = {eventSeq: c.eventSeq!, key};
  const trip = c.slot.trip;
  if (trip === null || trip.truckKey === key) return;
  c.own.push({kind: 'trip.update', tripUuid: trip.tripUuid, set: {truckConfiguration: 'this-event'}});
  // A first truck reference is not a change; a different truck is annotated and never downgrades (T13).
  if (trip.truckKey !== null) c.annotations.push(annotation(trip.tripUuid, {cause: 'truck-change', atEventSeq: c.eventSeq}));
  trip.truckKey = key;
}
function onTrailer(c: Carrier, record: Extract<EventRecord, {type: 'trailer.configured'}>) {
  const key = valueKey(record);
  c.session.trailers[record.index] = {eventSeq: c.eventSeq!, key};
  const trip = c.slot.trip;
  if (trip === null || trip.trailerKeys[record.index] === key) return;
  c.own.push({kind: 'trip.update', tripUuid: trip.tripUuid, set: {trailerConfigurations: ['this-event']}});
  trip.trailerKeys[record.index] = key;
}

function carrierFor(draft: TripState, session: SessionState, label: number, monotonicNs: Uint64 | null, eventSeq: Uint64 | null, simulation: Carrier['simulation']): Carrier {
  return {state: draft, session, slot: draft.games[session.game], game: session.game, own: [], annotations: [], label, monotonicNs, eventSeq, simulation, gameTime: null};
}
/** Shared checks of a commit carrier: the current connection's session, then exact coverage (T5). */
function carrierSession(state: TripState, source: {pluginSessionId: string; game: TripGame}, coveredThrough: Uint64): SessionState | 'UNKNOWN_SESSION' | 'COVERAGE_MISMATCH' {
  const id = source.pluginSessionId;
  if (state.connection !== id || !has(state.sessions, id) || state.sessions[id].game !== source.game) return 'UNKNOWN_SESSION';
  return coveredThrough === state.sessions[id].processedThrough ? state.sessions[id] : 'COVERAGE_MISMATCH';
}

function updateRoadsidePause(c: Carrier, message: EventMessage): void {
  const {record, redelivered, occurred} = message.data;
  const session = c.session, pause = session.roadsidePause;
  // Any intervening durable event ends the candidate, including a save or configuration boundary.
  delete session.roadsidePause;
  if (c.game !== 'ets2' || c.slot.trip?.phase !== 'active' || redelivered || replayed(c) || c.monotonicNs === null) return;
  if (record.type === 'simulation.paused' && occurred.simulation === 'paused' && c.gameTime !== null) {
    session.roadsidePause = {pausedNs: c.monotonicNs, resumedNs: null, sourceClockId: message.capture.clockId,
      processInstanceId: message.source.processInstanceId, gameClockId: c.gameTime.clockId, gameMinutes: c.gameTime.minutes};
  } else if (record.type === 'simulation.started' && occurred.simulation === 'running' && pause && pause.resumedNs === null
    && pause.sourceClockId === message.capture.clockId && pause.processInstanceId === message.source.processInstanceId
    && occurred.gameTime.clockId === pause.gameClockId && BigInt(c.monotonicNs) > BigInt(pause.pausedNs)) {
    session.roadsidePause = {...pause, resumedNs: c.monotonicNs};
  }
}

/** A configuration alone can be a re-send from a save. Require the same start and job boundaries as
 * originalCoverage, then let the existing reconnect clock measure only the new job's missing readings. */
function firstAttachment(c: Carrier, message: EventMessage) {
  const s = c.session, proof = s.firstReplay;
  if (!proof) return;
  if (!replayed(c)) { delete s.firstReplay; return; }
  const {record, redelivered} = message.data;
  switch (record.type) {
    case 'simulation.started': proof.started = true; break;
    case 'job.cleared': proof.idle = !redelivered; break;
    case 'gameTime.regression': case 'timers.restart':
      proof.started = false;
      break;
    case 'job.configured':
      c.provenFirstStart = !proof.interrupted && proof.started && proof.idle && !redelivered &&
        message.capture.clockId === s.clockId && (c.simulation === 'running' || c.simulation === 'paused');
      proof.idle = false;
      break;
  }
}

function stepEvent(state: TripState, message: EventMessage, coveredThrough: Uint64, receivedUtcMs: number): TripStepResult {
  const checked = carrierSession(state, message.source, coveredThrough);
  if (typeof checked === 'string') return {ok: false, code: checked};
  const seq = BigInt(message.data.eventSeq), processed = BigInt(checked.processedThrough);
  if (seq <= processed) return {ok: true, state, effects: []};
  // J9: a due late-attach trip opens before the next item, so that item sees the trip.
  if (seq !== processed + 1n || attachDue(checked, state.games[checked.game])) return {ok: false, code: 'ORDER_VIOLATION'};
  const draft = structuredClone(state), session = draft.sessions[checked.pluginSessionId], {occurred, record} = message.data;
  const label = utcOf(occurred.utcUnixMs) ?? session.lastUtcMs ?? receivedUtcMs;
  const c = carrierFor(draft, session, label, occurred.monotonicNs.available ? occurred.monotonicNs.value : null, message.data.eventSeq, occurred.simulation);
  c.gameTime = occurred.gameTime.minutes.available ? {minutes: occurred.gameTime.minutes.value, clockId: occurred.gameTime.clockId} : null;
  updateRoadsidePause(c, message);
  // A trip that the last retained event opened is stored by now.
  settleReconnect(session, c.slot);
  if (session.reconnect !== null) stepReconnect(session, c.slot, session.reconnect, message);
  firstAttachment(c, message);
  // The next non-mode-metadata event after the first start may still be the load's regression (O10).
  // Cached source evidence does not consume the load window; other events keep their existing decisive behavior.
  if (c.slot.trip?.loadCheck === 'after-start' && record.type !== 'gameTime.regression' && record.type !== 'source.gameMode') c.slot.trip.loadCheck = null;
  switch (record.type) {
    case 'job.configured':
      c.prestartAcceptance=session.emptyJobObserved===true && session.attachedFromEventSeq!==null && !session.hasStarted && !session.prestartBlocked
        && c.slot.trip===null && !message.data.redelivered && !replayed(c);
      session.prestartBlocked=true;session.emptyJobObserved=false;onJobConfigured(c, record);break;
    case 'job.cleared':
      session.emptyJobObserved=!message.data.redelivered && !replayed(c);
      endUntracked(c);
      // T7: the trip waits for an outcome. A clear inside a reload check undoes the re-send and waits again.
      if (c.slot.trip !== null) {
        const trip = c.slot.trip;
        trip.phase = 'awaiting-outcome'; trip.reloadEventSeq = null;
        // T16: the trip stops being active, so the next step is not counted even if it becomes active again before it.
        if (trip.accounting.lastReading === 'active') trip.accounting.lastReading = 'open';
      }
      break;
    case 'job.delivered': case 'job.cancelled': onOutcome(c, record); break;
    case 'player.use.ferry': case 'player.use.train':
      // T17: a game-time or position jump next to a transfer, by source time, is labelled a crossing.
      session.lastTransfer = {pluginSessionId: message.source.pluginSessionId, processInstanceId: message.source.processInstanceId,
        clockId: message.capture.clockId, monotonicNs: c.monotonicNs ?? message.capture.monotonicNs};
      onGameplay(c, record); break;
    case 'player.fined': case 'player.tollgate.paid': onGameplay(c, record); break;
    case 'truck.configured': onTruck(c, record); break;
    case 'truck.cleared': session.truck = null; break;
    case 'trailer.configured': onTrailer(c, record); break;
    case 'trailer.cleared': session.trailers[record.index] = null; break;
    case 'simulation.started':
      session.hasStarted=true;session.load = 'running';
      if (c.slot.trip?.loadCheck === 'before-start') c.slot.trip.loadCheck = 'after-start';
      break;
    case 'simulation.paused': break;
    case 'timers.restart':
      // One startup timer baseline is allowed. Later resets are load evidence.
      if(session.initialTimerSeen)session.prestartBlocked=true;
      session.initialTimerSeen=true;onTimersRestart(c);break;
    case 'gameTime.regression': session.prestartBlocked=true;onRegression(c, record, !message.data.redelivered && !replayed(c)); break;
    case 'source.gameMode': {
      session.gameMode = modeOf(record);
      const trip = c.slot.trip;
      // DESIGN-DECISIONS.md, October 13, 2026: a contradicting mode is kept as evidence and marks the trip ambiguous.
      if (trip !== null && !trip.gameModeAmbiguous && !sameMode(trip.gameMode, session.gameMode)) {
        c.own.push({kind: 'trip.update', tripUuid: trip.tripUuid, set: {gameModeAmbiguous: true}}); trip.gameModeAmbiguous = true;
      }
      break;
    }
  }
  const coverage = c.slot.trip?.loadCoverage;
  if (coverage && coverage.start === null) coverage.start = c.gameTime;
  if (session.firstReplay && seq >= BigInt(session.firstReplay.through)) delete session.firstReplay;
  session.processedThrough = message.data.eventSeq; session.lastUtcMs = label; session.clockId = message.capture.clockId;
  session.simulation = occurred.simulation;
  // Queued effects precede the event's own, so a trip that this event opens waits for the next input.
  if (!c.own.some(effect => effect.kind === 'trip.open')) settleReconnect(session, c.slot);
  if (c.monotonicNs !== null) session.lastMonotonicNs = c.monotonicNs;
  // T17: each live event's simulation state splits the running time since the last reading. A replayed event happened
  // before the connection's first reading.
  if (session.runClock !== null && c.monotonicNs !== null && !replayed(c)) session.runClock = switchRunClock(session.runClock, message.capture.clockId, c.monotonicNs, occurred.simulation);
  flushTotals(c);
  // A replayed event can show that the checkpoint's state lagged the replay and that its job had already ended or been
  // replaced (a newer clear or configuration proves it, an outcome is treated as ending it): the checkpoint job is then
  // neither untracked nor a late-attach trip (stale checkpoints, docs/trips.md).
  if (session.checkpointJob && ((!replayed(c) && (record.type==='job.cleared' || record.type==='job.delivered' || record.type==='job.cancelled')) || replayed(c) && endsStaleCheckpointJob(record.type,occurred.configurationRevision,session.checkpointJob.configurationRevision))) session.checkpointJob=null;
  if (replayed(c) && session.pendingAttach !== null && endsStaleCheckpointJob(record.type, occurred.configurationRevision, session.pendingAttach.configurationRevision)) {
    session.pendingAttach = null;
    if (session.untrackedJob?.source === 'checkpoint') session.untrackedJob = null;
  }
  // A live clear or outcome ends the job the checkpoint showed: a deferred late-attach trip must not open after it.
  settleAttach(session, c.slot, !replayed(c) && (record.type === 'job.cleared' || record.type === 'job.delivered' || record.type === 'job.cancelled'));
  return {ok: true, state: draft, effects: assemble(c.slot, c.own, c.annotations)};
}
/** T16, J8: every commit carrier persists the open trip's observed distance and fuel used when they changed. */
function flushTotals(c: Carrier) {
  const trip = c.slot.trip, update = trip === null ? null : accountingUpdate(trip.tripUuid, trip.accounting);
  if (update !== null) c.own.push(update);
}

/** Every loss cause is the consumer's absence (offline, no durable consumer, retention expiry): not connected; else event loss (T10). */
function gapKind(message: GapMessage): 'not-connected' | 'event-loss' {
  const causes = message.data.causes;
  return causes.queueCount === '0' && causes.queueBytes === '0' && causes.encodingFailed === '0' ? 'not-connected' : 'event-loss';
}
function stepGap(state: TripState, message: GapMessage, coveredThrough: Uint64, receivedUtcMs: number): TripStepResult {
  const checked = carrierSession(state, message.source, coveredThrough);
  if (typeof checked === 'string') return {ok: false, code: checked};
  const first = BigInt(message.data.firstEventSeq), last = BigInt(message.data.lastEventSeq), processed = BigInt(checked.processedThrough);
  // Only the suffix beyond the processed point is new (storage's previouslyCoveredThrough rule).
  if (last <= processed) return {ok: true, state, effects: []};
  if (first > processed + 1n || attachDue(checked, state.games[checked.game])) return {ok: false, code: 'ORDER_VIOLATION'};
  const draft = structuredClone(state), session = draft.sessions[checked.pluginSessionId], suffixFirst = processed + 1n;
  delete session.roadsidePause;
  session.emptyJobObserved=false;
  if (session.firstReplay) { session.firstReplay.started = false; session.firstReplay.idle = false; }
  if(first!==1n || last>2n)session.prestartBlocked=true;
  const c = carrierFor(draft, session, session.lastUtcMs ?? receivedUtcMs, null, null, null);
  settleReconnect(session, c.slot);
  // Events after the gap can still open the next trip during the same connection loss.
  if (session.reconnect !== null) { recordLoss(session, c.slot, session.reconnect, 'event-gap'); session.reconnect.tripUuid = null; }
  const d = message.data, whole = first === suffixFirst;
  // Monotonic bounds describe the whole record, so they are kept only when the suffix is the whole record.
  const bounds = whole ? {
    ...(d.firstLostMonotonicNs.available ? {startMonotonicNs: d.firstLostMonotonicNs.value} : {}),
    ...(d.lastLostMonotonicNs.available ? {endMonotonicNs: d.lastLostMonotonicNs.value} : {}),
    sourceClockId: message.capture.clockId
  } : {};
  const closing = c.slot.trip, tripUuid = closing?.tripUuid ?? null;
  if (closing !== null) {
    closeTrip(c, 'none', 'gap');
    // The job was not cleared before the gap, so it is likely still active: untracked until a clear or an outcome.
    if (closing.phase !== 'awaiting-outcome' && closing.jobKey !== null) session.untrackedJob = {key: closing.jobKey, source: 'gap'};
  }
  c.own.push({kind: 'completeness.add', interval: {tripUuid, kind: gapKind(message), firstEventSeq: suffixFirst.toString(), lastEventSeq: d.lastEventSeq, ...bounds,
    detail: {cause: 'gap', causes: {...d.causes}, firstEventSeq: d.firstEventSeq, lastEventSeq: d.lastEventSeq, redelivered: d.redelivered}}});
  // Events inside the gap are unknown: a hidden start, restart or regression leaves the load state unknown.
  session.load = 'unknown';
  if (session.firstReplay && last >= BigInt(session.firstReplay.through)) delete session.firstReplay;
  session.processedThrough = d.lastEventSeq; session.lastUtcMs = c.label; session.clockId = message.capture.clockId;
  flushTotals(c);
  // A gap that covers an eventSeq at or after the checkpoint hides live events, which may have ended the checkpoint's job.
  if (c.slot.trip === null && session.checkpointJob && last < BigInt(session.checkpointJob.nextEventSeq)) session.pendingAttach = structuredClone(session.checkpointJob);
  settleAttach(session, c.slot, session.pendingAttach !== null && last >= BigInt(session.pendingAttach.nextEventSeq));
  return {ok: true, state: draft, effects: assemble(c.slot, c.own, c.annotations)};
}

/** Queues a restart close of a trip of an earlier session (T11), at its last observed label as a lower bound (T15). */
function restartClose(slot: GameSlot, trip: OpenTrip, lastUtcMs: number | null) {
  // The observed distance and fuel used are persisted before every close (T16, J8).
  const totals = accountingUpdate(trip.tripUuid, trip.accounting);
  if (totals !== null) slot.pending.push(totals);
  let ended = lastUtcMs ?? trip.startedUtcMs;
  if (ended < trip.startedUtcMs) {
    slot.pendingAnnotations.push(annotation(trip.tripUuid, {cause: 'utc-label-jump', labelUtcMs: ended, clampedToUtcMs: trip.startedUtcMs, atEventSeq: null}));
    ended = trip.startedUtcMs;
  }
  slot.pending.push({kind: 'trip.close', tripUuid: trip.tripUuid, outcome: 'none', closeReason: 'restart', recordingCompleteness: 'partial', endedUtcMs: ended});
  slot.lastClosed = closedFrom(trip, {outcome: 'none', closeReason: 'restart', endedUtcMs: ended, endedMonotonicNs: null, completeness: 'partial'});
  slot.continuation = {tripUuid: trip.tripUuid, jobKey: trip.jobKey, cause: 'restart'};
}
function withoutBounds(effect: Extract<TripEffect, {kind: 'completeness.add'}>): TripEffect {
  return {kind: 'completeness.add', interval: omit(effect.interval, ['startMonotonicNs', 'endMonotonicNs', 'sourceClockId'])};
}
/** Queues a partial downgrade and a not-connected interval for an open trip outside a commit carrier. */
function queueNotConnected(slot: GameSlot, trip: OpenTrip, interval: Omit<CompletenessInterval, 'tripUuid' | 'kind'>) {
  queueDowngrade(slot, trip, {kind: 'not-connected', ...interval});
}

/** The not-connected interval of a connection loss; `odometerDeltaM` is null while no reading after it is known. */
function queueLoss(slot: GameSlot, trip: OpenTrip, loss: ConnectionLoss, endNs: Uint64 | null, delta: number | null) {
  queueNotConnected(slot, trip, loss.restart === true ? {detail: {cause: 'consumer-restart'}} : loss.openedEventSeq !== null ? {detail: {cause: 'opened-before-attach', atEventSeq: loss.openedEventSeq}}
    : {...lossBounds(loss, endNs), detail: {cause: 'disconnected', odometerDeltaM: delta}});
}
function lossBounds(loss: ConnectionLoss, endNs: Uint64 | null): Pick<CompletenessInterval, 'startUtcMs' | 'startMonotonicNs' | 'endMonotonicNs' | 'sourceClockId'> {
  return {...(loss.utcMs !== null ? {startUtcMs: loss.utcMs} : {}),
    ...(loss.monotonicNs !== null && loss.clockId !== null ? {startMonotonicNs: loss.monotonicNs, sourceClockId: loss.clockId,
      ...(endNs !== null && BigInt(endNs) >= BigInt(loss.monotonicNs) ? {endMonotonicNs: endNs} : {})} : {})};
}
/** Records a connection loss that is not known to be short and complete: its trip becomes partial. */
function recordLoss(session: SessionState, slot: GameSlot, loss: ConnectionLoss & Pick<PendingReconnect, 'endNs' | 'read'>, reason: ReconnectRefusal) {
  const trip = slot.trip;
  if (trip === null || trip.tripUuid !== loss.tripUuid) return;
  session.reconnectRefused = {reason, connection: `${session.pluginSessionId}:${loss.endNs}`};
  queueLoss(slot, trip, loss, loss.endNs, loss.read === null ? null : odometerDeltaM(loss.reading, loss.read));
  if (loss.read === null && loss.openedEventSeq === null && loss.restart !== true) session.bridge = {tripUuid: trip.tripUuid, before: loss.reading};
}
/**
 * Decides a connection loss whose events were all retained, at the source time where it ends for its trip. Below
 * READING_HOLE_SECONDS of running simulation it is an annotation, and the step across it, up to the reading `end`, is an
 * ordinary step: its distance and fuel count, and a jump inside it is still found (T16, T17). `end` is null when an event
 * closes the trip during the loss.
 */
function decideReconnect(session: SessionState, slot: GameSlot, loss: PendingReconnect, atNs: Uint64, end: ReadingPoint | null) {
  const trip = slot.trip, runningNs = runningNsAt(loss.runClock, atNs), before = loss.reading;
  if (trip === null || trip.tripUuid !== loss.tripUuid) return;
  if (isLongRun(runningNs)) { recordLoss(session, slot, loss, 'running-time'); return; }
  queueAnnotations(slot, [{kind: 'completeness.add', interval: {tripUuid: trip.tripUuid, kind: 'discontinuity', ...lossBounds(loss, loss.endNs),
    detail: {cause: 'short-reconnect', annotation: true, ...(loss.restart === true ? {restart: true} : {}), runningMs: Number(runningNs / 1_000_000n), odometerDeltaM: end === null ? null : odometerDeltaM(before, end), recoveredThroughEventSeq: loss.through}}}]);
  if (before === null || end === null || !loss.active || trip.phase !== 'active') return;
  const jump = advanceGameTime(null, before, end).jump;
  // Readings after `end` may have been counted already, so a refuel across the loss is an episode of its own.
  trip.accounting.refuelling = false;
  accountStep(slot, trip, session, before, end, classifyStep(before, end, session.lastTransfer, runningNs), jump === null ? null : {...jump, grows: 'new'});
  trip.accounting.refuelling = false;
}
/** A retained event moves the running time of the undecided connection loss on. */
function stepReconnect(session: SessionState, slot: GameSlot, loss: PendingReconnect, message: EventMessage) {
  const {eventSeq, record, occurred} = message.data, inside = loss.through !== null && BigInt(eventSeq) <= BigInt(loss.through);
  if (!inside || !occurred.monotonicNs.available || message.capture.clockId !== loss.runClock.clockId) {
    recordLoss(session, slot, loss, inside ? 'event-time' : 'event-before-reading'); session.reconnect = null; return;
  }
  loss.runClock = switchRunClock(loss.runClock, message.capture.clockId, occurred.monotonicNs.value, occurred.simulation);
  if (record.type === 'job.cleared') loss.active = false;
}
/** Decides the connection loss once the first reading after it and every event retained during it were stepped. */
function settleReconnect(session: SessionState, slot: GameSlot) {
  const loss = session.reconnect;
  if (loss === null || loss.through === null || loss.read === null || BigInt(session.processedThrough) < BigInt(loss.through)) return;
  session.reconnect = null;
  decideReconnect(session, slot, loss, loss.read.capture.monotonicNs, loss.read);
}

function stepSession(state: TripState, welcome: WelcomeMessage, coveredThrough: Uint64, seeds: TripSeed[]): TripStepResult {
  const id = welcome.source.pluginSessionId, game = welcome.source.game;
  if (has(state.sessions, id)) {
    // A reconnection within a known session: the caller's coverage must equal the processed point (T3, T5).
    const known = state.sessions[id];
    if (known.game !== game) return {ok: false, code: 'UNKNOWN_SESSION'};
    if (coveredThrough !== known.processedThrough) return {ok: false, code: 'COVERAGE_MISMATCH'};
    const draft = structuredClone(state), session = draft.sessions[id], slot = draft.games[game], gone = session.disconnected;
    draft.connection = id; session.disconnected = null;
    if (gone !== null) {
      const loss = {...gone, ...(gone.clockId === welcome.capture.clockId ? {} : {monotonicNs: null}), endNs: welcome.capture.monotonicNs, through: null, read: null};
      if (gone.runClock !== null && gone.runClock.clockId === welcome.capture.clockId) session.reconnect = {...loss, runClock: gone.runClock};
      else recordLoss(session, slot, loss, gone.runClock === null ? 'no-earlier-reading' : 'source-clock-changed');
    }
    return {ok: true, state: draft, effects: []};
  }
  const draft = structuredClone(state), slot = draft.games[game];
  // A continuation candidate of the earlier session now lies across a plugin restart, whatever closed its trip (T11).
  if (slot.continuation !== null) slot.continuation = {...slot.continuation, cause: 'restart'};
  // An earlier plugin session of this game has ended: its open trip closes at the new session's first carrier (T11).
  const previous = slot.trip !== null && has(draft.sessions, slot.trip.pluginSessionId) ? draft.sessions[slot.trip.pluginSessionId] : null;
  if (slot.trip !== null) {
    // A connection loss that the last connection left undecided is not known to be free of losses.
    const lost = previous?.disconnected;
    if (lost?.undecided && lost.tripUuid === slot.trip.tripUuid) queueLoss(slot, slot.trip, lost, null, null);
    restartClose(slot, slot.trip, previous?.lastUtcMs ?? null); slot.trip = null;
  }
  for (const other of Object.keys(draft.sessions)) if (draft.sessions[other].game === game) delete draft.sessions[other];
  // Storage scopes source clocks to the committing session, so a queued interval of an earlier session drops its
  // monotonic bounds before a carrier of this session commits it (T11).
  slot.pending = slot.pending.map(effect => effect.kind === 'completeness.add' && effect.interval.sourceClockId !== undefined ? withoutBounds(effect) : effect);
  slot.pendingAnnotations = slot.pendingAnnotations.map(effect => effect.kind === 'completeness.add' && effect.interval.sourceClockId !== undefined ? withoutBounds(effect) : effect);
  const session = freshSession(welcome, coveredThrough);
  draft.sessions[id] = session; draft.connection = id; slot.sessionId = id;
  // Trips this reducer already closed (their close may still be queued) are never closed again.
  const closed = new Set(slot.pending.flatMap(effect => effect.kind === 'trip.close' ? [effect.tripUuid] : []));
  if (slot.lastClosed !== null) closed.add(slot.lastClosed.tripUuid);
  for (const seed of seeds) {
    if (seed.game !== game || closed.has(seed.tripUuid)) continue;
    closed.add(seed.tripUuid);
    if (seed.pluginSessionId !== id) { restartClose(slot, seedTrip(seed), seed.lastObservedUtcMs ?? null); continue; }
    if (slot.trip !== null) {
      // Storage holds a second open trip of this session: never two open trips per game, so it closes as a discontinuity.
      slot.pending.push({kind: 'trip.close', tripUuid: seed.tripUuid, outcome: 'none', closeReason: 'discontinuity', recordingCompleteness: 'partial',
        endedUtcMs: Math.max(seed.lastObservedUtcMs ?? seed.startedUtcMs, seed.startedUtcMs)});
      continue;
    }
    // A cold start inside the trip's own session resumes the trip. The service was away since the session's newest stored
    // reading, so this is a connection loss from there, decided like any other one (T13).
    slot.trip = seedTrip(seed);
    if (seed.lastObservedUtcMs !== undefined) session.lastUtcMs = seed.lastObservedUtcMs;
    const resume = seed.resume, loss: PendingReconnect = {utcMs: resume === undefined ? null : Math.max(resume.utcMs, seed.startedUtcMs),
      monotonicNs: resume?.monotonicNs ?? null, clockId: resume?.clockId ?? null, tripUuid: seed.tripUuid, openedEventSeq: null, reading: null, active: false,
      runClock: resume?.runClock ?? {clockId: welcome.capture.clockId, running: true, markNs: '0', runningNs: '0'}, undecided: false, restart: true,
      endNs: welcome.capture.monotonicNs, through: null, read: null};
    const refused: ReconnectRefusal | null = resume === undefined ? 'no-earlier-reading' : resume.loadCheck ? 'load-check' : resume.pendingLoss ? 'pending-loss' : resume.runClock === null ? 'event-time'
      : resume.runClock.clockId !== welcome.capture.clockId ? 'source-clock-changed' : null;
    if (refused === null) session.reconnect = loss; else recordLoss(session, slot, loss, refused);
  }
  return {ok: true, state: draft, effects: []};
}

/**
 * Hydration: a checkpoint itself never opens, closes or attributes, and has no effects. While the game's slot is idle,
 * its job is untracked from the checkpoint on and becomes the connection's pending late-attach trip (J9, which
 * supersedes T9's "a checkpoint job stays untracked"); an `attach` input opens it once the replayed events have drained,
 * unless a replayed event showed the checkpoint stale and ended its job (endsStaleCheckpointJob).
 */
function stepCheckpoint(state: TripState, message: CheckpointMessage, receivedUtcMs: number | undefined, staleJob = false): TripStepResult {
  const id = message.source.pluginSessionId;
  if (state.connection !== id || !has(state.sessions, id) || state.sessions[id].game !== message.source.game) return {ok: false, code: 'UNKNOWN_SESSION'};
  const draft = structuredClone(state), session = draft.sessions[id], slot = draft.games[session.game], job = message.data.state.configuration.job;
  delete session.roadsidePause;
  session.emptyJobObserved=false;
  // Only the initial empty startup checkpoint can support a later live menu transition.
  if(session.attachedFromEventSeq!==null || job.available || message.data.state.simulation==='running'
    || BigInt(message.data.status.delivery.nextEventSeq)>3n)session.prestartBlocked=true;
  const next = message.data.status.delivery.nextEventSeq;
  if (session.reconnect !== null) {
    session.reconnect.through = (BigInt(next) - 1n).toString();
    if (BigInt(next) <= BigInt(session.processedThrough)) { recordLoss(session, slot, session.reconnect, 'checkpoint-coverage'); session.reconnect = null; }
  }
  if (message.version.minor >= 7 && session.attachedFromEventSeq === null && session.processedThrough === '0' &&
      slot.trip === null && BigInt(next) > 1n && message.capture.clockId === session.clockId) {
    session.firstReplay = {through: (BigInt(next) - 1n).toString(), started: false, idle: true, endNs: message.capture.monotonicNs, read: null};
  } else if (session.firstReplay) {
    // A reconnect cannot turn unfinished first-attachment coverage into a proven start.
    session.firstReplay.interrupted = true;
  }
  session.attachedFromEventSeq = next;
  session.pendingAttach = null;
  session.checkpointJob = null;
  if (job.available && !staleJob) session.checkpointJob = {nextEventSeq: next, key: jobKey(job.value), job: structuredClone(job.value),
    labelUtcMs: utcOf(message.data.state.captureUtcUnixMs) ?? session.lastUtcMs ?? receivedUtcMs ?? null, monotonicNs: message.capture.monotonicNs,
    clockId: message.capture.clockId, gameMode: modeOf(message.data.status.gameMode), simulation: message.data.state.simulation, configurationRevision: message.data.state.configuration.revision};
  if (slot.trip === null) {
    session.untrackedJob = job.available && !staleJob ? {key: jobKey(job.value), source: 'checkpoint'} : null;
    if (job.available && !staleJob) {
      // The trip starts at the checkpoint: its label follows T15 (the capture label, else the session's last label, else the receipt label).
      const label = utcOf(message.data.state.captureUtcUnixMs) ?? session.lastUtcMs ?? (receivedUtcMs !== undefined && Number.isSafeInteger(receivedUtcMs) && receivedUtcMs >= 0 ? receivedUtcMs : null);
      session.pendingAttach = {nextEventSeq: next, key: jobKey(job.value), job: structuredClone(job.value), labelUtcMs: label, monotonicNs: message.capture.monotonicNs,
        clockId: message.capture.clockId, gameMode: modeOf(message.data.status.gameMode), simulation: message.data.state.simulation,
        configurationRevision: message.data.state.configuration.revision};
    }
  }
  return {ok: true, state: draft, effects: []};
}

/**
 * Stale checkpoints (docs/trips.md): whether a replayed event ends the job of a checkpoint with configuration revision
 * `checkpointRevision` before the checkpoint's nextEventSeq. The producer publishes
 * its state at frame boundaries (OD-5 S7) while nextEventSeq is the end of its event store (OD-5 S11), so the state can
 * lag the replayed events. Configuration callbacks advance the revision and every event carries the revision after its
 * own callback (protocol v1 §8), so:
 * - a `job.cleared` or `job.configured` with a newer revision happened after the checkpoint's configuration: it proves
 *   that the job was cleared or replaced, and a replayed configuration opens its own trip;
 * - a `job.delivered` or `job.cancelled` at the checkpoint's revision or later happened while that configuration (or a
 *   later one) was current, and is treated as ending the checkpoint's job. It does not prove it: after a clear and a new
 *   configuration, an outcome may still belong to the earlier job (REG-004, O7). This matches onOutcome, which ends an
 *   untracked job at any outcome while no trip is open. Outcomes do not advance the revision, so an outcome at the same
 *   revision can follow the checkpoint's configuration.
 * An earlier revision proves nothing: the state can also lead the store (OD-5 S11), so the event may be older than the
 * checkpoint's job.
 */
export function endsStaleCheckpointJob(type: string, revision: Uint64, checkpointRevision: Uint64): boolean {
  const event = BigInt(revision), checkpoint = BigInt(checkpointRevision);
  switch (type) {
    case 'job.cleared': case 'job.configured': return event > checkpoint;
    case 'job.delivered': case 'job.cancelled': return event >= checkpoint;
    default: return false;
  }
}
/** J9: the replayed events of the pending late-attach trip have drained: the processed point reached nextEventSeq − 1. */
function drained(session: SessionState): boolean {
  return session.pendingAttach !== null && BigInt(session.processedThrough) >= BigInt(session.pendingAttach.nextEventSeq) - 1n;
}
/** The most effects an attach adds of its own: the trip.open and two cause intervals. */
const ATTACH_OWN_EFFECTS = 3;
/**
 * J9: the late-attach trip is due once the replayed events drained while the slot is idle. The slot's queued lifecycle
 * effects (such as the restart close of an earlier session's trip) go first in the same command, so the attach waits
 * while they would not fit beside its own effects; a later event or gap commit drains them.
 */
function attachDue(session: SessionState, slot: GameSlot): boolean {
  return drained(session) && slot.trip === null && slot.pending.length <= MAX_EFFECTS - ATTACH_OWN_EFFECTS;
}
/**
 * J9: drops the pending late-attach trip when it can no longer open correctly:
 * - the replayed events have drained and a trip is open, which tracks the game (for example an identical replayed
 *   job.configured opened it, `opened-before-attach`);
 * - `ended`: a live item (at or after the checkpoint's nextEventSeq) contradicts the checkpoint's job: a live
 *   `job.cleared`, `job.delivered` or `job.cancelled`, or a gap that hides live events (PR-7 review round 1).
 * A live item reaches the reducer with an attach still pending only when the attach was deferred because the queued
 * lifecycle effects did not fit; any other live item (a fine, a pause) leaves the job as the checkpoint showed it.
 * stepEvent also drops it at a replayed event that shows the checkpoint stale and ends its job (endsStaleCheckpointJob).
 */
function settleAttach(session: SessionState, slot: GameSlot, ended = false) {
  if (ended || (drained(session) && slot.trip !== null)) session.pendingAttach = null;
}
/**
 * ET-016 PR-7 (J9): the late-attach trip the caller must open now with an `attach` input, before the next item of the
 * current connection, or null. Its effects go to the storage command openAttachedTrip with this session, nextEventSeq and
 * job; the caller adopts the stepped state only after storage reports `committed` or `duplicate` (T3).
 */
export function dueAttach(state: TripState): AttachRequest | null {
  const id = state.connection;
  if (id === null || !has(state.sessions, id)) return null;
  const session = state.sessions[id];
  if (!attachDue(session, state.games[session.game])) return null;
  const a = session.pendingAttach!;
  return {pluginSessionId: id, nextEventSeq: a.nextEventSeq, job: structuredClone(a.job),...(session.profileChangePending?{profileChange:true}:{})};
}
/**
 * Opens the due late-attach trip (J9): partial, with a `late-attach` not-connected interval from the checkpoint and a
 * not-merged continuation when the last trip of this game closed without an outcome and had the same job key. It has
 * no truck or trailer reference until they are configured again (J22, TD-007), starts at the checkpoint's label, capture
 * time, game mode and load window, and is identified by attachTripUuidFor. The slot's queued lifecycle effects go first
 * (attachDue guarantees they fit), so an earlier trip's restart close precedes the new trip; queued annotations wait for
 * the next event or gap commit.
 */
function stepAttach(state: TripState, receivedUtcMs: number): TripStepResult {
  const id = state.connection;
  if (id === null || !has(state.sessions, id)) return {ok: false, code: 'UNKNOWN_SESSION'};
  if (!attachDue(state.sessions[id], state.games[state.sessions[id].game])) return {ok: false, code: 'ORDER_VIOLATION'};
  const draft = structuredClone(state), session = draft.sessions[id], slot = draft.games[session.game], a = session.pendingAttach!;
  session.pendingAttach = null; session.profileChangePending=false;
  const uuid = attachTripUuidFor(id, a.nextEventSeq), label = a.labelUtcMs ?? receivedUtcMs, at = {source: 'checkpoint', nextEventSeq: a.nextEventSeq};
  const causes: CompletenessInterval[] = [{kind: 'not-connected', detail: {cause: 'late-attach', ...at}}];
  const continuation = slot.continuation;
  if (continuation !== null && continuation.jobKey !== null && continuation.jobKey === a.key) {
    causes.push({kind: 'discontinuity', detail: {cause: continuation.cause, continuationOf: continuation.tripUuid, decision: 'not-merged', ...at}});
  }
  slot.continuation = null;
  session.untrackedJob = null;
  // The checkpoint is the session's latest labelled point now, so a later gap close uses its label (T15), not a receipt label.
  session.lastUtcMs = label; session.lastMonotonicNs = a.monotonicNs; session.clockId = a.clockId;
  const effects: TripEffect[] = [...slot.pending.splice(0), {kind: 'trip.open', tripUuid: uuid, game: session.game, gameMode: modeOf(a.gameMode), jobConfiguration: 'this-event',
    recordingCompleteness: 'partial', startedUtcMs: label}];
  for (const interval of causes) effects.push({kind: 'completeness.add', interval: {tripUuid: uuid, ...interval}});
  slot.trip = {
    ...(session.profileScope?{profileScope:session.profileScope}:{}),tripUuid: uuid, pluginSessionId: id, jobKey: a.key, jobEventSeq: null, phase: 'active', reloadEventSeq: null, loadCheck: a.simulation === 'running' ? null : 'before-start', loadCoverage: null,
    completeness: 'partial', gameMode: modeOf(a.gameMode), gameModeAmbiguous: false, startedUtcMs: label, startedMonotonicNs: a.monotonicNs, clockId: a.clockId,
    market: plain(a.job.market), cargoLoaded: plain(a.job.cargoLoaded), plannedDistance: plain(a.job.plannedDistance), expectedIncome: plain(a.job.expectedIncome),
    truckKey: null, trailerKeys: new Array<null>(TRAILER_SLOTS).fill(null),
    fines: emptyMoney(), finesBeforeLoaded: emptyMoney(), tolls: emptyMoney(), transfers: emptyMoney(), accounting: newAccounting()
  };
  return {ok: true, state: draft, effects};
}

function stepDisconnected(state: TripState): TripStepResult {
  if (state.connection === null) return {ok: true, state, effects: []};
  const draft = structuredClone(state), session = draft.sessions[draft.connection!];
  draft.connection = null;
  if (session !== undefined) {
    session.emptyJobObserved=false;
    session.prestartBlocked=true;
    // A pending late-attach trip belongs to this connection's checkpoint; the next connection's checkpoint decides again.
    // The checkpoint's untracked job is kept: the job is still likely active, and the next checkpoint replaces or clears it.
    session.pendingAttach = null; session.checkpointJob = null;
    settleReconnect(session, draft.games[session.game]);
    const undecided = session.reconnect, trip = draft.games[session.game].trip, last = session.lastReading, run = session.runClock;
    session.reconnect = null;
    if (undecided !== null) {
      const {endNs: _endNs, through: _through, read, ...loss} = undecided;
      void _endNs; void _through;
      // Readings taken meanwhile were counted on their own, so the step across the whole loss is not (docs/trips.md).
      session.disconnected = {...loss, undecided: true, active: loss.active && read === null};
    } else session.disconnected = {utcMs: session.lastUtcMs, ...(session.lastMonotonicNs === null && last !== null ? last.capture : {monotonicNs: session.lastMonotonicNs, clockId: session.clockId}),
      tripUuid: trip?.tripUuid ?? null, openedEventSeq: null, reading: last, active: trip !== null && trip.phase === 'active' && trip.accounting.lastReading === 'active',
      // A reading can lag the events, so the time runs when either of them says so.
      runClock: run === null ? null : {...run, running: run.running || session.simulation === 'running'}, undecided: false};
    // The next connection starts its own readings; only a short connection loss is bridged (T16).
    session.lastReading = null; session.connectionSinceNs = null; session.runClock = null; session.gameTimeWindow = null; session.jumpEpisode = null; session.bridge = null;
    delete session.roadsidePause;
  }
  return {ok: true, state: draft, effects: []};
}

/** A game-time jump at a reading: a new episode, or an episode that grew by a fast advance (T17). */
type GameJump = GameTimeJump & {grows: 'new' | 'extend'};
/**
 * One reading of the current connection (T16, T17). It changes only state: distance, fuel and refuels accumulate on
 * the open trip, and annotations or a reading-hole downgrade wait for the game's next commit carrier.
 */
function stepReading(state: TripState, sample: StepSample & {utcMs?: number}, currentJob?: JobConfiguration | null,profileScope?:string): TripStepResult {
  const id = sample.source.pluginSessionId;
  if (state.connection !== id || !has(state.sessions, id) || state.sessions[id].game !== sample.source.game) return {ok: false, code: 'UNKNOWN_SESSION'};
  const draft = structuredClone(state), session = draft.sessions[id], slot = draft.games[session.game], next = readingPoint(sample), prev = session.lastReading;
  const oldScope=slot.trip?.profileScope ?? session.profileScope;
  if(profileScope!==undefined){
    if(oldScope!==undefined && oldScope!==profileScope && slot.trip!==null){
      const previous=slot.trip,totals=accountingUpdate(previous.tripUuid,previous.accounting);if(totals)slot.pending.push(totals);
      const ended=Math.max(previous.startedUtcMs,next.utcMs ?? session.lastUtcMs ?? previous.startedUtcMs);
      slot.pending.push({kind:'trip.close',tripUuid:previous.tripUuid,outcome:'none',closeReason:'different-job',recordingCompleteness:'partial',endedUtcMs:ended,profileChange:true});
      slot.lastClosed=closedFrom(previous,{outcome:'none',closeReason:'different-job',endedUtcMs:ended,endedMonotonicNs:null,completeness:'partial'});
      slot.trip=null;slot.continuation=null;session.profileChangePending=true;session.untrackedJob=previous.jobKey===null?null:{key:previous.jobKey,source:'recovery'};
    }
    session.profileScope=profileScope;if(slot.trip)slot.trip.profileScope=profileScope;
  }
  if (currentJob !== undefined && session.attachedFromEventSeq !== null && BigInt(session.processedThrough) >= BigInt(session.attachedFromEventSeq) - 1n) {
    if (currentJob === null) {session.pendingAttach = null; session.checkpointJob = null;}
    else if (slot.trip === null && (session.untrackedJob?.source === 'gap' || session.untrackedJob?.source === 'recovery')) {
      session.pendingAttach = {nextEventSeq: (BigInt(session.processedThrough) + 1n).toString(), key: jobKey(currentJob), job: structuredClone(currentJob),
        labelUtcMs: next.utcMs ?? session.lastUtcMs, monotonicNs: next.capture.monotonicNs, clockId: next.capture.clockId,
        gameMode: session.gameMode, simulation: next.simulation, configurationRevision: sample.state.configurationRevision};
      if(session.profileChangePending && slot.lastClosed?.tripUuid===attachTripUuidFor(id,session.pendingAttach.nextEventSeq))session.pendingAttach=null;
      else session.untrackedJob = {key: jobKey(currentJob), source: 'checkpoint'};
    }
  }
  if (session.firstReplay && !session.firstReplay.read) {
    if (next.capture.clockId === session.clockId) session.firstReplay.read = next;
    else delete session.firstReplay;
  }
  if (session.reconnect !== null && session.reconnect.read === null) {
    if (session.reconnect.runClock.clockId === next.capture.clockId) session.reconnect.read = next;
    else { recordLoss(session, slot, session.reconnect, 'source-clock-changed'); session.reconnect = null; }
  }
  if (session.bridge !== null) { recordBridge(slot, session.bridge, next); session.bridge = null; }
  session.connectionSinceNs ??= next.capture.monotonicNs;
  // The game-time window and the running time belong to the session's readings, whatever trip is open.
  const advanced = advanceGameTime(session.gameTimeWindow, prev, next), episode = session.jumpEpisode;
  session.gameTimeWindow = advanced.window;
  // A detected jump starts an episode; while it holds, the episode grows only by fast advances (isFastAdvance).
  const jump: GameJump | null = advanced.jump === null ? null : episode === null ? {...advanced.jump, grows: 'new'}
    : isFastAdvance(episode.lastNs, episode.lastMinutes, next) ? {...advanced.jump, grows: 'extend'} : null;
  const hole = prev !== null && session.runClock !== null && isReadingHole(session.runClock, next);
  let annotated: string | null = null;
  let relocated = false;
  const trip = slot.trip;
  if (trip !== null && trip.pluginSessionId === id) {
    if (trip.loadCoverage !== null && trip.loadCoverage.start === null && next.gameTime.minutes !== null) trip.loadCoverage.start = {...next.gameTime, minutes: next.gameTime.minutes};
    const acc = trip.accounting;
    // A step belongs to the trip only when its earlier reading was taken while the trip was open; it counts towards
    // distance and fuel only when the trip was active at both readings.
    if (prev !== null && acc.lastReading !== 'none') {
      if (hole) queueHole(slot, trip, prev, next, session.connectionSinceNs);
      if (acc.lastReading === 'active' && trip.phase === 'active') {
        const step = classifyStep(prev, next, session.lastTransfer);
        const pause = session.roadsidePause;
        const meters = !hole && pause && (currentJob === undefined || currentJob !== null && jobKey(currentJob) === trip.jobKey)
          ? roadsideRelocation(pause, prev, next, step) : null;
        if (meters !== null) {
          relocated = true;
          accountStep(slot, trip, session, prev, next, {...step, positionJump: null}, null);
          queueAnnotations(slot, [readingNote(trip.tripUuid, next, {cause: 'possible-roadside-assistance',
            fromMinutes: prev.gameTime.minutes, toMinutes: next.gameTime.minutes, meters})]);
          // Normal driving must start a new time window so it cannot rediscover this already explained jump.
          session.gameTimeWindow = advanceGameTime(null, null, next).window;
        } else {
          accountStep(slot, trip, session, prev, next, step, jump);
          if (jump !== null) annotated = trip.tripUuid;
        }
      }
    }
    // A refuel episode continues only over counted steps: after a step that is not counted (the first reading of a
    // connection, an opening, a clear) the next refuel starts a new episode.
    if (prev === null || acc.lastReading !== 'active' || trip.phase !== 'active') acc.refuelling = false;
    acc.lastReading = trip.phase === 'active' ? 'active' : 'open';
  }
  if (next.simulation === 'running') delete session.roadsidePause;
  session.jumpEpisode = relocated || advanced.jump === null ? null : jump === null ? episode
    : {tripUuid: annotated ?? (jump.grows === 'extend' ? episode?.tripUuid ?? null : null), lastNs: next.capture.monotonicNs, lastMinutes: next.gameTime.minutes!};
  session.lastReading = next; session.runClock = startRunClock(next);
  if (session.lastMonotonicNs === null || BigInt(next.capture.monotonicNs) >= BigInt(session.lastMonotonicNs)) session.simulation = next.simulation;
  settleReconnect(session, slot);
  return {ok: true, state: draft, effects: []};
}
/** Records the odometer change across a connection hole in its not-connected interval, while that interval still waits. */
function recordBridge(slot: GameSlot, bridge: NonNullable<SessionState['bridge']>, next: ReadingPoint) {
  for (let i = slot.pending.length - 1; i >= 0; i--) {
    const effect = slot.pending[i];
    if (effect.kind === 'completeness.add' && effect.interval.tripUuid === bridge.tripUuid && effect.interval.detail?.cause === 'disconnected') {
      effect.interval.detail = {...effect.interval.detail, odometerDeltaM: odometerDeltaM(bridge.before, next)};
      return;
    }
  }
}
function readingNote(tripUuid: string, next: ReadingPoint, detail: Record<string, unknown>): TripEffect {
  return annotation(tripUuid, {...detail, atMonotonicNs: next.capture.monotonicNs});
}
/**
 * This trip's latest waiting annotation of `cause`, wherever it waits: the episode still growing in place. Annotations
 * leave in order, so an annotation of an earlier episode cannot still wait once a later one was sent.
 */
function waitingNote(slot: GameSlot, tripUuid: string, cause: string): Extract<TripEffect, {kind: 'completeness.add'}> | undefined {
  for (let i = slot.pendingAnnotations.length - 1; i >= 0; i--) {
    const effect = slot.pendingAnnotations[i];
    if (effect.kind === 'completeness.add' && effect.interval.tripUuid === tripUuid && effect.interval.detail?.cause === cause) return effect;
  }
  return undefined;
}
/** Accumulates one counted step on the active trip and annotates its discontinuities (T13, T16, T17). */
function accountStep(slot: GameSlot, trip: OpenTrip, session: SessionState, prev: ReadingPoint, next: ReadingPoint, step: ReadingStep, jump: GameJump | null) {
  const {refuel} = accumulate(trip.accounting, step), notes: TripEffect[] = [];
  const odometer = step.odometer;
  if (odometer.kind === 'discontinuity' && (odometer.cause === 'odometer-regressed' || odometer.cause === 'odometer-jump') && prev.odometer.state === 'value' && next.odometer.state === 'value') {
    notes.push(readingNote(trip.tripUuid, next, {cause: odometer.cause, deltaM: next.odometer.value.meters - prev.odometer.value.meters}));
  }
  if (jump !== null) {
    // One game-time jump is one annotation while it keeps growing: its end and label follow the jump. Once the
    // annotation has been sent, a jump that still continues gets a new one marked `continues`, starting where the sent
    // one ended, so the ranges never overlap.
    const episode = session.jumpEpisode, continuing = jump.grows === 'extend' && episode?.tripUuid === trip.tripUuid;
    const from = continuing ? {ns: episode.lastNs, minutes: episode.lastMinutes} : {ns: jump.fromNs, minutes: jump.fromMinutes};
    const label = jumpLabel(session.lastTransfer, from.ns, next, 'possible-sleep');
    const waiting = continuing ? waitingNote(slot, trip.tripUuid, 'game-time-jump') : undefined;
    const stationary=step.odometer.kind==='continuous' && step.odometer.meters===0 && !step.boundary && prev.position && next.position
      && Math.hypot(prev.position.x-next.position.x,prev.position.y-next.position.y,prev.position.z-next.position.z)<=0.05
      && prev.speedMps!==null && prev.speedMps!==undefined && next.speedMps!==null && next.speedMps!==undefined
      && Math.max(Math.abs(prev.speedMps),Math.abs(next.speedMps))<=0.05;
    if (waiting !== undefined) {
      const detail = waiting.interval.detail!;
      waiting.interval.detail = {...detail, toMinutes: jump.toMinutes, lastAtMonotonicNs: next.capture.monotonicNs, ...(label === 'crossing' ? {label} : {})};
      if(!stationary)delete waiting.interval.detail.stationary;
    } else notes.push(readingNote(trip.tripUuid, next, {cause: 'game-time-jump', label, fromMinutes: from.minutes, toMinutes: jump.toMinutes,
      ...(continuing ? {continues: true} : {}),...(stationary?{stationary:true}:{})}));
  }
  if (step.positionJump !== null) {
    notes.push(readingNote(trip.tripUuid, next, {cause: 'position-jump', label: jumpLabel(session.lastTransfer, prev.capture.monotonicNs, next, 'possible-teleport'), meters: step.positionJump.meters}));
  }
  if (refuel !== null && prev.fuel.state === 'value' && next.fuel.state === 'value') {
    // A continuation shares only its baseline with the preceding annotation. Each measured increase belongs to one chunk.
    const waiting = refuel.episode ? undefined : waitingNote(slot, trip.tripUuid, 'refuel');
    const readings = waiting?.interval.detail?.refuelReadings as [string, number][] | undefined;
    const end: [string, number] = [next.capture.monotonicNs, next.fuel.value];
    if (waiting !== undefined && readings && readings.length < REFUEL_READING_LIMIT && readings.at(-1)?.[0] === prev.capture.monotonicNs) {
      const detail = waiting.interval.detail!;
      readings.push(end);
      waiting.interval.detail = {...detail, addedLiters: (detail.addedLiters as number) + refuel.addedLiters, lastAtMonotonicNs: next.capture.monotonicNs};
    } else {
      const powertrain = liveTruckPowertrain(session.game, next.truck);
      notes.push({kind: 'completeness.add', interval: {tripUuid: trip.tripUuid, kind: 'discontinuity',
        ...(next.utcMs === null ? {} : {startUtcMs: next.utcMs}),
        detail: {annotation: true, cause: 'refuel', addedLiters: refuel.addedLiters, powertrain, atMonotonicNs: next.capture.monotonicNs,
          readingClock: next.capture.clockId, readingGameClock: next.gameTime.clockId,
          refuelReadings: [[prev.capture.monotonicNs, prev.fuel.value], end], ...(refuel.episode ? {} : {continues: true})}}});
    }
  }
  queueAnnotations(slot, notes);
}
/** At most this many reading-hole intervals of one trip wait for a carrier; a further hole extends the last one. */
const MAX_WAITING_HOLES = 4;
/**
 * Queues a reading hole of the open trip (T17): it makes the trip partial with a `sample-loss` interval between the two
 * readings. A hole that starts where the last waiting one ended extends it; beyond MAX_WAITING_HOLES waiting holes, a
 * further one extends the last one too and marks that the interval now includes readings (`includesReadings`). Only
 * holes of the current connection (from `sinceNs` on) count, so no interval is ever extended across a disconnection.
 */
function queueHole(slot: GameSlot, trip: OpenTrip, prev: ReadingPoint, next: ReadingPoint, sinceNs: string | null) {
  let waiting = 0, last: Extract<TripEffect, {kind: 'completeness.add'}> | undefined;
  for (const effect of slot.pending) {
    if (effect.kind === 'completeness.add' && effect.interval.tripUuid === trip.tripUuid && effect.interval.detail?.cause === 'reading-hole' &&
      effect.interval.sourceClockId === next.capture.clockId && sinceNs !== null && effect.interval.startMonotonicNs !== undefined && BigInt(effect.interval.startMonotonicNs) >= BigInt(sinceNs)) { waiting += 1; last = effect; }
  }
  const contiguous = last?.interval.endMonotonicNs === prev.capture.monotonicNs;
  if (last !== undefined && last.interval.sourceClockId === next.capture.clockId && (contiguous || waiting >= MAX_WAITING_HOLES)) {
    const {startUtcMs, endUtcMs: _end, detail, ...rest} = last.interval;
    void _end;
    const utc = startUtcMs !== undefined && next.utcMs !== null && next.utcMs >= startUtcMs ? {startUtcMs, endUtcMs: next.utcMs} : {};
    last.interval = {...rest, ...utc, endMonotonicNs: next.capture.monotonicNs,
      detail: {...detail, holes: (typeof detail?.holes === 'number' ? detail.holes : 1) + 1, ...(contiguous ? {} : {includesReadings: true})}};
    return;
  }
  const utc = prev.utcMs !== null && next.utcMs !== null && next.utcMs >= prev.utcMs ? {startUtcMs: prev.utcMs, endUtcMs: next.utcMs} : {};
  queueDowngrade(slot, trip, {kind: 'sample-loss', ...utc, startMonotonicNs: prev.capture.monotonicNs, endMonotonicNs: next.capture.monotonicNs,
    sourceClockId: next.capture.clockId, detail: {cause: 'reading-hole'}});
}
/** Queues a partial downgrade and a missing or discontinuous interval for an open trip outside a commit carrier. */
function queueDowngrade(slot: GameSlot, trip: OpenTrip, interval: Omit<CompletenessInterval, 'tripUuid'>) {
  if (trip.completeness !== 'partial') { slot.pending.push({kind: 'trip.update', tripUuid: trip.tripUuid, set: {recordingCompleteness: 'partial'}}); trip.completeness = 'partial'; }
  slot.pending.push({kind: 'completeness.add', interval: {tripUuid: trip.tripUuid, ...interval}});
}
