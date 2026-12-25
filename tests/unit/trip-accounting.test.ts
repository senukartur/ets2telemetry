import {classifyStep, readingPoint, roadsideRelocation} from '../../packages/telemetry-core/src/trips/accounting';
// ET-014 PR-2: readings accounting (T16) and the provisional thresholds (T17), fed through the trip reducer as `reading`
// inputs between committed events. Every expected value is written by hand from docs/trips.md, the T16/T17 decisions
// and the derived.ts step rules (docs/live-telemetry-fields.md); none is copied from reducer output. Each case names its
// basis: a REG scenario, or synthetic-inference because no real trace shows these readings yet. A reading at `ms` carries
// source time 1,000,000,000,000 ns + ms × 1,000,000 on the script's capture clock and the UTC label BASE_UTC + ms. In a
// gap-free script eventSeq n carries the UTC label BASE_UTC + n × 1,000 ms and the source time
// 1,000,000,000,000 ns + n × 1,000,000,000 − 1,000,000 ns.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {decodePayload, type ServerMessage} from '../../packages/contracts/src/protocol-v1';
import {
  GAME_TIME_JUMP_MINUTES, GAME_TIME_JUMP_RATE, MAX_ANNOTATIONS_PER_COMMIT, MAX_EFFECTS, MAX_PLAUSIBLE_SPEED_MPS, POSITION_JUMP_MARGIN_METERS, READING_HOLE_SECONDS, ADJACENT_READING_SECONDS, initialTripState,
  jobKey, normalizeV1State, stepTrip, tripView, type NormalizedLiveState, type TripEffect, type TripInput, type TripSeed, type TripState
} from '../../packages/telemetry-core/src/index';
import {BASE_UTC, ETS2_A, ETS2_B, GAME_CLOCK_1, GAME_CLOCK_2, Script, cargoMarketJob, carrier, job, otherJob, r, run, sessionInput, type Step} from '../shared/trip-messages';

