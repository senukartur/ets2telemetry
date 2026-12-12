// The trip recorder in the protocol v1 ingestion pipeline (ET-015a PR-2; R2, R5-R9): V1Ingestion with fake sockets and
// fake timers, DurableDelivery and TripRecorderSink, over an async adapter of the first-insert storage model in
// tests/shared/trip-replay.ts, which throws on any storage-rule violation. Messages are built from the shared protocol
// v1 fixtures by tests/shared/trip-messages.ts. Expected effects and rows are written by hand from docs/trips.md,
// docs/storage.md and the decisions R1-R17 (DESIGN-DECISIONS.md); none is read back from the code under test (REG-001,
// REG-003, REG-004, REG-006, REG-007, REG-011). Real commits through the storage worker are in tests/storage.
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {decodePayload, encodeFrame, type ClientMessage, type ServerMessage, type SourceIdentity} from '../../packages/contracts/src/protocol-v1';
import type {
  AttachInput, AttachResult, CommitResult, CompletenessInterval, CompletenessOptions, EventRow, Result, SampleAppendOptions, SampleAppendResult, SampleInput, StorageErrorCode, TripEffect, TripList, TripPage,
  TripRecord, ResolveMembershipsInput, ResolveMembershipsResult
} from '../../packages/storage/src/api';
import type {ProfileObservation} from '../../packages/telemetry-core/src/trips/continuation';
import {storageError} from '../../packages/storage/src/errors';
import {canonicalJson} from '../../packages/telemetry-core/src/index';
import {newHardModeDetails, unknownHardMode} from '../../packages/telemetry-core/src/hard-mode';
import type {JournalTripDetail} from '../../packages/contracts/src/journal';
import type {CoverageMessage, DurableSink, WelcomeMessage} from '../../apps/desktop/src/durable-sink';
import type {TelemetrySocket} from '../../apps/desktop/src/native-pipe-client';
import {RECORDER_FAILURE_CLASS, TripRecorderSink, reconnectRefusalLog, type TripRecorderClient} from '../../apps/desktop/src/trip-recorder';
import {V1Ingestion, type V1IngestionOptions, type V1SourceState} from '../../apps/desktop/src/v1-ingestion';
import {failureClass} from '../../apps/desktop/src/durable-sink';
import {BASE_UTC, ETS2_A, ETS2_B, RECEIVED_UTC, Script, job, r} from '../shared/trip-messages';
import {TripStorageModel} from '../shared/trip-replay';

