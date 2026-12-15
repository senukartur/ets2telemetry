// ET-014 PR-2: the effect shapes of readings accounting committed through the real storage core to a temporary synthetic
// database: observed-distance updates (also right before a close), a reading-hole sample-loss interval with source and
// UTC bounds, and reading annotations with numeric detail. The caller follows T3 as in trip-effects.test.ts. Expected
// rows are written by hand from docs/trips.md (T16, T17); none is read back from the reducer. Runs under
// npm run test:storage.
import {createHash} from 'node:crypto';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {normalizeV1State, initialTripState, stepTrip, type NormalizedLiveState, type TripInput, type TripState} from '../../packages/telemetry-core/src/index';
import type {Storage} from '../../packages/storage/src/index';
import {BASE_UTC, ETS2_A, GAME_CLOCK_1, RECEIVED_UTC, Script, job, r, sessionInput, type Step} from '../shared/trip-messages';
import {ok, readOnly, v1, workspace} from './helpers';

let ws: Awaited<ReturnType<typeof workspace>>;
beforeEach(async () => { ws = await workspace(); });
afterEach(async () => { await ws.dispose(); });

const uuid = (session: string, eventSeq: string) => {
  const h = createHash('sha256').update(`ets2telemetry-trip-v1:${session}:${eventSeq}`, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};
const at = (seconds: number) => BASE_UTC + seconds * 1_000;
const snapshot = v1('snapshot');
if (snapshot.kind !== 'snapshot') throw new Error('Harness: snapshot fixture expected');
const BASE: NormalizedLiveState = normalizeV1State(snapshot.data.state, snapshot.data.status);
/** A running reading of the script's session at `ms` (source ns 1,000,000,000,000 + ms × 1,000,000; UTC BASE_UTC + ms). */
function reading(s: Script, ms: number, odometer: number, fuel: number): TripInput {
  return {kind: 'reading', sample: {source: {game: 'ets2', origin: 'synthetic', pluginSessionId: s.session, processInstanceId: `20000000${s.session.slice(8)}`},
    capture: {clockId: s.clockId, monotonicNs: (1_000_000_000_000n + BigInt(ms) * 1_000_000n).toString()},
    state: {...BASE, simulation: 'running', speed:{state:'value',value:20}, odometer: {state: 'value', value: {kind: 'odometer', meters: odometer}}, fuel: {state: 'value', value: fuel},
      gameTime: {minutes: {state:'value',value:500n}, clockId: BASE.gameTime.clockId}, worldPlacement: {state:'value',value:{position:{x:ms*0.02,y:0,z:0},orientation:{heading:0,pitch:0,roll:0}}}}, utcMs: BASE_UTC + ms}};
}
function drive(storage: Storage, steps: Step[], state: TripState = initialTripState()) {
  const statuses: string[] = [];
  for (const step of steps) {
    if ('version' in step) {
      const coveredThrough = ok(storage.committedThrough(step.source.pluginSessionId));
      const input: TripInput = step.kind === 'event' ? {kind: 'event', message: step, coveredThrough, receivedUtcMs: RECEIVED_UTC} : {kind: 'gap', message: step, coveredThrough, receivedUtcMs: RECEIVED_UTC};
      const result = stepTrip(state, input);
      if (!result.ok) throw new Error(`Unexpected ${result.code}`);
      statuses.push(ok(step.kind === 'event' ? storage.commitEvent({message: step, effects: result.effects}) : storage.commitGap({message: step, effects: result.effects})).status);
      state = result.state;
    } else {
      const input = step.kind === 'session' ? {...step, coveredThrough: ok(storage.upsertSession({message: step.welcome})).committedThroughEventSeq} : step;
      const result = stepTrip(state, input);
      if (!result.ok) throw new Error(`Unexpected ${result.code}`);
      state = result.state;
    }
  }
  return {state, statuses};
}

describe('ET-014 PR-2 readings accounting effects through real commits', () => {
  it('persists a complete save-created job with a short connection loss in a pause, then reopens the database (REG-002, REG-003)', async () => {
    const storage = await ws.open(), s = new Script(ETS2_A), t = uuid(ETS2_A, '1');
    const point = (ms: number, odometer: number, paused = false): TripInput => {
      const input = reading(s, ms, odometer, 100);
      if (input.kind !== 'reading') throw new Error('reading fixture');
      input.sample.state = {...input.sample.state, simulation: paused ? 'paused' : 'running',
        gameTime: {minutes: {state: 'value', value: 12345n}, clockId: GAME_CLOCK_1},
        worldPlacement: {state: 'value', value: {position: {x: odometer/5, y: 0, z: 0}, orientation: {heading: 0, pitch: 0, roll: 0}}}};
      return input;
    };
    let {state} = drive(storage, [sessionInput(s.welcome()), s.event(r.jobConfigured(), {simulation: 'paused'}), s.event(r.started())]);
    expect(ok(storage.getTrip(t))?.recordingCompleteness).toBe('unknown');
    const points = Array.from({length: 11}, (_, i) => point(2000 + i * 1000, 10_000 + i * 100));
    state = drive(storage, [...points, s.event(r.paused(), {simulation: 'paused', advanceMs: 11_000}), point(13_000, 11_000, true), {kind: 'disconnected'},
      sessionInput(s.welcome()), {kind: 'checkpoint', message: s.checkpoint(job(), 0, {simulation: 'paused'})}, point(14_000, 11_000, true),
      s.event(r.started()), s.event(r.paused(), {simulation: 'paused'})], state).state;
    const record = r.delivered();
    if (record.type !== 'job.delivered') throw new Error('delivery fixture');
    record.distance = {available: true, value: 1000, unit: 'm'};
    record.deliveryDuration = {available: true, value: '2', unit: 'min'};
    const delivery = s.event(record, {simulation: 'paused'});
    delivery.data.occurred.gameTime = {minutes: {available: true, value: '12347'}, clockId: GAME_CLOCK_1};
    drive(storage, [delivery], state);
    storage.close();
    const reopened = await ws.open();
    expect(ok(reopened.getTrip(t))).toMatchObject({outcome: 'delivered', recordingCompleteness: 'complete', observedDistanceM: {available: true, value: 1000}});
    reopened.close();
    const intervals = readOnly(ws.database, db => (db.prepare('SELECT kind, detail_json FROM completeness_intervals ORDER BY id').all() as {kind: string; detail_json: string}[])
      .map(row => ({kind: row.kind, detail: JSON.parse(row.detail_json) as Record<string, unknown>})));
    expect(intervals.map(row => [row.kind, row.detail.cause, row.detail.annotation])).toEqual([
      ['discontinuity', 'opened-at-load', true], ['discontinuity', 'short-reconnect', true], ['discontinuity', 'loaded-job-coverage-confirmed', true]
    ]);
  });
  it('stores the observed distance, a reading-hole interval and reading annotations [synthetic-inference]', async () => {
    const storage = await ws.open(), s = new Script(ETS2_A), t = uuid(ETS2_A, '2');
    const {statuses} = drive(storage, [sessionInput(s.welcome()), s.event(r.started()), s.event(r.jobConfigured()),
      reading(s, 0, 1000, 400), reading(s, 1000, 1100, 399),
      // 60 s while running: a hole. 50 m across it is a continuous step. Then a refuel of 52 L and an odometer jump.
      reading(s, 61_000, 1150, 398), reading(s, 62_000, 1150, 450), reading(s, 63_000, 60_000, 450),
      s.event(r.fined()),
      reading(s, 64_000, 60_100, 449),
      s.event(r.delivered())]);
    expect(statuses).toEqual(['committed', 'committed', 'committed', 'committed']);
    expect(ok(storage.listTrips()).trips.map(trip => ({tripUuid: trip.tripUuid, outcome: trip.outcome, recordingCompleteness: trip.recordingCompleteness, endedUtcMs: trip.endedUtcMs,
      observedDistanceM: trip.observedDistanceM}))).toEqual([
      // 100 + 50 m before the fine, 100 m after it; the delivery commit persists 250 m before closing the trip.
      {tripUuid: t, outcome: 'delivered', recordingCompleteness: 'partial', endedUtcMs: at(4), observedDistanceM: {available: true, value: 250}}]);
    storage.close();
    const intervals = readOnly(ws.database, db => (db.prepare(`SELECT c.kind, c.start_utc_ms AS startUtc, c.end_utc_ms AS endUtc, CAST(c.start_monotonic_ns AS INTEGER) AS startNs,
      CAST(c.end_monotonic_ns AS INTEGER) AS endNs, c.source_clock_ref IS NOT NULL AS clock, c.detail_json FROM completeness_intervals c ORDER BY c.id`).all() as {detail_json: string}[])
      .map(({detail_json, ...row}) => ({...row, detail: JSON.parse(detail_json) as unknown})));
    expect(intervals).toEqual([
      {kind: 'sample-loss', startUtc: BASE_UTC + 1000, endUtc: BASE_UTC + 61_000, startNs: 1_001_000_000_000, endNs: 1_061_000_000_000, clock: 1, detail: {cause: 'reading-hole'}},
      {kind: 'discontinuity', startUtc: BASE_UTC + 62_000, endUtc: null, startNs: null, endNs: null, clock: 0,
        detail: {annotation: true, cause: 'refuel', powertrain: 'diesel', addedLiters: 52, atMonotonicNs: '1062000000000',
          readingClock: s.clockId, readingGameClock: GAME_CLOCK_1, refuelReadings: [['1061000000000', 398], ['1062000000000', 450]]}},
      {kind: 'discontinuity', startUtc: null, endUtc: null, startNs: null, endNs: null, clock: 0,
        detail: {annotation: true, cause: 'odometer-jump', deltaM: 58_850, atMonotonicNs: '1063000000000'}}
    ]);
  });

  // ET-016 PR-6 (S-1, J8): the reducer's fuel-used updates are accepted by real commits; a negative total is never sent
  // as a negative value, which the schema CHECK would refuse and so stop durable delivery, but as `invalid`.
  it('stores fuel used from the reducer, a negative total as invalid, and its value before the close [synthetic-inference]', async () => {
    const storage = await ws.open(), s = new Script(ETS2_A), t = uuid(ETS2_A, '2');
    const fuelOf = () => ok(storage.getTrip(t))?.fuelUsedL;
    const statuses: string[] = [];
    let state = initialTripState();
    const step = (steps: Step[]) => { const result = drive(storage, steps, state); state = result.state; statuses.push(...result.statuses); };
    step([sessionInput(s.welcome()), s.event(r.started()), s.event(r.jobConfigured())]);
    expect(fuelOf()).toEqual({available: false, reason: 'not-observed'});
    // +0.0078125 L is within the 0.01 L noise: an unchanged step, so fuel used is -0.0078125 L, stored as invalid.
    step([reading(s, 0, 1000, 400), reading(s, 1000, 1000, 400.0078125), s.event(r.fined())]);
    expect(fuelOf()).toEqual({available: false, reason: 'invalid'});
    // 1 L consumed: 0.9921875 L at the next carrier; 1 L more before the delivery is persisted by the delivery itself.
    step([reading(s, 2000, 1000, 399.0078125), s.event(r.paused())]);
    expect(fuelOf()).toEqual({available: true, value: 0.9921875});
    step([reading(s, 3000, 1000, 398.0078125), s.event(r.delivered())]);
    expect(statuses).toEqual(['committed', 'committed', 'committed', 'committed', 'committed']);
    expect(ok(storage.getTrip(t))).toMatchObject({outcome: 'delivered', observedDistanceM: {available: true, value: 0}, fuelUsedL: {available: true, value: 1.9921875}});
    storage.close();
  });
});