const uuid = (session: string, eventSeq: string) => {
  const h = createHash('sha256').update(`ets2telemetry-trip-v1:${session}:${eventSeq}`, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};
const at = (seconds: number) => BASE_UTC + seconds * 1_000;
const ns = (ms: number) => (1_000_000_000_000n + BigInt(ms) * 1_000_000n).toString();
const paused = {simulation: 'paused'} as const;
const OTHER_CLOCK = '30000000-0000-4000-8000-0000000000ff';
/** The source clock of every Script of ETS2_A. */
const SCRIPT_CLOCK = new Script(ETS2_A).clockId;
const UNKNOWN_MODE = {mode: 'unknown', method: 'none', confidence: 'none'} as const;
const open = (tripUuid: string, startedUtcMs: number): TripEffect =>
  ({kind: 'trip.open', tripUuid, game: 'ets2', gameMode: UNKNOWN_MODE, jobConfiguration: 'this-event', recordingCompleteness: 'unknown', startedUtcMs});
const distance = (tripUuid: string, value: number): TripEffect => ({kind: 'trip.update', tripUuid, set: {observedDistanceM: {available: true, value}}});
/** A trip.update of fuel used alone (S-1, J8); with `observedDistanceM` both totals travel in one update. */
const fuel = (tripUuid: string, value: number | 'invalid', observedDistanceM?: number): TripEffect => ({kind: 'trip.update', tripUuid, set: {
  ...(observedDistanceM !== undefined ? {observedDistanceM: {available: true, value: observedDistanceM}} : {}),
  fuelUsedL: value === 'invalid' ? {available: false, reason: 'invalid'} : {available: true, value}}});
const partial = (tripUuid: string): TripEffect => ({kind: 'trip.update', tripUuid, set: {recordingCompleteness: 'partial'}});
const attr = (tripUuid: string | null, attribution: 'trip' | 'free-driving'): TripEffect => ({kind: 'event.attribute', tripUuid, attribution});
const note = (tripUuid: string, detail: Record<string, unknown>): TripEffect => ({kind: 'completeness.add', interval: {tripUuid, kind: 'discontinuity', detail: {annotation: true, ...detail}}});
function refuelNote(script: Script, tripUuid: string, readings: [number, number][], addedLiters: number, continues = false): TripEffect {
  return {kind: 'completeness.add', interval: {tripUuid, kind: 'discontinuity', startUtcMs: BASE_UTC + readings[1][0],
    detail: {annotation: true, cause: 'refuel', powertrain: 'diesel', addedLiters, atMonotonicNs: ns(readings[1][0]),
      readingClock: script.clockId, readingGameClock: GAME_CLOCK_1, refuelReadings: readings.map(([ms, level]) => [ns(ms), level]),
      ...(readings.length > 2 ? {lastAtMonotonicNs: ns(readings.at(-1)![0])} : {}), ...(continues ? {continues: true} : {})}}};
}
const delivered = (tripUuid: string, completeness: 'complete' | 'partial', endedUtcMs: number): TripEffect =>
  ({kind: 'trip.close', tripUuid, outcome: 'delivered', closeReason: 'outcome', outcomeEvent: 'this-event', recordingCompleteness: completeness, endedUtcMs});

const snapshot = decodePayload(new Uint8Array(readFileSync('tests/fixtures/protocol-v1/snapshot.json')), 'server') as Extract<ServerMessage, {kind: 'snapshot'}>;
/** The shared v1 snapshot fixture, normalized: running, truck SYN 0001, game clock GAME_CLOCK_1. Each case sets what it compares. */
const BASE: NormalizedLiveState = normalizeV1State(snapshot.data.state, snapshot.data.status);
const NONE = {state: 'missing', reason: 'not-observed'} as const;
const value = <T>(v: T) => ({state: 'value' as const, value: v});
interface At {
  ms: number; speed?: number | null; odometer?: number; fuel?: number; minutes?: number; clock?: string; simulation?: 'running' | 'paused';
  position?: {x: number; y: number; z: number}; plate?: string; country?: string; modelId?: string; noTruck?: boolean; captureClock?: string; utc?: boolean; utcMs?: number;
}
/** Synthetic ordinary motion supplies speed, position and a stable game minute; explicit undefined position/minutes are unavailable. */
function reading(s: Script, a: At): TripInput {
  const base = BASE.truck.state === 'value' ? BASE.truck.value : undefined;
  const truck = a.noTruck === true ? NONE : base === undefined ? BASE.truck : value({...base, ...(a.plate !== undefined ? {licensePlate: value(a.plate)} : {}),
    ...(a.country !== undefined ? {plateCountry: {id: value(a.country), name: value(a.country)}} : {}),
    ...(a.modelId !== undefined ? {model: {...base.model, id: value(a.modelId)}} : {})});
  const position = 'position' in a ? a.position : {x: a.ms * 0.02, y: 0, z: 0};
  const state: NormalizedLiveState = {...BASE, speed: a.speed === null ? NONE : value(a.speed ?? 20), simulation: a.simulation ?? 'running', truck,
    odometer: a.odometer === undefined ? NONE : value({kind: 'odometer' as const, meters: a.odometer}), fuel: a.fuel === undefined ? NONE : value(a.fuel),
    gameTime: {minutes: 'minutes' in a && a.minutes === undefined ? NONE : value(BigInt(a.minutes ?? 12345)), clockId: a.clock ?? GAME_CLOCK_1},
    worldPlacement: position === undefined ? NONE : value({position, orientation: {heading: 0, pitch: 0, roll: 0}})};
  return {kind: 'reading', sample: {source: {game: s.game, origin: 'synthetic', pluginSessionId: s.session, processInstanceId: `20000000${s.session.slice(8)}`},
    capture: {clockId: a.captureClock ?? s.clockId, monotonicNs: ns(a.ms)}, state, ...(a.utc === false ? {} : {utcMs: a.utcMs ?? BASE_UTC + a.ms})}};
}

type Row = [Step, TripEffect[]?];
/** Plays rows in order from `state`, adopting every result, and checks each row's effects (none when omitted). */
function play(rows: Row[], state: TripState = initialTripState()): TripState {
  rows.forEach(([step, expected = []], index) => {
    const result = run(state, [step]);
    expect(result.effects[0], `row ${index}`).toEqual(expected);
    state = result.state;
  });
  return state;
}
/** A session whose simulation is running (eventSeq 1) when a job is configured (eventSeq 2): the trip opens `unknown`. */
function opened(s = new Script(ETS2_A)): {s: Script; trip: string; rows: Row[]} {
  const trip = uuid(s.session, '2');
  return {s, trip, rows: [[sessionInput(s.welcome())], [s.event(r.started())], [s.event(r.jobConfigured()), [open(trip, at(2))]]]};
}

describe('REG-008 SDK scaled game distance', () => {
  it.each(['session','process','clock','before','after'] as const)('qualifies transfer barriers by source, clock and ordered interval: %s',field=>{
    const s=new Script(ETS2_A),a=reading(s,{ms:1000,odometer:1000000,fuel:100,minutes:500}),b=reading(s,{ms:2000,odometer:1000343.75,fuel:99,minutes:500});
    if(a.kind!=='reading'||b.kind!=='reading')throw new Error('Reading expected');
    const mark={pluginSessionId:s.session,processInstanceId:a.sample.source.processInstanceId,clockId:s.clockId,monotonicNs:ns(1500)};
    if(field==='session')mark.pluginSessionId=ETS2_B;if(field==='process')mark.processInstanceId='20000000-0000-4000-8000-000000000099';
    if(field==='clock')mark.clockId='40000000-0000-4000-8000-000000000099';if(field==='before')mark.monotonicNs=ns(999);if(field==='after')mark.monotonicNs=ns(2001);
    const step=classifyStep(readingPoint(a.sample),readingPoint(b.sample),mark);
    expect(step.odometer).toEqual({kind:'continuous',meters:343.75});expect(step.fuel).toEqual({kind:'consumed',liters:1});
  });
  it.each(['ferry','train'] as const)('never counts a subthreshold %s transfer as driven distance or fuel',type=>{
    const {s,rows}=opened();let state=play(rows);
    state=run(state,[reading(s,{ms:3000,odometer:1000000,fuel:100,minutes:500}),reading(s,{ms:4000,odometer:1000100,fuel:99,minutes:500})]).state;
    state=run(state,[s.event(r[type](),{advanceMs:2500}),reading(s,{ms:5000,odometer:1000443.75,fuel:98,minutes:500})]).state;
    expect(tripView(state,'ets2').current).toMatchObject({observedDistanceM:{state:'value',value:100},fuelUsedL:{state:'value',value:1}});
    state=run(state,[reading(s,{ms:6000,odometer:1000493.75,fuel:97.5,minutes:500})]).state;
    expect(tripView(state,'ets2').current).toMatchObject({observedDistanceM:{state:'value',value:150},fuelUsedL:{state:'value',value:1.5}});
  });
  it.each([[20,20],[-20,-20],[20,-20],[-20,20]])('uses physical speed magnitude for forward/reverse motion (%d -> %d)', (before,after) => {
    const script=new Script(ETS2_A),a=reading(script,{ms:1000,odometer:1000000,minutes:500,speed:before,position:{x:0,y:0,z:0}}),
      b=reading(script,{ms:2000,odometer:1000343.75,minutes:500,speed:after,position:{x:-19,y:0,z:0}});
    if(a.kind!=='reading'||b.kind!=='reading')throw new Error('Reading expected');
    expect(classifyStep(readingPoint(a.sample),readingPoint(b.sample)).odometer).toEqual({kind:'continuous',meters:343.75});
  });
  it.each([
    {name:'missing speed',change:{speed:null},kind:'unavailable'}, {name:'missing position',change:{position:undefined},kind:'unavailable'},
    {name:'missing game time',change:{minutes:undefined},kind:'unavailable'}, {name:'stationary odometer advance',change:{speed:0,position:{x:0,y:0,z:0}},kind:'discontinuity'},
    {name:'no physical displacement',change:{position:{x:0,y:0,z:0}},kind:'discontinuity'}, {name:'forward overspeed',change:{speed:101},kind:'discontinuity'},
    {name:'reverse overspeed',change:{speed:-101},kind:'discontinuity'}, {name:'position teleport',change:{position:{x:10000,y:0,z:0}},kind:'discontinuity'},
    {name:'game-distance jump',change:{odometer:1100000},kind:'discontinuity'}
  ])('does not invent distance for $name',({change,kind})=>{
    const script=new Script(ETS2_A),a=reading(script,{ms:1000,odometer:1000000,minutes:500,position:{x:0,y:0,z:0}}),
      b=reading(script,{ms:2000,odometer:1000343.75,minutes:500,position:{x:19,y:0,z:0},...change});
    if(a.kind!=='reading'||b.kind!=='reading')throw new Error('Reading expected');
    expect(classifyStep(readingPoint(a.sample),readingPoint(b.sample)).odometer.kind).toBe(kind);
  });
  it.each([{base: 240000000, delta: 343.75, elapsed: 1001}, {base: 1100000000, delta: 156.25, elapsed: 997}])('accepts corroborated scaled distance $delta at $base m', ({base, delta, elapsed}) => {
    const script = new Script(ETS2_A);
    const a = reading(script, {ms: 1000, odometer: base, fuel: 100, minutes: 500, position: {x: 0, y: 0, z: 0}});
    const b = reading(script, {ms: 1000 + elapsed, odometer: base + delta, fuel: 99, minutes: 500, position: {x: 19, y: 0, z: 0}});
    if (a.kind !== 'reading' || b.kind !== 'reading') throw new Error('Reading expected');
    expect(classifyStep(readingPoint(a.sample), readingPoint(b.sample)).odometer).toEqual({kind: 'continuous', meters: delta});
  });
});

describe('T17 thresholds', () => {
  it('are the provisional named values of docs/trips.md, with the 5 s adjacency of refuel amounts and proofs', () => {
    expect([GAME_TIME_JUMP_MINUTES, GAME_TIME_JUMP_RATE, POSITION_JUMP_MARGIN_METERS, READING_HOLE_SECONDS, ADJACENT_READING_SECONDS, MAX_PLAUSIBLE_SPEED_MPS]).toEqual([30, 60, 50, 60, 5, 100]);
  });
});

describe('loaded-job coverage (REG-003, REG-008)', () => {
  function deliveredLoadedJob(options: {distance?: number | null; duration?: string | null; observed?: number; gap?: boolean; hole?: boolean; stall?: boolean; cancel?: boolean; initialRegression?: boolean; modeMetadata?: boolean} = {}) {
    const s = new Script(ETS2_A);
    let state = run(initialTripState(), [sessionInput(s.welcome()), s.event(r.jobConfigured(), paused), s.event(r.started())]).state;
    if (options.modeMetadata) state = run(state, [s.event(r.gameMode({mode: 'truckersmp', method: 'module-scan', confidence: 'strong', module: 'synthetic-multiplayer-module.dll'}))]).state;
    if (options.initialRegression) state = run(state, [s.event(r.regression('13000', '12345'))]).state;
    // Ten continuous 100 m steps. The SDK fixture's opening game time is 12345; the delivery is at 12347.
    // `hole` leaves 62 s without readings before the fifth step and `stall` 8 s; the terminal event stays after the last reading.
    const late = options.hole ? 60_000 : options.stall ? 6000 : 0;
    for (let second = 2; second <= 12; second++) {
      state = run(state, [reading(s, {ms: second * 2000 + (second >= 6 ? late : 0), odometer: 10_000 + (second - 2) * (options.observed ?? 1000) / 10,
        fuel: 100, minutes: 12345, clock: options.initialRegression ? GAME_CLOCK_2 : GAME_CLOCK_1, position: {x: second * 20, y: 0, z: 0}})]).state;
    }
    if (options.gap) state = run(state, [s.gap(1)]).state;
    const delivery = r.delivered();
    if (delivery.type !== 'job.delivered') throw new Error('delivery fixture');
    delivery.distance = options.distance === null ? {available: false, reason: 'not-observed', unit: 'm'} : {available: true, value: options.distance ?? 1000, unit: 'm'};
    delivery.deliveryDuration = options.duration === null ? {available: false, reason: 'not-observed', unit: 'min'} : {available: true, value: options.duration ?? '2', unit: 'min'};
    const terminal = s.event(options.cancel ? r.cancelled() : delivery, {simulation: 'paused', advanceMs: 30_000 + (options.hole ? late : 0)});
    terminal.data.occurred.gameTime = {minutes: {available: true, value: '12347'}, clockId: options.initialRegression ? GAME_CLOCK_2 : GAME_CLOCK_1};
    return run(state, [terminal]);
  }
  it('keeps a loaded job unknown until the delivered distance corroborates its start', () => {
    const result = deliveredLoadedJob();
    expect(tripView(result.state, 'ets2').lastClosed).toMatchObject({outcome: 'delivered', recordingCompleteness: 'complete'});
    expect(result.effects.flat()).toContainEqual(expect.objectContaining({kind: 'completeness.add', interval: expect.objectContaining({
      kind: 'discontinuity', detail: expect.objectContaining({annotation: true, cause: 'loaded-job-coverage-confirmed'})})}));
  });
  it('stays complete when the initial load resets time before any observed progress', () => {
    expect(tripView(deliveredLoadedJob({initialRegression: true}).state, 'ets2').lastClosed?.recordingCompleteness).toBe('complete');
  });
  it('can corroborate a loaded job completely after mode metadata and its initial regression', () => {
    const result = deliveredLoadedJob({initialRegression: true, modeMetadata: true});
    expect(tripView(result.state, 'ets2').lastClosed).toMatchObject({outcome: 'delivered', recordingCompleteness: 'complete', gameMode: UNKNOWN_MODE, gameModeAmbiguous: true});
    expect(result.effects.flat()).toContainEqual(expect.objectContaining({kind: 'completeness.add', interval: expect.objectContaining({
      detail: expect.objectContaining({annotation: true, cause: 'loaded-job-coverage-confirmed'})})}));
  });
  it('stays complete across 8 s without readings, which is shorter than a reading hole [synthetic-inference]', () => {
    expect(tripView(deliveredLoadedJob({stall: true}).state, 'ets2').lastClosed).toMatchObject({outcome: 'delivered', recordingCompleteness: 'complete',
      observedDistanceM: {state: 'value', value: 1000}});
  });
  it.each([
    {distance: 3000.5}, {distance: null}, {cancel: true}, {gap: true}, {hole: true}, {observed: 0}, {distance: 0}
  ])('retains partial recording with earlier progress, unavailable evidence, cancellation or real loss: %j', options => {
    const result = deliveredLoadedJob(options);
    const view = tripView(result.state, 'ets2');
    expect((view.lastClosed ?? view.current)?.recordingCompleteness).toBe('partial');
  });
  // A save editor such as CargoMan may date the job a few minutes before the load, and the game may count a little more.
  it.each([{distance: 3000}, {distance: 400}, {duration: '5'}, {duration: null}, {distance: 3000, duration: '5'}])(
    'compares only the delivered distance, at most 2 km above the observed one: %j', options => {
      expect(tripView(deliveredLoadedJob(options).state, 'ets2').lastClosed?.recordingCompleteness).toBe('complete');
    });
  it('does not use route or cargo names to merge two different job configurations', () => {
    const s = new Script(ETS2_A);
    const first = job(), second = job({deliveryDeadline: {available: true, value: '15000', unit: 'min'}});
    expect(jobKey(first)).not.toBe(jobKey(second));
    const result = run(initialTripState(), [sessionInput(s.welcome()), s.event(r.started()), s.event(r.jobConfigured(first)), s.event(r.jobConfigured(second))]);
    const view = tripView(result.state, 'ets2');
    expect(view.lastClosed).toMatchObject({closeReason: 'different-job', recordingCompleteness: 'partial'});
    expect(view.current?.tripUuid).not.toBe(view.lastClosed?.tripUuid);
  });
});

describe('short connection losses (REG-002, REG-003, REG-005, REG-008)', () => {
  const stationary = {odometer: 10_000, fuel: 100, minutes: 12345, simulation: 'paused' as const, position: {x: 1, y: 2, z: 3}};
  const welcome = (s: Script, covered = '3'): TripInput => sessionInput(s.welcome(), covered);
  const checkpoint = (s: Script, retained = 0, value: ReturnType<typeof job> | null = job()): TripInput => ({kind: 'checkpoint', message: s.checkpoint(value, retained)});
  /** Steps every input, also checking that a step never changes the state it is given, and collects effects and refusals. */
  function steps(inputs: Step[], state: TripState = initialTripState()) {
    const effects: TripEffect[] = [], refusals: string[] = [];
    for (const step of inputs) {
      const input = 'version' in step ? carrier(state, step) : step, frozen = structuredClone(state), result = stepTrip(state, input);
      if (!result.ok) throw new Error(result.code);
      expect(state).toEqual(frozen);
      expect(JSON.stringify(result.state)).not.toContain('reconnectRefused');
      state = result.state; effects.push(...result.effects);
      // Storage applies one commit's effects in order, so nothing may name a trip before its trip.open.
      for (const [index, effect] of result.effects.entries()) if (effect.kind === 'trip.open') expect(JSON.stringify(result.effects.slice(0, index))).not.toContain(effect.tripUuid);
      if (result.reconnectRefused) refusals.push(result.reconnectRefused.reason);
    }
    const intervals = effects.flatMap(effect => effect.kind === 'completeness.add' ? [effect.interval] : []);
    return {state, effects, refusals, view: tripView(state, 'ets2'), intervals, causes: intervals.map(interval => interval.detail?.cause)};
  }
  it.each([[59_999, 'complete'], [60_000, 'partial']] as const)('checks a proven offline start from its own occurrence, %d ms', (ms, expected) => {
    const s = new Script(ETS2_A, 'ets2', {minor: 7}), events = [s.event(r.started()), s.event(r.jobConfigured(job()))];
    const message = s.checkpoint(job(), 2);
    const result = steps([welcome(s, '0'), {kind: 'checkpoint', message}, reading(s, {ms: 1999 + ms}), ...events, s.event(r.delivered(), {advanceMs: ms + 100})]);
    expect(result.view.lastClosed?.recordingCompleteness).toBe(expected);
    expect(result.causes).toEqual([ms < 60_000 ? 'short-reconnect' : 'opened-before-attach']);
  });
  it.each(['gap', 'delivery', 'clear'])('checks the next offline job independently after a %s', boundary => {
    const s = new Script(ETS2_A, 'ets2', {minor: 7});
    const events = [s.event(r.started()), s.event(r.jobConfigured(job())),
      boundary === 'gap' ? s.gap(1) : s.event(boundary === 'delivery' ? r.delivered() : r.jobCleared()),
      s.event(r.jobConfigured(otherJob()))];
    const result = steps([welcome(s, '0'), checkpoint(s, 4, otherJob()), reading(s, {ms: 5000}), ...events, s.event(r.delivered())]);
    expect(result.view.lastClosed?.recordingCompleteness).toBe(boundary === 'clear' ? 'complete' : 'partial');
  });
  it('cannot convert an interrupted first replay to an ordinary reconnect', () => {
    const s = new Script(ETS2_A, 'ets2', {minor: 7}), started = s.event(r.started()), configured = s.event(r.jobConfigured());
    const result = steps([welcome(s, '0'), checkpoint(s, 2), reading(s, {ms: 2000}), {kind: 'disconnected'},
      welcome(s, '0'), checkpoint(s, 2), reading(s, {ms: 3000}), s.redeliver(started), s.redeliver(configured), s.event(r.delivered())]);
    expect(result.view.lastClosed?.recordingCompleteness).toBe('partial');
  });
  it('excludes a retained pause from first-attachment running time', () => {
    const s = new Script(ETS2_A, 'ets2', {minor: 7}), events = [s.event(r.started()), s.event(r.jobConfigured()),
      s.event(r.paused(), {simulation: 'paused'}), s.event(r.started(), {advanceMs: 200_000})];
    const result = steps([welcome(s, '0'), checkpoint(s, 4), reading(s, {ms: 205_000}), ...events, s.event(r.delivered(), {advanceMs: 3000})]);
    expect(result.view.lastClosed?.recordingCompleteness).toBe('complete');
  });
  it('does not infer an observed start from an isolated offline configuration', () => {
    const s = new Script(ETS2_A, 'ets2', {minor: 7}), config = s.event(r.jobConfigured(job())), message = s.checkpoint(job(), 1);
    const result = steps([welcome(s, '0'), {kind: 'checkpoint', message}, config, reading(s, {ms: 2000})]);
    expect(result.causes).toContain('opened-before-attach');
  });
  /** A pause (event 3), one reading in it and a disconnection. */
  function lost(before: Partial<At> | null = {}) {
    const {s, trip, rows} = opened();
    const {state} = steps([...rows.map(([step]) => step), s.event(r.paused(), paused), ...(before === null ? [] : [reading(s, {ms: 3000, ...stationary, ...before})]), {kind: 'disconnected'}]);
    return {s, trip, state};
  }
  /** A running reading at 2 s, a disconnection and a reconnection whose retained events and first reading follow. */
  function driving(retained: (s: Script) => Step[], read: Partial<At> & {ms: number}) {
    const {s, trip, rows} = opened();
    const {state} = steps([...rows.map(([step]) => step), reading(s, {ms: 2000, odometer: 1000, fuel: 400}), {kind: 'disconnected'}]), events = retained(s);
    return {s, trip, ...steps([welcome(s, '2'), checkpoint(s, events.length), reading(s, {odometer: 1000, fuel: 400, ...read}), ...events], state)};
  }
  it('records a loss during a pause as an annotation and closes complete', () => {
    const {s, trip, state} = lost();
    const result = steps([welcome(s), checkpoint(s), reading(s, {ms: 6000, ...stationary}), s.event(r.started()), s.event(r.delivered())], state);
    expect(result.intervals).toEqual([{tripUuid: trip, kind: 'discontinuity', startUtcMs: at(3), startMonotonicNs: '1002999000000', endMonotonicNs: '1003000000000', sourceClockId: s.clockId,
      detail: {cause: 'short-reconnect', annotation: true, runningMs: 0, odometerDeltaM: 0, recoveredThroughEventSeq: '3'}}]);
    expect([result.view.lastClosed?.recordingCompleteness, result.refusals]).toEqual(['complete', []]);
  });
  it.each([
    {after: {odometer: 10_040, position: {x: 40, y: 2, z: 3}}}, {after: {fuel: 99}}, {after: {minutes: 12346}}, {after: {position: {x: 40, y: 2, z: 3}}}, {after: {noTruck: true}}, {after: {simulation: 'running' as const}},
    {before: {simulation: 'running' as const}}, {after: {position: undefined}}, {after: {fuel: undefined}}, {after: {odometer: undefined}}, {before: {noTruck: true}},
    // The checkpoint's state can lag the retained events, so its job decides nothing.
    {job: null}, {job: job({cargoLoaded: {available: true, value: false}})}
  ])('does not need the same state on both sides of a short loss: %j', options => {
    const {s, state} = lost(options.before);
    const result = steps([welcome(s), checkpoint(s, 0, 'job' in options ? options.job : job()), reading(s, {ms: 6000, ...stationary, ...options.after}), s.event(r.started()), s.event(r.delivered())], state);
    expect([result.causes, result.view.lastClosed?.recordingCompleteness]).toEqual([['short-reconnect'], 'complete']);
  });
  it.each([[61_999, 'complete'], [62_000, 'partial']] as const)('allows less than READING_HOLE_SECONDS of driving without a connection: first reading at %d ms', (ms, completeness) => {
    const {s, state, trip} = driving(() => [], {ms, odometer: 2200, fuel: 399});
    const result = steps([s.event(r.delivered())], state);
    expect(result.view.lastClosed?.recordingCompleteness).toBe(completeness);
    // The step across a short loss is an ordinary step; nothing is bridged across a long one.
    expect(result.effects.filter(effect => effect.kind === 'trip.update')).toEqual(completeness === 'complete' ? [fuel(trip, 1, 1200)] : [partial(trip)]);
    expect(result.intervals).toMatchObject([completeness === 'complete' ? {kind: 'discontinuity', detail: {cause: 'short-reconnect', runningMs: 59_999, odometerDeltaM: 1200}}
      : {kind: 'not-connected', detail: {cause: 'disconnected', odometerDeltaM: 1200}}]);
  });
  it('counts only running time, split by the retained events at their source times', () => {
    // Running from 2 s to 11.999 s and from 611.999 s to the reading at 660 s: 58 s of a 658 s loss.
    const stop = (s: Script) => [s.event(r.paused(), {...paused, advanceMs: 10_000}), s.event(r.started(), {advanceMs: 600_000})];
    expect(driving(stop, {ms: 660_000}).refusals).toEqual([]);
    expect(driving(stop, {ms: 662_001}).refusals).toEqual(['running-time']);
    expect(driving(s => [...stop(s), s.event(r.paused(), {...paused, advanceMs: 10_000})], {ms: 2_000_000}).refusals).toEqual([]);
  });
  it('waits for every retained event before it decides', () => {
    const {s, rows} = opened(), events = [s.event(r.fined()), s.event(r.toll())];
    const before = steps([...rows.map(([step]) => step), reading(s, {ms: 2000}), {kind: 'disconnected'}, welcome(s, '2'), checkpoint(s, 2), reading(s, {ms: 5000}), events[0]]);
    expect([before.causes, before.refusals, before.view.current?.recordingCompleteness]).toEqual([[], [], 'unknown']);
    expect(steps([events[1]], before.state).causes).toEqual(['short-reconnect']);
  });
  it('counts a drive between two stops during a short loss', () => {
    const {s, state} = lost({speed: 0, simulation: 'running'});
    const result = steps([welcome(s), checkpoint(s), reading(s, {ms: 30_000, ...stationary, speed: 0, odometer: 10_300, position: {x: 301, y: 2, z: 3}}), s.event(r.started())], state);
    expect([result.causes, result.view.current?.observedDistanceM]).toEqual([['short-reconnect'], {state: 'value', value: 300}]);
  });
  it('finds an odometer jump in a loss that was paused throughout', () => {
    const {s, state} = lost({speed: 0});
    const result = steps([welcome(s), checkpoint(s), reading(s, {ms: 30_000, ...stationary, speed: 0, odometer: 10_300, position: {x: 301, y: 2, z: 3}}), s.event(r.started())], state);
    expect(result.causes).toEqual(['short-reconnect', 'odometer-jump']);
  });
  it('measures a loss from the events when the last reading still shows the pause before them', () => {
    // The checkpoint lags the retained start, and the connection ends before the next snapshot.
    const {s, rows} = opened(), started = s.event(r.started());
    const result = steps([...rows.map(([step]) => step), {kind: 'disconnected'}, welcome(s, '2'), checkpoint(s, 1), reading(s, {ms: 3000, simulation: 'paused'}), started, {kind: 'disconnected'},
      welcome(s), checkpoint(s), reading(s, {ms: 600_000, odometer: 10_000})]);
    expect(result.refusals).toEqual(['no-earlier-reading', 'running-time']);
  });
  it('knows a loss that ends before the first event of the service', () => {
    const s = new Script(ETS2_A), configured = s.event(r.jobConfigured());
    const result = steps([sessionInput(s.welcome()), checkpoint(s, 0, null), reading(s, {ms: 0}), {kind: 'disconnected'}, welcome(s, '0'), checkpoint(s, 1, null), reading(s, {ms: 2500}), configured, s.event(r.started())]);
    expect(result.causes).toEqual(['opened-at-load', 'short-reconnect']);
    expect(result.view.current?.recordingCompleteness).toBe('unknown');
  });
  it('takes the bounds of a loss from the last reading when no event of the trip is known', () => {
    const s = new Script(ETS2_A), trip = uuid(ETS2_A, '2');
    s.next = 3n;
    const seed: TripSeed = {tripUuid: trip, pluginSessionId: ETS2_A, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: at(2), recordingCompleteness: 'unknown'};
    const result = steps([sessionInput(s.welcome(), '2', [seed]), checkpoint(s), reading(s, {ms: 1000}), {kind: 'disconnected'}, welcome(s, '2'), checkpoint(s), reading(s, {ms: 4000}), s.event(r.fined())]);
    expect(result.intervals.at(-1)).toMatchObject({kind: 'discontinuity', startMonotonicNs: ns(1000), detail: {cause: 'short-reconnect', runningMs: 3000}});
  });
  it.each([4000, 6000])('finds an odometer jump between two stops of one connection %d ms apart', gap => {
    const {s, rows} = opened(), stop = {speed: 0, minutes: 12345};
    const result = steps([...rows.map(([step]) => step), reading(s, {...stop, ms: 1000, odometer: 1000, position: {x: 0, y: 0, z: 0}}),
      reading(s, {...stop, ms: 1000 + gap, odometer: 1040, position: {x: 40, y: 0, z: 0}}), s.event(r.fined())]);
    expect([result.causes, result.view.current?.observedDistanceM.state]).toEqual([['odometer-jump'], 'missing']);
  });
  it('still finds a jump inside a short loss, and counts a refuel in it once', () => {
    const jump = driving(s => [s.event(r.paused(), paused)], {ms: 10_000, odometer: 1000, minutes: 12_945, position: {x: 9000, y: 0, z: 0}});
    expect(jump.causes).toEqual(['short-reconnect', 'game-time-jump', 'position-jump']);
    const {s, state} = driving(() => [], {ms: 10_000, fuel: 450});
    const refuel = steps([reading(s, {ms: 11_000, odometer: 1010, fuel: 450}), s.event(r.paused(), paused)], state);
    expect(refuel.intervals.filter(interval => interval.detail?.cause === 'refuel').map(interval => interval.detail?.addedLiters)).toEqual([50]);
  });
  it.each([[0, 'complete'], [60_000, 'partial']] as const)('decides at an outcome retained from the loss, %d ms after the last reading at the earliest', (advanceMs, completeness) => {
    const result = driving(s => [s.event(r.delivered(), {advanceMs: 1000 + advanceMs}), s.event(r.jobCleared())], {ms: 90_000});
    expect([result.view.lastClosed?.outcome, result.view.lastClosed?.recordingCompleteness]).toEqual(['delivered', completeness]);
    expect(result.causes).toEqual([completeness === 'complete' ? 'short-reconnect' : 'disconnected']);
  });
  it('leaves the distance and fuel after the last reading out of a trip that closes during the loss', () => {
    const {s, rows, trip} = opened();
    const before = [reading(s, {ms: 1000, odometer: 1000, fuel: 400}), reading(s, {ms: 2000, odometer: 1020, fuel: 399.5}), {kind: 'disconnected'} as const];
    const {state} = steps([...rows.map(([step]) => step), ...before]), events = [s.event(r.delivered(), {advanceMs: 1000}), s.event(r.jobCleared())];
    const result = steps([welcome(s, '2'), checkpoint(s, 2), reading(s, {ms: 9000, odometer: 1120, fuel: 397}), ...events], state);
    expect(result.effects.filter(effect => effect.kind === 'trip.update')).toEqual([fuel(trip, 0.5, 20)]);
    expect([result.view.lastClosed?.recordingCompleteness, result.causes]).toEqual(['complete', ['short-reconnect']]);
  });
  it.each([[0, 'complete', ['short-reconnect']], [60_000, 'partial', ['opened-before-attach']]] as const)(
    'keeps a trip that opens during a loss when less than a minute of it is driven without a connection: %d ms', (advanceMs, completeness, causes) => {
      const {s, rows} = opened(), first = steps([...rows.map(([step]) => step), s.event(r.delivered()), s.event(r.jobCleared()), reading(s, {ms: 4000}), {kind: 'disconnected'}]);
      // Two minutes of free driving before the configuration belong to no trip.
      const events = [s.event(r.jobConfigured(otherJob()), {advanceMs: 120_000})], readAt = 124_500 + advanceMs;
      const result = steps([welcome(s, '4'), checkpoint(s, 1, otherJob()), reading(s, {ms: readAt}), ...events, s.event(r.delivered(), {advanceMs: 1000 + advanceMs})], first.state);
      expect(result.view.lastClosed).toMatchObject({tripUuid: uuid(s.session, '5'), recordingCompleteness: completeness});
      expect(result.causes).toEqual(causes);
    });
  it('closes one trip and opens the next during the same loss without making either partial', () => {
    const loss = driving(s => [s.event(r.delivered()), s.event(r.jobCleared()), s.event(r.jobConfigured(otherJob()))], {ms: 8000});
    // The last retained event opens the trip, so its loss waits for the next input.
    expect(loss.causes).toEqual(['short-reconnect']);
    const result = {view: loss.view, causes: [...loss.causes, ...steps([loss.s.event(r.fined())], loss.state).causes]};
    expect([result.view.lastClosed?.recordingCompleteness, result.view.current?.recordingCompleteness, result.causes]).toEqual(['complete', 'unknown', ['short-reconnect', 'short-reconnect']]);
  });
  it('leaves a retained save load and a retained gap as losses', () => {
    const load = driving(s => [s.event(r.timersRestart())], {ms: 6000});
    expect(load.view.lastClosed).toMatchObject({closeReason: 'discontinuity', recordingCompleteness: 'partial'});
    const gap = driving(s => [s.gap(1)], {ms: 6000});
    expect([gap.refusals, gap.causes.includes('disconnected')]).toEqual([['event-gap'], true]);
    expect([gap.view.lastClosed ?? gap.view.current]).toMatchObject([{recordingCompleteness: 'partial'}]);
  });
  it('goes on with an undecided loss when the next connection ends early', () => {
    const twice = (ms: number) => {
      const {s, state} = lost({simulation: 'running'});
      return steps([welcome(s), checkpoint(s), {kind: 'disconnected'}, welcome(s), checkpoint(s), reading(s, {...stationary, ms}), s.event(r.started())], state);
    };
    const short = twice(60_000);
    expect(short.intervals).toMatchObject([{kind: 'discontinuity', startMonotonicNs: '1002999000000', detail: {cause: 'short-reconnect', runningMs: 57_000}}]);
    expect(twice(63_000).refusals).toEqual(['running-time']);
  });
  it('records an undecided loss as one when the game restarts', () => {
    const {s, trip, state} = lost(), second = new Script(ETS2_B);
    const result = steps([welcome(s), checkpoint(s), {kind: 'disconnected'}, sessionInput(second.welcome()), second.event(r.truckConfigured(), paused)], state);
    expect(result.intervals).toEqual([{tripUuid: trip, kind: 'not-connected', startUtcMs: at(3), detail: {cause: 'disconnected', odometerDeltaM: null}}]);
  });
  it('drops an unsent annotation\'s source-clock bounds when a new plugin session starts', () => {
    const {s, trip, state} = lost(), second = new Script(ETS2_B);
    const result = steps([welcome(s), checkpoint(s), reading(s, {ms: 4000, ...stationary}), {kind: 'disconnected'}, sessionInput(second.welcome()), second.event(r.truckConfigured(), paused)], state);
    expect(result.intervals).toEqual([{tripUuid: trip, kind: 'discontinuity', startUtcMs: at(3),
      detail: {cause: 'short-reconnect', annotation: true, runningMs: 0, odometerDeltaM: 0, recoveredThroughEventSeq: '3'}}]);
  });
  it.each([
    ['no-earlier-reading', s => [welcome(s)], null],
    ['source-clock-changed', s => { const other = s.welcome(); return [sessionInput({...other, capture: {...other.capture, clockId: GAME_CLOCK_2}}, '3')]; }],
    ['source-clock-changed', s => [welcome(s), checkpoint(s), reading(s, {ms: 6000, ...stationary, captureClock: GAME_CLOCK_2})]],
    ['event-before-reading', s => [welcome(s), s.event(r.started())]],
    ['event-before-reading', s => [welcome(s), checkpoint(s), s.event(r.started())]],
    ['event-time', s => { const event = s.event(r.fined()); event.data.occurred.monotonicNs = {available: false, reason: 'not-observed'}; return [welcome(s), checkpoint(s, 1), event]; }],
    ['checkpoint-coverage', s => { const stale = s.checkpoint(job()), {status} = stale.data;
      return [welcome(s), {kind: 'checkpoint', message: {...stale, data: {...stale.data, status: {...status, delivery: {...status.delivery, nextEventSeq: '3'}}}}}]; }],
    ['event-gap', s => { const gap = s.gap(1); return [welcome(s), checkpoint(s, 1), reading(s, {ms: 6000, ...stationary}), gap]; }]
  ] as [string, (s: Script) => Step[], null?][])('names why a loss is not known to be short, once: %s', (reason, inputs, before) => {
    const {s, state} = lost(before);
    const result = steps(inputs(s), state);
    expect(result.refusals).toEqual([reason]);
    expect((result.view.current ?? result.view.lastClosed)?.recordingCompleteness).toBe('partial');
  });
  it('records the odometer change of a refused loss once the first reading arrives', () => {
    const {s, state} = lost({simulation: 'running'});
    const stale = s.checkpoint(job());
    stale.data.status.delivery.nextEventSeq = '3';
    const result = steps([welcome(s), {kind: 'checkpoint', message: stale}, reading(s, {ms: 6000, ...stationary, odometer: 10_300}), s.event(r.started())], state);
    expect(result.intervals).toMatchObject([{kind: 'not-connected', detail: {cause: 'disconnected', odometerDeltaM: 300}}]);
  });
  /** A new service in the session of the trip opened at eventSeq 2, resumed from a stored reading at 2 s while running. */
  function restarted(resume: Partial<NonNullable<TripSeed['resume']>> | null = {}) {
    // The new service's events are labelled after the stored reading.
    const s = new Script(ETS2_A, 'ets2', {utcMs: at(70)}), trip = uuid(ETS2_A, '2'), mark = ns(2000);
    const seed: TripSeed = {tripUuid: trip, pluginSessionId: ETS2_A, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: at(2), recordingCompleteness: 'unknown', observedDistanceM: 500,
      ...(resume === null ? {} : {resume: {utcMs: at(2), monotonicNs: mark, clockId: s.clockId, runClock: {clockId: s.clockId, running: true, markNs: mark, runningNs: '0'}, loadCheck: false, pendingLoss: false, ...resume}})};
    s.next = 3n;
    return {s, trip, seed};
  }
  it.each([[61_999, 'complete'], [62_000, 'partial']] as const)('decides a service restart within the session like a connection loss: first reading at %d ms (REG-012)', (ms, completeness) => {
    const {s, trip, seed} = restarted();
    const result = steps([sessionInput(s.welcome(), '2', [seed]), checkpoint(s), reading(s, {ms, odometer: 2200, fuel: 399}), s.event(r.delivered())]);
    expect([result.view.lastClosed?.recordingCompleteness, result.refusals]).toEqual(completeness === 'complete' ? ['complete', []] : ['partial', ['running-time']]);
    // No reading before the restart is kept, so the recorder's own totals start again after it (docs/trips.md, cold start).
    expect(result.intervals).toEqual([completeness === 'complete'
      ? {tripUuid: trip, kind: 'discontinuity', startUtcMs: at(2), startMonotonicNs: ns(2000), sourceClockId: s.clockId,
        detail: {cause: 'short-reconnect', annotation: true, restart: true, runningMs: 59_999, odometerDeltaM: null, recoveredThroughEventSeq: '2'}}
      : {tripUuid: trip, kind: 'not-connected', detail: {cause: 'consumer-restart'}}]);
    expect(result.view.lastClosed?.observedDistanceM).toEqual({state: 'value', value: 500});
  });
  it.each([[30_000, 'complete'], [62_000, 'partial']] as const)('passes an undecided restart to the next connection: first reading at %d ms (REG-012)', (ms, completeness) => {
    const {s, seed} = restarted();
    const result = steps([sessionInput(s.welcome(), '2', [seed]), checkpoint(s), {kind: 'disconnected'}, welcome(s, '2'), checkpoint(s), reading(s, {ms, odometer: 2200, fuel: 399}), s.event(r.delivered())]);
    expect([result.view.lastClosed?.recordingCompleteness, result.intervals.map(interval => [interval.kind, interval.detail])]).toEqual([completeness, [completeness === 'complete'
      ? ['discontinuity', {cause: 'short-reconnect', annotation: true, restart: true, runningMs: ms - 2000, odometerDeltaM: null, recoveredThroughEventSeq: '2'}]
      : ['not-connected', {cause: 'consumer-restart'}]]]);
  });
  it('counts only the running time of a restart: a long pause in the stored events is not driving (REG-012)', () => {
    const {s, seed} = restarted({runClock: {clockId: SCRIPT_CLOCK, running: false, markNs: ns(3000), runningNs: '1000000000'}});
    const result = steps([sessionInput(s.welcome(), '2', [seed]), checkpoint(s), reading(s, {ms: 600_000, simulation: 'paused'}), s.event(r.delivered())]);
    expect([result.view.lastClosed?.recordingCompleteness, result.causes, result.intervals[0]?.detail?.runningMs]).toEqual(['complete', ['short-reconnect'], 1000]);
  });
  it.each([
    ['no-earlier-reading', null], ['load-check', {loadCheck: true}], ['pending-loss', {pendingLoss: true}], ['event-time', {runClock: null}],
    ['source-clock-changed', {clockId: OTHER_CLOCK, runClock: {clockId: OTHER_CLOCK, running: true, markNs: ns(2000), runningNs: '0'}}]
  ] as const)('keeps a service restart a loss when it cannot be measured: %s (REG-012)', (reason, resume) => {
    const {s, trip, seed} = restarted(resume);
    const result = steps([sessionInput(s.welcome(), '2', [seed]), checkpoint(s), reading(s, {ms: 3000, odometer: 1000, fuel: 400}), s.event(r.delivered())]);
    expect([result.view.lastClosed?.recordingCompleteness, result.refusals, result.intervals]).toEqual(['partial', [reason],
      [{tripUuid: trip, kind: 'not-connected', detail: {cause: 'consumer-restart'}}]]);
  });
});

describe('observed distance (T16)', () => {
  it('a road stop is a continuous 0 m step, persisted once at the next carrier (REG-001) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const state = play([...rows, [reading(s, {ms: 0, odometer: 1000})], [reading(s, {ms: 1000, odometer: 1000})],
      [s.event(r.fined()), [attr(trip, 'trip'), distance(trip, 0)]], [reading(s, {ms: 2000, odometer: 1000})], [s.event(r.paused(), paused)]]);
    expect(tripView(state, 'ets2').current).toMatchObject({observedDistanceM: {state: 'value', value: 0}, recordingCompleteness: 'unknown'});
  });
  it('a pause adds nothing and a paused stretch is not a reading hole (REG-002) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    play([...rows, [reading(s, {ms: 0, odometer: 1000})], [reading(s, {ms: 1000, odometer: 1025})], [reading(s, {ms: 2000, odometer: 1050})],
      [s.event(r.paused(), paused), [distance(trip, 50)]],
      [reading(s, {ms: 3000, odometer: 1050, simulation: 'paused'})], [reading(s, {ms: 9000, odometer: 1050, simulation: 'paused'})],
      [s.event(r.started())],
      [reading(s, {ms: 10_000, odometer: 1075})],
      // 50 m, 0 m and 0 m, then 25 m: 75 m. The trip stays clean, so the delivery closes it complete.
      [s.event(r.delivered()), [attr(trip, 'trip'), distance(trip, 75), delivered(trip, 'complete', at(5))]]]);
  });
  it('excludes and annotates an odometer regression and a jump (REG-008, teleport) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    play([...rows, [reading(s, {ms: 0, odometer: 1000})], [reading(s, {ms: 1000, odometer: 990})], [reading(s, {ms: 2000, odometer: 1010})],
      // 48,990 m in 1 s is beyond 100 m/s × 1 s + 50 m: a jump such as a road-service teleport.
      [reading(s, {ms: 3000, odometer: 50_000})], [reading(s, {ms: 4000, odometer: 50_020})],
      [s.event(r.paused(), paused), [distance(trip, 40),
        note(trip, {cause: 'odometer-regressed', deltaM: -10, atMonotonicNs: ns(1000)}), note(trip, {cause: 'odometer-jump', deltaM: 48_990, atMonotonicNs: ns(3000)})]]]);
  });
  it('keeps a one-quantum 20 Hz step of a 600,000 km odometer continuous (float32 margin) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    play([...rows, [reading(s, {ms: 0, odometer: 600_000_000})], [reading(s, {ms: 50, odometer: 600_000_062.5})], [reading(s, {ms: 100, odometer: 600_000_125})],
      [s.event(r.paused(), paused), [distance(trip, 125)]]]);
  });
  it('excludes truck, source and save-load game-clock boundaries without annotating them (REG-008) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    play([...rows, [reading(s, {ms: 0, odometer: 1000, minutes: 5000})],
      // A different truck (its plate) and then a rotated game clock with an earlier odometer, as after a save load.
      [reading(s, {ms: 1000, odometer: 200_000, minutes: 5000, plate: 'SYN 0009'})], [reading(s, {ms: 2000, odometer: 200_010, minutes: 5000, plate: 'SYN 0009'})],
      [reading(s, {ms: 3000, odometer: 199_000, minutes: 4000, clock: GAME_CLOCK_2, plate: 'SYN 0009'})], [reading(s, {ms: 4000, odometer: 199_010, minutes: 4000, clock: GAME_CLOCK_2, plate: 'SYN 0009'})],
      // Another capture clock is another source lifetime.
      [reading(s, {ms: 5000, odometer: 199_020, minutes: 4000, clock: GAME_CLOCK_2, plate: 'SYN 0009', captureClock: '30000000-0000-4000-8000-0000000000ff'})],
      [s.event(r.paused(), paused), [distance(trip, 20)]]]);
  });
  it('counts a step only when the trip was active at both readings: not across its opening or its clear [synthetic-inference]', () => {
    const s = new Script(ETS2_A), trip = uuid(ETS2_A, '2');
    play([[sessionInput(s.welcome())], [s.event(r.started())], [reading(s, {ms: 0, odometer: 1000})],
      [s.event(r.jobConfigured()), [open(trip, at(2))]],
      [reading(s, {ms: 1000, odometer: 1100})], [reading(s, {ms: 2000, odometer: 1200})],
      [s.event(r.jobCleared(), paused), [distance(trip, 100)]],
      [reading(s, {ms: 3000, odometer: 1300, simulation: 'paused'})], [reading(s, {ms: 4000, odometer: 1400, simulation: 'paused'})],
      [s.event(r.delivered(), paused), [attr(trip, 'trip'), delivered(trip, 'complete', at(4))]]]);
  });
  it('is persisted before a close even when the last change came after the previous carrier (REG-001) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const state = play([...rows, [reading(s, {ms: 0, odometer: 1000})], [reading(s, {ms: 1000, odometer: 1100})],
      [s.event(r.delivered()), [attr(trip, 'trip'), distance(trip, 100), delivered(trip, 'complete', at(3))]]]);
    expect(tripView(state, 'ets2').lastClosed).toMatchObject({observedDistanceM: {state: 'value', value: 100}});
  });
  it('is persisted before a restart close of an earlier plugin session (T11) [synthetic-inference]', () => {
    const {s, trip, rows} = opened(), b = new Script(ETS2_B, 'ets2', {utcMs: BASE_UTC + 100_000});
    play([...rows, [reading(s, {ms: 0, odometer: 1000})], [reading(s, {ms: 1000, odometer: 1100})], [{kind: 'disconnected'}], [sessionInput(b.welcome())],
      [b.event(r.paused(), paused), [distance(trip, 100),
        {kind: 'trip.close', tripUuid: trip, outcome: 'none', closeReason: 'restart', recordingCompleteness: 'partial', endedUtcMs: at(2)}]]]);
  });
  it('a resumed trip continues from its stored distance (cold start) [synthetic-inference]', () => {
    const s = new Script(ETS2_A), trip = uuid(ETS2_A, '2');
    const seed: TripSeed = {tripUuid: trip, pluginSessionId: ETS2_A, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: at(2), recordingCompleteness: 'unknown', observedDistanceM: 500};
    s.next = 3n;
    play([[sessionInput(s.welcome(), '2', [seed])], [reading(s, {ms: 0, odometer: 1000})], [reading(s, {ms: 1000, odometer: 1100})],
      [s.event(r.paused(), paused), [partial(trip), {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', detail: {cause: 'consumer-restart'}}}, distance(trip, 600)]]]);
  });
});

describe('resumed cleared trips (fix round 1)', () => {
  it('a resumed seed whose job was cleared awaits its outcome and counts no distance [synthetic-inference]', () => {
    const s = new Script(ETS2_A, 'ets2', {utcMs: BASE_UTC + 2000}), trip = uuid(ETS2_A, '2');
    const seed: TripSeed = {tripUuid: trip, pluginSessionId: ETS2_A, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: at(2), recordingCompleteness: 'unknown',
      observedDistanceM: 500, awaitingOutcome: true};
    s.next = 3n;
    const state = play([[sessionInput(s.welcome(), '2', [seed])], [reading(s, {ms: 0, odometer: 1000})], [reading(s, {ms: 1000, odometer: 1100})],
      // The delivery after the clear still attaches (DESIGN-DECISIONS.md, October 13, 2026); the free-driving 100 m are not the trip's.
      [s.event(r.delivered(), paused), [partial(trip), {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', detail: {cause: 'consumer-restart'}}},
        attr(trip, 'trip'), delivered(trip, 'partial', at(3))]]]);
    expect(tripView(state, 'ets2').lastClosed).toMatchObject({observedDistanceM: {state: 'value', value: 500}});
  });
});

describe('connection holes (T16)', () => {
  it('records no odometer change across a disconnection when the truck is unknown at both readings (advisory review) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    // The truck is not observed on both sides for the same reason: its identity is unknown, so no change is recorded.
    play([...rows, [reading(s, {ms: 2000, odometer: 1000, noTruck: true})], [{kind: 'disconnected'}], [sessionInput(s.welcome(), '2')],
      [reading(s, {ms: 60_000, odometer: 1300, noTruck: true})],
      [s.event(r.paused(), paused), [partial(trip), {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', startUtcMs: at(2),
        startMonotonicNs: '1001999000000', endMonotonicNs: '1002000000000', sourceClockId: s.clockId, detail: {cause: 'disconnected', odometerDeltaM: null}}}]]]);
  });
  it('compares trucks by brand, model and plate for the odometer change, and always records the key (fix round 1) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const notConnected = (odometerDeltaM: number | null): TripEffect => ({kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', startUtcMs: at(2),
      startMonotonicNs: '1001999000000', endMonotonicNs: '1002000000000', sourceClockId: s.clockId, detail: {cause: 'disconnected', odometerDeltaM}}});
    play([...rows, [reading(s, {ms: 2000, odometer: 1000})], [{kind: 'disconnected'}], [sessionInput(s.welcome(), '2')],
      // Only the plate country differs: the same truck, so the change is recorded.
      [reading(s, {ms: 60_000, odometer: 1300, country: 'elsewhere'})],
      [s.event(r.paused(), paused), [partial(trip), notConnected(300)]],
      // A connection without any reading still records the key, as null.
      [{kind: 'disconnected'}], [sessionInput(s.welcome(), '3')], [{kind: 'disconnected'}], [sessionInput(s.welcome(), '3')],
      [s.event(r.started()), [{kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', startUtcMs: at(3), startMonotonicNs: '1002999000000', endMonotonicNs: '1003000000000',
        sourceClockId: s.clockId, detail: {cause: 'disconnected', odometerDeltaM: null}}}]]]);
  });
  it('bridges nothing across a reconnection and records the odometer change in its not-connected interval [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const state = play([...rows, [reading(s, {ms: 0, odometer: 1000})], [reading(s, {ms: 1000, odometer: 1100})],
      [s.event(r.paused(), paused), [distance(trip, 100)]],
      [{kind: 'disconnected'}], [sessionInput(s.welcome(), '3')],
      // 5,000 m in 59 s would be a plausible step: only the hole keeps it out of the trip.
      [reading(s, {ms: 60_000, odometer: 6100})], [reading(s, {ms: 61_000, odometer: 6110})],
      [s.event(r.started()), [partial(trip),
        {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', startUtcMs: at(3), startMonotonicNs: '1002999000000', endMonotonicNs: '1003000000000',
          sourceClockId: s.clockId, detail: {cause: 'disconnected', odometerDeltaM: 5000}}}, distance(trip, 110)]]]);
    expect(tripView(state, 'ets2').current).toMatchObject({observedDistanceM: {state: 'value', value: 110}, recordingCompleteness: 'partial'});
  });
  it('records a null odometer change when the truck changed or a reading lacks the odometer [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    play([...rows, [reading(s, {ms: 0, odometer: 1000})], [{kind: 'disconnected'}], [sessionInput(s.welcome(), '2')],
      [reading(s, {ms: 60_000, odometer: 6100, plate: 'SYN 0009'})],
      [s.event(r.paused(), paused), [partial(trip),
        {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', startUtcMs: at(2), startMonotonicNs: '1001999000000', endMonotonicNs: '1002000000000',
          sourceClockId: s.clockId, detail: {cause: 'disconnected', odometerDeltaM: null}}}]]]);
  });
});