const ENDPOINT = '\\\\.\\pipe\\ETS2Telemetry-SYNTHETIC-TEST-v1-1-00000000-0000-4000-8000-000000000000';
/** The T4 trip UUID, written independently of the reducer with node:crypto. */
const uuid = (session: string, eventSeq: string) => {
  const h = createHash('sha256').update(`ets2telemetry-trip-v1:${session}:${eventSeq}`, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};
const ok = <T>(value: T): Promise<Result<T>> => Promise.resolve({ok: true, value});
/** The source second of a capture time, floor(ns / 1e9) (H3). */
const second = (ns: string) => (BigInt(ns) / 1_000_000_000n).toString();
const UNKNOWN_MODE = {mode: 'unknown', method: 'none', confidence: 'none'} as const;

class FakeSocket extends EventEmitter implements TelemetrySocket {
  readonly sent: ClientMessage[] = []; destroyed = false; authority?: SourceIdentity; completion?: Promise<void>;
  write(bytes: Uint8Array) { this.sent.push(decodePayload(bytes.subarray(4), 'client') as ClientMessage); }
  destroy() { this.destroyed = true; }
  /** Each message arrives in its own read, as the broker relays one frame per credit. */
  feed(...messages: ServerMessage[]) { for (const m of messages) this.emit('data', encodeFrame(m)); }
  get hello() { const h = this.sent[0]; if (h?.kind !== 'hello') throw new Error('hello expected'); return h.data; }
  get acks() { return this.sent.flatMap(m => m.kind === 'ack' ? [m.data.throughEventSeq] : []); }
}

/**
 * The recorder's storage: an async adapter over TripStorageModel (coverage, first-insert effects, every trip rule) that
 * keeps the committed event rows for the cold-start reads and the session-level intervals of recordCompleteness, with
 * storage's `ifAbsent` comparison (trip reference, kind, first and last eventSeq, canonical detail). Commits can be held
 * or scripted to fail; every attempt is logged with its effects before the outcome.
 */
class ModelStorage implements TripRecorderClient {
  readonly baselines: unknown[]=[];
  recordTrailerBaseline(input:{message:unknown}) {this.baselines.push(input.message);return ok(undefined);}
  readonly model = new TripStorageModel();
  readonly attempts: {eventSeq: string; effects: TripEffect[]}[] = [];
  readonly violations: string[] = [];
  readonly intervals: {pluginSessionId: string; interval: CompletenessInterval}[] = [];
  /** Scripted failures of the next commits of an item, keyed by its last eventSeq. */
  readonly failures = new Map<string, StorageErrorCode[]>();
  /** Hold the first commit of the item ending at this eventSeq until `release`. */
  holdAt?: string;
  /** ET-015b: scripted failures of the next appendSamples calls, and every sample write in order (`samples <seconds>` or `loss <count>`). */
  readonly sampleFailures: StorageErrorCode[] = [];
  /** Scripted failures of the next `sample-loss` recordCompleteness calls (review pass 1). */
  readonly lossFailures: StorageErrorCode[] = [];
  readonly sampleWrites: string[] = [];
  readonly sampleOptions: unknown[] = [];
  private readonly held: (() => void)[] = [];
  private readonly rows = new Map<string, EventRow[]>();
  get holding(): number { return this.held.length; }
  release(): void { this.held.shift()?.(); }
  upsertSession(input: {message: unknown}) {
    const welcome = input.message as WelcomeMessage;
    this.model.openSession(welcome.source.pluginSessionId, welcome.source.game);
    return ok({created: !this.rows.has(welcome.source.pluginSessionId), committedThroughEventSeq: this.model.committedThrough(welcome.source.pluginSessionId)});
  }
  appendSamples(pluginSessionId: string, rows: SampleInput[], options?: SampleAppendOptions): Promise<Result<SampleAppendResult>> {
    this.sampleOptions.push(options);
    const failure = this.sampleFailures.shift();
    if (failure) return Promise.resolve({ok: false, error: storageError(failure)});
    const value = this.model.appendSamples(pluginSessionId, rows, options);
    this.sampleWrites.push(`samples ${rows.map(row => second(row.monotonicNs)).join(',')}`);
    return ok(value);
  }
  committedThrough(pluginSessionId: string) { return ok(this.model.committedThrough(pluginSessionId)); }
  /** ET-016 PR-7: every attach is logged with its effects; `attachFailures` scripts the next outcomes. */
  readonly attaches: AttachInput[] = [];
  readonly attachFailures: StorageErrorCode[] = [];
  openAttachedTrip(input: AttachInput): Promise<Result<AttachResult>> {
    this.attaches.push(structuredClone(input));
    const failure = this.attachFailures.shift();
    if (failure) return Promise.resolve({ok: false, error: storageError(failure)});
    return ok({status: this.model.openAttachedTrip(input)});
  }
  commitEvent(input: {message: unknown; effects?: TripEffect[]}) { return this.commit(input.message as CoverageMessage, input.effects); }
  commitGap(input: {message: unknown; effects?: TripEffect[]}) { return this.commit(input.message as CoverageMessage, input.effects); }
  private async commit(m: CoverageMessage, effects: TripEffect[] = []): Promise<Result<CommitResult>> {
    const session = m.source.pluginSessionId, last = m.kind === 'event' ? m.data.eventSeq : m.data.lastEventSeq;
    this.attempts.push({eventSeq: last, effects: structuredClone(effects)});
    if (this.holdAt === last) { this.holdAt = undefined; await new Promise<void>(resolve => this.held.push(resolve)); }
    const failure = this.failures.get(last)?.shift();
    if (failure) return {ok: false, error: storageError(failure)};
    const before = this.model.committedThrough(session);
    try {
      const status = m.kind === 'event' ? this.model.commitEvent(m, effects) : this.model.commitGap(m, effects);
      if (m.kind === 'event' && status === 'committed') {
        const rows = this.rows.get(session) ?? [];
        rows.push({eventSeq: m.data.eventSeq, type: m.data.record.type, occurred: m.data.occurred, record: m.data.record, firstRedelivered: m.data.redelivered, protocolMinor: 0, committedUtcMs: 0});
        this.rows.set(session, rows);
      }
      return {ok: true, value: {status, committedThroughEventSeq: this.model.committedThrough(session), ...(m.kind === 'gap' ? {previouslyCoveredThrough: before} : {})}};
    } catch (error) { this.violations.push(String(error)); throw error; }
  }
  recordCompleteness(pluginSessionId: string, interval: CompletenessInterval, options?: CompletenessOptions): Promise<Result<undefined>> {
    const lossFailure = interval.kind === 'sample-loss' ? this.lossFailures.shift() : undefined;
    if (lossFailure) return Promise.resolve({ok: false, error: storageError(lossFailure)});
    const same = (a: CompletenessInterval) => (a.tripUuid ?? null) === (interval.tripUuid ?? null) && a.kind === interval.kind && a.firstEventSeq === interval.firstEventSeq &&
      a.lastEventSeq === interval.lastEventSeq && canonicalJson(a.detail ?? null) === canonicalJson(interval.detail ?? null);
    if (!(options?.ifAbsent && this.intervals.some(i => i.pluginSessionId === pluginSessionId && same(i.interval)))) this.intervals.push({pluginSessionId, interval: structuredClone(interval)});
    if (interval.kind === 'sample-loss') this.sampleWrites.push(`loss ${String(interval.detail?.count)}`);
    return ok(undefined);
  }
  listTrips(page: TripPage = {}): Promise<Result<TripList>> {
    const trips = this.model.trips.filter(t => (page.game === undefined || t.game === page.game) && (page.outcome === undefined || t.outcome === page.outcome))
      .map(t => ({...structuredClone(t), createdUtcMs: 0, updatedUtcMs: 0}) as TripRecord);
    return ok({trips, nextCursor: null});
  }
  getEvent(pluginSessionId: string, eventSeq: string) { return ok(this.rows.get(pluginSessionId)?.find(row => row.eventSeq === eventSeq)); }
  listEvents(pluginSessionId: string, page: {afterEventSeq?: string; limit?: number} = {}) {
    const after = BigInt(page.afterEventSeq ?? '0');
    return ok((this.rows.get(pluginSessionId) ?? []).filter(row => BigInt(row.eventSeq) > after).slice(0, page.limit ?? 500));
  }
}

it.each(['504', '503'])('uses only stored unacknowledged events below checkpoint nextEventSeq=%s', async nextEventSeq => {
  const storage = new ModelStorage(), script = new Script(ETS2_A), recorder = new TripRecorderSink(storage);
  const checkpoint = script.checkpoint(job(), 0, {}, '7');
  checkpoint.data.status.delivery.ackedThroughEventSeq = '2';
  checkpoint.data.status.delivery.nextEventSeq = nextEventSeq;
  const rows = Array.from({length: 503}, (_, i): EventRow => ({
    eventSeq: String(i + 1), type: i === 1 || i === 502 ? 'job.delivered' : 'simulation.started',
    occurred: {configurationRevision: '7'}, record: {}, firstRedelivered: false, protocolMinor: 0, committedUtcMs: 0
  }));
  vi.spyOn(storage, 'upsertSession').mockImplementation(() => ok({created: false, committedThroughEventSeq: '503'}));
  const reads = vi.spyOn(storage, 'listEvents').mockImplementation((_session, {afterEventSeq = '0', limit = 500} = {}) =>
    ok(rows.filter(row => Number(row.eventSeq) > Number(afterEventSeq)).slice(0, limit)));
  await recorder.openSession(script.welcome());
  expect(await recorder.checkpoint(checkpoint)).toEqual({ok: true, value: undefined});
  expect(recorder.observe(checkpoint, {receivedUtcMs: RECEIVED_UTC}).ok).toBe(true);
  expect(reads.mock.calls.map(([, page]) => page?.afterEventSeq)).toEqual(nextEventSeq === '504' ? ['2', '502'] : ['2']);
  expect(recorder.attach.due()).toBe(nextEventSeq === '503');
});

it('records ordinary paused acceptance and delivery without an absence-confirmation handshake',async()=>{
  const storage=new ModelStorage(),s=new Script(ETS2_A),context={receivedUtcMs:RECEIVED_UTC},recorder=new TripRecorderSink(storage);
  expect((await recorder.openSession(s.welcome())).ok).toBe(true);
  expect(recorder.observe(s.checkpoint(null,0,{simulation:'paused'},'1'),context).ok).toBe(true);
  for(const record of [r.started(),r.jobCleared(),r.jobConfigured(),r.started(),r.delivered()]){
    expect((await recorder.commit(s.event(record,{simulation:record.type==='simulation.started'?'running':'paused'}),context)).ok).toBe(true);
  }
  const effects=storage.attempts.flatMap(attempt=>attempt.effects);
  expect(effects.filter(effect=>effect.kind==='trip.open')).toHaveLength(1);
  expect(effects.filter(effect=>effect.kind==='trip.close')).toMatchObject([{outcome:'delivered',closeReason:'outcome'}]);
  expect(effects.some(effect=>effect.kind==='completeness.add'&&effect.interval.detail?.cause==='observed-acceptance')).toBe(false);
});

let clock: {ms: number; ns: bigint; utc: number};
let sockets: FakeSocket[];
let logs: [string, unknown][];
let states: V1SourceState[];
let ingestion: V1Ingestion | undefined;
beforeEach(() => { vi.useFakeTimers(); clock = {ms: 0, ns: 2_000_000_000_000n, utc: 1_850_000_000_000}; sockets = []; logs = []; states = []; });
afterEach(async () => { await ingestion?.stop(); ingestion = undefined; vi.useRealTimers(); });
/** One service lifetime: a new recorder over `storage` (or the given sink) and a new ingestion of the synthetic endpoint. */
function start(storage: ModelStorage, sink?: DurableSink, options: V1IngestionOptions = {}) {
  const recorder = new TripRecorderSink(storage);
  ingestion = new V1Ingestion({now: () => clock.ms, nowNs: () => clock.ns, utcNow: () => clock.utc, connect: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    sink: sink ?? recorder, diagnose: (event, facts) => logs.push([event, facts]), onState: s => states.push(s), ...options});
  ingestion.select('synthetic', ENDPOINT);
  return recorder;
}
/** Ends a service lifetime the way the service does: the source, then the storage-commit pipeline. */
async function stopLifetime() { await ingestion!.stop(); ingestion = undefined; }
const latest = () => sockets.at(-1)!;
const connectLatest = () => latest().emit('connect');
const advance = (ms: number) => { clock.ms += ms; return vi.advanceTimersByTimeAsync(ms); };
const settle = () => vi.advanceTimersByTimeAsync(0);
const state = () => ingestion!.current;

describe('ET-015a trip recorder in the v1 ingestion pipeline', () => {
  it('classifies every recorder code as unavailable (R7)', () => {
    expect(RECORDER_FAILURE_CLASS).toEqual({TRIP_ORDER_VIOLATION: 'unavailable', TRIP_COVERAGE_MISMATCH: 'unavailable', TRIP_UNKNOWN_SESSION: 'unavailable'});
    for (const code of ['TRIP_ORDER_VIOLATION', 'TRIP_COVERAGE_MISMATCH', 'TRIP_UNKNOWN_SESSION'] as const) expect(failureClass({code})).toBe('unavailable');
    expect(failureClass({code: 'DISK_FULL'})).toBe('retryable');
  });

  it('U1: commits trip.open with job.configured and adopts the trip only after the commit (REG-001, REG-006)', async () => {
    const storage = new ModelStorage(); storage.holdAt = '1';
    const recorder = start(storage); connectLatest();
    const s = new Script(ETS2_A), trip = uuid(ETS2_A, '1');
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.jobConfigured()));
    await settle();
    // The commit is in flight: nothing is adopted or acknowledged yet (T3).
    expect([storage.holding, recorder.view('ets2').phase, latest().acks]).toEqual([1, 'idle', []]);
    // The load alone is an annotation: terminal distance and duration must corroborate coverage before a complete close.
    expect(storage.attempts).toEqual([{eventSeq: '1', effects: [
      {kind: 'trip.open', tripUuid: trip, game: 'ets2', gameMode: UNKNOWN_MODE, jobConfiguration: 'this-event', recordingCompleteness: 'unknown', startedUtcMs: BASE_UTC + 1_000},
      {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'discontinuity', detail: {cause: 'opened-at-load', annotation: true, atEventSeq: '1'}}}]}]);
    storage.release(); await settle();
    expect(recorder.view('ets2')).toMatchObject({phase: 'active', current: {tripUuid: trip, recordingCompleteness: 'unknown', startedUtcMs: BASE_UTC + 1_000}});
    expect(latest().acks).toEqual(['1']);
    expect(storage.model.trips.map(t => [t.tripUuid, t.outcome, t.openedEventSeq, t.recordingCompleteness])).toEqual([[trip, 'open', '1', 'unknown']]);
    expect(storage.violations).toEqual([]);
  });

  it('U2: keeps the state after a retryable failure, so the redelivered item carries the same effects (REG-006, REG-007)', async () => {
    const storage = new ModelStorage(); storage.failures.set('1', ['DISK_FULL']);
    const recorder = start(storage); connectLatest();
    const s = new Script(ETS2_A), trip = uuid(ETS2_A, '1');
    latest().feed(s.welcome(), s.checkpoint(null));
    const job = s.event(r.jobConfigured());
    latest().feed(job);
    await settle();
    expect([latest().destroyed, latest().acks, recorder.view('ets2').phase, state().durable]).toEqual([true, [], 'idle', {state: 'pending', retryCode: 'DISK_FULL'}]);
    expect(logs).toContainEqual(['V1_DURABLE_RETRY', {code: 'DISK_FULL', count: 1}]);
    // The producer redelivers eventSeq 1 on the next connection (A = 0).
    await advance(250); connectLatest(); expect(latest().hello.durableEvents).toBe(true);
    latest().feed(s.welcome(), s.checkpoint(null, 1), s.redeliver(job));
    await settle();
    const opened: TripEffect[] = [
      {kind: 'trip.open', tripUuid: trip, game: 'ets2', gameMode: UNKNOWN_MODE, jobConfiguration: 'this-event', recordingCompleteness: 'partial', startedUtcMs: BASE_UTC + 1_000},
      {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'discontinuity', detail: {cause: 'opened-at-load', atEventSeq: '1'}}}];
    // The same trip.open again, from the kept state. The redelivered configuration lies before the new checkpoint's
    // nextEventSeq (2), so it is replayed from the producer's retention and also gets an opened-before-attach cause
    // (docs/trips.md, "Replayed events"): the consumer has no readings from before it attached.
    const pendingLoad: TripEffect[] = [
      {kind: 'trip.open', tripUuid: trip, game: 'ets2', gameMode: UNKNOWN_MODE, jobConfiguration: 'this-event', recordingCompleteness: 'unknown', startedUtcMs: BASE_UTC + 1_000},
      {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'discontinuity', detail: {cause: 'opened-at-load', annotation: true, atEventSeq: '1'}}}];
    expect(storage.attempts).toEqual([{eventSeq: '1', effects: pendingLoad}, {eventSeq: '1', effects: [...opened,
      {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', detail: {cause: 'opened-before-attach', atEventSeq: '1'}}}]}]);
    expect([latest().acks, recorder.view('ets2').phase]).toEqual([['1'], 'active']);

    // A failure after the trip opened: the redelivery is stepped from the kept state and adds only the reconnection's
    // not-connected interval, queued at the session input and committed with the next carrier (the trip is already partial).
    storage.failures.set('2', ['DISK_FULL']);
    const started = s.event(r.started());
    latest().feed(started); await settle();
    expect(latest().destroyed).toBe(true);
    await advance(250); connectLatest();
    const reconnect = s.welcome();
    latest().feed(reconnect, s.checkpoint(null, 1), s.redeliver(started));
    await settle();
    expect(storage.attempts.slice(2)).toEqual([{eventSeq: '2', effects: []}, {eventSeq: '2', effects: [{kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected',
      // From the last committed item (eventSeq 1, label BASE + 1 s, source time 1,000,999,000,000 ns) to the reconnection's welcome.
      startUtcMs: BASE_UTC + 1_000, startMonotonicNs: '1000999000000', endMonotonicNs: reconnect.capture.monotonicNs, sourceClockId: s.clockId,
      // Both checkpoints report the same truck and odometer, so the change across the hole is 0 m (T16).
      detail: {cause: 'disconnected', odometerDeltaM: 0}}}]}]);
    expect(reconnect.capture.monotonicNs).toBe('1002000000000');
    expect([latest().acks, storage.model.committedThrough(ETS2_A), storage.violations]).toEqual([['2'], '2', []]);
  });

  it('U3: applies readings in stream order behind a commit in flight (T16, REG-001)', async () => {
    const storage = new ModelStorage(); storage.holdAt = '1';
    start(storage); connectLatest();
    const s = new Script(ETS2_A), trip = uuid(ETS2_A, '1');
    const odometer = (value: number) => ({speed:{available:true as const,value:20,unit:'m/s' as const},worldPlacement:{available:true as const,value:{position:{x:value/5,y:0,z:0},orientation:{heading:0,pitch:0,roll:0}}},odometer: {available: true as const, value, unit: 'm' as const}});
    latest().feed(s.welcome(), s.checkpoint(null, 0, odometer(1_000)), s.event(r.jobConfigured()));
    // Both snapshots arrive while job.configured is in flight; they reach the recorder only after its commit.
    latest().feed(s.snapshot(odometer(1_100), 2_000), s.snapshot(odometer(1_250), 2_000), s.event(r.delivered()));
    await settle(); expect(storage.holding).toBe(1);
    storage.release(); await settle();
    // The opening step (1,000 -> 1,100) began before the trip opened, so only 1,100 -> 1,250 counts: 150 m. Both
    // snapshots keep the fixture's 410.5 L, so that step is an unchanged fuel step: fuel used is 0 L, a value (J8).
    expect(storage.attempts[1]).toEqual({eventSeq: '2', effects: [
      {kind: 'trip.update', tripUuid: trip, set: {recordingCompleteness: 'partial'}},
      {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'discontinuity', detail: {cause: 'loaded-job-unverified', atEventSeq: '2'}}},
      {kind: 'event.attribute', tripUuid: trip, attribution: 'trip'},
      {kind: 'trip.update', tripUuid: trip, set: {observedDistanceM: {available: true, value: 150}, fuelUsedL: {available: true, value: 0}}},
      {kind: 'trip.close', tripUuid: trip, outcome: 'delivered', closeReason: 'outcome', outcomeEvent: 'this-event', recordingCompleteness: 'partial', endedUtcMs: BASE_UTC + 6_000}]});
    expect(storage.model.trips.map(t => [t.outcome, t.observedDistanceM, t.fuelUsedL])).toEqual([['delivered', {available: true, value: 150}, {available: true, value: 0}]]);
    expect([latest().acks, storage.violations]).toEqual([['1', '2'], []]);
  });

  it('U4: steps the disconnection at the next session open, so a reconnection marks the trip partial (R6, REG-003)', async () => {
    const storage = new ModelStorage();
    const recorder = start(storage); connectLatest();
    const s = new Script(ETS2_A), trip = uuid(ETS2_A, '2');
    // The start comes first, so the job opens while running and outside a load: the trip is not partial yet.
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.event(r.jobConfigured()));
    await settle();
    expect(recorder.view('ets2').current?.recordingCompleteness).toBe('unknown');
    latest().emit('end');
    await advance(250); connectLatest();
    const reconnect = s.welcome();
    latest().feed(reconnect, s.checkpoint(null), s.event(r.paused(), {simulation: 'paused'}));
    await settle();
    expect(storage.attempts.at(-1)).toEqual({eventSeq: '3', effects: [
      {kind: 'trip.update', tripUuid: trip, set: {recordingCompleteness: 'partial'}},
      // From the last item before the disconnection (eventSeq 2: label BASE + 2 s, source time 1,001,999,000,000 ns).
      {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', startUtcMs: BASE_UTC + 2_000, startMonotonicNs: '1001999000000',
        endMonotonicNs: reconnect.capture.monotonicNs, sourceClockId: s.clockId, detail: {cause: 'disconnected', odometerDeltaM: 0}}}]});
    expect([latest().acks, recorder.view('ets2').current?.recordingCompleteness, storage.violations]).toEqual([['3'], 'partial', []]);
  });

  it('reports why a reconnection was not verified only once its step is adopted (REG-003, REG-006)', async () => {
    const storage = new ModelStorage(), refusals: [string, string][] = [];
    start(storage, new TripRecorderSink(storage, {onReconnectRefused: (game, {reason}) => refusals.push([game, reason])})); connectLatest();
    const s = new Script(ETS2_A);
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.event(r.jobConfigured()));
    await settle();
    latest().emit('end'); await advance(250); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(job(), 0)); await settle();
    expect(refusals).toEqual([['ets2', 'not-paused']]);
    // A paused reconnection that its retained start refuses: the failed commit keeps the state and reports nothing.
    latest().feed(s.event(r.paused(), {simulation: 'paused'}), s.snapshot({simulation: 'paused'}, 5_000)); await settle();
    latest().emit('end'); await advance(250); connectLatest();
    storage.failures.set('4', ['DISK_FULL']);
    const resumed = s.event(r.started());
    latest().feed(s.welcome(), s.checkpoint(job(), 1, {simulation: 'paused'}), s.redeliver(resumed)); await settle();
    expect([latest().destroyed, refusals]).toEqual([true, [['ets2', 'not-paused']]]);
    await advance(1_000); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(job(), 1, {simulation: 'paused'}), s.redeliver(resumed)); await settle();
    expect([latest().destroyed, refusals]).toEqual([false, [['ets2', 'not-paused'], ['ets2', 'disconnected-again'], ['ets2', 'event-not-allowed']]]);
  });

  it.each(['checkpoint-not-paused', 'reading-fuel'] as const)('reports a paused reconnection that its checkpoint message refuses: %s (REG-003)', async reason => {
    const storage = new ModelStorage(), refusals: [string, string][] = [];
    start(storage, new TripRecorderSink(storage, {onReconnectRefused: (game, refused) => refusals.push([game, refused.reason])})); connectLatest();
    const s = new Script(ETS2_A);
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.event(r.jobConfigured()), s.event(r.paused(), {simulation: 'paused'}), s.snapshot({simulation: 'paused'}, 5_000));
    await settle();
    latest().emit('end'); await advance(250); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(job(), 0, reason === 'reading-fuel' ? {simulation: 'paused', fuel: {available: true, value: 1, unit: 'L'}} : {simulation: 'running'}));
    await settle();
    expect(refusals).toEqual([['ets2', reason]]);
  });

  it('logs a refused connection once when a new recorder replays it, and thins out a run of one reason (REG-006)', async () => {
    const storage = new ModelStorage(), rows: unknown[] = [], report = reconnectRefusalLog(facts => rows.push(facts));
    const first = new TripRecorderSink(storage, {onReconnectRefused: report}), s = new Script(ETS2_A), context = {receivedUtcMs: RECEIVED_UTC};
    expect((await first.openSession(s.welcome())).ok).toBe(true);
    expect(first.observe(s.checkpoint(null), context).ok).toBe(true);
    for (const event of [s.event(r.started()), s.event(r.jobConfigured())]) expect((await first.commit(event, context)).ok).toBe(true);
    const savepoint = first.savepoint()!, reconnect = s.welcome();
    expect((await first.openSession(reconnect)).ok).toBe(true);
    const replacement = new TripRecorderSink(storage, {onReconnectRefused: report});
    expect(await replacement.resume(savepoint)).toEqual({ok: true, value: true});
    expect((await replacement.openSession(reconnect)).ok).toBe(true);
    expect(rows).toEqual([{game: 'ets2', reason: 'not-paused', repeats: 1}]);
    for (let n = 2; n <= 40; n++) report('ets2', {reason: 'not-paused', connection: String(n)});
    report('ets2', {reason: 'reading-fuel', connection: 'other'});
    expect(rows.slice(1)).toEqual([...[2, 3, 4, 5, 6, 7, 8, 16, 32].map(repeats => ({game: 'ets2', reason: 'not-paused', repeats})), {game: 'ets2', reason: 'reading-fuel', repeats: 1}]);
  });

  it('U5: resumes a stored open trip at a cold start, awaiting its outcome after a clear (R4, R15, REG-006, REG-004)', async () => {
    const storage = new ModelStorage(), s = new Script(ETS2_A), trip = uuid(ETS2_A, '2');
    start(storage); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.event(r.jobConfigured()), s.event(r.jobCleared()));
    await settle(); expect(latest().acks).toEqual(['1', '2', '3']);
    await stopLifetime();
    // A new service lifetime: the recorder knows nothing and reads the stored open trip as a seed.
    const recorder = start(storage); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.fined()), s.event(r.delivered()));
    await settle();
    expect(storage.attempts.slice(3)).toEqual([
      // The seed resumes partial with consumer-restart; the fine after the clear is free driving (awaiting the outcome).
      {eventSeq: '4', effects: [{kind: 'trip.update', tripUuid: trip, set: {recordingCompleteness: 'partial'}},
        {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', detail: {cause: 'consumer-restart'}}},
        {kind: 'event.attribute', tripUuid: null, attribution: 'free-driving'}]},
      {eventSeq: '5', effects: [{kind: 'event.attribute', tripUuid: trip, attribution: 'trip'},
        {kind: 'trip.close', tripUuid: trip, outcome: 'delivered', closeReason: 'outcome', outcomeEvent: 'this-event', recordingCompleteness: 'partial', endedUtcMs: BASE_UTC + 5_000}]}]);
    expect(storage.model.trips.map(t => [t.tripUuid, t.outcome, t.outcomeEventSeq, t.recordingCompleteness, t.startedUtcMs])).toEqual([[trip, 'delivered', '5', 'partial', BASE_UTC + 2_000]]);
    expect([latest().acks, recorder.view('ets2').lastClosed?.outcome, storage.violations]).toEqual([['4', '5'], 'delivered', []]);
  });

  it('continues a savepoint only while storage has its coverage and its open trip (REG-003, REG-006)', async () => {
    const storage = new ModelStorage(), s = new Script(ETS2_A), trip = uuid(ETS2_A, '2');
    const recorder = start(storage); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.event(r.jobConfigured()));
    await settle();
    const savepoint = recorder.savepoint()!, paused = s.event(r.paused(), {simulation: 'paused'}), started = s.event(r.started());
    const resumed = new TripRecorderSink(storage);
    expect(await resumed.resume(savepoint)).toEqual({ok: true, value: true});
    expect(resumed.view('ets2').current).toMatchObject({tripUuid: trip, recordingCompleteness: 'unknown'});
    // A profile switch closes the trip through an attach, which leaves the event coverage unchanged.
    const listTrips = vi.spyOn(storage, 'listTrips').mockImplementation(() => ok({trips: [], nextCursor: null}));
    const closed = new TripRecorderSink(storage);
    expect(await closed.resume(savepoint)).toEqual({ok: true, value: false});
    expect(closed.view('ets2').current).toBeNull();
    listTrips.mockRestore();
    latest().feed(paused);
    await settle();
    // Storage is ahead by event 3: only the entry that holds event 3 explains it.
    expect(await new TripRecorderSink(storage).resume(savepoint)).toEqual({ok: true, value: false});
    expect(await new TripRecorderSink(storage).resume(savepoint, started)).toEqual({ok: true, value: false});
    expect(await new TripRecorderSink(storage).resume(savepoint, paused)).toEqual({ok: true, value: true});
    expect(storage.violations).toEqual([]);
  });

  it('closes the savepoint\'s connection when the first replayed entry belongs to a newer one (REG-003, REG-006)', async () => {
    const storage = new ModelStorage(), s = new Script(ETS2_A), trip = uuid(ETS2_A, '2'), context = {receivedUtcMs: RECEIVED_UTC};
    const recorder = start(storage); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.event(r.jobConfigured()));
    await settle();
    const resumed = new TripRecorderSink(storage), reconnect = s.welcome();
    expect(await resumed.resume(recorder.savepoint()!)).toEqual({ok: true, value: true});
    expect((await resumed.openSession(reconnect)).ok).toBe(true);
    expect(resumed.observe(s.checkpoint(null), context).ok).toBe(true);
    expect((await resumed.commit(s.event(r.paused(), {simulation: 'paused'}), context)).ok).toBe(true);
    // The interval of U4, where the recorder was never replaced: no consumer-restart.
    expect(storage.attempts.at(-1)).toEqual({eventSeq: '3', effects: [
      {kind: 'trip.update', tripUuid: trip, set: {recordingCompleteness: 'partial'}},
      {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', startUtcMs: BASE_UTC + 2_000, startMonotonicNs: '1001999000000',
        endMonotonicNs: reconnect.capture.monotonicNs, sourceClockId: s.clockId, detail: {cause: 'disconnected', odometerDeltaM: 0}}}]});
    expect(storage.violations).toEqual([]);
  });

  it('marks the Hard Mode checks of the open trip as interrupted once when a savepoint continues (REG-002)', async () => {
    const storage = new ModelStorage(), s = new Script(ETS2_A), trip = uuid(ETS2_A, '2'), context = {receivedUtcMs: RECEIVED_UTC};
    const recorder = start(storage); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.event(r.jobConfigured()));
    await settle();
    const savepoint = recorder.savepoint()!, next = s.event(r.paused(), {simulation: 'paused'});
    const observeHardMode = vi.fn<NonNullable<TripRecorderClient['observeHardMode']>>(() => ok(undefined));
    const interrupted = ['ets2', expect.objectContaining({member: trip, diagnostic: 'session-transition', binding: null, pluginSessionId: ETS2_A,
      assessment: expect.objectContaining({state: 'unknown'}) as unknown}), false];
    const client = Object.assign(storage, {observeHardMode});
    // The same connection continues: the resume itself marks the interruption.
    expect(await new TripRecorderSink(client).resume(savepoint, next)).toEqual({ok: true, value: true});
    await settle();
    expect(observeHardMode.mock.calls).toEqual([interrupted]);
    // Only the reply of the event was lost: the event may have closed the trip, so its commit marks the interruption.
    observeHardMode.mockClear();
    expect((await recorder.commit(next, context)).ok).toBe(true);
    const recovered = new TripRecorderSink(client);
    expect(await recovered.resume(savepoint, next)).toEqual({ok: true, value: true});
    await settle();
    expect(observeHardMode).not.toHaveBeenCalled();
    expect(await recovered.commit(next, context)).toMatchObject({ok: true, value: {status: 'duplicate'}});
    await settle();
    expect(observeHardMode.mock.calls).toEqual([interrupted]);
  });

  /** Storage whose gap commits report `committed` with a wrong or missing `previouslyCoveredThrough`. */
  class GapStorage extends ModelStorage {
    constructor(private readonly previous: string | undefined) { super(); }
    override async commitGap(input: {message: unknown; effects?: TripEffect[]}): Promise<Result<CommitResult>> {
      const result = await super.commitGap(input);
      if (!result.ok) return result;
      const {previouslyCoveredThrough: _stored, ...rest} = result.value;
      void _stored;
      return {ok: true, value: this.previous === undefined ? rest : {...rest, previouslyCoveredThrough: this.previous}};
    }
  }
  for (const [name, previous] of [['a different', '0'], ['a missing', undefined]] as const) it(`R7: fails closed on a gap result with ${name} previouslyCoveredThrough and adopts nothing`, async () => {
    const storage = new GapStorage(previous), trip = uuid(ETS2_A, '2');
    const recorder = start(storage); connectLatest();
    const s = new Script(ETS2_A);
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.event(r.jobConfigured()));
    await settle();
    expect(latest().acks).toEqual(['1', '2']);
    const before = recorder.view('ets2');
    expect(before).toMatchObject({phase: 'active', current: {tripUuid: trip}});
    // The coverage read before the gap is 2; the gap would close the trip, but its result names another starting point.
    latest().feed(s.gap(1));
    await settle();
    expect(logs).toContainEqual(['V1_DURABLE_UNAVAILABLE', {code: 'TRIP_COVERAGE_MISMATCH'}]);
    expect([latest().acks, latest().destroyed, state().durable]).toEqual([['1', '2'], true, {state: 'failed', code: 'TRIP_COVERAGE_MISMATCH'}]);
    expect(recorder.view('ets2')).toEqual(before);
    await advance(250); connectLatest(); expect(latest().hello.durableEvents).toBe(false);
  });

  it('U6: fails closed on a reducer order violation and reconnects live-only (R7, T5)', async () => {
    const storage = new ModelStorage(), recorder = new TripRecorderSink(storage);
    // A defect injected at the sink: eventSeq 2 reaches the recorder as eventSeq 3.
    const skipping: DurableSink = {
      openSession: welcome => recorder.openSession(welcome),
      commit: (m, context) => {
        if (m.kind !== 'event' || m.data.eventSeq !== '2') return recorder.commit(m, context);
        const skipped = structuredClone(m); skipped.data.eventSeq = '3'; return recorder.commit(skipped, context);
      },
      observe: (m, context) => recorder.observe(m, context)
    };
    start(storage, skipping); connectLatest();
    const s = new Script(ETS2_A);
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.event(r.jobConfigured()));
    await settle();
    expect(logs).toContainEqual(['V1_DURABLE_UNAVAILABLE', {code: 'TRIP_ORDER_VIOLATION'}]);
    expect([latest().acks, latest().destroyed, state().durable, storage.attempts.map(a => a.eventSeq)]).toEqual([['1'], true, {state: 'failed', code: 'TRIP_ORDER_VIOLATION'}, ['1']]);
    await advance(250); connectLatest(); expect(latest().hello.durableEvents).toBe(false);
  });

  it('U7: records one restore-loss interval for an ACK ahead of storage across service lifetimes (R9)', async () => {
    const storage = new ModelStorage(), s = new Script(ETS2_A);
    start(storage); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.event(r.paused(), {simulation: 'paused'}));
    await settle(); expect(latest().acks).toEqual(['1', '2']);
    await stopLifetime();
    // The producer released eventSeq 3-5 that storage never committed (for example a restored database): A = 5, C = 2.
    for (let i = 0; i < 3; i++) s.event(r.started());
    const loss = {pluginSessionId: ETS2_A, interval: {kind: 'restore-loss', firstEventSeq: '3', lastEventSeq: '5',
      detail: {cause: 'ack-ahead-of-storage', storedThroughEventSeq: '2', ackedThroughEventSeq: '5'}}};
    for (const lifetime of [1, 2]) {
      logs = [];
      start(storage); connectLatest();
      latest().feed(s.welcome(), s.checkpoint(null));
      await settle();
      expect([latest().destroyed, state().durable]).toEqual([true, {state: 'failed', code: 'ACK_AHEAD_OF_STORAGE'}]);
      expect(logs.filter(([event]) => event.startsWith('V1_DURABLE'))).toEqual([['V1_DURABLE_ACK_AHEAD', {code: 'ACK_AHEAD_OF_STORAGE'}], ['V1_DURABLE_RESTORE_LOSS', {code: 'RECORDED'}]]);
      // A service restart in the same plugin session adds no second row (ifAbsent).
      expect(storage.intervals, `lifetime ${lifetime}`).toEqual([loss]);
      // The plugin session continues live-only.
      await advance(250); connectLatest(); expect(latest().hello.durableEvents).toBe(false);
      await stopLifetime();
    }
  });

  it('U8: closes the connection on the 513th queued reading without an ACK and drops its queue (R5, REG-011)', async () => {
    const storage = new ModelStorage(); storage.holdAt = '1';
    start(storage); connectLatest();
    const s = new Script(ETS2_A);
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()));
    await settle(); expect(storage.holding).toBe(1);
    for (let n = 1; n <= 512; n++) latest().feed(s.snapshot({}, 10));
    expect([latest().destroyed, logs.filter(([event]) => event === 'V1_DURABLE_RETRY')]).toEqual([false, []]);
    latest().feed(s.snapshot({}, 10));
    expect([latest().destroyed, state().durable, logs.filter(([event]) => event === 'V1_DURABLE_RETRY')])
      .toEqual([true, {state: 'pending', retryCode: 'BACKLOG_FULL'}, [['V1_DURABLE_RETRY', {code: 'BACKLOG_FULL', count: 1}]]]);
    // The commit in flight completes in storage, but nothing is acknowledged on the closed connection.
    const closed = latest(); storage.release(); await settle();
    expect([closed.acks, storage.model.committedThrough(ETS2_A), storage.violations]).toEqual([[], '1', []]);
  });

  it('U10: labels an item with its receipt time, not the commit time (R8, T15)', async () => {
    const storage = new ModelStorage(); storage.holdAt = '1';
    start(storage); connectLatest();
    const s = new Script(ETS2_A), received = clock.utc;
    // No event carries a UTC label, so the trip starts at the consumer's receipt label.
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.jobConfigured(), {utcMs: null}));
    await settle();
    clock.utc += 60_000;
    storage.release(); await settle();
    expect(storage.model.trips.map(t => t.startedUtcMs)).toEqual([received]);
    expect(storage.attempts[0].effects[0]).toMatchObject({kind: 'trip.open', startedUtcMs: 1_850_000_000_000});
  });
});