describe('fuel (T16)', () => {
  it('excludes refuels, reports them per episode and keeps small increases out of refuels (REG-008) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const state = play([...rows, [reading(s, {ms: 0, odometer: 1000, fuel: 400})], [reading(s, {ms: 1000, odometer: 1000, fuel: 399.5})],
      // +0.0078125 L is within FUEL_NOISE_LITERS (0.01): not a refuel.
      [reading(s, {ms: 2000, odometer: 1000, fuel: 399.5078125})],
      // One refuel episode over two steps, then consumption, then a second episode.
      [reading(s, {ms: 3000, odometer: 1000, fuel: 450})], [reading(s, {ms: 4000, odometer: 1000, fuel: 500})], [reading(s, {ms: 5000, odometer: 1000, fuel: 499})],
      [reading(s, {ms: 6000, odometer: 1000, fuel: 520})],
      // ET-016 PR-6 (J8): the carrier's update also persists fuel used, 1.4921875 L as computed below.
      [s.event(r.paused(), paused), [fuel(trip, 1.4921875, 0),
        refuelNote(s, trip, [[2000, 399.5078125], [3000, 450], [4000, 500]], 100.4921875),
        refuelNote(s, trip, [[5000, 499], [6000, 520]], 21)]]]);
    // Consumed 0.5 + 1 L minus the 0.0078125 L increase; refuels 50.4921875 + 50 + 21 L in two episodes.
    expect(tripView(state, 'ets2').current).toMatchObject({fuelUsedL: {state: 'value', value: 1.4921875}, refuelledL: 121.4921875, refuels: 2});
  });
  it('marks a refuel episode that continues after its annotation was sent (fix round 1) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    play([...rows, [reading(s, {ms: 2000, fuel: 400})], [reading(s, {ms: 3000, fuel: 450})],
      [s.event(r.paused(), {...paused, advanceMs: 1100}), [refuelNote(s, trip, [[2000, 400], [3000, 450]], 50)]],
      [reading(s, {ms: 4000, fuel: 500, simulation: 'paused'})],
      [s.event(r.started(), {advanceMs: 1000}), [refuelNote(s, trip, [[3000, 450], [4000, 500]], 50, true)]]]);
  });
  it('splits a long refill into measured chunks with one shared endpoint', () => {
    const {s, trip, rows} = opened();
    const readings: [number, number][] = Array.from({length: 70}, (_, i) => [3000 + i * 50, 100 + i]);
    const state = play([...rows, ...readings.map(([ms, fuel]): Row => [reading(s, {ms, fuel})]),
      [s.event(r.paused(), {...paused, advanceMs: 5000}),
        [refuelNote(s, trip, readings.slice(0, 64), 63), refuelNote(s, trip, readings.slice(63), 6, true)]]]);
    expect(tripView(state, 'ets2').current).toMatchObject({refuelledL: 69, refuels: 1});
  });
  it('reports fuel used as not observed before a continuous fuel step [synthetic-inference]', () => {
    const {s, rows} = opened();
    const state = play([...rows, [reading(s, {ms: 0, odometer: 1000})], [reading(s, {ms: 1000, odometer: 1000, fuel: 300})]]);
    expect(tripView(state, 'ets2').current).toMatchObject({fuelUsedL: {state: 'missing', reason: 'not-observed'}, refuelledL: 0, refuels: 0});
  });
});

// ET-016 PR-6 (J8, S-1): fuel used is persisted exactly like observed distance. Expected values are written by hand from
// docs/trips.md ("Persistence") and the fuel rule of T16; fuel levels are binary fractions, so every sum is exact.
describe('fuel used persistence (J8, S-1)', () => {
  it('is persisted on a carrier when it changed, zero as a value, and not sent again while unchanged (REG-008) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const state = play([...rows, [reading(s, {ms: 0, fuel: 400})], [reading(s, {ms: 1000, fuel: 400})],
      // An unchanged level is a continuous fuel step: 0 L is a value, not unavailable.
      [s.event(r.fined()), [attr(trip, 'trip'), fuel(trip, 0)]],
      [reading(s, {ms: 2000, fuel: 400})], [s.event(r.toll()), [attr(trip, 'trip')]],
      [reading(s, {ms: 3000, fuel: 399.5})], [s.event(r.paused(), paused), [fuel(trip, 0.5)]]]);
    expect(tripView(state, 'ets2').current).toMatchObject({fuelUsedL: {state: 'value', value: 0.5}});
  });
  it('is never written while it was never observed: a step with a missing level adds nothing [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const state = play([...rows, [reading(s, {ms: 0, odometer: 1000, fuel: 400})], [reading(s, {ms: 1000, odometer: 1100})], [reading(s, {ms: 2000, odometer: 1200, fuel: 399})],
      [s.event(r.paused(), paused), [distance(trip, 200)]],
      [s.event(r.delivered(), paused), [attr(trip, 'trip'), delivered(trip, 'complete', at(4))]]]);
    expect(tripView(state, 'ets2').lastClosed).toMatchObject({fuelUsedL: {state: 'missing', reason: 'not-observed'}});
  });
  it('is persisted before an outcome close even when it changed after the previous carrier (REG-008) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const state = play([...rows, [reading(s, {ms: 0, fuel: 400})], [reading(s, {ms: 1000, fuel: 399})],
      [s.event(r.delivered()), [attr(trip, 'trip'), fuel(trip, 1), delivered(trip, 'complete', at(3))]]]);
    expect(tripView(state, 'ets2').lastClosed).toMatchObject({fuelUsedL: {state: 'value', value: 1}});
  });
  it('is persisted before a discontinuity close and before a gap close [synthetic-inference]', () => {
    const a = opened();
    // A timer restart while running after the trip's load window closes it as a discontinuity (T13).
    play([...a.rows, [reading(a.s, {ms: 0, fuel: 400})], [reading(a.s, {ms: 1000, fuel: 399.5})],
      [a.s.event(r.timersRestart(), paused), [fuel(a.trip, 0.5),
        {kind: 'trip.close', tripUuid: a.trip, outcome: 'none', closeReason: 'discontinuity', recordingCompleteness: 'partial', endedUtcMs: at(3)}]]]);
    const b = opened(), state = play([...b.rows, [reading(b.s, {ms: 0, fuel: 400})], [reading(b.s, {ms: 1000, fuel: 399.75})]]);
    const effects = run(state, [b.s.gap(2)]).effects[0];
    expect(effects.slice(0, 2)).toEqual([fuel(b.trip, 0.25),
      {kind: 'trip.close', tripUuid: b.trip, outcome: 'none', closeReason: 'gap', recordingCompleteness: 'partial', endedUtcMs: at(2)}]);
  });
  it('is persisted before a restart close of an earlier plugin session (T11) [synthetic-inference]', () => {
    const {s, trip, rows} = opened(), b = new Script(ETS2_B, 'ets2', {utcMs: BASE_UTC + 100_000});
    play([...rows, [reading(s, {ms: 0, fuel: 400})], [reading(s, {ms: 1000, fuel: 398})], [{kind: 'disconnected'}], [sessionInput(b.welcome())],
      [b.event(r.paused(), paused), [fuel(trip, 2),
        {kind: 'trip.close', tripUuid: trip, outcome: 'none', closeReason: 'restart', recordingCompleteness: 'partial', endedUtcMs: at(2)}]]]);
  });
  it('a resumed trip continues from its stored fuel used (cold start, R4) [synthetic-inference]', () => {
    const s = new Script(ETS2_A), trip = uuid(ETS2_A, '2');
    const seed: TripSeed = {tripUuid: trip, pluginSessionId: ETS2_A, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: at(2), recordingCompleteness: 'unknown',
      observedDistanceM: 500, fuelUsedL: 20.5};
    s.next = 3n;
    const state = play([[sessionInput(s.welcome(), '2', [seed])], [reading(s, {ms: 0, odometer: 1000, fuel: 400})], [reading(s, {ms: 1000, odometer: 1100, fuel: 399.5})],
      // 20.5 L stored plus the 0.5 L step; 500 m stored plus the 100 m step.
      [s.event(r.paused(), paused), [partial(trip), {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', detail: {cause: 'consumer-restart'}}},
        fuel(trip, 21, 600)]]]);
    expect(tripView(state, 'ets2').current).toMatchObject({observedDistanceM: {state: 'value', value: 600}, fuelUsedL: {state: 'value', value: 21}});
  });
  it('a resumed trip keeps its stored fuel used, zero included, without sending it again before its close (R4) [synthetic-inference]', () => {
    for (const stored of [12.25, 0]) {
      const s = new Script(ETS2_A, 'ets2', {utcMs: BASE_UTC + 2000}), trip = uuid(ETS2_A, '2');
      const seed: TripSeed = {tripUuid: trip, pluginSessionId: ETS2_A, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: at(2), recordingCompleteness: 'unknown', fuelUsedL: stored};
      s.next = 3n;
      const state = play([[sessionInput(s.welcome(), '2', [seed])], [reading(s, {ms: 0, odometer: 1000})], [reading(s, {ms: 1000, odometer: 1000})],
        [s.event(r.delivered()), [partial(trip), {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', detail: {cause: 'consumer-restart'}}},
          attr(trip, 'trip'), distance(trip, 0), delivered(trip, 'partial', at(3))]]]);
      expect(tripView(state, 'ets2').lastClosed, String(stored)).toMatchObject({fuelUsedL: {state: 'value', value: stored}});
    }
  });
  it('a negative total is persisted as invalid, and as its value once it is no longer negative (not clamped) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    // +0.0078125 L is within FUEL_NOISE_LITERS: an unchanged step whose increase exceeds the consumption so far.
    let state = play([...rows, [reading(s, {ms: 0, fuel: 400})], [reading(s, {ms: 1000, fuel: 400.0078125})], [s.event(r.fined()), [attr(trip, 'trip'), fuel(trip, 'invalid')]]]);
    expect(tripView(state, 'ets2').current).toMatchObject({fuelUsedL: {state: 'value', value: -0.0078125}});
    state = play([[reading(s, {ms: 2000, fuel: 399.0078125})], [s.event(r.paused(), paused), [fuel(trip, 0.9921875)]]], state);
    expect(tripView(state, 'ets2').current).toMatchObject({fuelUsedL: {state: 'value', value: 0.9921875}});
  });
});