describe('ET-015b one-second samples through the trip recorder', () => {
  /** The stored samples as [source second, trip UUID or null, UTC label]. */
  const stored = (storage: ModelStorage) => storage.model.samples.map(row => [second(row.monotonicNs), row.tripUuid ?? null, row.utcMs]);

  it('records cargo damage only when available for the open job and its event prefix is committed', async () => {
    const storage = new ModelStorage(), recorder = new TripRecorderSink(storage), s = new Script(ETS2_A);
    const context = {receivedUtcMs: RECEIVED_UTC}, active = job(), trip = uuid(ETS2_A, '1');
    const other = job({cargoId: {available: true, value: 'synthetic_other_cargo'}});
    const read = (fraction: number | null, configurationJob = active) => {
      const message = s.snapshot();
      message.data.state.configuration.revision = '1';
      message.data.state.configuration.job = {available: true, value: configurationJob};
      message.data.state.cargoDamage = fraction === null ? {available: false, reason: 'not-observed', unit: 'fraction'}
        : {available: true, value: fraction, unit: 'fraction', v0ConfigurationRevision: '10'};
      expect(recorder.observe(message, context).ok).toBe(true);
    };

    expect((await recorder.openSession(s.welcome())).ok).toBe(true);
    expect(recorder.observe(s.checkpoint(null), context).ok).toBe(true);
    expect((await recorder.commit(s.event(r.jobConfigured(active)), context)).ok).toBe(true);
    read(0);
    read(null);
    read(0.125, other);
    const pending = s.event(r.truckConfigured());
    read(0.25);
    expect((await recorder.commit(pending, context)).ok).toBe(true);
    read(0.25);
    expect((await recorder.samples.write(3600, true)).ok).toBe(true);
    const rows = storage.model.samples;
    expect(rows.map(row => row.tripUuid)).toEqual([trip, trip, trip, trip, trip]);
    expect(rows.map(row => row.cargoDamage)).toEqual([0, undefined, undefined, undefined, 0.25]);
  });

  it('keeps damage off the wrong trip when an identical replacement snapshot leads or lags the event store', async () => {
    const storage = new ModelStorage(), recorder = new TripRecorderSink(storage), s = new Script(ETS2_A);
    const context = {receivedUtcMs: RECEIVED_UTC}, active = job();
    const read = (value: number, revision: string) => {
      const message = s.snapshot();
      message.data.state.configuration.revision = revision;
      message.data.state.configuration.job = {available: true, value: active};
      message.data.state.cargoDamage = {available: true, value, unit: 'fraction', v0ConfigurationRevision: '10'};
      expect(recorder.observe(message, context).ok).toBe(true);
    };

    expect((await recorder.openSession(s.welcome())).ok).toBe(true);
    expect(recorder.observe(s.checkpoint(null), context).ok).toBe(true);
    expect((await recorder.commit(s.event(r.jobConfigured(active), {configurationRevision: '7'}), context)).ok).toBe(true);
    read(0.125, '7');
    // The SDK has published the replacement. The transport's nextEventSeq still describes only the opening event.
    read(0.75, '8');
    expect((await recorder.commit(s.event(r.delivered(), {configurationRevision: '7'}), context)).ok).toBe(true);
    expect((await recorder.commit(s.event(r.jobConfigured(active), {configurationRevision: '8'}), context)).ok).toBe(true);
    read(0.125, '7');
    read(0.75, '8');
    expect((await recorder.samples.write(3600, true)).ok).toBe(true);
    const rows = storage.model.samples;
    expect(rows.map(row => row.tripUuid)).toEqual([uuid(ETS2_A, '1'), uuid(ETS2_A, '1'), uuid(ETS2_A, '3'), uuid(ETS2_A, '3')]);
    expect(rows.map(row => row.cargoDamage)).toEqual([0.125, undefined, undefined, 0.75]);
  });

  it('records damage after late attach and resumes after a restart once storage has configuration evidence', async () => {
    const storage = new ModelStorage(), s = new Script(ETS2_A), context = {receivedUtcMs: RECEIVED_UTC};
    const first = new TripRecorderSink(storage);
    expect((await first.openSession(s.welcome())).ok).toBe(true);
    expect(first.observe(s.checkpoint(job(), 0, {}, '7'), context).ok).toBe(true);
    expect((await first.attach.open(context)).ok).toBe(true);
    const read = (recorder: TripRecorderSink, value: number) => {
      const message = s.snapshot();
      message.data.state.configuration.revision = '7';
      message.data.state.configuration.job = {available: true, value: job()};
      message.data.state.cargoDamage = {available: true, value, unit: 'fraction', v0ConfigurationRevision: '10'};
      expect(recorder.observe(message, context).ok).toBe(true);
    };
    read(first, 0.125);
    expect((await first.samples.write(3600, true)).ok).toBe(true);
    expect((await first.commit(s.event(r.truckConfigured(), {configurationRevision: '7'}), context)).ok).toBe(true);

    const restarted = new TripRecorderSink(storage);
    expect((await restarted.openSession(s.welcome())).ok).toBe(true);
    expect(restarted.observe(s.checkpoint(job(), 0, {}, '7'), context).ok).toBe(true);
    read(restarted, 0.25);
    expect((await restarted.samples.write(3600, true)).ok).toBe(true);
    expect(storage.model.samples.map(row => row.cargoDamage)).toEqual([0.125, 0.25]);
  });

  it.each([false,true])('persists preceding bounded samples before a new welcome and fails closed on flush failure=%s',async failure=>{
    const storage=new ModelStorage(),recorder=new TripRecorderSink(storage),s=new Script(ETS2_A),context={receivedUtcMs:RECEIVED_UTC};
    await recorder.openSession(s.welcome());recorder.observe(s.checkpoint(null),context);await recorder.commit(s.event(r.jobConfigured()),context);recorder.observe(s.snapshot(),context);
    const append=storage.appendSamples.bind(storage),upsert=storage.upsertSession.bind(storage),trace:string[]=[];
    let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>{enter=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
    storage.appendSamples=async(...args)=>{trace.push('samples');enter();await held;return failure?{ok:false,error:storageError('DISK_FULL')}:append(...args);};
    storage.upsertSession=async input=>{trace.push('welcome');return upsert(input);};
    const next=recorder.openSession(new Script(ETS2_B).welcome());await entered;expect(trace).toEqual(['samples']);expect(recorder.samples.pending().rows).toBe(1);release();
    const result=await next;
    if(failure){expect(result).toMatchObject({ok:false,error:{code:'DISK_FULL'}});expect(trace).toEqual(['samples']);expect(recorder.samples.pending().rows).toBe(1);}
    else {expect(result.ok).toBe(true);expect(trace).toEqual(['samples','welcome']);expect(recorder.samples.pending().rows).toBe(0);}
  });
  it('does not reuse a pre-replay paused endpoint after a committed gap makes a checkpoint attach due',async()=>{
    const storage=new ModelStorage(),s=new Script(ETS2_A),context={receivedUtcMs:RECEIVED_UTC};
    const profile={version:1 as const,scope:'a'.repeat(64),binding:'b'.repeat(64),game:'ets2' as const,pluginSessionId:s.session,processInstanceId:s.welcome().source.processInstanceId,sourceClockId:s.clockId,afterMonotonicNs:'0',loadGeneration:1};
    const recorder=new TripRecorderSink(storage,{profileEvidence:()=>profile});await recorder.openSession(s.welcome());
    const gap=s.gap(2);recorder.observe(s.checkpoint(job(),2,{simulation:'paused'}),context);expect(recorder.attach.due()).toBe(false);
    await recorder.commit(gap,context);expect(recorder.attach.due()).toBe(true);
    const attached=vi.spyOn(storage,'openAttachedTrip');await recorder.attach.open(context);
    expect(attached).toHaveBeenCalledTimes(1);expect(attached.mock.calls[0][0]).not.toHaveProperty('endpoint');
  });
  it.each(['0','7'])('links unchanged cumulative counters after initial value %s and breaks only on offline advances',async initial=>{
    const storage=new ModelStorage(),recorder=new TripRecorderSink(storage),s=new Script(ETS2_A),context={receivedUtcMs:RECEIVED_UTC};
    const accept=<T>(result:{ok:true;value:T}|{ok:false;error:{code:string}}):T=>{if(!result.ok)throw new Error(result.error.code);return result.value;};
    accept(await recorder.openSession(s.welcome()));accept(recorder.observe(s.checkpoint(null),context));
    accept(await recorder.commit(s.event(r.jobConfigured()),context));
    const n=BigInt(initial),counters=[[n,n],[n,n],[n+1n,n],[n+1n,n],[n+1n,n+1n],[n+1n,n+1n]];
    for(const [coalesced,offline] of counters){
      const message=s.snapshot();message.data.continuity={coalescedSnapshots:String(coalesced),offlineTransitions:String(offline)};
      accept(recorder.observe(message,context));
    }
    accept(await recorder.samples.write(3600,true));
    // ET-112c1: a coalesced-snapshot advance (the third reading) keeps the link; an offline advance (the fifth) breaks it.
    expect(storage.model.samples.map(row=>row.recording?.previous!==undefined)).toEqual([false,true,true,true,false,true]);
  });

  it('resets continuity baselines on reconnect and source changes without poisoning subsequent samples',async()=>{
    const storage=new ModelStorage(),recorder=new TripRecorderSink(storage),context={receivedUtcMs:RECEIVED_UTC};
    const accept=<T>(result:{ok:true;value:T}|{ok:false;error:{code:string}}):T=>{if(!result.ok)throw new Error(result.error.code);return result.value;};
    let s=new Script(ETS2_A);
    accept(await recorder.openSession(s.welcome()));accept(recorder.observe(s.checkpoint(null),context));
    accept(await recorder.commit(s.event(r.jobConfigured()),context));
    const snapshot=(counter:string)=>{const message=s.snapshot();message.data.continuity={coalescedSnapshots:counter,offlineTransitions:counter};accept(recorder.observe(message,context));};
    snapshot('8');snapshot('8');
    accept(await recorder.openSession(s.welcome()));accept(recorder.observe(s.checkpoint(job()),context));
    snapshot('0');snapshot('0');
    s=new Script(ETS2_B);
    accept(await recorder.openSession(s.welcome()));accept(recorder.observe(s.checkpoint(null),context));
    accept(await recorder.commit(s.event(r.jobConfigured()),context));
    snapshot('5');snapshot('5');
    while(recorder.samples.pending().rows>0)accept(await recorder.samples.write(3600,true));
    expect(storage.model.samples.map(row=>row.recording?.previous!==undefined)).toEqual([false,true,false,true,false,true]);
  });

  it('remembers a counter advance between sample slots without breaking every later unchanged reading',async()=>{
    const storage=new ModelStorage(),recorder=new TripRecorderSink(storage),s=new Script(ETS2_A),context={receivedUtcMs:RECEIVED_UTC};
    const accept=<T>(result:{ok:true;value:T}|{ok:false;error:{code:string}}):T=>{if(!result.ok)throw new Error(result.error.code);return result.value;};
    accept(await recorder.openSession(s.welcome()));accept(recorder.observe(s.checkpoint(null),context));
    accept(await recorder.commit(s.event(r.jobConfigured()),context));
    for(const [ms,counter] of [[1000,'0'],[100,'1'],[1000,'1'],[1000,'1']] as const){
      const message=s.snapshot({},ms);message.data.continuity={coalescedSnapshots:'0',offlineTransitions:counter};
      accept(recorder.observe(message,context));
    }
    accept(await recorder.samples.write(3600,true));
    expect(storage.model.samples.map(row=>row.recording?.previous!==undefined)).toEqual([false,false,true]);
  });

  // ET-112b1: any deadline, the u32 maximum included, is an ordinary job value; the recorder's same-job check on its
  // trusted predecessor must treat the job as unchanged (REG-008).
  it.each(['13000','4294967295'])('keeps admitted predecessor links for a job with deadline %s',async deadline=>{
    const storage=new ModelStorage(),s=new Script(ETS2_A),context={receivedUtcMs:RECEIVED_UTC},token={};
    const accept=<T>(result:{ok:true;value:T}|{ok:false;error:{code:string}}):T=>{if(!result.ok)throw new Error(result.error.code);return result.value;};
    const profile={version:1 as const,scope:'a'.repeat(64),binding:'b'.repeat(64),game:'ets2' as const,pluginSessionId:s.session,processInstanceId:s.welcome().source.processInstanceId,sourceClockId:s.clockId,afterMonotonicNs:'0',loadGeneration:1};
    const recorder=new TripRecorderSink(storage,{profileEvidence:()=>profile,profileStatus:()=>({phase:'admitted',token})});
    const values=job({deliveryDeadline:{available:true,value:deadline,unit:'min'}});
    accept(await recorder.openSession(s.welcome()));accept(recorder.observe(s.checkpoint(null),context));
    accept(await recorder.commit(s.event(r.jobConfigured(values)),context));
    const configuration=s.checkpoint(values).data.state.configuration;
    for(const odo of [1000000,1000020,1000040,1000060]){
      accept(recorder.observe(s.snapshot({configuration,simulation:'running',odometer:{available:true,value:odo,unit:'m'},speed:{available:true,value:20,unit:'m/s'},
        gameTime:{available:true,value:'500',unit:'min',clockId:s.clockId},worldPlacement:{available:true,value:{position:{x:odo/5,y:0,z:0},orientation:{heading:0,pitch:0,roll:0}}}}),context));
    }
    accept(await recorder.samples.write(3600,true));
    const rows=storage.model.samples;
    expect(rows.map(row=>row.recording?.previous!==undefined)).toEqual([false,true,true,true]);
    expect(rows.map(row=>row.recording?.predecessorReset)).toEqual([undefined,undefined,undefined,undefined]);
  });

  // ET-112c1 (F2): a seq skip alone loses no gameplay data (protocol v1 §continuity), so only an offline transition
  // breaks the link between two running samples one second apart (REG-005).
  it.each(['coalesced','offline'] as const)('links running samples across a coalesced-snapshot advance but not an offline transition: %s',async variant=>{
    const storage=new ModelStorage(),recorder=new TripRecorderSink(storage),s=new Script(ETS2_A),context={receivedUtcMs:RECEIVED_UTC};
    const accept=<T>(result:{ok:true;value:T}|{ok:false;error:{code:string}}):T=>{if(!result.ok)throw new Error(result.error.code);return result.value;};
    accept(await recorder.openSession(s.welcome()));accept(recorder.observe(s.checkpoint(null),context));
    accept(await recorder.commit(s.event(r.jobConfigured()),context));
    for(const advanced of [false,true]){
      const message=s.snapshot({simulation:'running'});
      if(advanced)message.data.continuity=variant==='coalesced'?{coalescedSnapshots:'1',offlineTransitions:'0'}:{coalescedSnapshots:'0',offlineTransitions:'1'};
      accept(recorder.observe(message,context));
    }
    accept(await recorder.samples.write(3600,true));
    const [first,next]=storage.model.samples;
    if(variant==='coalesced'){expect(next.recording?.previous?.monotonicNs).toBe(first.monotonicNs);expect(next.recording?.predecessorReset).toBeUndefined();}
    else {expect(next.recording?.previous).toBeUndefined();expect(next.recording?.predecessorReset).toBe('offline-transition');}
  });

  // ET-112c1 (F1): a transient profile check (a reading with a status but no proof, or a pending check that ends in a
  // handoff) keeps the consecutive sample link, and the handoff never restores an older predecessor (REG-005, REG-008).
  it.each(['missing-proof','handoff'] as const)('keeps consecutive sample links through a transient profile check: %s',async variant=>{
    const storage=new ModelStorage(),s=new Script(ETS2_A),context={receivedUtcMs:RECEIVED_UTC},token={};
    const accept=<T>(result:{ok:true;value:T}|{ok:false;error:{code:string}}):T=>{if(!result.ok)throw new Error(result.error.code);return result.value;};
    const profile={version:1 as const,scope:'a'.repeat(64),binding:'b'.repeat(64),game:'ets2' as const,pluginSessionId:s.session,processInstanceId:s.welcome().source.processInstanceId,sourceClockId:s.clockId,afterMonotonicNs:'0',loadGeneration:1};
    let pending=false;
    const recorder=new TripRecorderSink(storage,{profileEvidence:()=>pending&&variant==='missing-proof'?undefined:profile,profileStatus:()=>({phase:pending?'pending':'admitted',token})});
    accept(await recorder.openSession(s.welcome()));accept(recorder.observe(s.checkpoint(null),context));
    accept(await recorder.commit(s.event(r.jobConfigured()),context));
    const configuration=s.checkpoint(job()).data.state.configuration;
    for(const [index,odo] of [1000000,1000020,1000040,1000060].entries()){
      pending=index===1;
      accept(recorder.observe(s.snapshot({configuration,simulation:'running',odometer:{available:true,value:odo,unit:'m'},speed:{available:true,value:20,unit:'m/s'},
        gameTime:{available:true,value:'500',unit:'min',clockId:s.clockId},worldPlacement:{available:true,value:{position:{x:odo-1000000,y:0,z:0},orientation:{heading:0,pitch:0,roll:0}}}}),context));
    }
    accept(await recorder.samples.write(3600,true));
    const rows=storage.model.samples;
    expect(rows.map(row=>row.recording?.profile!==undefined)).toEqual(variant==='missing-proof'?[true,false,true,true]:[true,true,true,true]);
    expect(rows.map(row=>row.recording?.previous?.monotonicNs)).toEqual([undefined,rows[0].monotonicNs,rows[1].monotonicNs,rows[2].monotonicNs]);
    expect(rows.map(row=>row.recording?.predecessorReset)).toEqual([undefined,undefined,undefined,undefined]);
  });

  /**
   * Running readings of one truck 1 s apart with a 20 m step; reading i carries the profile evidence `proofs(s)[i]`
   * (undefined: no proof) and, with a status, is admitted while proven and pending otherwise.
   */
  const runningRows=async(proofs:(s:Script)=>(ProfileObservation|undefined)[],withStatus:boolean)=>{
    const storage=new ModelStorage(),s=new Script(ETS2_A),context={receivedUtcMs:RECEIVED_UTC},token={},list=proofs(s);let index=0;
    const accept=<T>(result:{ok:true;value:T}|{ok:false;error:{code:string}}):T=>{if(!result.ok)throw new Error(result.error.code);return result.value;};
    const recorder=new TripRecorderSink(storage,{profileEvidence:()=>list[index],
      ...(withStatus?{profileStatus:()=>({phase:list[index]?'admitted' as const:'pending' as const,token})}:{})});
    accept(await recorder.openSession(s.welcome()));accept(recorder.observe(s.checkpoint(null),context));
    accept(await recorder.commit(s.event(r.jobConfigured()),context));
    const configuration=s.checkpoint(job()).data.state.configuration;
    for(index=0;index<list.length;index++){
      const odo=1000000+index*20;
      accept(recorder.observe(s.snapshot({configuration,simulation:'running',odometer:{available:true,value:odo,unit:'m'},speed:{available:true,value:20,unit:'m/s'},
        gameTime:{available:true,value:'500',unit:'min',clockId:s.clockId},worldPlacement:{available:true,value:{position:{x:odo-1000000,y:0,z:0},orientation:{heading:0,pitch:0,roll:0}}}}),context));
    }
    accept(await recorder.samples.write(3600,true));
    return storage.model.samples;
  };
  const proven=(s:Script):ProfileObservation=>({version:1,scope:'a'.repeat(64),binding:'b'.repeat(64),game:'ets2',pluginSessionId:s.session,
    processInstanceId:s.welcome().source.processInstanceId,sourceClockId:s.clockId,afterMonotonicNs:'0',loadGeneration:1});
  const changes={'load generation':{loadGeneration:2},binding:{binding:'c'.repeat(64)}} as const;

  // ET-112c1: a proven change of the profile identity ends the live link between consecutive running samples, as before
  // c1, whether or not an admitted handoff is retained (REG-005, REG-008).
  it.each([['load generation',false],['load generation',true],['binding',false],['binding',true]] as const)(
    'breaks the running sample link when the proven %s changes (profile status: %s)',async(field,withStatus)=>{
      const rows=await runningRows(s=>{const p=proven(s),q={...p,...changes[field]};return [p,p,q,q];},withStatus);
      expect(rows.map(row=>row.recording?.previous?.monotonicNs)).toEqual([undefined,rows[0].monotonicNs,undefined,rows[2].monotonicNs]);
      expect(rows.map(row=>row.recording?.predecessorReset)).toEqual([undefined,undefined,'profile-changed',undefined]);
    });

  // ET-112c1: a run of readings without proof that spans more than 5 s still links each row to the one just before it;
  // storage checks each linked step on its own (REG-005).
  it.each([false,true])('links every row of a proof-less running run longer than 5 s (profile status: %s)',async withStatus=>{
    const rows=await runningRows(s=>{const p=proven(s);return [p,undefined,undefined,undefined,undefined,undefined,undefined,undefined,p];},withStatus);
    expect(rows).toHaveLength(9);
    expect(BigInt(rows[8].monotonicNs)-BigInt(rows[1].monotonicNs)).toBeGreaterThanOrEqual(6_000_000_000n);
    expect(rows.map(row=>row.recording?.profile!==undefined)).toEqual([true,false,false,false,false,false,false,false,true]);
    expect(rows.map(row=>row.recording?.previous?.monotonicNs)).toEqual([undefined,...rows.slice(0,8).map(row=>row.monotonicNs)]);
    expect(rows.map(row=>row.recording?.predecessorReset)).toEqual(Array(9).fill(undefined));
  });

  // ET-112c1: when proof returns after a proof-less run, the identity it is compared with is the last proven one of the
  // live link; only a different binding ends the link (REG-005, REG-008).
  it.each([['different',false],['different',true],['same',false],['same',true]] as const)(
    'compares returning proof with the last proven identity of the live link: %s binding (profile status: %s)',async(variant,withStatus)=>{
      const rows=await runningRows(s=>{const p=proven(s);return [p,undefined,undefined,undefined,variant==='different'?{...p,...changes.binding}:p];},withStatus);
      expect(rows.map(row=>row.recording?.previous?.monotonicNs)).toEqual([undefined,rows[0].monotonicNs,rows[1].monotonicNs,rows[2].monotonicNs,
        variant==='different'?undefined:rows[3].monotonicNs]);
      expect(rows.map(row=>row.recording?.predecessorReset)).toEqual([undefined,undefined,undefined,undefined,variant==='different'?'profile-changed':undefined]);
    });

  it('retains the reset reason across a sampled row without recording evidence',async()=>{
    const storage=new ModelStorage(),recorder=new TripRecorderSink(storage),s=new Script(ETS2_A),context={receivedUtcMs:RECEIVED_UTC};
    expect((await recorder.openSession(s.welcome())).ok).toBe(true);expect(recorder.observe(s.checkpoint(null),context).ok).toBe(true);
    expect((await recorder.commit(s.event(r.jobConfigured()),context)).ok).toBe(true);
    for(const [counter,hasJob] of [['0',true],['1',false],['1',true]] as const){
      const message=s.snapshot();message.data.continuity.offlineTransitions=counter;
      if(!hasJob)message.data.state.configuration.job={available:false,reason:'not-observed'};
      expect(recorder.observe(message,context).ok).toBe(true);
    }
    expect((await recorder.samples.write(3600,true)).ok).toBe(true);
    const rows=storage.model.samples;expect(rows.at(-2)?.recording).toBeUndefined();
    expect(rows.at(-1)?.recording).toMatchObject({predecessorReset:'offline-transition'});
  });

  it('labels a trip-boundary predecessor reset separately from a game-clock reset',async()=>{
    const storage=new ModelStorage(),s=new Script(ETS2_A),context={receivedUtcMs:RECEIVED_UTC};
    const profile={version:1 as const,scope:'a'.repeat(64),binding:'b'.repeat(64),game:'ets2' as const,pluginSessionId:s.session,processInstanceId:s.welcome().source.processInstanceId,sourceClockId:s.clockId,afterMonotonicNs:'0',loadGeneration:1};
    const recorder=new TripRecorderSink(storage,{profileEvidence:()=>profile});expect((await recorder.openSession(s.welcome())).ok).toBe(true);
    expect(recorder.observe(s.checkpoint(null),context).ok).toBe(true);expect((await recorder.commit(s.event(r.jobConfigured()),context)).ok).toBe(true);
    expect(recorder.observe(s.snapshot({simulation:'paused'}),context).ok).toBe(true);
    // This unit adapter models lifecycle attaches; isolate the successful metadata/endpoint commit here.
    const captured=vi.spyOn(storage,'openAttachedTrip').mockResolvedValue({ok:true,value:{status:'committed'}});
    expect((await recorder.attach.open(context)).ok).toBe(true);expect(captured.mock.calls[0][0]).toMatchObject({endpoint:{simulation:'paused'}});captured.mockRestore();
    const next=job({cargoId:{available:true,value:'synthetic_next'}});
    expect((await recorder.commit(s.event(r.jobConfigured(next)),context)).ok).toBe(true);
    const snapshot=s.snapshot();snapshot.data.state.configuration.job={available:true,value:next};expect(recorder.observe(snapshot,context).ok).toBe(true);
    expect((await recorder.samples.write(3600,true)).ok).toBe(true);
    expect(storage.model.samples.at(-1)?.recording).toMatchObject({predecessorReset:'trip-changed'});
  });

  it('S1: a sample names the trip that a committed event earlier in the FIFO opened, and is written with uniqueSeconds (H2, H6, H7, REG-001)', async () => {
    const storage = new ModelStorage(); storage.holdAt = '2';
    const recorder = start(storage); connectLatest();
    const s = new Script(ETS2_A), trip = uuid(ETS2_A, '2');
    // The checkpoint (second 1000) is the session's baseline; the snapshot after the start (second 1001) has no trip yet.
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.snapshot({}, 200), s.event(r.jobConfigured()));
    // This snapshot (second 1002) arrives while job.configured is in flight, so it is sampled only after that commit.
    latest().feed(s.snapshot({}, 500));
    await settle();
    expect([storage.holding, recorder.samples.pending()]).toEqual([1, {rows: 1, losses: 0}]);
    storage.release(); await settle();
    expect(recorder.samples.pending()).toEqual({rows: 2, losses: 0});
    // The rows wait for the 5 s flush timer, which started with the first row.
    expect(storage.model.samples).toEqual([]);
    await advance(5_000);
    expect(stored(storage)).toEqual([['1001', null, BASE_UTC + 1_200], ['1002', trip, BASE_UTC + 2_700]]);
    expect([storage.sampleOptions, storage.sampleWrites, storage.violations, latest().acks]).toEqual([[{uniqueSeconds: true}], ['samples 1001,1002'], [], ['1', '2']]);
  });

  it('S2: never names a trip whose opening commit failed; the reconnection samples a fresh checkpoint without it (H4, H7, REG-003, REG-007)', async () => {
    const storage = new ModelStorage(); storage.failures.set('2', ['DISK_FULL']);
    start(storage); connectLatest();
    const s = new Script(ETS2_A), trip = uuid(ETS2_A, '2');
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()));
    const job = s.event(r.jobConfigured(), {advanceMs: 2_000});
    // The snapshot behind the failed commit is dropped with the connection's queued work: no row for second 1003.
    latest().feed(job, s.snapshot({}, 500));
    await settle();
    expect([latest().destroyed, latest().acks, storage.model.samples]).toEqual([true, ['1'], []]);
    await advance(250); connectLatest();
    // The reconnection's checkpoint carries a later SDK boundary, so it is fresh: second 1003, before the redelivered job.
    latest().feed(s.welcome(), s.checkpoint(null, 1, {boundaryOrder: '200'}), s.redeliver(job), s.snapshot({boundaryOrder: '210'}, 1_000));
    await settle(); await advance(5_000);
    expect(stored(storage)).toEqual([['1003', null, BASE_UTC], ['1004', trip, BASE_UTC + 4_500]]);
    expect([latest().acks, storage.violations]).toEqual([['2'], []]);
  });

  it('S3: labels a sample without a capture UTC label with the receipt label taken at decode (H13)', async () => {
    const storage = new ModelStorage(); storage.holdAt = '1';
    start(storage); connectLatest();
    const s = new Script(ETS2_A), decoded = clock.utc;
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.snapshot({captureUtcUnixMs: {available: false, reason: 'not-observed'}}, 500));
    await settle();
    clock.utc += 60_000;
    storage.release(); await settle(); await advance(5_000);
    expect(stored(storage)).toEqual([['1001', null, decoded]]);
  });

  it('S4: writes the sample-loss interval of rows dropped beyond 300 before the next rows (H9, REG-007)', async () => {
    const storage = new ModelStorage(); storage.sampleFailures.push('DISK_FULL');
    const recorder = start(storage); connectLatest();
    const s = new Script(ETS2_A);
    latest().feed(s.welcome(), s.checkpoint(null));
    // Seconds 1001-1302 are all observed before the first batch runs: 300 rows are held and the newest two are dropped.
    for (let n = 1; n <= 302; n++) latest().feed(s.snapshot({}, 1_000));
    await settle();
    // That batch failed. The run is still open while the buffer is full, so no loss interval was written yet.
    expect([recorder.samples.pending(), recorder.samples.dropped(), storage.model.samples, storage.sampleWrites]).toEqual([{rows: 300, losses: 1}, 2, [], []]);
    expect(logs.filter(([event]) => event.startsWith('V1_SAMPLES'))).toEqual([['V1_SAMPLES_DROPPED', {count: 1}], ['V1_SAMPLES_DROPPED', {count: 2}],
      ['V1_SAMPLES_RETRY', {code: 'DISK_FULL', count: 1}]]);
    await advance(5_000);
    const batch = (first: number) => `samples ${Array.from({length: 60}, (_, i) => first + i).join(',')}`;
    // The first stored batch frees room and so ends the run; the next batch writes its one interval before its rows.
    expect(storage.sampleWrites).toEqual([batch(1001), 'loss 2', batch(1061), batch(1121), batch(1181), batch(1241)]);
    expect(storage.intervals).toEqual([{pluginSessionId: ETS2_A, interval: {tripUuid: null, kind: 'sample-loss', startUtcMs: BASE_UTC + 301_000, endUtcMs: BASE_UTC + 302_000,
      startMonotonicNs: '1301000000000', endMonotonicNs: '1302000000000', sourceClockId: s.clockId, detail: {cause: 'sample-backlog', count: 2}}}]);
    expect([recorder.samples.pending(), storage.model.samples.length, latest().destroyed]).toEqual([{rows: 0, losses: 0}, 300, false]);
  });

  it('S5: writes the pending rows at the stop, after the commit in flight, without an ACK (H11)', async () => {
    const storage = new ModelStorage();
    start(storage); connectLatest();
    const s = new Script(ETS2_A);
    latest().feed(s.welcome(), s.checkpoint(null), s.snapshot({}, 1_000), s.snapshot({}, 1_000));
    storage.holdAt = '1'; latest().feed(s.event(r.started()));
    await settle(); expect(storage.holding).toBe(1);
    const socket = latest(), stopping = ingestion!.stop(); ingestion = undefined;
    await settle(); expect(storage.model.samples).toEqual([]);
    storage.release(); await stopping;
    expect([stored(storage), socket.acks, logs.filter(([event]) => event === 'V1_SAMPLES_EXIT')])
      .toEqual([[['1001', null, BASE_UTC + 1_000], ['1002', null, BASE_UTC + 2_000]], [], [['V1_SAMPLES_EXIT', {rows: 2, losses: 0, code: 'WRITTEN'}]]]);
  });

  it('S6: stores one sample-loss interval for one contiguous outage across failed retries of rows and of the interval (H9, H12, review pass 1)', async () => {
    const storage = new ModelStorage(); storage.sampleFailures.push('DISK_FULL', 'DISK_FULL', 'DISK_FULL'); storage.lossFailures.push('DISK_FULL', 'DISK_FULL');
    const recorder = start(storage); connectLatest();
    const s = new Script(ETS2_A);
    latest().feed(s.welcome(), s.checkpoint(null));
    // Seconds 1001-1300 are held, 1301-1302 dropped; the first batch fails.
    for (let n = 1; n <= 302; n++) latest().feed(s.snapshot({}, 1_000));
    await settle();
    // The outage goes on: each retry fails while seconds 1303-1307 are dropped into the same open run.
    for (const more of [3, 2]) {
      for (let n = 0; n < more; n++) latest().feed(s.snapshot({}, 1_000));
      await advance(5_000);
    }
    expect([recorder.samples.pending(), recorder.samples.dropped(), storage.intervals]).toEqual([{rows: 300, losses: 1}, 7, []]);
    // The fourth attempt stores rows 1001-1060, which ends the run; its interval then fails twice and is retried as it is.
    await advance(5_000);
    expect([storage.sampleWrites, recorder.samples.pending()]).toEqual([[`samples ${Array.from({length: 60}, (_, i) => 1001 + i).join(',')}`], {rows: 240, losses: 1}]);
    await advance(5_000); await advance(5_000);
    expect(storage.intervals).toEqual([{pluginSessionId: ETS2_A, interval: {tripUuid: null, kind: 'sample-loss', startUtcMs: BASE_UTC + 301_000, endUtcMs: BASE_UTC + 307_000,
      startMonotonicNs: '1301000000000', endMonotonicNs: '1307000000000', sourceClockId: s.clockId, detail: {cause: 'sample-backlog', count: 7}}}]);
    expect([recorder.samples.pending(), storage.model.samples.length, latest().destroyed]).toEqual([{rows: 0, losses: 0}, 300, false]);
  });
});