describe('reading holes (T17)', () => {
  it('marks the trip partial for 60 s or more between running readings, and never for readings closer together [synthetic-inference]', () => {
    // Event times follow the readings here: the script's clock stands at 2,000 ms after the opening, and each event's
    // source time is its clock minus 1 ms, so `advanceMs` places it.
    const {s, trip, rows} = opened();
    const hole = (fromMs: number, toMs: number): TripEffect => ({kind: 'completeness.add', interval: {tripUuid: trip, kind: 'sample-loss', startUtcMs: BASE_UTC + fromMs,
      endUtcMs: BASE_UTC + toMs, startMonotonicNs: ns(fromMs), endMonotonicNs: ns(toMs), sourceClockId: s.clockId, detail: {cause: 'reading-hole'}}});
    const state = play([...rows, [reading(s, {ms: 2000, odometer: 1000})],
      // Coalesced snapshots and a stalled game: 1.5 s and 59.999 s apart while running are not holes.
      [reading(s, {ms: 3500, odometer: 1000})], [reading(s, {ms: 63_499, odometer: 1100})],
      [s.event(r.fined(), {advanceMs: 61_600}), [attr(trip, 'trip'), distance(trip, 100)]],
      // Exactly 60 s of running time: a hole, although a running event lies inside. The odometer step across it is still
      // continuous.
      [reading(s, {ms: 123_499, odometer: 1600})],
      // Paused 1 s into the next 66.5 s, and started 1 ms before the following reading: neither stretch is a hole.
      [s.event(r.paused(), {...paused, advanceMs: 60_900}), [partial(trip), hole(63_499, 123_499), distance(trip, 600)]],
      [reading(s, {ms: 190_000, odometer: 1600, simulation: 'paused'})],
      [s.event(r.started(), {advanceMs: 71_500})], [reading(s, {ms: 196_000, odometer: 1600})], [reading(s, {ms: 200_000, odometer: 1700})],
      // Fix round 1: about 70 s of driving and then a pause is a hole, although the later reading is paused.
      [s.event(r.paused(), {...paused, advanceMs: 74_000}), [distance(trip, 700)]],
      [reading(s, {ms: 271_000, odometer: 1700, simulation: 'paused'})],
      [s.event(r.started(), {advanceMs: 3000}), [hole(200_000, 271_000)]],
      [s.event(r.delivered()), [attr(trip, 'trip'), delivered(trip, 'partial', at(274))]]]);
    expect(tripView(state, 'ets2').lastClosed).toMatchObject({recordingCompleteness: 'partial', observedDistanceM: {state: 'value', value: 700}});
  });
  it('keeps the trip unknown when readings stop for 6.2 s before a pause, as a game that renders no frames [synthetic-inference]', () => {
    // The shape of two real ATS stalls: readings stop while the simulation still counts as running, the pause event
    // follows about 6 s later, and the truck has barely moved by the first reading after the resume.
    const {s, trip, rows} = opened();
    const state = play([...rows, [reading(s, {ms: 2000, odometer: 1000, fuel: 300, speed: 26.84, position: {x: 0, y: 0, z: 0}})],
      [reading(s, {ms: 3000, odometer: 1500, fuel: 299.875, speed: 26.84, position: {x: 26.8, y: 0, z: 0}})],
      [s.event(r.paused(), {...paused, advanceMs: 7217}), [fuel(trip, 0.125, 500)]],
      [reading(s, {ms: 9258, odometer: 1500, fuel: 299.875, speed: 26.84, position: {x: 26.8, y: 0, z: 0}, simulation: 'paused'})],
      [s.event(r.started(), {advanceMs: 267_000})],
      [reading(s, {ms: 276_300, odometer: 1769, fuel: 299.75, speed: 26.85, position: {x: 40.2, y: 0, z: 0}})],
      [s.event(r.paused(), {...paused, advanceMs: 1000}), [fuel(trip, 0.25, 769)]]]);
    expect(tripView(state, 'ets2').current).toMatchObject({recordingCompleteness: 'unknown', observedDistanceM: {state: 'value', value: 769}});
  });
  it('extends a hole that starts where the waiting one ended, and bounds the waiting holes of a trip [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const interval = (fromMs: number, toMs: number, detail: Record<string, unknown>): TripEffect => ({kind: 'completeness.add', interval: {tripUuid: trip, kind: 'sample-loss',
      startUtcMs: BASE_UTC + fromMs, endUtcMs: BASE_UTC + toMs, startMonotonicNs: ns(fromMs), endMonotonicNs: ns(toMs), sourceClockId: s.clockId, detail: {cause: 'reading-hole', ...detail}}});
    // Ten running readings 60 s apart: nine contiguous holes wait as one interval.
    const contiguous = Array.from({length: 10}, (_, i): Row => [reading(s, {ms: 2000 + i * 60_000})]);
    let state = play([...rows, ...contiguous, [s.event(r.paused(), {...paused, advanceMs: 541_000}), [partial(trip), interval(2000, 542_000, {holes: 9})]]]);
    // Five holes separated by readings 1 s later: four wait apart, and the fifth extends the fourth over the reading between them.
    const separated: Row[] = [[reading(s, {ms: 546_000, simulation: 'paused'})]];
    for (let i = 0; i < 5; i++) separated.push([reading(s, {ms: 547_000 + i * 61_000})], [reading(s, {ms: 607_000 + i * 61_000})]);
    state = play([[s.event(r.started(), {advanceMs: 4000})], ...separated, [s.event(r.paused(), {...paused, advanceMs: 311_000}),
      [interval(547_000, 607_000, {}), interval(608_000, 668_000, {}), interval(669_000, 729_000, {}), interval(730_000, 851_000, {holes: 2, includesReadings: true})]]], state);
    expect(tripView(state, 'ets2').current?.recordingCompleteness).toBe('partial');
  });
  it('treats a UTC label that is not a non-negative safe integer as absent (no UTC bounds) [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    play([...rows, [reading(s, {ms: 2000, utcMs: 2 ** 53})], [reading(s, {ms: 62_000})], [reading(s, {ms: 63_000, utcMs: -1})], [reading(s, {ms: 123_000})],
      [s.event(r.paused(), {...paused, advanceMs: 121_100}), [partial(trip),
        {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'sample-loss', startMonotonicNs: ns(2000), endMonotonicNs: ns(62_000), sourceClockId: s.clockId, detail: {cause: 'reading-hole'}}},
        {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'sample-loss', startMonotonicNs: ns(63_000), endMonotonicNs: ns(123_000), sourceClockId: s.clockId, detail: {cause: 'reading-hole'}}}]]]);
  });
});

describe('game-time and position jumps (T17)', () => {
  it('judges a single game-time step on its own rate at the thresholds [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    // Paused readings, so the long real-time steps are not reading holes.
    const clock = (ms: number, minutes: number) => reading(s, {ms, minutes, simulation: 'paused'});
    play([...rows, [clock(2000, 1000)],
      // 30 game minutes in 29 s: above 60 per real minute.
      [clock(31_000, 1030)],
      // 69 minutes in 69 s (more than the 60 s window back) is exactly 60 per real minute, and 29 minutes in 1 s is below
      // 30 minutes: neither is a jump.
      [clock(100_000, 1099)], [clock(101_000, 1128)],
      [s.event(r.paused(), {...paused, advanceMs: 100_100}), [note(trip, {cause: 'game-time-jump', label: 'possible-sleep', fromMinutes: '1000', toMinutes: '1030', atMonotonicNs: ns(31_000)})]]]);
  });
  it('finds a ferry-like advance spread over 1 Hz readings and grows one annotation (fix round 1) [O11 shape, synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    // A ferry event (source time 1,999 ms), then 61 paused readings 1 s apart advancing 1.5 game minutes per real second
    // (minutes 1000 + floor(1.5 k)): every step is 1 or 2 minutes, so no single step is a jump.
    const readings = Array.from({length: 61}, (_, k): Row => [reading(s, {ms: 2000 + k * 1000, minutes: 1000 + Math.floor(1.5 * k), simulation: 'paused'})]);
    play([...rows, [s.event(r.ferry(), {...paused, advanceMs: 0}), [attr(trip, 'trip')]], ...readings,
      // From the first reading, 30 minutes in 20 s at k = 20: a jump, labelled a crossing by the ferry before it. It then
      // grows by every faster-than-60-per-minute advance since its last growth (each even k), up to 1090 at k = 60.
      [s.event(r.paused(), {...paused, advanceMs: 61_000}), [note(trip, {cause: 'game-time-jump', label: 'crossing', fromMinutes: '1000', toMinutes: '1090',
        atMonotonicNs: ns(22_000), lastAtMonotonicNs: ns(62_000)})]]]);
  });
  it('labels a jump a crossing next to a transfer, with a reading between them, and not 300 s later (fix round 1) [O11 shape, synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const clock = (ms: number, minutes: number) => reading(s, {ms, minutes, simulation: 'paused'});
    play([...rows, [s.event(r.ferry(), {...paused, advanceMs: 0}), [attr(trip, 'trip')]],
      // A snapshot after the ferry shows no jump yet; the jump follows at the next one.
      [clock(2000, 1000)], [clock(3000, 1001)], [clock(4000, 1600)],
      // Normal advance inside the window keeps the jump but does not grow it.
      [clock(5000, 1601)],
      [s.event(r.paused(), {...paused, advanceMs: 4000}), [note(trip, {cause: 'game-time-jump', label: 'crossing', fromMinutes: '1001', toMinutes: '1600', atMonotonicNs: ns(4000)})]],
      // 304 s after the ferry a sleep-like jump is a possible sleep.
      [clock(306_000, 1602)], [clock(307_000, 1700)],
      [s.event(r.paused(), {...paused, advanceMs: 302_000}), [note(trip, {cause: 'game-time-jump', label: 'possible-sleep', fromMinutes: '1602', toMinutes: '1700', atMonotonicNs: ns(307_000)})]]]);
  });
  it('flags a position jump beyond the plausible speed, labelled by a train between the readings [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    play([...rows, [reading(s, {ms: 0, position: {x: 0, y: 0, z: 0}})], [reading(s, {ms: 1000, position: {x: 150, y: 0, z: 0}})],
      [reading(s, {ms: 2000, position: {x: 150, y: 0, z: 200}})],
      [s.event(r.train(), paused), [attr(trip, 'trip'), note(trip, {cause: 'position-jump', label: 'possible-teleport', meters: 200, atMonotonicNs: ns(2000)})]],
      [reading(s, {ms: 3000, position: {x: 10_150, y: 0, z: 200}})],
      [s.event(r.paused(), paused), [note(trip, {cause: 'position-jump', label: 'crossing', meters: 10_000, atMonotonicNs: ns(3000)})]]]);
  });
  it('adds no effect for readings without an open trip [synthetic-inference]', () => {
    const s = new Script(ETS2_A);
    play([[sessionInput(s.welcome())], [reading(s, {ms: 0, odometer: 1000, fuel: 100, minutes: 1000})], [reading(s, {ms: 1000, odometer: 900, fuel: 500, minutes: 2000})],
      [s.event(r.fined()), [attr(null, 'free-driving')]]]);
  });
});