// ET-015c (G2, G6): what the recording status reads from the recorder. Expected counts are written by hand from G6:
// only effects storage stored as a new row count, a gap counts only the eventSeq values it newly covers, and restore
// losses, stored sample-loss intervals and dropped rows count once each.
describe('ET-015c committed losses and the trip summary of the recorder', () => {
  const ZERO = {lostEvents: 0, eventLoss: 0, notConnected: 0, sampleLoss: 0, restoreLoss: 0, droppedSamples: 0};
  const context = {receivedUtcMs: RECEIVED_UTC};

  it('L1: counts the new coverage of committed gaps and their interval kinds, never the covered part of a gap or a covered record (G6)', async () => {
    const storage = new ModelStorage();
    let changes = 0;
    const recorder = new TripRecorderSink(storage, {onChange: () => changes++}), s = new Script(ETS2_A);
    expect([recorder.losses(), recorder.tripSummary('ets2')]).toEqual([ZERO, {phase: 'idle', completeness: null, untrackedJob: false}]);
    expect((await recorder.openSession(s.welcome())).ok).toBe(true);
    expect(recorder.observe(s.checkpoint(null), context).ok).toBe(true);
    expect(await recorder.commit(s.event(r.started()), context)).toMatchObject({ok: true, value: {status: 'committed'}});
    // A queue loss of 2-4 with no trip open: one session-level event-loss interval.
    expect(await recorder.commit(s.gap(3), context)).toMatchObject({ok: true, value: {status: 'committed', committedThroughEventSeq: '4'}});
    expect(recorder.losses()).toEqual({...ZERO, lostEvents: 3, eventLoss: 1});
    // An offline loss of 5-6 is a not-connected interval.
    expect(await recorder.commit(s.gap(2, 'offline'), context)).toMatchObject({ok: true, value: {status: 'committed', committedThroughEventSeq: '6'}});
    expect(recorder.losses()).toEqual({...ZERO, lostEvents: 5, eventLoss: 1, notConnected: 1});
    // A merged record 3-8 that storage already covers through 6: only 7 and 8 are new.
    const merged = s.gapRange(3n, 8n, {queueCount: '6'});
    expect(await recorder.commit(merged, context)).toMatchObject({ok: true, value: {status: 'committed', committedThroughEventSeq: '8', previouslyCoveredThrough: '6'}});
    expect(recorder.losses()).toEqual({...ZERO, lostEvents: 7, eventLoss: 2, notConnected: 1});
    // The same record again lies wholly inside coverage: covered, and nothing more is counted.
    expect(await recorder.commit(merged, context)).toMatchObject({ok: true, value: {status: 'covered'}});
    expect(recorder.losses()).toEqual({...ZERO, lostEvents: 7, eventLoss: 2, notConnected: 1});
    expect([changes > 0, storage.violations]).toEqual([true, []]);
  });

  it.each([{reply: 'lost', counts: [0, 1, 0]}, {reply: 'received', counts: [1, 0, 0]}])(
    'counts the intervals of a replayed event once across replaced recorders: its first reply was $reply (G6)', async ({reply, counts}) => {
      const storage = new ModelStorage(), s = new Script(ETS2_A), recorder = new TripRecorderSink(storage);
      await recorder.openSession(s.welcome());
      recorder.observe(s.checkpoint(null), context);
      for (const record of [r.started(), r.jobConfigured()]) expect((await recorder.commit(s.event(record), context)).ok).toBe(true);
      await recorder.openSession(s.welcome());
      recorder.observe(s.checkpoint(null), context);
      // The first event after the reconnection stores the not-connected interval.
      const savepoint = recorder.savepoint()!, next = s.event(r.paused(), {simulation: 'paused'}), commitEvent = storage.commitEvent.bind(storage);
      // Like SQLite, and unlike the strict model, a duplicate ignores its effects.
      const commits = vi.spyOn(storage, 'commitEvent').mockImplementation(({message}) => commitEvent({message}));
      commits.mockImplementationOnce(async input => {
        const result = await commitEvent(input);
        return reply === 'lost' ? {ok: false, error: storageError('TIMEOUT')} : result;
      });
      expect((await recorder.commit(next, context)).ok).toBe(reply === 'received');
      const recorders = [recorder];
      // The entry is replayed twice, as when the journal fails to remove its file after the first replay.
      for (let replay = 0; replay < 2; replay++) {
        const replacement = new TripRecorderSink(storage);
        expect(await replacement.resume(savepoint, next)).toEqual({ok: true, value: true});
        expect(await replacement.commit(next, context)).toMatchObject({ok: true, value: {status: 'duplicate'}});
        recorders.push(replacement);
      }
      expect(recorders.map(each => each.losses())).toEqual(counts.map(notConnected => ({...ZERO, notConnected})));
      expect(storage.violations).toEqual([]);
    });

  it('L2: counts nothing for a failed commit and reports the open trip of a game (G2, G6)', async () => {
    const storage = new ModelStorage(); storage.failures.set('2', ['DISK_FULL']);
    const recorder = new TripRecorderSink(storage), s = new Script(ETS2_A);
    await recorder.openSession(s.welcome()); recorder.observe(s.checkpoint(null), context);
    await recorder.commit(s.event(r.started()), context);
    const job = s.event(r.jobConfigured());
    expect(await recorder.commit(job, context)).toMatchObject({ok: false, error: {code: 'DISK_FULL'}});
    expect([recorder.losses(), recorder.tripSummary('ets2')]).toEqual([ZERO, {phase: 'idle', completeness: null, untrackedJob: false}]);
    expect(await recorder.commit(job, context)).toMatchObject({ok: true, value: {status: 'committed'}});
    // Opened while running, outside a load: its completeness is not known yet (T12). The other game stays idle.
    expect([recorder.tripSummary('ets2'), recorder.tripSummary('ats'), recorder.losses()]).toEqual([{phase: 'active', completeness: 'unknown', untrackedJob: false},
      {phase: 'idle', completeness: null, untrackedJob: false}, ZERO]);
  });

  it('L3: counts a recorded restore loss with its released range (R9, G6)', async () => {
    const storage = new ModelStorage(), s = new Script(ETS2_A);
    start(storage); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.started()), s.event(r.paused(), {simulation: 'paused'}));
    await settle(); expect(latest().acks).toEqual(['1', '2']);
    await stopLifetime();
    // The producer released eventSeq 3-5 that storage never committed: A = 5, C = 2.
    for (let i = 0; i < 3; i++) s.event(r.started());
    const counting = new TripRecorderSink(storage);
    start(storage, counting); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(null));
    await settle();
    expect([state().durable, counting.losses()]).toEqual([{state: 'failed', code: 'ACK_AHEAD_OF_STORAGE'}, {...ZERO, lostEvents: 3, restoreLoss: 1}]);
  });

  it('L4: counts each stored sample-loss interval and the rows the pending bound dropped (H9, G6)', async () => {
    const storage = new ModelStorage(); storage.sampleFailures.push('DISK_FULL');
    const recorder = new TripRecorderSink(storage), s = new Script(ETS2_A);
    start(storage, recorder); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(null));
    for (let n = 1; n <= 302; n++) latest().feed(s.snapshot({}, 1_000));
    await settle();
    // Two rows were dropped; their interval is not stored yet, so it is not counted.
    expect(recorder.losses()).toEqual({...ZERO, droppedSamples: 2});
    await advance(5_000);
    expect([storage.intervals.map(i => i.interval.kind), recorder.losses()]).toEqual([['sample-loss'], {...ZERO, sampleLoss: 1, droppedSamples: 2}]);
  });
});

describe('ET-016 PR-7 late-attach trips through the trip recorder (J9)', () => {
  /** The late-attach UUID, written independently of the reducer with node:crypto. */
  const attachUuid = (session: string, nextEventSeq: string) => {
    const h = createHash('sha256').update(`ets2telemetry-trip-attach-v1:${session}:${nextEventSeq}`, 'utf8').digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
  };
  const CHECKPOINT_MODE = {mode: 'single-player', method: 'module-scan', confidence: 'weak'} as const;
  const attachEffects = (trip: string, next: string): TripEffect[] => [
    {kind: 'trip.open', tripUuid: trip, game: 'ets2', gameMode: CHECKPOINT_MODE, jobConfiguration: 'this-event', recordingCompleteness: 'partial', startedUtcMs: BASE_UTC},
    {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', detail: {cause: 'late-attach', source: 'checkpoint', nextEventSeq: next}}}];

  it('A1: opens the checkpoint job as a trip after the replayed events, before the next live item (REG-003)', async () => {
    const storage = new ModelStorage(), recorder = start(storage); connectLatest();
    const s = new Script(ETS2_A), welcome = s.welcome(), retained = [s.event(r.paused(), {simulation: 'paused'}), s.event(r.fined(), {simulation: 'paused'})], trip = attachUuid(ETS2_A, '3');
    // The retained events arrive after the checkpoint in new envelopes (protocol v1 §7, §9).
    const checkpoint = s.checkpoint(job(), 2);
    latest().feed(welcome, checkpoint, ...retained.map(m => s.redeliver(m)), s.event(r.started()), s.event(r.fined()));
    await settle();
    expect(storage.attaches).toEqual([{pluginSessionId: ETS2_A, nextEventSeq: '3', job: job(), effects: attachEffects(trip, '3')}]);
    // Event 3 was stepped after the attach: its live fine (4) is the trip's.
    expect(storage.model.attributions.map(a => [a.eventSeq, a.tripUuid, a.attribution])).toEqual([['2', null, 'free-driving'], ['4', trip, 'trip']]);
    expect(storage.model.trips.map(t => [t.tripUuid, t.openedBy, t.jobSource, t.outcome])).toEqual([[trip, 'checkpoint', 'checkpoint', 'open']]);
    expect([latest().acks, recorder.tripSummary('ets2'), recorder.losses().notConnected, storage.violations]).toEqual([['1', '2', '3', '4'],
      {phase: 'active', completeness: 'partial', untrackedJob: false}, 1, []]);
  });

  it('A2: keeps the state after a retryable attach failure; the reconnection\'s checkpoint opens the same trip once (REG-007)', async () => {
    const storage = new ModelStorage(); storage.attachFailures.push('DISK_FULL');
    const recorder = start(storage); connectLatest();
    const s = new Script(ETS2_A), trip = attachUuid(ETS2_A, '1');
    latest().feed(s.welcome(), s.checkpoint(job()));
    await settle();
    expect([latest().destroyed, recorder.tripSummary('ets2').phase, state().durable, storage.model.trips]).toEqual([true, 'idle', {state: 'pending', retryCode: 'DISK_FULL'}, []]);
    await advance(250); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(job()));
    await settle();
    expect(storage.attaches.map(a => a.effects)).toEqual([attachEffects(trip, '1'), attachEffects(trip, '1')]);
    expect([storage.model.trips.map(t => t.tripUuid), recorder.tripSummary('ets2').phase, state().durable]).toEqual([[trip], 'active', {state: 'active'}]);
  });

  it('A3: adopts a duplicate attach, so a lost answer never opens a second trip; restarted, the seeded trip opens nothing', async () => {
    const storage = new ModelStorage(), s = new Script(ETS2_A), trip = attachUuid(ETS2_A, '1'), context = {receivedUtcMs: RECEIVED_UTC};
    // Two recorders read their (empty) seeds first; the second stands for one whose answer was lost.
    const first = new TripRecorderSink(storage), lost = new TripRecorderSink(storage), welcome = s.welcome(), checkpoint = s.checkpoint(job());
    await first.openSession(welcome); await lost.openSession(welcome);
    first.observe(checkpoint, context);
    expect(await first.attach.open(context)).toEqual({ok: true, value: {status: 'committed'}});
    // The same attach again is a storage duplicate, which the recorder adopts: still one trip.
    lost.observe(checkpoint, context);
    expect([lost.attach.due(), await lost.attach.open(context), lost.attach.due()]).toEqual([true, {ok: true, value: {status: 'duplicate'}}, false]);
    expect([lost.tripSummary('ets2').phase, lost.losses().notConnected]).toEqual(['active', 0]);
    // A cold start reads the stored trip as a seed with the checkpoint job's key: nothing is due.
    const restarted = new TripRecorderSink(storage);
    await restarted.openSession(s.welcome()); restarted.observe(s.checkpoint(job()), context);
    expect([restarted.attach.due(), await restarted.attach.open(context)]).toEqual([false, {ok: true, value: {status: 'none'}}]);
    expect(await restarted.commit(s.event(r.jobConfigured()), context)).toMatchObject({ok: true, value: {status: 'committed'}});
    expect([storage.model.trips.map(t => [t.tripUuid, t.outcome]), storage.violations]).toEqual([[[trip, 'open']], []]);
  });
});


describe('ET-112b2b resolving closed pending memberships from a later proof', () => {
  /** ModelStorage with the optional resolve command: every call is logged, and `answers` scripts the next results. */
  class ResolvingStorage extends ModelStorage {
    readonly resolves: ResolveMembershipsInput[] = [];
    readonly answers: Result<ResolveMembershipsResult>[] = [];
    resolvePendingMemberships(input: ResolveMembershipsInput): Promise<Result<ResolveMembershipsResult>> {
      this.resolves.push(structuredClone(input));
      return Promise.resolve(this.answers.shift() ?? {ok: true, value: {status: 'resolved', resolved: 1, remaining: 0}});
    }
  }
  const context = {receivedUtcMs: RECEIVED_UTC};
  const proofOf = (s: Script, scope = 'a'.repeat(64)): ProfileObservation => ({version: 1, scope, binding: 'b'.repeat(64), game: 'ets2', pluginSessionId: s.session,
    processInstanceId: s.welcome().source.processInstanceId, sourceClockId: s.clockId, afterMonotonicNs: '0', loadGeneration: 1});

  it('does not use current profile or Hard Mode evidence for an archived event or reading', async () => {
    const s = new Script(ETS2_A), storage = new ModelStorage();
    const profileEvidence = vi.fn(() => proofOf(s));
    const hardModeEvidence = vi.fn(() => ({assessment: unknownHardMode(1), binding: null, pluginSessionId: null, sourceMonotonicNs: null}));
    const recorder = new TripRecorderSink(storage, {profileEvidence, hardModeEvidence});
    expect((await recorder.openSession(s.welcome())).ok).toBe(true);
    const archived = {...context, historyReplay: true};
    expect(recorder.observe(s.checkpoint(null), archived).ok).toBe(true);
    expect((await recorder.commit(s.event(r.jobConfigured()), archived)).ok).toBe(true);
    expect(recorder.observe(s.snapshot(), archived).ok).toBe(true);
    expect(profileEvidence).not.toHaveBeenCalled();
    expect(hardModeEvidence).not.toHaveBeenCalled();
    expect(recorder.observe(s.snapshot(), context).ok).toBe(true);
    expect((await recorder.commit(s.event(r.delivered()), context)).ok).toBe(true);
    expect(profileEvidence).toHaveBeenCalled();
    expect(hardModeEvidence).toHaveBeenCalled();
  });

  /** A trip opened and delivered as eventSeq 1 and 2 while no proof exists; the proof then appears with the next reading. */
  async function deliveredWithoutProof(storage: ModelStorage) {
    const s = new Script(ETS2_A), evidence: {profile?: ProfileObservation} = {};
    const recorder = new TripRecorderSink(storage, {profileEvidence: () => evidence.profile});
    expect((await recorder.openSession(s.welcome())).ok).toBe(true);
    expect(recorder.observe(s.checkpoint(null), context).ok).toBe(true);
    for (const record of [r.jobConfigured(), r.delivered()]) expect((await recorder.commit(s.event(record), context)).ok).toBe(true);
    expect(recorder.attach.due()).toBe(false);
    evidence.profile = proofOf(s);
    return {s, recorder, evidence};
  }
  it('R1 sends one resolve with the next eventSeq once the proof appears after the delivery', async () => {
    const storage = new ResolvingStorage(), {s, recorder, evidence} = await deliveredWithoutProof(storage), snapshot = s.snapshot();
    expect(recorder.observe(snapshot, context).ok).toBe(true);
    expect(recorder.attach.due()).toBe(true);
    expect(await recorder.attach.open(context)).toEqual({ok: true, value: {status: 'committed'}});
    expect(storage.resolves).toEqual([{pluginSessionId: ETS2_A, nextEventSeq: '3', profile: evidence.profile, sourceClockId: s.clockId, monotonicNs: snapshot.capture.monotonicNs}]);
    expect(recorder.attach.due()).toBe(false);
  });
  it('R2 does not send the same proof key again, and maps none to duplicate', async () => {
    const storage = new ResolvingStorage(), {s, recorder} = await deliveredWithoutProof(storage);
    storage.answers.push({ok: true, value: {status: 'none', resolved: 0, remaining: 0}});
    recorder.observe(s.snapshot(), context);
    expect(await recorder.attach.open(context)).toEqual({ok: true, value: {status: 'duplicate'}});
    recorder.observe(s.snapshot(), context);
    expect([recorder.attach.due(), await recorder.attach.open(context)]).toEqual([false, {ok: true, value: {status: 'none'}}]);
    expect(storage.resolves).toHaveLength(1);
  });
  it('R2 sends the same proof key again after a later trip of the session closed without proof', async () => {
    const storage = new ResolvingStorage(), s = new Script(ETS2_A), evidence: {profile?: ProfileObservation} = {profile: proofOf(s)};
    const recorder = new TripRecorderSink(storage, {profileEvidence: () => evidence.profile});
    const withoutJob = () => { const m = s.snapshot(); m.data.state.configuration.job = {available: false, reason: 'not-observed'}; return m; };
    await recorder.openSession(s.welcome()); recorder.observe(s.checkpoint(null), context);
    storage.answers.push({ok: true, value: {status: 'none', resolved: 0, remaining: 0}});
    recorder.observe(withoutJob(), context);
    expect(await recorder.attach.open(context)).toEqual({ok: true, value: {status: 'duplicate'}});
    // The proof is dropped at the job's profile boundary and returns only after the delivery, with the same key inputs.
    evidence.profile = undefined;
    recorder.observe(withoutJob(), context);
    for (const record of [r.jobConfigured(), r.delivered()]) expect((await recorder.commit(s.event(record), context)).ok).toBe(true);
    evidence.profile = proofOf(s);
    recorder.observe(withoutJob(), context);
    expect(recorder.attach.due()).toBe(true);
    expect(await recorder.attach.open(context)).toEqual({ok: true, value: {status: 'committed'}});
    expect(storage.resolves.map(input => input.nextEventSeq)).toEqual(['1', '3']);
  });
  it('R3 sends the same proof again with the next reading while decisions remain', async () => {
    const storage = new ResolvingStorage(), {s, recorder} = await deliveredWithoutProof(storage);
    storage.answers.push({ok: true, value: {status: 'resolved', resolved: 8, remaining: 1}});
    recorder.observe(s.snapshot(), context); await recorder.attach.open(context);
    recorder.observe(s.snapshot(), context);
    expect(recorder.attach.due()).toBe(true);
    await recorder.attach.open(context);
    recorder.observe(s.snapshot(), context);
    expect(recorder.attach.due()).toBe(false);
    expect(storage.resolves.map(input => input.nextEventSeq)).toEqual(['3', '3']);
  });
  it('R4 does not send while a trip is open', async () => {
    const storage = new ResolvingStorage(), s = new Script(ETS2_A), recorder = new TripRecorderSink(storage, {profileEvidence: () => proofOf(s)});
    await recorder.openSession(s.welcome()); recorder.observe(s.checkpoint(null), context);
    await recorder.commit(s.event(r.jobConfigured()), context);
    recorder.observe(s.snapshot(), context);
    expect(recorder.view('ets2').current).not.toBeNull();
    expect(storage.resolves).toEqual([]);
  });
  it('R4 drops a due resolve when a trip opens before it runs', async () => {
    const storage = new ResolvingStorage(), {s, recorder} = await deliveredWithoutProof(storage);
    recorder.observe(s.snapshot(), context);
    expect(recorder.attach.due()).toBe(true);
    await recorder.commit(s.event(r.jobConfigured()), context);
    expect(await recorder.attach.open(context)).toEqual({ok: true, value: {status: 'none'}});
    expect(storage.resolves).toEqual([]);
  });
  it('R5 does not send while a profile-switch close is queued or before its session attaches again', async () => {
    const storage = new ResolvingStorage(), s = new Script(ETS2_A), evidence = {profile: proofOf(s)};
    const recorder = new TripRecorderSink(storage, {profileEvidence: () => evidence.profile});
    await recorder.openSession(s.welcome()); recorder.observe(s.checkpoint(null), context);
    await recorder.commit(s.event(r.jobConfigured()), context);
    recorder.observe(s.snapshot(), context);
    /** A reading without a configured job, so no attach under the new profile becomes due. */
    const withoutJob = () => { const m = s.snapshot(); m.data.state.configuration.job = {available: false, reason: 'not-observed'}; return m; };
    // A reading under another profile scope queues the different-job close of the open trip for the next carrier.
    evidence.profile = proofOf(s, 'c'.repeat(64));
    recorder.observe(withoutJob(), context);
    expect([recorder.view('ets2').current, recorder.attach.due()]).toEqual([null, false]);
    expect((await recorder.commit(s.event(r.fined()), context)).ok).toBe(true);
    expect(storage.attempts.at(-1)!.effects).toContainEqual(expect.objectContaining({kind: 'trip.close', closeReason: 'different-job', profileChange: true}));
    // The close is committed, but its session has not attached since the switch: still no resolve.
    recorder.observe(withoutJob(), context);
    expect([recorder.attach.due(), await recorder.attach.open(context)]).toEqual([false, {ok: true, value: {status: 'none'}}]);
    expect(storage.resolves).toEqual([]);
  });
  it('R6 fails the connection when the resolve fails', async () => {
    const storage = new ResolvingStorage(), s = new Script(ETS2_A);
    storage.answers.push({ok: false, error: storageError('DISK_FULL')});
    const recorder = new TripRecorderSink(storage, {profileEvidence: () => proofOf(s)});
    start(storage, recorder); connectLatest();
    latest().feed(s.welcome(), s.checkpoint(null), s.event(r.fined()));
    await settle();
    expect(storage.resolves.map(input => input.nextEventSeq)).toEqual(['1']);
    expect([latest().destroyed, state().durable]).toEqual([true, {state: 'pending', retryCode: 'DISK_FULL'}]);
  });
  it.each([
    {answer: {status: 'resolved', resolved: 1, remaining: 0} as const, reads: 1},
    {answer: {status: 'none', resolved: 0, remaining: 0} as const, reads: 0}
  ])('R8 rereads the trip Hard Mode once only after a resolve joined a member: $answer.status (ET-112d, REG-003, REG-005)', async ({answer, reads}) => {
    // The joined logical trip of the delivered member: 101 + 77 passing and 74 unknown checks.
    const joined = {...newHardModeDetails(unknownHardMode(1), null), passingChecks: 178, failingChecks: 0, unknownChecks: 74};
    class JournalStorage extends ResolvingStorage {
      readonly journals: string[] = [];
      journalTrip(tripUuid: string) {this.journals.push(tripUuid); return ok({trip: {hardModeDetails: joined}} as unknown as JournalTripDetail);}
    }
    const storage = new JournalStorage(), s = new Script(ETS2_A), evidence: {profile?: ProfileObservation} = {}, published: unknown[] = [];
    const recorder = new TripRecorderSink(storage, {profileEvidence: () => evidence.profile, hardModeEvidence: () => ({assessment: unknownHardMode(1), binding: null, pluginSessionId: null, sourceMonotonicNs: null}),
      onHardModeTrip: details => {published.push(details);}});
    await recorder.openSession(s.welcome()); recorder.observe(s.checkpoint(null), context);
    for (const record of [r.jobConfigured(), r.delivered()]) expect((await recorder.commit(s.event(record), context)).ok).toBe(true);
    evidence.profile = proofOf(s);
    const before = {journals: storage.journals.length, published: published.length};
    storage.answers.push({ok: true, value: answer});
    recorder.observe(s.snapshot(), context);
    await recorder.attach.open(context);
    expect(storage.journals.slice(before.journals)).toEqual(Array(reads).fill(uuid(ETS2_A, '1')));
    expect(published.slice(before.published)).toEqual(Array(reads).fill(joined));
  });
  it('R7 never sends without the optional command', async () => {
    const storage = new ModelStorage(), {s, recorder} = await deliveredWithoutProof(storage);
    recorder.observe(s.snapshot(), context);
    expect([recorder.attach.due(), await recorder.attach.open(context)]).toEqual([false, {ok: true, value: {status: 'none'}}]);
  });
});

it('REG-003/005 persists no-job checkpoints before later trip events without replacing them during older replay',async()=>{
  const storage=new ModelStorage();const recorder=start(storage);connectLatest();const s=new Script(ETS2_A);
  const welcome=s.welcome(),older=s.event(r.trailerConfigured()),checkpoint=s.checkpoint(null,1),replayed=s.redeliver(older),future=s.event(r.jobConfigured());
  latest().feed(welcome,checkpoint,replayed,future);await settle();
  expect(storage.baselines).toEqual([checkpoint]);expect(recorder.view('ets2').phase).toBe('active');expect(latest().acks).toEqual(['1','2']);
});