describe('REG-008 ETS2 roadside relocation', () => {
  it.each([
    {name: 'equal stationarity threshold', x: 0.05, expected: null},
    {name: 'equal maximum displacement', x: 50, expected: 50},
    {name: 'late after the resume', after: 19_000, expected: null},
    {name: 'stale before the pause', before: 998, expected: null},
    {name: 'short time advance', minutes: 1029, expected: null},
    {name: 'long time advance', minutes: 1032, expected: null},
    {name: 'electric charge on the SDK fuel channel', truck: 'vehicle.daf.xf_electric', expected: 37},
    {name: 'missing electric charge', truck: 'vehicle.daf.xf_electric', missing: true, expected: null},
    {name: 'ATS', game: 'ats' as const, expected: null}
  ])('uses the recorded source and exact roadside bounds ($name)', variant => {
    const s = new Script(ETS2_A, variant.game), point = (at: At) => {
      const input = reading(s, at);
      if (input.kind !== 'reading') throw new Error('Reading expected');
      return readingPoint(input.sample);
    };
    const common = {odometer: 1_000_000, fuel: variant.missing ? undefined : 100, speed: 0, modelId: variant.truck};
    const before = point({...common, ms: variant.before ?? 999, minutes: 1000, position: {x: 0, y: 0, z: 0}});
    const after = point({...common, ms: variant.after ?? 18_999, minutes: variant.minutes ?? 1031, position: {x: variant.x ?? 37, y: 0, z: 0}});
    const pause = {sourceClockId: s.clockId, processInstanceId: before.source.processInstanceId, gameClockId: GAME_CLOCK_1,
      gameMinutes: '1000', pausedNs: ns(2999), resumedNs: ns(16_999)};
    expect(roadsideRelocation(pause, before, after, classifyStep(before, after))).toBe(variant.expected);
  });
  it.each(['gap', 'checkpoint', 'disconnect'] as const)('retires the pause witness on a %s', boundary => {
    const {s, rows} = opened();
    const pause = s.event(r.paused(), {...paused, advanceMs: 1000});
    const retired: Step[] = boundary === 'gap' ? [s.gap(1)] : boundary === 'checkpoint'
      ? [{kind: 'checkpoint', message: s.checkpoint(job())}]
      : [{kind: 'disconnected'}, sessionInput(s.welcome(), '3')];
    const resume = s.event(r.started(), {advanceMs: 14_000});
    const after = Number((BigInt(resume.capture.monotonicNs) - BigInt(ns(0))) / 1_000_000n) + 50;
    const base = {odometer: 1_000_000, fuel: 100, speed: 0};
    const result = run(initialTripState(), [...rows.map(([step]) => step),
      reading(s, {...base, ms: 2200, minutes: 12345, position: {x: 0, y: 0, z: 0}}), pause,
      ...retired, resume, reading(s, {...base, ms: after, minutes: 12376, position: {x: 37, y: 0, z: 0}}), s.event(r.delivered())]);
    expect(result.effects.flat()).not.toContainEqual(expect.objectContaining({interval: expect.objectContaining({
      detail: expect.objectContaining({cause: 'possible-roadside-assistance'})
    })}));
  });
  it.each(['30 minutes', '31 minutes', 'unbracketed', 'moving', 'odometer changed', 'fuel changed', 'large relocation', 'late reading', 'replayed resume', 'job changed'] as const)(
    'requires a clean stopped relocation at a live pause and resume (%s)', variant => {
      const {s, rows} = opened();
      const event = (record: Parameters<Script['event']>[0], simulation: 'paused' | 'running', advanceMs: number) => {
        const message = s.event(record, {simulation, advanceMs});
        message.data.occurred.gameTime.minutes = {available: true, value: '1000'};
        return message;
      };
      const before = {ms: 2200, minutes: 1000, odometer: 1_000_000, fuel: 100, speed: 0, position: {x: 0, y: 0, z: 0}};
      const pause = event(variant === 'unbracketed' ? r.fined() : r.paused(), 'paused', 1000);
      const resume = event(r.started(), 'running', 14_000);
      if (variant === 'replayed resume') resume.data.redelivered = true;
      const ms = variant === 'late reading' ? 19_050 : 17_050;
      const minutes = variant === '30 minutes' ? 1030 : 1031;
      const after = {...before, ms, minutes, speed: variant === 'moving' ? 1 : 0,
        odometer: before.odometer + (variant === 'odometer changed' ? 100 : 0), fuel: variant === 'fuel changed' ? 99 : before.fuel,
        position: {x: variant === 'large relocation' ? 51 : 37, y: 0, z: 0}};
      const drive = Array.from({length: 43}, (_, i) => {
        const seconds = i + 1;
        return reading(s, {...after, ms: ms + seconds * 1000, minutes: minutes + Math.floor(seconds / 3),
          odometer: after.odometer + seconds * 200, speed: 15, position: {...after.position, x: after.position.x + seconds * 15}});
      });
      const resumed = reading(s, after);
      if (resumed.kind !== 'reading') throw new Error('Reading expected');
      if (variant === 'job changed') resumed.currentJob = otherJob();
      const result = run(initialTripState(), [...rows.map(([step]) => step), reading(s, before), pause,
        reading(s, {...before, ms: 16_900, simulation: 'paused'}), resume, resumed, ...drive,
        s.event(r.delivered(), {advanceMs: 50_000})]);
      const notes = result.effects.flat().flatMap(effect => effect.kind === 'completeness.add' ? [effect.interval.detail] : []);
      const qualified = variant === '30 minutes' || variant === '31 minutes';
      if (qualified) {
        expect(notes.filter(detail => detail?.cause === 'possible-roadside-assistance')).toEqual([
          {annotation: true, cause: 'possible-roadside-assistance', fromMinutes: '1000', toMinutes: String(minutes), meters: 37, atMonotonicNs: ns(ms)}
        ]);
        expect(notes.some(detail => detail?.cause === 'game-time-jump' || detail?.cause === 'position-jump' || detail?.cause === 'reading-hole')).toBe(false);
      } else {
        expect(notes.some(detail => detail?.cause === 'possible-roadside-assistance')).toBe(false);
        expect(notes).toContainEqual(expect.objectContaining({cause: 'game-time-jump', label: 'possible-sleep'}));
      }
    }
  );
});

describe('REG-008 cargo loading into an owned trailer', () => {
  // At a pickup the game re-sends the job, the truck and the trailer in a pause and then moves the clock on. The truck
  // configuration empties the odometer, position and speed until the pause ends (SDK 1.15 sends no channels in a pause).
  const stop = {odometer: 1_000_000, fuel: 100, speed: 0, position: {x: 0, y: 0, z: 0}};
  const empty = {speed: null, position: undefined};
  const sleep = {cause: 'game-time-jump', label: 'possible-sleep'}, loading = {cause: 'game-time-jump', label: 'cargo-loading'}, still = {stationary: true};
  const moved = {position: {x: 37, y: 0, z: 0}};
  interface Pickup {name: string; minutes?: number; before?: Partial<At>; after?: Partial<At>; loaded?: boolean; from?: boolean; reconfigured?: boolean; replayed?: boolean; notes: Record<string, unknown>[]}
  it.each<Pickup>([
    {name: '5 minutes', minutes: 5, notes: []},
    {name: '42 minutes', notes: [{...loading, ...still}]},
    {name: '600 minutes', minutes: 600, notes: [{...loading, ...still}]},
    {name: 'a truck that the game moved', after: moved, notes: [loading]},
    {name: 'a truck that the game moved, without a truck configuration', reconfigured: false, after: moved, notes: [loading]},
    {name: 'a truck that the game moved too far', after: {position: {x: 5000, y: 0, z: 0}}, notes: [sleep]},
    {name: 'a truck that the game moved too far, without a truck configuration', reconfigured: false, after: {position: {x: 5000, y: 0, z: 0}},
      notes: [sleep, {cause: 'position-jump', label: 'possible-teleport', meters: 5000}]},
    {name: 'a driven odometer', after: {odometer: 1_000_100}, notes: [sleep]},
    {name: 'another truck', after: {modelId: 'vehicle.synthetic.other'}, notes: [sleep]},
    {name: 'no change of the cargo and a truck that stood', loaded: false, notes: [{...sleep, ...still}]},
    {name: 'no change of the cargo and a moved truck', loaded: false, after: moved, notes: [sleep]},
    {name: 'no change of the cargo and a truck that drove before the pause', loaded: false, before: {speed: 20}, notes: [sleep]},
    {name: 'cargo that was loaded from the start and a moved truck', from: true, after: moved, notes: [sleep]},
    {name: 'a replayed pickup and a moved truck', replayed: true, after: moved, notes: [sleep]}
  ])('explains the time jump of a pickup: $name', ({minutes = 42, before = {}, after = {}, loaded = true, from = false, reconfigured = true, replayed = false, notes}) => {
    const s = new Script(ETS2_A), inPause = (record: Parameters<Script['event']>[0]) => {
      const message = s.event(record, {...paused, advanceMs: 100});
      if (replayed) message.data.redelivered = true;
      return message;
    };
    const result = run(initialTripState(), [sessionInput(s.welcome()), s.event(r.started()), s.event(r.jobConfigured(cargoMarketJob(from))),
      reading(s, {...stop, ...before, ms: 2200, minutes: 1000}), s.event(r.paused(), paused), inPause(r.jobConfigured(cargoMarketJob(loaded))),
      ...(reconfigured ? [inPause(r.truckConfigured()), inPause(r.trailerConfigured())] : []),
      reading(s, {...(reconfigured ? empty : {...stop, ...before}), ms: 4000, minutes: 1000, simulation: 'paused'}),
      s.event(r.started(), {advanceMs: 4000}), reading(s, {...stop, ms: 8000, minutes: 1000 + minutes, ...after}), s.event(r.delivered(), {advanceMs: 2000})]);
    const details = result.effects.flat().flatMap(effect => effect.kind === 'completeness.add' ? [effect.interval.detail!] : []).filter(detail => /jump$/.test(String(detail.cause)));
    const jump = {annotation: true, fromMinutes: '1000', toMinutes: String(1000 + minutes)};
    expect(details).toEqual(notes.map(note => ({...(note.cause === 'game-time-jump' ? jump : {annotation: true}), ...note, atMonotonicNs: ns(8000)})));
  });
  it('explains only the jump in the pause of the pickup, not a later one', () => {
    const s = new Script(ETS2_A);
    const result = run(initialTripState(), [sessionInput(s.welcome()), s.event(r.started()), s.event(r.jobConfigured(cargoMarketJob(false))),
      reading(s, {...stop, ms: 2200, minutes: 1000}), s.event(r.paused(), paused), s.event(r.jobConfigured(cargoMarketJob(true)), paused), s.event(r.started()),
      reading(s, {...stop, ms: 5100, minutes: 1005}), s.event(r.paused(), paused), s.event(r.started(), {advanceMs: 5000}),
      reading(s, {...stop, ...moved, ms: 11_100, minutes: 1500}), s.event(r.delivered(), {advanceMs: 2000})]);
    const labels = result.effects.flat().flatMap(effect => effect.kind === 'completeness.add' ? [effect.interval.detail!.label] : []);
    expect(labels).toEqual(['possible-sleep']);
  });
  it('explains no jump of another trip that opened in the pause of the pickup', () => {
    const s = new Script(ETS2_A);
    const result = run(initialTripState(), [sessionInput(s.welcome()), s.event(r.started()), s.event(r.jobConfigured(cargoMarketJob(false))),
      reading(s, {...stop, ms: 2200, minutes: 1000}), s.event(r.paused(), paused), s.event(r.jobConfigured(cargoMarketJob(true)), paused),
      s.event(r.jobCleared(), paused), s.event(r.jobConfigured(otherJob()), paused), reading(s, {...stop, ms: 6200, minutes: 1000, simulation: 'paused'}),
      s.event(r.started()), reading(s, {...stop, ...moved, ms: 7100, minutes: 1042}), s.event(r.delivered(), {advanceMs: 2000})]);
    const labels = result.effects.flat().flatMap(effect => effect.kind === 'completeness.add' && effect.interval.detail?.cause === 'game-time-jump' ? [effect.interval.detail.label] : []);
    expect(labels).toEqual(['possible-sleep']);
  });
  it.each([
    {name: 'stands still', label: 'cargo-loading', still: true}, {name: 'drifts by 20 cm', after: {speed: 0.1, position: {x: 0.2, y: 0, z: 0}}, label: 'cargo-loading'},
    {name: 'stands still where the game moved it', at: moved, after: moved, label: 'cargo-loading'},
    {name: 'drives', after: {speed: 20, odometer: 1_000_022, position: {x: 22, y: 0, z: 0}}, label: 'possible-sleep'}
  ] as {name: string; at?: Partial<At>; after?: Partial<At>; label: string; still?: boolean}[])('keeps the explanation of a growing jump until the truck drives: it $name', ({at: first = {}, after = {}, label, still: stands}) => {
    const s = new Script(ETS2_A);
    const result = run(initialTripState(), [sessionInput(s.welcome()), s.event(r.started()), s.event(r.jobConfigured(cargoMarketJob(false))),
      reading(s, {...stop, ms: 2200, minutes: 1000}), s.event(r.paused(), paused), s.event(r.jobConfigured(cargoMarketJob(true)), paused), s.event(r.started()),
      reading(s, {...stop, ...first, ms: 5100, minutes: 1040}), reading(s, {...stop, ...after, ms: 6200, minutes: 1080}), s.event(r.delivered(), {advanceMs: 5000})]);
    const details = result.effects.flat().flatMap(effect => effect.kind === 'completeness.add' && effect.interval.detail?.cause === 'game-time-jump' ? [effect.interval.detail] : []);
    expect(details).toEqual([expect.objectContaining({label, fromMinutes: '1000', toMinutes: '1080'})]);
    expect(details[0].stationary).toBe(stands);
  });
});

describe('fix round 2', () => {
  it.each([false,true])('keeps stationary jump evidence only while the entire queued episode is stationary: moving=%s',moving=>{
    const {s,rows}=opened();let state=run(initialTripState(),rows.map(([step])=>step)).state;
    for(const point of [{ms:2000,minutes:1000},{ms:2050,minutes:1595},{ms:3100,minutes:1700}]){
      state=run(state,[reading(s,{...point,odometer:1000,fuel:100,speed:moving&&point.ms===3100?1:0,
        position:{x:moving&&point.ms===3100?1:0,y:0,z:0}})]).state;
    }
    const result=run(state,[s.event(r.paused(),{...paused,advanceMs:1100})]);
    const jumps=result.effects.flat().filter(effect=>effect.kind==='completeness.add'&&effect.interval.detail?.cause==='game-time-jump');
    expect(jumps).toHaveLength(1);
    expect(jumps[0]).toMatchObject({interval:{detail:{toMinutes:'1700'}}});
    const detail=(jumps[0] as Extract<TripEffect,{kind:'completeness.add'}>).interval.detail!;
    if(moving)expect(detail).not.toHaveProperty('stationary');else expect(detail.stationary).toBe(true);
  });
  const sleep = (trip: string, extra: Record<string, unknown> = {}): TripEffect =>
    note(trip, {cause: 'game-time-jump', label: 'possible-sleep', fromMinutes: '1000', toMinutes: '1595', atMonotonicNs: ns(2050), ...extra});
  it('an ordinary minute tick within 1 s after a 20 Hz sleep neither grows nor repeats the jump [synthetic-inference]', () => {
    const clock = (s: Script, ms: number, minutes: number) => reading(s, {ms, minutes, simulation: 'paused'});
    // Without a carrier in between: the waiting annotation keeps 1595.
    const a = opened();
    play([...a.rows, [clock(a.s, 2000, 1000)], [clock(a.s, 2050, 1595)], [clock(a.s, 2600, 1596)], [clock(a.s, 3050, 1596)],
      [a.s.event(r.paused(), {...paused, advanceMs: 1100}), [sleep(a.trip)]]]);
    // With a carrier in between: no second annotation follows.
    const b = opened(new Script(ETS2_B));
    play([...b.rows, [clock(b.s, 2000, 1000)], [clock(b.s, 2050, 1595)], [b.s.event(r.paused(), {...paused, advanceMs: 100}), [sleep(b.trip)]],
      [clock(b.s, 2600, 1596)], [clock(b.s, 3050, 1596)], [b.s.event(r.started(), {advanceMs: 1000})]]);
  });
  it('a continuation starts where the sent annotation ended, so the ranges do not overlap [O11 shape, synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const k = (n: number): Row => [reading(s, {ms: 2000 + n * 1000, minutes: 1000 + Math.floor(1.5 * n), simulation: 'paused'})];
    const jump = (detail: Record<string, unknown>) => note(trip, {cause: 'game-time-jump', label: 'crossing', ...detail});
    play([...rows, [s.event(r.ferry(), {...paused, advanceMs: 0}), [attr(trip, 'trip')]], ...Array.from({length: 21}, (_, n) => k(n)),
      [s.event(r.paused(), {...paused, advanceMs: 20_100}), [jump({fromMinutes: '1000', toMinutes: '1030', atMonotonicNs: ns(22_000)})]],
      // Growth at k = 22 (3 minutes in 2 s) and k = 24 continues from 1030.
      k(21), k(22), k(23), k(24),
      [s.event(r.paused(), {...paused, advanceMs: 4000}), [jump({fromMinutes: '1030', toMinutes: '1036', atMonotonicNs: ns(24_000), lastAtMonotonicNs: ns(26_000), continues: true})]]]);
  });
  it('a jump and a refuel grow in place while another annotation waits behind them [synthetic-inference]', () => {
    const a = opened(), at0 = {x: 0, y: 0, z: 0}, far = {x: 10_000, y: 0, z: 0};
    play([...a.rows, [reading(a.s, {ms: 2000, minutes: 1000, position: at0, simulation: 'paused'})],
      // One step queues the game-time jump and then a position jump; the next fast step grows the first in place.
      [reading(a.s, {ms: 2050, minutes: 1595, position: far, simulation: 'paused'})], [reading(a.s, {ms: 3100, minutes: 1700, position: far, simulation: 'paused'})],
      [a.s.event(r.paused(), {...paused, advanceMs: 1200}), [sleep(a.trip, {toMinutes: '1700', lastAtMonotonicNs: ns(3100)}),
        note(a.trip, {cause: 'position-jump', label: 'possible-teleport', meters: 10_000, atMonotonicNs: ns(2050)})]]]);
    const b = opened(new Script(ETS2_B));
    play([...b.rows, [reading(b.s, {ms: 2000, fuel: 400, position: at0})], [reading(b.s, {ms: 3000, fuel: 450, position: at0})],
      [reading(b.s, {ms: 3050, fuel: 460, position: far})], [reading(b.s, {ms: 3100, fuel: 470, position: far})],
      [b.s.event(r.paused(), {...paused, advanceMs: 1200}), [refuelNote(b.s, b.trip, [[2000, 400], [3000, 450], [3050, 460], [3100, 470]], 70),
        note(b.trip, {cause: 'position-jump', label: 'possible-teleport', meters: 10_000, atMonotonicNs: ns(3050)})]]]);
  });
  it('a hole never extends a waiting hole of an earlier connection [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const hole = (fromMs: number, toMs: number): TripEffect => ({kind: 'completeness.add', interval: {tripUuid: trip, kind: 'sample-loss', startUtcMs: BASE_UTC + fromMs,
      endUtcMs: BASE_UTC + toMs, startMonotonicNs: ns(fromMs), endMonotonicNs: ns(toMs), sourceClockId: s.clockId, detail: {cause: 'reading-hole'}}});
    const separated: Row[] = [[reading(s, {ms: 2000})]];
    for (let i = 0; i < 4; i++) separated.push([reading(s, {ms: 62_000 + i * 61_000})], [reading(s, {ms: 63_000 + i * 61_000})]);
    // Four holes wait (the last reading, at 246,000 ms, is no hole); the fifth, after a reconnection, is its own interval.
    play([...rows, ...separated, [{kind: 'disconnected'}], [sessionInput(s.welcome(), '2')], [reading(s, {ms: 300_000})], [reading(s, {ms: 360_000})],
      [s.event(r.paused(), {...paused, advanceMs: 359_000}), [partial(trip), hole(2000, 62_000), hole(63_000, 123_000), hole(124_000, 184_000), hole(185_000, 245_000), hole(300_000, 360_000),
        {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', startUtcMs: at(2), startMonotonicNs: '1001999000000', endMonotonicNs: '1002000000000',
          sourceClockId: s.clockId, detail: {cause: 'disconnected', odometerDeltaM: null}}}]]]);
  });
});

describe('fix round 3', () => {
  const OTHER_CLOCK = '30000000-0000-4000-8000-0000000000ee';
  const notConnected = (s: Script, trip: string): TripEffect => ({kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', startUtcMs: at(2),
    startMonotonicNs: '1001999000000', endMonotonicNs: '1002000000000', sourceClockId: s.clockId, detail: {cause: 'disconnected', odometerDeltaM: null}}});
  it('two same-label sleeps between carriers keep separate annotations, and the second grows only itself [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const clock = (ms: number, minutes: number): Row => [reading(s, {ms, minutes, simulation: 'paused'})];
    const sleep = (detail: Record<string, unknown>) => note(trip, {cause: 'game-time-jump', label: 'possible-sleep', ...detail});
    // The first sleep ends once no window point qualifies (68 s later); the second follows without a carrier between.
    play([...rows, clock(2000, 1000), clock(2050, 1595), clock(70_000, 1596), clock(70_050, 2200), clock(71_100, 2300),
      [s.event(r.paused(), {...paused, advanceMs: 70_000}), [sleep({fromMinutes: '1000', toMinutes: '1595', atMonotonicNs: ns(2050)}),
        sleep({fromMinutes: '1596', toMinutes: '2300', atMonotonicNs: ns(70_050), lastAtMonotonicNs: ns(71_100)})]]]);
  });
  it('waiting holes on another capture clock never count towards the cap of the current connection [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const hole = (fromMs: number, toMs: number, clockId: string): TripEffect => ({kind: 'completeness.add', interval: {tripUuid: trip, kind: 'sample-loss',
      startUtcMs: BASE_UTC + fromMs, endUtcMs: BASE_UTC + toMs, startMonotonicNs: ns(fromMs), endMonotonicNs: ns(toMs), sourceClockId: clockId, detail: {cause: 'reading-hole'}}});
    const other = (ms: number): Row => [reading(s, {ms, captureClock: OTHER_CLOCK})];
    play([...rows, [reading(s, {ms: 100_000})], [reading(s, {ms: 160_000})], [reading(s, {ms: 161_000})], [reading(s, {ms: 221_000})],
      [{kind: 'disconnected'}], [sessionInput(s.welcome(), '2')],
      // Two holes wait on the first clock; three holes on the other clock all stay separate.
      other(2000), other(62_000), other(63_000), other(123_000), other(124_000), other(184_000),
      [s.event(r.paused(), {...paused, advanceMs: 220_000}), [partial(trip), hole(100_000, 160_000, s.clockId), hole(161_000, 221_000, s.clockId), notConnected(s, trip),
        hole(2000, 62_000, OTHER_CLOCK), hole(63_000, 123_000, OTHER_CLOCK), hole(124_000, 184_000, OTHER_CLOCK)]]]);
  });
  it('a refuel after a step that is not counted starts a new episode instead of growing a waiting one [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    const state = play([...rows, [reading(s, {ms: 2000, fuel: 400})], [reading(s, {ms: 3000, fuel: 450})],
      [{kind: 'disconnected'}], [sessionInput(s.welcome(), '2')], [reading(s, {ms: 60_000, fuel: 600})], [reading(s, {ms: 61_000, fuel: 650})],
      [s.event(r.paused(), {...paused, advanceMs: 60_000}), [partial(trip), notConnected(s, trip),
        refuelNote(s, trip, [[2000, 400], [3000, 450]], 50), refuelNote(s, trip, [[60_000, 600], [61_000, 650]], 50)]]]);
    expect(tripView(state, 'ets2').current).toMatchObject({refuelledL: 100, refuels: 2});
  });
});

describe('effect bounds (T18)', () => {
  it('sends at most 8 reading annotations per carrier and defers the rest in order [synthetic-inference]', () => {
    const {s, trip, rows} = opened();
    let state = play(rows);
    // Twenty alternating regressions and jumps: consecutive annotations differ in cause, so none merge.
    const expected: TripEffect[] = [];
    let odometer = 1000;
    state = play([[reading(s, {ms: 0, odometer})]], state);
    for (let i = 1; i <= 20; i++) {
      const next = i % 2 === 1 ? odometer - 10 : odometer + 100_000;
      state = play([[reading(s, {ms: i * 1000, odometer: next})]], state);
      expected.push(note(trip, {cause: i % 2 === 1 ? 'odometer-regressed' : 'odometer-jump', deltaM: next - odometer, atMonotonicNs: ns(i * 1000)}));
      odometer = next;
    }
    const sent: TripEffect[][] = [];
    for (let k = 0; k < 3; k++) {
      const result = stepTrip(state, {kind: 'event', message: s.event(r.paused(), paused), coveredThrough: state.sessions[ETS2_A].processedThrough, receivedUtcMs: BASE_UTC});
      if (!result.ok) throw new Error(result.code);
      expect(result.effects.length).toBeLessThanOrEqual(MAX_EFFECTS);
      sent.push(result.effects); state = result.state;
    }
    expect(sent.map(effects => effects.length)).toEqual([MAX_ANNOTATIONS_PER_COMMIT, MAX_ANNOTATIONS_PER_COMMIT, 4]);
    expect(sent.flat()).toEqual(expected);
  });
});

describe('purity', () => {
  it('a state with readings is plain data, and rebuilding from any prefix equals the single run [synthetic-inference]', () => {
    const {s, rows} = opened();
    const steps: Step[] = [...rows.map(([step]) => step), reading(s, {ms: 0, odometer: 1000, fuel: 400, minutes: 1000, position: {x: 0, y: 0, z: 0}}),
      reading(s, {ms: 1000, odometer: 1020, fuel: 399, minutes: 1001, position: {x: 20, y: 0, z: 0}}), s.event(r.ferry()),
      reading(s, {ms: 7000, odometer: 1100, fuel: 450, minutes: 1400, position: {x: 9000, y: 0, z: 0}}), {kind: 'disconnected'}, sessionInput(s.welcome(), '3'),
      reading(s, {ms: 20_000, odometer: 1500}), s.event(r.delivered())];
    const inputs: TripInput[] = [], states: TripState[] = [];
    let state = initialTripState();
    for (const step of steps) {
      const input = 'version' in step ? {kind: step.kind, message: step, coveredThrough: Object.hasOwn(state.sessions, step.source.pluginSessionId) ? state.sessions[step.source.pluginSessionId].processedThrough : '0',
        receivedUtcMs: BASE_UTC} as TripInput : step;
      const result = stepTrip(state, input);
      if (!result.ok) throw new Error(result.code);
      inputs.push(input); states.push(state); state = result.state;
    }
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
    for (let k = 0; k < inputs.length; k++) {
      let rebuilt = initialTripState();
      for (const input of inputs.slice(0, k)) { const result = stepTrip(rebuilt, input); if (!result.ok) throw new Error(result.code); rebuilt = result.state; }
      expect(rebuilt, `prefix ${k}`).toEqual(states[k]);
    }
  });
});
