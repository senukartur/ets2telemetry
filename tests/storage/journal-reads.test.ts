import {unobservedHardModeAudit} from '../shared/hard-mode';
import {projectEffects} from '../../packages/storage/src/sqlite/logical-trips';
// ET-016 PR-2: journal reads through the in-process storage core, against temporary synthetic-purpose databases. The
// main database is a copy of the immutable version 1 fixture, migrated to version 2 (its trip is the migrated anchor),
// then seeded with the hand-written anchors and 110 filler trips of tests/shared/journal-seed.ts. Every expected value
// is written by hand from that seed, the version 1 and 2 fixture SQL and J5/J7; none is read back from the code under
// test. Runs under npm run test:storage.
import {createHash} from 'node:crypto';
import Database from 'better-sqlite3';
import {parseJournalReply} from '../../apps/desktop/src/journal-contract';
import {netIncomeOf} from '../../packages/storage/src/sqlite/journal';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {JOURNAL_DETAIL_INTERVALS, JOURNAL_TRIP_PAGE, validateJournalTripDetail, type JournalTripListItem, type JournalTripsQuery} from '../../packages/contracts/src/journal';
import type {Storage, TripEffect} from '../../packages/storage/src/index';
import {
  ANCHOR_GAME_MODE, ANCHOR_JOBS, CHANGED_TRUCK, EUR, JOURNAL_TRIPS as T, MIGRATED_V1_SESSION, MIGRATED_V1_TRIP, seedJournalAnchors, seedJournalFillers, seedSample, SESSION_B_UTC,
  SESSION_C_UTC, UNKNOWN_CURRENCY, USD, ZERO_DELIVERY, type FillerTrip
} from '../shared/journal-seed';
import {ATS_A, BASE_UTC, ETS2_A, ETS2_B, GAME_CLOCK_1, GAME_CLOCK_2, job, money, r, Script, trailer, truck} from '../shared/trip-messages';
import type {ProfileObservation} from '../../packages/telemetry-core/src';
import {failed, ok, REPRESENTATIVE, workspace} from './helpers';

const DATABASE = {purpose: 'synthetic', schemaVersion: 14};
const NOT_OBSERVED = {available: false, reason: 'not-observed'} as const;
const text = (value: string) => ({available: true as const, value});
/** The job market and special-job flag of every seeded job and of the version 1 fixture's job: stored before ET-072, read without a migration. */
const FREIGHT = text('freight_market'), NOT_SPECIAL = {available: true as const, value: false};

let ws: Awaited<ReturnType<typeof workspace>>;
let storage: Storage;
let fillers: FillerTrip[];
beforeAll(async () => {
  ws = await workspace();
  ws.copyFixture(REPRESENTATIVE, ws.database);
  // The seed sets its distance totals through trip.update, the raw-total selection of legacy engine 0 (ET-112c).
  storage = await ws.open({accountingEngine: 0});
  expect(storage.summary).toMatchObject({schemaVersion: 14, migratedFrom: 1});
  await seedJournalAnchors(storage);
  fillers = await seedJournalFillers(storage, 110);
}, 120_000);
afterAll(async () => { await ws.dispose(); });

/** The anchors in creation order (the migrated trip is row 1), with the values the seed and the fixture wrote. */
const ANCHORS = [
  {tripUuid: MIGRATED_V1_TRIP, game: 'ets2', outcome: 'cancelled', recordingCompleteness: 'partial'},
  {tripUuid: T.delivered, game: 'ets2', outcome: 'delivered', recordingCompleteness: 'complete'},
  {tripUuid: T.cancelled, game: 'ets2', outcome: 'cancelled', recordingCompleteness: 'complete'},
  {tripUuid: T.differentJob, game: 'ets2', outcome: 'none', recordingCompleteness: 'partial'},
  {tripUuid: T.gapClosed, game: 'ets2', outcome: 'none', recordingCompleteness: 'partial'},
  {tripUuid: T.restartClosed, game: 'ets2', outcome: 'none', recordingCompleteness: 'partial'},
  {tripUuid: T.open, game: 'ets2', outcome: 'open', recordingCompleteness: 'unknown'},
  {tripUuid: T.zeroValues, game: 'ats', outcome: 'delivered', recordingCompleteness: 'complete'},
  {tripUuid: T.manySamples, game: 'ats', outcome: 'open', recordingCompleteness: 'unknown'}
];
/** Every trip that matches the query, newest first: the fillers were created after the anchors. */
function expectedOrder(query: JournalTripsQuery): string[] {
  const match = (t: {game: string; outcome: string; recordingCompleteness: string}) => (query.game === undefined || t.game === query.game)
    && (query.outcome === undefined || t.outcome === query.outcome) && (query.completeness === undefined || t.recordingCompleteness === query.completeness);
  return [...ANCHORS, ...fillers].filter(match).map(t => t.tripUuid).reverse();
}
/** Reads every page of a query, checking each page's size and cursor: a full page has a cursor, the last one none. */
function readAll(query: Omit<JournalTripsQuery, 'cursor'>) {
  const pages: number[] = [], trips: string[] = [];
  let cursor: string | undefined;
  for (let round = 0; round < 100; round++) {
    const page = ok(storage.journalTrips({...query, cursor}));
    expect(page.database).toEqual(DATABASE);
    pages.push(page.trips.length);
    trips.push(...page.trips.map(trip => trip.tripUuid));
    if (page.trips.length === JOURNAL_TRIP_PAGE) expect(page.nextCursor).toMatch(/^l5:/);
    else expect(page.nextCursor).toBeNull();
    if (page.nextCursor === null) return {pages, trips};
    cursor = page.nextCursor;
  }
  throw new Error('Journal paging did not end within 100 pages');
}
const eventSeqs = (tripUuid: string, cursor?: string) => ok(storage.journalEvents(tripUuid, {limit: 100, cursor})).events.map(event => event.eventSeq);

describe('the mode and job type filters and the first-page totals (ET-076; REG-003, REG-009, REG-014)', () => {
  const uuid = (n: number) => `7c000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
  const session = (n: number) => `10000000-0000-4000-8000-0000000076${n.toString(16).padStart(2, '0')}`;
  const MODES = {
    'single-player': {mode: 'single-player', method: 'module-scan', confidence: 'strong'}, truckersmp: {mode: 'truckersmp', method: 'module-scan', confidence: 'strong'},
    convoy: {mode: 'convoy', method: 'none', confidence: 'none'}, unknown: {mode: 'unknown', method: 'none', confidence: 'none'}
  } as const;
  type Mode = keyof typeof MODES;
  type Outcome = 'delivered' | 'cancelled' | 'open';
  const COMPLETENESS = {delivered: 'complete', cancelled: 'partial', open: 'unknown'} as const;
  const market = (value: string) => ({market: {available: true as const, value}});
  /** The eight hand-written trips, in creation order: every mode (the journal still reads convoy, which the writer's type no longer offers), every market, an unavailable, an empty and an unlisted one. */
  const TRIPS: {n: number; game: 'ets2' | 'ats'; mode: Mode; values: Parameters<typeof job>[0]; outcome: Outcome; samples: number}[] = [
    {n: 1, game: 'ets2', mode: 'single-player', values: {...market('freight_market'), expectedIncome: {available: true, value: {raw: '2000', sdkType: 'u64', currency: EUR}}}, outcome: 'delivered', samples: 3},
    {n: 2, game: 'ets2', mode: 'truckersmp', values: market('quick_job'), outcome: 'cancelled', samples: 2},
    {n: 3, game: 'ets2', mode: 'convoy', values: {...market('cargo_market'), expectedIncome: {available: true, value: {raw: '2000', sdkType: 'u64', currency: EUR}}}, outcome: 'open', samples: 1},
    {n: 4, game: 'ats', mode: 'unknown', values: market('external_contracts'), outcome: 'delivered', samples: 0},
    {n: 5, game: 'ats', mode: 'unknown', values: market('external_market'), outcome: 'cancelled', samples: 4},
    {n: 6, game: 'ats', mode: 'single-player', values: {market: {available: false, reason: 'not-supported'}}, outcome: 'delivered', samples: 0},
    {n: 7, game: 'ats', mode: 'truckersmp', values: market(''), outcome: 'open', samples: 0},
    {n: 8, game: 'ets2', mode: 'unknown', values: {...market('foo_market'), cargo: text('Яблоки')}, outcome: 'delivered', samples: 1}
  ];
  /** 55 more World of Trucks trips with two samples each: the matches of that job type span two pages. */
  const PAGED = Array.from({length: 55}, (_, i) => 100 + i);
  const CONTINUED = uuid(99);
  const list = (ns: readonly number[]) => ns.map(uuid);
  const PAGED_NEWEST = [...PAGED].reverse();

  let db: Awaited<ReturnType<typeof workspace>>;
  let filtered: Storage;
  beforeAll(async () => {
    db = await workspace();
    filtered = await db.open();
    const clocks = new Map<string, number>();
    const openTrip = (script: Script, tripUuid: string, modeName: Mode, values: Parameters<typeof job>[0], profile?: ProfileObservation) => {
      ok(filtered.commitEvent({message: script.event(r.jobConfigured(job(values))), ...(profile ? {profile} : {}), effects: [{kind: 'trip.open', tripUuid, game: script.game, gameMode: MODES[modeName] as Extract<TripEffect, {kind: 'trip.open'}>['gameMode'],
        jobConfiguration: 'this-event', recordingCompleteness: 'complete', startedUtcMs: BASE_UTC}, {kind: 'event.attribute', tripUuid, attribution: 'trip'}]}));
    };
    const addSamples = (script: Script, tripUuid: string, count: number) => {
      if (count === 0) return;
      const from = clocks.get(script.session) ?? 0;
      clocks.set(script.session, from + count);
      ok(filtered.appendSamples(script.session, Array.from({length: count}, (_, k) => seedSample(script, tripUuid, from + k, BASE_UTC + (from + k) * 1_000))));
    };
    const closeTrip = (script: Script, tripUuid: string, outcome: Outcome) => {
      if (outcome === 'open') return;
      ok(filtered.commitEvent({message: script.event(outcome === 'delivered' ? r.delivered() : r.cancelled()), effects: [{kind: 'event.attribute', tripUuid, attribution: 'trip'},
        {kind: 'trip.close', tripUuid, outcome, closeReason: 'outcome', outcomeEvent: 'this-event', recordingCompleteness: COMPLETENESS[outcome], endedUtcMs: BASE_UTC + 900_000}]}));
    };
    const scripts = {ets2: new Script(session(1), 'ets2'), ats: new Script(session(2), 'ats')};
    for (const script of Object.values(scripts)) ok(filtered.upsertSession({message: script.welcome()}));
    for (const trip of TRIPS) {
      openTrip(scripts[trip.game], uuid(trip.n), trip.mode, trip.values);
      addSamples(scripts[trip.game], uuid(trip.n), trip.samples);
      if (trip.n === 1 || trip.n === 3) ok(filtered.commitEvent({message: scripts.ets2.event({type: 'player.fined', offence: text('crash'), amount: {available: true, value: {raw: '400', sdkType: 's64', currency: EUR}}}), effects: [{kind: 'event.attribute', tripUuid: uuid(trip.n), attribution: 'trip'}]}));
      closeTrip(scripts[trip.game], uuid(trip.n), trip.outcome);
    }
    for (const n of PAGED) {
      openTrip(scripts.ets2, uuid(n), 'truckersmp', market('external_contracts'));
      addSamples(scripts.ets2, uuid(n), 2);
    }
    // One logical trip of two recordings: it opens single-player and goes on as TruckersMP; the list keeps the opening member's mode and job.
    const proof = (script: Script): ProfileObservation => {
      const source = script.welcome().source;
      return {version: 1, scope: 'a'.repeat(64), binding: 'b'.repeat(64), game: source.game, pluginSessionId: source.pluginSessionId, processInstanceId: source.processInstanceId,
        sourceClockId: script.clockId, afterMonotonicNs: '0', loadGeneration: 1};
    };
    const first = new Script(session(3)), second = new Script(session(4));
    ok(filtered.upsertSession({message: first.welcome()}));
    openTrip(first, CONTINUED, 'single-player', market('quick_job'), proof(first));
    addSamples(first, CONTINUED, 2);
    ok(filtered.commitEvent({message: first.event(r.timersRestart()), effects: [{kind: 'trip.close', tripUuid: CONTINUED, outcome: 'none', closeReason: 'restart', recordingCompleteness: 'partial', endedUtcMs: BASE_UTC + 1_000_000}]}));
    ok(filtered.upsertSession({message: second.welcome()}));
    // The deadline is not part of the continuation identity, so the second recording may carry another one.
    openTrip(second, uuid(98), 'truckersmp', {...market('quick_job'), deliveryDeadline: {available: true, value: '11881', unit: 'min'}}, proof(second));
    addSamples(second, uuid(98), 3);
    closeTrip(second, uuid(98), 'delivered');
  }, 120_000);
  afterAll(async () => { await db.dispose(); });

  function readEvery(query: Omit<JournalTripsQuery, 'cursor'>) {
    const trips: string[] = [], pages: number[] = [];
    let cursor: string | undefined;
    for (let round = 0; round < 10; round++) {
      const page = ok(filtered.journalTrips({...query, cursor}));
      pages.push(page.trips.length); trips.push(...page.trips.map(trip => trip.tripUuid));
      if (page.nextCursor === null) return {trips, pages};
      expect(page.nextCursor).toMatch(query.sort || query.search ? /^l6:/ : /^l5:/);
      cursor = page.nextCursor;
    }
    throw new Error('Journal paging did not end within 10 pages');
  }

  it.each<[string, Omit<JournalTripsQuery, 'cursor'>, readonly number[], number]>([
    ['the unknown mode', {mode: 'unknown'}, [8, 5, 4], 5],
    ['convoy', {mode: 'convoy'}, [3], 1],
    ['a cargo market job', {jobType: 'cargo-market'}, [3], 1],
    ['a freight market job', {jobType: 'freight-market'}, [1], 3],
    ['an unavailable, an empty and an unlisted market as other', {jobType: 'other'}, [8, 7, 6], 1],
    ['game, mode, outcome and recording together', {game: 'ats', mode: 'unknown', outcome: 'delivered', completeness: 'complete'}, [4], 0],
    ['game, job type and outcome together', {game: 'ets2', jobType: 'other', outcome: 'delivered'}, [8], 1],
    ['mode, job type and game together', {game: 'ats', mode: 'truckersmp', jobType: 'other'}, [7], 0],
    ['a combination no trip has', {mode: 'convoy', jobType: 'quick-job'}, [], 0]
  ])('returns exactly the trips of %s, with their totals', (_, query, trips, recordedSeconds) => {
    const page = ok(filtered.journalTrips(query));
    expect(page.trips.map(trip => trip.tripUuid)).toEqual(list(trips));
    expect(page.totals).toEqual({trips: trips.length, recordedSeconds});
    expect(page.nextCursor).toBeNull();
  });
  it('filters a continued logical trip by its opening member\'s mode, and counts the samples of both members', () => {
    const opening = ok(filtered.journalTrips({mode: 'single-player'}));
    expect(opening.trips.map(trip => trip.tripUuid)).toEqual([CONTINUED, uuid(6), uuid(1)]);
    expect(opening.trips[0]).toMatchObject({gameMode: MODES['single-player'], gameModeAmbiguous: true, outcome: 'delivered'});
    expect(opening.totals).toEqual({trips: 3, recordedSeconds: 8});
    expect(ok(filtered.journalTrips({jobType: 'quick-job'}))).toMatchObject({totals: {trips: 2, recordedSeconds: 7}});
    expect(ok(filtered.journalTrips({jobType: 'quick-job', mode: 'single-player', outcome: 'delivered'})).trips.map(trip => trip.tripUuid)).toEqual([CONTINUED]);
    // The second recording is not a row of its own, under its own mode either.
    expect(ok(filtered.journalTrips({jobType: 'quick-job', mode: 'truckersmp'})).trips.map(trip => trip.tripUuid)).toEqual([uuid(2)]);
    expect(ok(filtered.journalTrips({jobType: 'quick-job', mode: 'truckersmp'})).totals).toEqual({trips: 1, recordedSeconds: 2});
  });
  it('counts every logical trip and its samples without a filter', () => {
    // 8 trips, 55 paged trips and the continued one; 3 + 2 + 1 + 4 + 1 samples, 55 x 2, and 2 + 3.
    expect(ok(filtered.journalTrips()).totals).toEqual({trips: 64, recordedSeconds: 126});
  });
  it.each(['asc', 'desc'] as const)('keeps tied dates stable across sorted cursor pages (%s)', direction => {
    const result = readEvery({sort: 'started', direction, jobType: 'world-of-trucks'});
    expect(result.pages).toEqual([50, 7]);
    expect(result.trips).toEqual([...list(PAGED_NEWEST), uuid(5), uuid(4)]);
  });
  it('sorts cargo across pages, and searches Unicode case-insensitively', () => {
    const result = readEvery({sort: 'cargo', direction: 'desc'});
    expect(result.pages).toEqual([50, 14]);
    expect(result.trips[0]).toBe(uuid(8));
    expect(new Set(result.trips).size).toBe(64);
    const found = ok(filtered.journalTrips({search: 'яБлОкИ', sort: 'cargo'}));
    expect(found.trips.map(trip => trip.tripUuid)).toEqual([uuid(8)]);
    expect(found.totals).toEqual({trips: 1, recordedSeconds: 1});
    const distances = readEvery({sort: 'distance', direction: 'desc'});
    expect(new Set(distances.trips).size).toBe(64);
  });
  it('subtracts attributed charges from the offer at the list snapshot while the game has not paid the trip', () => {
    const result = ok(filtered.journalTrips({game: 'ets2', outcome: 'open', mode: 'convoy', includeNetIncome: true}));
    expect(result.trips.find(trip => trip.tripUuid === uuid(3))?.netIncome).toEqual({raw: '1600', currency: EUR});
  });
  it('lists the reported payout of a delivered trip, not the offer less charges', () => {
    const result = ok(filtered.journalTrips({game: 'ets2', outcome: 'delivered', mode: 'single-player', includeNetIncome: true}));
    expect(result.trips.find(trip => trip.tripUuid === uuid(1))?.netIncome).toEqual({raw: '15000', currency: EUR});
    expect(ok(filtered.journalTrip(uuid(1))).job.values.expectedIncome).toEqual({available: true, value: {raw: '2000', sdkType: 'u64', currency: EUR}});
  });
  it('reads the payout and the delay of a continued trip from the recording that delivered it', () => {
    const listed = ok(filtered.journalTrips({jobType: 'quick-job', outcome: 'delivered', includeNetIncome: true})).trips.find(trip => trip.tripUuid === CONTINUED);
    expect(listed?.netIncome).toEqual({raw: '15000', currency: EUR});
    const detail = ok(filtered.journalTrip(CONTINUED));
    // The opening recording's deadline, 13000, is after the delivery at 12345; the delivering one's, 11881, is not.
    expect(detail.job.values.deliveryDeadline).toEqual({available: true, value: '13000', unit: 'min'});
    expect(detail.deliveredLateMinutes).toBe('464');
    expect(validateJournalTripDetail(detail)).toBe(detail);
  });
  it('keeps the estimate on a later page of a list that began before the delivery', async () => {
    const own = await workspace();
    try {
      const st = await own.open(), s = new Script(ETS2_A), first = uuid(1), query = {sort: 'started' as const, direction: 'desc' as const, includeNetIncome: true as const};
      const offer = {available: true as const, value: {raw: '2000', sdkType: 'u64' as const, currency: EUR}};
      ok(st.upsertSession({message: s.welcome()}));
      for (let n = 1; n <= JOURNAL_TRIP_PAGE + 1; n++) {
        ok(st.commitEvent({message: s.event(r.jobConfigured(job({expectedIncome: offer}))), effects: [{kind: 'trip.open', tripUuid: uuid(n), game: 'ets2', gameMode: {mode: 'unknown', method: 'none', confidence: 'none'},
          jobConfiguration: 'this-event', recordingCompleteness: 'complete', startedUtcMs: BASE_UTC + n * 1_000}, {kind: 'event.attribute', tripUuid: uuid(n), attribution: 'trip'}]}));
      }
      const page = ok(st.journalTrips(query));
      expect(page.trips.map(trip => trip.tripUuid)).not.toContain(first);
      ok(st.commitEvent({message: s.event(r.delivered('700')), effects: [{kind: 'event.attribute', tripUuid: first, attribution: 'trip'},
        {kind: 'trip.close', tripUuid: first, outcome: 'delivered', closeReason: 'outcome', outcomeEvent: 'this-event', recordingCompleteness: 'complete', endedUtcMs: BASE_UTC + 900_000}]}));
      expect(ok(st.journalTrips({...query, cursor: page.nextCursor!})).trips).toMatchObject([{tripUuid: first, outcome: 'open', netIncome: {raw: '2000', currency: EUR}}]);
      expect(ok(st.journalTrips({...query, outcome: 'delivered'})).trips).toMatchObject([{tripUuid: first, outcome: 'delivered', netIncome: {raw: '700', currency: EUR}}]);
      st.close();
    } finally { await own.dispose(); }
  });
  it('binds sorted cursors to search, filters, direction and database', () => {
    const query = {sort: 'cargo' as const, direction: 'asc' as const};
    const first = ok(filtered.journalTrips(query));
    expect(first.totals).toEqual({trips: 64, recordedSeconds: 126});
    expect(first.nextCursor).toMatch(/^l6:/);
    for (const changed of [{search: 'no-match'}, {sort: 'distance' as const}, {direction: 'desc' as const}, {game: 'ats' as const}]) {
      failed(filtered.journalTrips({...query, ...changed, cursor: first.nextCursor!}), 'INVALID_INPUT');
    }
    failed(storage.journalTrips({...query, cursor: first.nextCursor!}), 'INVALID_INPUT');
  });
  it('pages more than 50 matches with l5 cursors, without loss or duplicates, and states the totals on the first page only', () => {
    const all = readEvery({jobType: 'world-of-trucks'});
    expect(all.pages).toEqual([50, 7]);
    expect(all.trips).toEqual([...list(PAGED_NEWEST), uuid(5), uuid(4)]);
    const first = ok(filtered.journalTrips({jobType: 'world-of-trucks'}));
    expect(first.totals).toEqual({trips: 57, recordedSeconds: 114});
    expect(ok(filtered.journalTrips({jobType: 'world-of-trucks', cursor: first.nextCursor!})).totals).toBeUndefined();
    const truckers = readEvery({mode: 'truckersmp'});
    expect(truckers.pages).toEqual([50, 7]);
    expect(truckers.trips).toEqual([...list(PAGED_NEWEST), uuid(7), uuid(2)]);
  });
  it.each<[string, Omit<JournalTripsQuery, 'cursor'>]>([
    ['another job type', {jobType: 'other'}],
    ['no job type', {}],
    ['a mode as well', {jobType: 'world-of-trucks', mode: 'truckersmp'}]
  ])('refuses a cursor reused with %s', (_, changed) => {
    const {nextCursor} = ok(filtered.journalTrips({jobType: 'world-of-trucks'}));
    failed(filtered.journalTrips({...changed, cursor: nextCursor!}), 'INVALID_INPUT');
  });
});

describe('journal trip list (J5; REG-014)', () => {
  it('returns net income only when requested, without altering the stored offer or detail', () => {
    const query = {sort: 'started' as const, includeNetIncome: true as const};
    const page = ok(storage.journalTrips(query));
    expect(page.trips.every(trip => Object.hasOwn(trip, 'netIncome'))).toBe(true);
    expect(parseJournalReply({kind: 'trips', query}, {ok: true, value: page})).toEqual({ok: true, value: page});
    const zero = ok(storage.journalTrips({...query, game: 'ats', outcome: 'delivered'})).trips.find(trip => trip.tripUuid === T.zeroValues)!;
    expect(zero.netIncome).toEqual({raw: '0', currency: USD});
    expect(ok(storage.journalTrip(T.zeroValues)).trip).not.toHaveProperty('netIncome');
  });
  it.each([
    ['2000', ['400', '35', '677'], '888'],
    ['2000', ['2000'], '0'],
    ['2000', ['3000'], '-1000'],
    ['2000', ['-5'], '2005'],
    ['9007199254740993', ['1'], '9007199254740992']
  ])('subtracts recorded costs exactly from expected %s', (raw, costs, expected) => {
    const totals = costs.map(value => ({category: 'fine' as const, sdkType: 's64' as const, currency: EUR, raw: value, count: 1}));
    expect(netIncomeOf({available: true, value: {raw, sdkType: 'u64', currency: EUR}}, {incomplete: false, unavailable: [], totals})).toEqual({raw: expected, currency: EUR});
  });
  it('uses known costs even when the recording or expense total is incomplete', () => {
    const income = {available: true as const, value: {raw: '4387', sdkType: 'u64' as const, currency: EUR}};
    const fine = {category: 'fine' as const, sdkType: 's64' as const, currency: EUR, raw: '700', count: 2};
    expect(netIncomeOf(income, {incomplete: true, totals: [], unavailable: [], retainedSubtotal: {totals: [fine], unavailable: []}})).toEqual({raw: '3687', currency: EUR});
    expect(netIncomeOf(income, {incomplete: false, totals: [fine], unavailable: [{category: 'toll', reason: 'not-observed', count: 1}]})).toEqual({raw: '3687', currency: EUR});
    expect(netIncomeOf(income, {incomplete: true, totals: [], unavailable: []})).toEqual({raw: '4387', currency: EUR});
    expect(netIncomeOf(income, {incomplete: false, totals: [fine], unavailable: []}, {available: false, reason: 'not-observed'})).toEqual({raw: '3687', currency: EUR});
  });
  it('refuses unknown or incompatible currencies', () => {
    const income = {available: true as const, value: {raw: '2000', sdkType: 'u64' as const, currency: EUR}};
    const empty = {incomplete: false, totals: [], unavailable: []};
    for (const currency of [USD, UNKNOWN_CURRENCY]) expect(netIncomeOf(income, {...empty, totals: [{category: 'ferry', sdkType: 's64', currency, raw: '5', count: 1}]})).toBeNull();
    expect(netIncomeOf({...income, value: {...income.value, currency: UNKNOWN_CURRENCY}}, empty)).toBeNull();
    expect(netIncomeOf(income, empty, {available: true, value: {raw: '300', sdkType: 's64', currency: EUR}})).toEqual({raw: '1700', currency: EUR});
  });
  it('passes full sorted pages through the main reply boundary, including unknown distances', () => {
    for (const sort of ['started', 'cargo', 'distance'] as const) {
      for (const direction of ['asc', 'desc'] as const) {
        const query = {sort, direction}, value = ok(storage.journalTrips(query));
        expect(parseJournalReply({kind: 'trips', query}, {ok: true, value})).toEqual({ok: true, value});
      }
    }
  });
  it('searches the entire history before paging and counts only matches', () => {
    const query = {sort: 'started' as const, search: 'synthetic cancel cargo'};
    const page = ok(storage.journalTrips(query));
    expect(page.trips.map(trip => trip.tripUuid)).toEqual([T.cancelled]);
    expect(page.totals?.trips).toBe(1);
    expect(page.nextCursor).toBeNull();
    expect(ok(storage.journalTrips({...query, search: '%_'})).trips).toEqual([]);
  });
  it.each(['asc', 'desc'] as const)('sorts distances globally using their displayed values (%s)', direction => {
    const page = ok(storage.journalTrips({sort: 'distance', direction, outcome: 'delivered', game: 'ets2'}));
    const ids = page.trips.map(trip => trip.tripUuid);
    expect(ids[direction === 'desc' ? 0 : ids.length - 1]).toBe(T.delivered);
    expect(new Set(ids).size).toBe(20);
  });
  it('lists every trip newest first, 50 per page; a full page has a cursor and the last page has none', () => {
    const {pages, trips} = readAll({});
    expect(fillers).toHaveLength(110);
    expect(pages).toEqual([50, 50, 19]);
    expect(trips).toEqual(expectedOrder({}));
    expect(trips.slice(0, 2)).toEqual([fillers[109].tripUuid, fillers[108].tripUuid]);
    expect(trips.slice(-9)).toEqual([T.manySamples, T.zeroValues, T.open, T.restartClosed, T.gapClosed, T.differentJob, T.cancelled, T.delivered, MIGRATED_V1_TRIP]);
    expect(new Set(trips).size).toBe(119);
  });
  it.each<[string, JournalTripsQuery, number[]]>([
    // 55 ETS2 fillers and 7 ETS2 anchors: a filter applied after the limit would return a short first page.
    ['game ets2', {game: 'ets2'}, [50, 12]],
    ['game ats', {game: 'ats'}, [50, 7]],
    ['outcome open', {outcome: 'open'}, [38]],
    ['outcome none', {outcome: 'none'}, [3]],
    ['completeness partial', {completeness: 'partial'}, [40]],
    ['ets2 and delivered', {game: 'ets2', outcome: 'delivered'}, [20]],
    ['ats, delivered and complete', {game: 'ats', outcome: 'delivered', completeness: 'complete'}, [20]],
    ['completeness unknown and game ats', {completeness: 'unknown', game: 'ats'}, [19]]
  ])('applies the %s filter in SQL before the page limit', (_name, query, pages) => {
    const result = readAll(query);
    expect(result.pages).toEqual(pages);
    expect(result.trips).toEqual(expectedOrder(query));
  });
  it('shows zero apart from unavailable and the trip outcome apart from its completeness in list rows (REG-009, REG-003)', () => {
    const page = ok(storage.journalTrips({game: 'ats', outcome: 'delivered', completeness: 'complete'}));
    const zero = page.trips.at(-1)!;
    expect(zero).toEqual({
      isHardMode: false, hardModeDetails: unobservedHardModeAudit(SESSION_C_UTC + 3_000), tripUuid: T.zeroValues, game: 'ats', gameMode: ANCHOR_GAME_MODE, gameModeAmbiguous: false, outcome: 'delivered', closeReason: 'outcome', recordingCompleteness: 'complete',
      startedUtcMs: SESSION_C_UTC + 3_000, endedUtcMs: SESSION_C_UTC + 4_000, observedDistanceM: {available: true, value: 0}, fuelUsedL: NOT_OBSERVED,
      job: {source: 'event', sourceCity: text(''), sourceCompany: text('Synthetic Company A'), destinationCity: {available: false, reason: 'not-supported'},
        destinationCompany: text('Synthetic Company B'), cargo: NOT_OBSERVED, market: FREIGHT, isSpecialJob: NOT_SPECIAL,
        plannedDistance: {available: true, value: 0, unit: 'm'},
        expectedIncome: {available: true, value: {raw: '0', sdkType: 'u64', currency: USD}}}
    } satisfies JournalTripListItem);
    const open = ok(storage.journalTrips({game: 'ets2', outcome: 'open'})).trips.at(-1)!;
    expect(open).toMatchObject({tripUuid: T.open, outcome: 'open', closeReason: null, recordingCompleteness: 'unknown', endedUtcMs: null,
      observedDistanceM: NOT_OBSERVED, fuelUsedL: NOT_OBSERVED, startedUtcMs: SESSION_B_UTC + 1_000});
    // A partial trip stays visible as partial, with its own outcome (REG-003).
    const partial = ok(storage.journalTrips({completeness: 'partial', game: 'ets2', outcome: 'none'})).trips;
    expect(partial.map(trip => [trip.tripUuid, trip.closeReason])).toEqual([[T.restartClosed, 'restart'], [T.gapClosed, 'gap'], [T.differentJob, 'different-job']]);
    const migrated = readAll({outcome: 'cancelled', completeness: 'partial'}).trips.at(-1);
    expect(migrated).toBe(MIGRATED_V1_TRIP);
    expect(ok(storage.journalTrips({cursor: '2'})).trips.map(trip => trip.tripUuid)).toEqual([MIGRATED_V1_TRIP]);
    expect(ok(storage.journalTrips({cursor: '2'})).trips[0]).toEqual({
      isHardMode: false, hardModeDetails: null, tripUuid: MIGRATED_V1_TRIP, game: 'ets2', gameMode: ANCHOR_GAME_MODE, gameModeAmbiguous: false, outcome: 'cancelled', closeReason: 'outcome', recordingCompleteness: 'partial',
      startedUtcMs: 1_791_676_800_000, endedUtcMs: 1_791_677_100_000, observedDistanceM: {available: true, value: 1_500.5}, fuelUsedL: NOT_OBSERVED,
      job: {source: 'event', sourceCity: text('Synthetic City A'), sourceCompany: text('Synthetic Company A'), destinationCity: text('Synthetic City B'),
        destinationCompany: text('Synthetic Company B'), cargo: text('Synthetic Cargo'), market: FREIGHT, isSpecialJob: NOT_SPECIAL,
        plannedDistance: {available: true, value: 152_000, unit: 'm'},
        expectedIncome: {available: true, value: {raw: '18446744073709551615', sdkType: 'u64', currency: UNKNOWN_CURRENCY}}}
    });
  });
});

describe('a delivery after its deadline (REG-009, REG-014)', () => {
  // Every event of the script carries game minute 12345.
  const minutes = (value: string) => ({available: true as const, value, unit: 'min' as const});
  const paid = (raw: string) => r.delivered(raw) as Extract<ReturnType<typeof r.delivered>, {type: 'job.delivered'}>;
  const UNPAID = {...paid('0'), revenue: NOT_OBSERVED}, UNKNOWN = {...paid('0'), revenue: money('0', 's64', UNKNOWN_CURRENCY)};
  it.each([
    ['late and unpaid', minutes('11881'), paid('0'), {raw: '0', currency: EUR}, '464'],
    ['one minute late', minutes('12344'), paid('700'), {raw: '700', currency: EUR}, '1'],
    ['at the deadline', minutes('12345'), paid('1500'), {raw: '1500', currency: EUR}, undefined],
    ['without a real deadline', minutes('4294967295'), paid('1500'), {raw: '1500', currency: EUR}, undefined],
    ['with a zero deadline', minutes('0'), paid('1500'), {raw: '1500', currency: EUR}, undefined],
    ['with an unavailable deadline', {...NOT_OBSERVED, unit: 'min' as const}, paid('1500'), {raw: '1500', currency: EUR}, undefined],
    ['with an unavailable payout', minutes('11881'), UNPAID, null, '464'],
    ['paid in an unknown currency', minutes('13000'), UNKNOWN, null, undefined]
  ])('reports the payout and the delay of a trip delivered %s', async (_, deliveryDeadline, record, netIncome, late) => {
    const own = await workspace();
    try {
      const st = await own.open(), s = new Script(ETS2_A), trip = '7d000000-0000-4000-8000-000000000002';
      const offer = {available: true as const, value: {raw: '112035', sdkType: 'u64' as const, currency: EUR}};
      ok(st.upsertSession({message: s.welcome()}));
      ok(st.commitEvent({message: s.event(r.jobConfigured(job({deliveryDeadline, expectedIncome: offer}))), effects: [{kind: 'trip.open', tripUuid: trip, game: 'ets2',
        gameMode: {mode: 'unknown', method: 'none', confidence: 'none'}, jobConfiguration: 'this-event', recordingCompleteness: 'complete', startedUtcMs: BASE_UTC}, {kind: 'event.attribute', tripUuid: trip, attribution: 'trip'}]}));
      ok(st.commitEvent({message: s.event(r.fined('360')), effects: [{kind: 'event.attribute', tripUuid: trip, attribution: 'trip'}]}));
      ok(st.commitEvent({message: s.event(record), effects: [{kind: 'event.attribute', tripUuid: trip, attribution: 'trip'},
        {kind: 'trip.close', tripUuid: trip, outcome: 'delivered', closeReason: 'outcome', outcomeEvent: 'this-event', recordingCompleteness: 'complete', endedUtcMs: BASE_UTC + 900_000}]}));
      const query = {includeNetIncome: true as const}, page = ok(st.journalTrips(query)), detail = ok(st.journalTrip(trip));
      expect(parseJournalReply({kind: 'trips', query}, {ok: true, value: page})).toEqual({ok: true, value: page});
      expect(page.trips[0].netIncome).toEqual(netIncome);
      expect(validateJournalTripDetail(detail)).toBe(detail);
      expect(detail.deliveredLateMinutes).toBe(late);
      expect(Object.hasOwn(detail, 'deliveredLateMinutes')).toBe(late !== undefined);
      st.close();
    } finally { await own.dispose(); }
  });
});

describe('the job market and special-job flag of a list row and its detail (ET-072; REG-009, REG-014)', () => {
  it('reads an unavailable market and a special job from the stored job configuration in both reads', async () => {
    const special = await workspace();
    try {
      const st = await special.open(), s = new Script(ETS2_A), trip = '7d000000-0000-4000-8000-000000000001';
      const values = job({market: {available: false, reason: 'not-supported'}, isSpecialJob: {available: true, value: true}});
      ok(st.upsertSession({message: s.welcome()}));
      expect(ok(st.commitEvent({message: s.event(r.jobConfigured(values)), effects: [{kind: 'trip.open', tripUuid: trip, game: 'ets2',
        gameMode: {mode: 'unknown', method: 'none', confidence: 'none'}, jobConfiguration: 'this-event', recordingCompleteness: 'unknown', startedUtcMs: BASE_UTC}]})).status).toBe('committed');
      const summary = {market: {available: false, reason: 'not-supported'}, isSpecialJob: {available: true, value: true}};
      const listed = ok(st.journalTrips()).trips;
      expect(listed.map(item => item.tripUuid)).toEqual([trip]);
      expect(listed[0].job).toMatchObject(summary);
      const detail = ok(st.journalTrip(trip));
      expect(validateJournalTripDetail(detail)).toBe(detail);
      expect(detail.trip.job).toMatchObject(summary);
      expect(detail.job.values).toEqual(values);
      st.close();
    } finally { await special.dispose(); }
  });
});

describe('journal trip detail (J5, J13; REG-009, REG-014)', () => {
  it('returns the delivered trip with its job, truck, trailer, revenue, exact money totals, window, samples and export bounds', () => {
    expect(ok(storage.journalTrip(T.delivered))).toEqual({
      database: DATABASE, energyPowertrain: 'diesel',
      trip: {isHardMode: false, hardModeDetails: unobservedHardModeAudit(BASE_UTC + 4_000),
        tripUuid: T.delivered, game: 'ets2', gameMode: ANCHOR_GAME_MODE, gameModeAmbiguous: false, outcome: 'delivered', closeReason: 'outcome', recordingCompleteness: 'complete',
        startedUtcMs: BASE_UTC + 4_000, endedUtcMs: BASE_UTC + 9_000, observedDistanceM: {available: true, value: 152_000.5}, fuelUsedL: NOT_OBSERVED,
        job: {source: 'event', sourceCity: text('Synthetic City A'), sourceCompany: text('Synthetic Company A'), destinationCity: text('Synthetic City B'),
          destinationCompany: text('Synthetic Company B'), cargo: text('Synthetic Cargo'), market: FREIGHT, isSpecialJob: NOT_SPECIAL,
        plannedDistance: {available: true, value: 152_000, unit: 'm'},
          expectedIncome: {available: true, value: {raw: '12345', sdkType: 'u64', currency: UNKNOWN_CURRENCY}}},
        pluginSessionId: ETS2_A, openedBy: 'event', openedEventSeq: '4', outcomeEventSeq: '9', closedBy: {pluginSessionId: ETS2_A, eventSeq: '9'}
      },
      job: {source: 'event', eventSeq: '4', checkpointNextEventSeq: null, values: job()},
      truck: {eventSeq: '1', values: truck()},
      trailers: {items: [{eventSeq: '2', values: trailer(0)}], total: 1},
      outcomeDetails: {eventSeq: '9', record: {type: 'job.delivered', revenue: money('15000', 's64', EUR), earnedXp: {available: true, value: 250},
        cargoDamage: {available: true, value: 0.0125, unit: 'fraction'}, distance: {available: true, value: 151_250.5, unit: 'm'},
        deliveryDuration: {available: true, value: '471', unit: 'min'}, autoParkUsed: {available: true, value: false}, autoLoadUsed: {available: true, value: true}}},
      money: {incomplete: false, unavailable: [], totals: [
        {category: 'fine', sdkType: 's64', currency: EUR, raw: '401', count: 2},
        {category: 'toll', sdkType: 's64', currency: EUR, raw: '35', count: 1},
        {category: 'ferry', sdkType: 's64', currency: EUR, raw: '677', count: 1}]},
      window: {known: true, pluginSessionId: ETS2_A, fromEventSeq: '4', throughEventSeq: '9', end: 'close-event'},
      intervals: {items: [], total: 0, nextCursor: null},
      // Samples: the fixture holds ids 1–3; the delivered batch is ids 4–7, of which 5–7 belong to the trip.
      samples: {count: 3, firstUtcMs: BASE_UTC + 5_000, lastUtcMs: BASE_UTC + 8_000},
      exportBounds: {snapshot: expect.objectContaining({events: expect.stringMatching(/^v4:/), intervals: expect.stringMatching(/^v4:/), samples: expect.stringMatching(/^v4:/)}), sourceTotal:1,accountingHead:null,sources:[{pluginSessionId:ETS2_A,committedThroughEventSeq:'29'}], committedThroughEventSeq: '29', lastSampleId: '7', lastIntervalId: null}
    });
  });
  it('keeps zero apart from unavailable for every job, outcome and sample value of the zero-values trip (REG-009)', () => {
    expect(ok(storage.journalTrip(T.zeroValues))).toEqual({
      database: DATABASE, energyPowertrain: 'diesel',
      trip: {isHardMode: false, hardModeDetails: unobservedHardModeAudit(SESSION_C_UTC + 3_000),
        tripUuid: T.zeroValues, game: 'ats', gameMode: ANCHOR_GAME_MODE, gameModeAmbiguous: false, outcome: 'delivered', closeReason: 'outcome', recordingCompleteness: 'complete',
        startedUtcMs: SESSION_C_UTC + 3_000, endedUtcMs: SESSION_C_UTC + 4_000, observedDistanceM: {available: true, value: 0}, fuelUsedL: NOT_OBSERVED,
        job: {source: 'event', sourceCity: text(''), sourceCompany: text('Synthetic Company A'), destinationCity: {available: false, reason: 'not-supported'},
          destinationCompany: text('Synthetic Company B'), cargo: NOT_OBSERVED, market: FREIGHT, isSpecialJob: NOT_SPECIAL,
        plannedDistance: {available: true, value: 0, unit: 'm'},
          expectedIncome: {available: true, value: {raw: '0', sdkType: 'u64', currency: USD}}},
        pluginSessionId: ATS_A, openedBy: 'event', openedEventSeq: '3', outcomeEventSeq: '4', closedBy: {pluginSessionId: ATS_A, eventSeq: '4'}
      },
      job: {source: 'event', eventSeq: '3', checkpointNextEventSeq: null, values: ANCHOR_JOBS.zeroValues},
      truck: {eventSeq: '1', values: truck()},
      trailers: {items: [{eventSeq: '2', values: trailer(0)}], total: 1},
      outcomeDetails: {eventSeq: '4', record: ZERO_DELIVERY},
      money: {incomplete: false, totals: [], unavailable: []},
      window: {known: true, pluginSessionId: ATS_A, fromEventSeq: '3', throughEventSeq: '4', end: 'close-event'},
      intervals: {items: [], total: 0, nextCursor: null},
      samples: {count: 1, firstUtcMs: SESSION_C_UTC + 3_500, lastUtcMs: SESSION_C_UTC + 3_500},
      // Sample ids: fixture 1–3, delivered batch 4–7, open trip 8–9, this trip 10.
      exportBounds: {snapshot: expect.objectContaining({events: expect.stringMatching(/^v4:/), intervals: expect.stringMatching(/^v4:/), samples: expect.stringMatching(/^v4:/)}), sourceTotal:1,accountingHead:null,sources:[{pluginSessionId:ATS_A,committedThroughEventSeq:'5'}], committedThroughEventSeq: '5', lastSampleId: '10', lastIntervalId: null}
    });
    const [sample] = ok(storage.listSamples({tripUuid: T.zeroValues}, {limit: 300}));
    expect(sample).toEqual({powertrain: 'diesel', pluginSessionId:ATS_A,rawTripUuid:T.zeroValues,accountingIncluded:true,id: '10', tripUuid: T.zeroValues, utcMs: SESSION_C_UTC + 3_500, sourceClockId: '30000000-0000-4000-8000-0000000000c3', monotonicNs: '5001000000000',
      gameTime: {minutes: {available: true, value: 0}, clockId: '40000000-0000-4000-8000-000000000001'},
      speed: {available: true, value: 0}, fuel: {available: true, value: 0}, averageConsumption: {available: false, reason: 'not-supported'},
      estimatedRange: {available: false, reason: 'invalid'}, engineRpm: {available: true, value: 0}, gear: {available: true, value: 0}, odometer: NOT_OBSERVED,
      position: {available: true, value: {x: 0, y: 0, z: 0}}});
  });
  it('sums money exactly per category, SDK type and currency, never across currencies, and counts unavailable amounts apart', () => {
    const detail = ok(storage.journalTrip(T.cancelled));
    expect(detail.money).toEqual({incomplete: false,
      totals: [
        // 250 + 9007199254740993 - 5: beyond 2^53, so a float sum would be wrong.
        {category: 'fine', sdkType: 's64', currency: EUR, raw: '9007199254741238', count: 3},
        {category: 'fine', sdkType: 's64', currency: UNKNOWN_CURRENCY, raw: '50', count: 1},
        {category: 'toll', sdkType: 's64', currency: USD, raw: '20', count: 1}],
      unavailable: [{category: 'toll', reason: 'not-observed', count: 1}]});
    // The penalty is the outcome, never part of the totals; the expected income stays the job offer's.
    expect(detail.outcomeDetails).toEqual({eventSeq: '19', record: {type: 'job.cancelled', penalty: money('12000', 's64', EUR)}});
    expect(detail.trip.job.expectedIncome).toEqual({available: true, value: {raw: '12345', sdkType: 'u64', currency: UNKNOWN_CURRENCY}});
    expect(detail.trip.job.cargo).toEqual(text('Synthetic Cancel Cargo'));
  });
  it('reads the gap-closed trip with its changed truck and its intervals with annotation flags (REG-003)', () => {
    const detail = ok(storage.journalTrip(T.gapClosed));
    expect(detail.trip).toMatchObject({outcome: 'none', closeReason: 'gap', recordingCompleteness: 'partial', endedUtcMs: BASE_UTC + 24_000, outcomeEventSeq: null,
      closedBy: {pluginSessionId: ETS2_A, eventSeq: '25'}});
    expect(detail.truck).toEqual({eventSeq: '23', values: CHANGED_TRUCK});
    expect(detail.trailers).toEqual({items: [], total: 0});
    expect(detail.outcomeDetails).toBeNull();
    expect(detail.money).toEqual({incomplete: false, totals: [{category: 'fine', sdkType: 's64', currency: EUR, raw: '70', count: 1}], unavailable: []});
    // The fixture's interval is id 1; this trip's three intervals are ids 2–4, in insertion order.
    const intervals = [
      {id: '2', kind: 'discontinuity', annotation: true, cause: 'truck-change', startUtcMs: null, endUtcMs: null, startMonotonicNs: null, endMonotonicNs: null,
        sourceClockId: null, firstEventSeq: null, lastEventSeq: null, detail: {cause: 'truck-change', annotation: true, atEventSeq: '23'}},
      {id: '3', kind: 'sample-loss', annotation: false, cause: 'reading-hole', startUtcMs: BASE_UTC + 23_000, endUtcMs: BASE_UTC + 24_000,
        startMonotonicNs: '1023000000000', endMonotonicNs: '1024000000000', sourceClockId: '30000000-0000-4000-8000-0000000000a1', firstEventSeq: null, lastEventSeq: null,
        detail: {cause: 'reading-hole'}},
      {id: '4', kind: 'event-loss', annotation: false, cause: 'gap', startUtcMs: null, endUtcMs: null, startMonotonicNs: null, endMonotonicNs: null, sourceClockId: null,
        firstEventSeq: '25', lastEventSeq: '26', detail: {cause: 'gap', firstEventSeq: '25', lastEventSeq: '26'}}];
    expect(detail.intervals).toEqual({items: intervals.map(i=>({...i,pluginSessionId:ETS2_A,rawTripUuid:T.gapClosed})), total: 3, nextCursor: null});
    expect(detail.exportBounds).toEqual({snapshot: expect.objectContaining({events:expect.stringMatching(/^v4:/),intervals:expect.stringMatching(/^v4:/),samples:expect.stringMatching(/^v4:/)}), sourceTotal:1,accountingHead:null,sources:[{pluginSessionId:ETS2_A,committedThroughEventSeq:'29'}],committedThroughEventSeq: '29', lastSampleId: null, lastIntervalId: '4'});
    expect(ok(storage.journalIntervals(T.gapClosed, {limit: 100}))).toEqual({database: DATABASE, intervals:intervals.map(i=>({...i,pluginSessionId:ETS2_A,rawTripUuid:T.gapClosed})), total: 3, nextCursor: null});
    expect(ok(storage.journalIntervals(T.gapClosed, {limit: 500, cursor: '2'})).intervals.map(i => i.id)).toEqual(['3', '4']);
    expect(ok(storage.journalIntervals(T.delivered, {limit: 100}))).toEqual({database: DATABASE, intervals: [], total: 0, nextCursor: null});
  });
  it('reads the migrated version 1 trip: no close carrier, an unknown window, its penalty and its fixture interval', () => {
    const detail = ok(storage.journalTrip(MIGRATED_V1_TRIP));
    expect(detail.trip).toMatchObject({pluginSessionId: MIGRATED_V1_SESSION, openedBy: 'event', openedEventSeq: '1', outcomeEventSeq: '6', closedBy: null});
    expect(detail.window).toEqual({known: false, pluginSessionId: MIGRATED_V1_SESSION});
    expect(detail.outcomeDetails).toEqual({eventSeq: '6', record: {type: 'job.cancelled',
      penalty: {available: true, value: {raw: '-9223372036854775808', sdkType: 's64', currency: UNKNOWN_CURRENCY}}}});
    expect(detail.money).toEqual({incomplete: false, totals: [], unavailable: []});
    expect(detail.intervals).toEqual({total: 1, nextCursor: null, items: [{id: '1', kind: 'event-loss', annotation: false, cause: null,
      startUtcMs: 1_791_676_804_000, endUtcMs: 1_791_676_805_000, startMonotonicNs: '1000330000000', endMonotonicNs: '1000340000000',
      sourceClockId: '30000000-0000-4000-8000-000000000001', firstEventSeq: '4', lastEventSeq: '5', detail: {causes: ['queueBytes', 'queueCount']}}]});
    expect(detail.samples).toEqual({count: 2, firstUtcMs: 1_791_676_801_000, lastUtcMs: 1_791_676_802_000});
    expect(detail.exportBounds).toEqual({committedThroughEventSeq: '6', lastSampleId: '3', lastIntervalId: '1'});
  });
  it('keeps a migrated trip’s refill in history when it has no logical snapshot', async () => {
    const legacy = await workspace();
    try {
      legacy.copyFixture(REPRESENTATIVE, legacy.database);
      const st = await legacy.open();
      ok(st.recordCompleteness(MIGRATED_V1_SESSION, {kind: 'discontinuity', tripUuid: MIGRATED_V1_TRIP,
        detail: {annotation: true, cause: 'refuel', powertrain: 'diesel', addedLiters: 30}}));
      const detail = validateJournalTripDetail(ok(st.journalTrip(MIGRATED_V1_TRIP)));
      expect(detail.exportBounds.snapshot).toBeUndefined();
      expect(detail.refuels).toEqual({dieselL: 0, electricKWh: 0, omitted: true, unavailableReason: 'retained-path-unproven'});
      expect(detail.intervals.items).toContainEqual(expect.objectContaining({cause: 'refuel', detail: expect.objectContaining({addedLiters: 30})}));
    } finally { await legacy.dispose(); }
  });
  it('refuses unknown trips and malformed trip ids', () => {
    failed(storage.journalTrip('7a000000-0000-4000-8000-0000000000ff'), 'UNKNOWN_TRIP');
    failed(storage.journalTrip('not-a-uuid'), 'INVALID_INPUT');
    failed(storage.journalEvents('7a000000-0000-4000-8000-0000000000ff', {limit: 100}), 'UNKNOWN_TRIP');
    failed(storage.journalIntervals('7A000000-0000-4000-8000-000000000001', {limit: 100}), 'INVALID_INPUT');
  });
});

describe('journal timeline window (J7)', () => {
  it.each<[string, string, unknown, string[]]>([
    ['an outcome event closes the delivered trip, inclusive; A10 and A11 after it stay out', T.delivered,
      {known: true, pluginSessionId: ETS2_A, fromEventSeq: '4', throughEventSeq: '9', end: 'close-event'}, ['4', '5', '6', '7', '8', '9']],
    ['the cancelled trip ends at its outcome', T.cancelled,
      {known: true, pluginSessionId: ETS2_A, fromEventSeq: '12', throughEventSeq: '19', end: 'close-event'}, ['12', '13', '14', '15', '16', '17', '18', '19']],
    ['a different job configuration closes it and belongs to its window', T.differentJob,
      {known: true, pluginSessionId: ETS2_A, fromEventSeq: '20', throughEventSeq: '22', end: 'close-event'}, ['20', '21', '22']],
    ['a gap closes it before the gap\'s first new eventSeq; A27 after the gap stays out', T.gapClosed,
      {known: true, pluginSessionId: ETS2_A, fromEventSeq: '22', throughEventSeq: '24', end: 'close-gap'}, ['22', '23', '24']],
    ['a restart from session B ends it at the end of session A', T.restartClosed,
      {known: true, pluginSessionId: ETS2_A, fromEventSeq: '28', throughEventSeq: null, end: 'end-of-session'}, ['28', '29']],
    ['an open trip has no end', T.open, {known: true, pluginSessionId: ETS2_B, fromEventSeq: '1', throughEventSeq: null, end: 'open'}, ['1', '2', '3']],
    ['an ATS trip reads only its own session', T.zeroValues, {known: true, pluginSessionId: ATS_A, fromEventSeq: '3', throughEventSeq: '4', end: 'close-event'}, ['3', '4']],
    ['a migrated version 1 trip lists only its attributed and referenced events', MIGRATED_V1_TRIP, {known: false, pluginSessionId: MIGRATED_V1_SESSION}, ['1', '2', '3', '6']]
  ])('%s', (_name, tripUuid, window, seqs) => {
    const page = ok(storage.journalEvents(tripUuid, {limit: 100}));
    expect(page.database).toEqual(DATABASE);
    expect(page.window).toEqual(window);
    expect(page.events.map(event => event.eventSeq)).toEqual(seqs);
    expect(page.nextCursor).toBeNull();
    expect(ok(storage.journalTrip(tripUuid)).window).toEqual(window);
  });
  it('carries the stored record, occurrence and attribution of each event', () => {
    const events = ok(storage.journalEvents(T.delivered, {limit: 100})).events;
    expect(events.map(event => [event.eventSeq, event.type, event.attribution])).toEqual([
      ['4', 'job.configured', null], ['5', 'player.fined', {kind: 'trip', tripUuid: T.delivered}], ['6', 'player.tollgate.paid', {kind: 'trip', tripUuid: T.delivered}],
      ['7', 'player.use.ferry', {kind: 'trip', tripUuid: T.delivered}], ['8', 'player.fined', {kind: 'trip', tripUuid: T.delivered}],
      ['9', 'job.delivered', {kind: 'trip', tripUuid: T.delivered}]]);
    expect(events[1]).toEqual({id:'10',pluginSessionId:ETS2_A,rawTripUuid:T.delivered,eventSeq: '5', type: 'player.fined', record: {type: 'player.fined', offence: text('crash'), amount: money('400', 's64', EUR)},
      occurred: {monotonicNs: {available: true, value: '1004999000000'}, gameTime: {minutes: text('12345'), clockId: '40000000-0000-4000-8000-000000000001'},
        utcUnixMs: text(String(BASE_UTC + 5_000)), simulation: 'running', configurationRevision: '1', boundaryOrder: '6'},
      attribution: {kind: 'trip', tripUuid: T.delivered}});
    expect(ok(storage.journalEvents(T.differentJob, {limit: 100})).events.at(-1)).toMatchObject({eventSeq: '22', type: 'job.configured', attribution: null});
    expect(ok(storage.journalEvents(MIGRATED_V1_TRIP, {limit: 100})).events.map(event => event.attribution)).toEqual([
      null, {kind: 'trip', tripUuid: MIGRATED_V1_TRIP}, {kind: 'trip-before-loaded', tripUuid: MIGRATED_V1_TRIP}, {kind: 'trip', tripUuid: MIGRATED_V1_TRIP}]);
  });
  it('continues after a cursor inside the window', () => {
    expect(eventSeqs(T.delivered, '6')).toEqual(['7', '8', '9']);
    expect(eventSeqs(T.delivered, '9')).toEqual([]);
    expect(eventSeqs(T.delivered, '1')).toEqual(['4', '5', '6', '7', '8', '9']);
    expect(eventSeqs(MIGRATED_V1_TRIP, '2')).toEqual(['3', '6']);
  });
});

describe('journal samples and bounds (J5)', () => {
  it('pages the 650 samples of a trip 300 at a time through listSamples', () => {
    const detail = ok(storage.journalTrip(T.manySamples));
    expect(detail.samples).toEqual({count: 650, firstUtcMs: SESSION_C_UTC + 6_000, lastUtcMs: SESSION_C_UTC + 655_000});
    expect(detail.exportBounds.lastSampleId).toBe('660');
    const pages: number[] = [], ids: string[] = [];
    let afterId: string | undefined;
    for (let round = 0; round < 100; round++) {
      const rows = ok(storage.listSamples({tripUuid: T.manySamples}, {limit: 300, afterId}));
      pages.push(rows.length); ids.push(...rows.map(row => row.id));
      if (rows.length < 300) break;
      afterId = rows.at(-1)!.id;
    }
    expect(pages).toEqual([300, 300, 50]);
    expect(ids).toEqual(Array.from({length: 650}, (_, i) => String(11 + i)));
  });
  it.each<[string, () => unknown]>([
    ['a trip cursor of 0', () => storage.journalTrips({cursor: '0'})],
    ['a trip cursor with a sign', () => storage.journalTrips({cursor: '-1'})],
    ['a trip cursor with a leading zero', () => storage.journalTrips({cursor: '01'})],
    ['a trip cursor above 2^63 - 1', () => storage.journalTrips({cursor: '9223372036854775808'})],
    ['a numeric trip cursor', () => storage.journalTrips({cursor: 5 as unknown as string})],
    ['a page size: the trip page is fixed at 50', () => storage.journalTrips({limit: 51} as unknown as JournalTripsQuery)],
    ['an unknown game', () => storage.journalTrips({game: 'ETS2' as 'ets2'})],
    ['an unknown outcome', () => storage.journalTrips({outcome: 'closed' as 'open'})],
    ['an unknown completeness', () => storage.journalTrips({completeness: 'full' as 'complete'})],
    ['a query that is not an object', () => storage.journalTrips(null as unknown as JournalTripsQuery)],
    ['an event page of 51', () => storage.journalEvents(T.delivered, {limit: 51})],
    ['an event page of 101', () => storage.journalEvents(T.delivered, {limit: 101})],
    ['an event page of 3,600', () => storage.journalEvents(T.delivered, {limit: 3_600})],
    ['an event page without a limit', () => storage.journalEvents(T.delivered, {} as {limit: number})],
    ['an event cursor of 0', () => storage.journalEvents(T.delivered, {limit: 100, cursor: '0'})],
    ['an event cursor above the last eventSeq', () => storage.journalEvents(T.delivered, {limit: 100, cursor: '18446744073709551615'})],
    ['an event page with an unknown key', () => storage.journalEvents(T.delivered, {limit: 100, after: '4'} as {limit: number})],
    ['an interval page of 50', () => storage.journalIntervals(T.gapClosed, {limit: 50})],
    ['an interval page of 300', () => storage.journalIntervals(T.gapClosed, {limit: 300})],
    ['an interval cursor of 0', () => storage.journalIntervals(T.gapClosed, {limit: 100, cursor: '0'})],
    ['an interval page that is not an object', () => storage.journalIntervals(T.gapClosed, 100 as unknown as {limit: number})]
  ])('refuses %s with INVALID_INPUT', (_name, read) => {
    failed(read() as Parameters<typeof failed>[0], 'INVALID_INPUT');
  });
});

describe('journal reads of the version 2 fixture (S-1, J7)', () => {
  it('reads fuel used as a value, zero or unavailable, and the close carriers of an outcome, a gap and a restart', async () => {
    const fixture = await workspace();
    try {
      fixture.copyFixture('schema-v2-representative.sqlite', fixture.database);
      const v2 = await fixture.open();
      const [s1, s2] = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'];
      const trip = (n: number) => `70000000-0000-4000-8000-00000000000${n}`;
      expect(ok(v2.journalTrips()).trips.map(t => [t.tripUuid, t.fuelUsedL])).toEqual([
        [trip(4), {available: false, reason: 'not-supported'}], [trip(3), {available: true, value: 0}], [trip(2), NOT_OBSERVED], [trip(1), {available: true, value: 42.5}]]);
      const read = (n: number) => { const d = ok(v2.journalTrip(trip(n))); return {closedBy: d.trip.closedBy, window: d.window}; };
      expect(read(1)).toEqual({closedBy: {pluginSessionId: s1, eventSeq: '2'}, window: {known: true, pluginSessionId: s1, fromEventSeq: '1', throughEventSeq: '2', end: 'close-event'}});
      // eventSeq 4 has no event row: the gap closed the trip, so the window ends at 3.
      expect(read(2)).toEqual({closedBy: {pluginSessionId: s1, eventSeq: '4'}, window: {known: true, pluginSessionId: s1, fromEventSeq: '3', throughEventSeq: '3', end: 'close-gap'}});
      expect(read(3)).toEqual({closedBy: {pluginSessionId: s2, eventSeq: '1'}, window: {known: true, pluginSessionId: s1, fromEventSeq: '6', throughEventSeq: null, end: 'end-of-session'}});
      expect(read(4)).toEqual({closedBy: null, window: {known: true, pluginSessionId: s2, fromEventSeq: '1', throughEventSeq: null, end: 'open'}});
      expect(ok(v2.journalEvents(trip(3), {limit: 100})).events.map(e => e.eventSeq)).toEqual(['6']);
      expect(ok(v2.journalTrip(trip(4))).intervals.items.map(i => [i.kind, i.cause, i.annotation])).toEqual([['discontinuity', 'restart', false]]);
    } finally { await fixture.dispose(); }
  });
});

describe('a trip opened from a checkpoint (schema version 2, J7; written only from ET-016b PR-7 on)', () => {
  it('reads it with no opening event, its checkpoint job and a window from the checkpoint\'s nextEventSeq', async () => {
    const cp = await workspace();
    try {
      let st = await cp.open();
      await seedJournalAnchors(st);
      st.close();
      // No write command produces such a trip before ET-016b PR-7, so it is inserted directly: a checkpoint job of
      // session B at nextEventSeq 2 with the open anchor's job values, and an open trip opened by that checkpoint.
      const tripUuid = '7c000000-0000-4000-8000-000000000001';
      const db = new Database(cp.database);
      try {
        const columns = (db.prepare('SELECT name FROM pragma_table_info(\'job_configurations\')').pluck().all() as string[])
          .filter(name => !['id', 'source', 'event_ref', 'checkpoint_next_event_seq'].includes(name));
        const job = db.prepare(`INSERT INTO job_configurations (source, event_ref, checkpoint_next_event_seq, ${columns.join(', ')})
          SELECT 'checkpoint', NULL, '00000000000000000002', ${columns.map(name => `j.${name}`).join(', ')} FROM job_configurations j JOIN events e ON e.id = j.event_ref
          JOIN plugin_sessions s ON s.id = e.plugin_session_id WHERE s.plugin_session_uuid = ? AND e.event_seq = '00000000000000000001'`).run(ETS2_B).lastInsertRowid;
        db.prepare(`INSERT INTO trips (trip_uuid, plugin_session_ref, game, game_mode, game_mode_method, game_mode_confidence, job_configuration_ref, opened_event_ref, opened_by,
          outcome, recording_completeness, started_utc_ms, observed_distance_m_state, created_utc_ms, updated_utc_ms)
          SELECT ?, id, 'ets2', 'unknown', 'none', 'none', ?, NULL, 'checkpoint', 'open', 'partial', ?, 'not-observed', ?, ? FROM plugin_sessions WHERE plugin_session_uuid = ?`)
          .run(tripUuid, job, SESSION_B_UTC + 1_500, SESSION_B_UTC + 1_500, SESSION_B_UTC + 1_500, ETS2_B);
        projectEffects(db,[{kind:'trip.update',tripUuid,set:{}}]);
      } finally { db.close(); }
      st = await cp.open();
      const listed = ok(st.journalTrips()).trips[0];
      expect(listed).toMatchObject({tripUuid, outcome: 'open', recordingCompleteness: 'partial', job: {source: 'checkpoint', cargo: text('Synthetic Cargo')}});
      const detail = ok(st.journalTrip(tripUuid));
      // The answer passes the same contract check the storage client applies.
      expect(validateJournalTripDetail(detail)).toBe(detail);
      expect(detail.trip).toMatchObject({openedBy: 'checkpoint', openedEventSeq: null, outcomeEventSeq: null, closedBy: null, pluginSessionId: ETS2_B});
      expect(detail.job).toEqual({source: 'checkpoint', eventSeq: null, checkpointNextEventSeq: '2', values: ANCHOR_JOBS.open});
      expect([detail.truck, detail.trailers, detail.outcomeDetails]).toEqual([null, {items: [], total: 0}, null]);
      const window = {known: true, pluginSessionId: ETS2_B, fromEventSeq: '2', throughEventSeq: null, end: 'open'};
      expect(detail.window).toEqual(window);
      const events = ok(st.journalEvents(tripUuid, {limit: 100}));
      expect(events.window).toEqual(window);
      expect(events.events.map(event => [event.eventSeq, event.attribution])).toEqual([['2', {kind: 'trip', tripUuid: T.open}], ['3', null]]);
      expect(ok(st.journalIntervals(tripUuid, {limit: 100}))).toMatchObject({intervals: [], total: 0, nextCursor: null});
    } finally { await cp.dispose(); }
  });
});

describe('a late-attach trip written by openAttachedTrip (ET-016 PR-7, J7, J9)', () => {
  it('starts its window at the checkpoint\'s nextEventSeq, after the replayed events, and ends it at the delivery that closed it', async () => {
    const la = await workspace();
    try {
      // The late-attach UUID of session A and nextEventSeq 3 (J9), which openAttachedTrip requires since review round 1.
      const h = createHash('sha256').update(`ets2telemetry-trip-attach-v1:${ETS2_A}:3`, 'utf8').digest('hex');
      const st = await la.open(), s = new Script(ETS2_A), trip = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
      const mode = {mode: 'single-player', method: 'module-scan', confidence: 'weak'} as const;
      ok(st.upsertSession({message: s.welcome()}));
      // eventSeq 1 and 2 happened before the checkpoint (replayed); the checkpoint's nextEventSeq is 3.
      ok(st.commitEvent({message: s.event(r.paused(), {simulation: 'paused'})}));
      ok(st.commitEvent({message: s.event(r.fined()), effects: [{kind: 'event.attribute', tripUuid: null, attribution: 'free-driving'}]}));
      expect(ok(st.openAttachedTrip({pluginSessionId: ETS2_A, nextEventSeq: '3', job: job(), effects: [
        {kind: 'trip.open', tripUuid: trip, game: 'ets2', gameMode: mode, jobConfiguration: 'this-event', recordingCompleteness: 'partial', startedUtcMs: BASE_UTC + 2_500},
        {kind: 'completeness.add', interval: {tripUuid: trip, kind: 'not-connected', detail: {cause: 'late-attach', source: 'checkpoint', nextEventSeq: '3'}}}]}))).toEqual({status: 'committed'});
      ok(st.commitEvent({message: s.event(r.started())}));
      ok(st.commitEvent({message: s.event(r.fined()), effects: [{kind: 'event.attribute', tripUuid: trip, attribution: 'trip'}]}));
      ok(st.commitEvent({message: s.event(r.delivered(), {simulation: 'paused'}), effects: [{kind: 'event.attribute', tripUuid: trip, attribution: 'trip'},
        {kind: 'trip.close', tripUuid: trip, outcome: 'delivered', closeReason: 'outcome', outcomeEvent: 'this-event', recordingCompleteness: 'partial', endedUtcMs: BASE_UTC + 5_000}]}));
      const detail = ok(st.journalTrip(trip));
      expect(validateJournalTripDetail(detail)).toBe(detail);
      expect(detail.trip).toMatchObject({openedBy: 'checkpoint', openedEventSeq: null, outcome: 'delivered', outcomeEventSeq: '5', closedBy: {pluginSessionId: ETS2_A, eventSeq: '5'}});
      expect(detail.job).toEqual({source: 'checkpoint', eventSeq: null, checkpointNextEventSeq: '3', values: job()});
      const window = {known: true, pluginSessionId: ETS2_A, fromEventSeq: '3', throughEventSeq: '5', end: 'close-event'};
      expect(detail.window).toEqual(window);
      const events = ok(st.journalEvents(trip, {limit: 100}));
      expect(events.window).toEqual(window);
      // The replayed fine (2) is before the window; the trip's own events are 3 to 5.
      expect(events.events.map(event => [event.eventSeq, event.attribution])).toEqual([['3', null], ['4', {kind: 'trip', tripUuid: trip}], ['5', {kind: 'trip', tripUuid: trip}]]);
      expect(ok(st.journalIntervals(trip, {limit: 100})).intervals.map(i => [i.kind, i.cause])).toEqual([['not-connected', 'late-attach']]);
      // The storage read API reports the same origin (TripRecord).
      expect(ok(st.getTrip(trip))).toMatchObject({jobSource: 'checkpoint', jobConfigurationEventSeq: null, checkpointJob: {nextEventSeq: '3', values: job()}, openedBy: 'checkpoint', openedEventSeq: null});
      st.close();
    } finally { await la.dispose(); }
  });
});

describe('the latest trailer configurations of a trip across plugin sessions (review pass 2)', () => {
  it('keeps the latest ten in commit order, so a later session\'s trailer at eventSeq 1 is among them', async () => {
    const tw = await workspace();
    try {
      const st = await tw.open(), a = new Script(ETS2_A), b = new Script(ETS2_B, 'ets2', {utcMs: SESSION_B_UTC}), trip = '7d000000-0000-4000-8000-000000000001';
      const addTrailer: TripEffect = {kind: 'trip.update', tripUuid: trip, set: {trailerConfigurations: ['this-event']}};
      ok(st.upsertSession({message: a.welcome()}));
      ok(st.commitEvent({message: a.event(r.jobConfigured()), effects: [{kind: 'trip.open', tripUuid: trip, game: 'ets2', gameMode: {mode: 'unknown', method: 'none', confidence: 'none'},
        jobConfiguration: 'this-event', recordingCompleteness: 'unknown', startedUtcMs: BASE_UTC}]}));
      // Session A gives the open trip eleven trailer configurations (eventSeqs 2 to 12).
      for (let i = 0; i < 11; i++) ok(st.commitEvent({message: a.event(r.trailerConfigured()), effects: [addTrailer]}));
      // A later plugin session of the same game gives it one more, at its own eventSeq 1.
      ok(st.upsertSession({message: b.welcome()}));
      ok(st.commitEvent({message: b.event(r.trailerConfigured()), effects: [addTrailer]}));
      const detail = ok(st.journalTrip(trip));
      expect(detail.trailers.total).toBe(12);
      expect(detail.trailers.items.map(trailer => trailer.eventSeq)).toEqual(['4', '5', '6', '7', '8', '9', '10', '11', '12', '1']);
    } finally { await tw.dispose(); }
  });
});

/**
 * The 5,000-amount trip is seeded (ET-019t): 121 fines are committed through the core, eventSeqs 2 to 122, and the fine
 * at eventSeq 122 is copied to eventSeqs 123 to 5,001, so the trip has exactly JOURNAL_MONEY_AMOUNTS fines.
 */
const SEEDED_FINE = {coreFines: 121, template: 122, lastEventSeq: 5_001} as const;
const seqKey = (eventSeq: number) => String(eventSeq).padStart(20, '0');
/**
 * Copies the template fine's event, money and attribution rows to every later eventSeq up to SEEDED_FINE.lastEventSeq and
 * advances the session's committed coverage, in one transaction on the closed database file with foreign keys enforced.
 * Each copy is the row the core wrote for the template with only its eventSeq changed. The file must then pass
 * integrity_check and foreign_key_check before the core opens it again.
 */
function seedFineCopies(file: string): void {
  const db = new Database(file, {fileMustExist: true});
  try {
    db.pragma('foreign_keys = ON');
    const columns = (table: string, key: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as {name: string}[]).map(c => c.name).filter(c => c !== key);
    db.transaction(() => {
      const template = db.prepare("SELECT id, plugin_session_id AS session, type FROM events WHERE event_seq = ?").get(seqKey(SEEDED_FINE.template)) as {id: number; session: number; type: string};
      expect(template.type).toBe('player.fined');
      const events = columns('events', 'id');
      const copied = db.prepare(`WITH RECURSIVE seq(n) AS (SELECT ? UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
        INSERT INTO events (${events.join(', ')}) SELECT ${events.map(c => c === 'event_seq' ? "printf('%020d', seq.n)" : `t.${c}`).join(', ')} FROM seq, events t WHERE t.id = ?`)
        .run(SEEDED_FINE.template + 1, SEEDED_FINE.lastEventSeq, template.id);
      expect(copied.changes).toBe(SEEDED_FINE.lastEventSeq - SEEDED_FINE.template);
      for (const table of ['event_amounts', 'event_attributions']) {
        const rest = columns(table, 'event_ref');
        const rows = db.prepare(`INSERT INTO ${table} (event_ref, ${rest.join(', ')}) SELECT e.id, ${rest.map(c => `t.${c}`).join(', ')}
          FROM events e, ${table} t WHERE t.event_ref = ? AND e.plugin_session_id = ? AND e.event_seq > ?`).run(template.id, template.session, seqKey(SEEDED_FINE.template));
        expect(rows.changes).toBe(copied.changes);
      }
      db.prepare('UPDATE plugin_sessions SET committed_through_event_seq = ? WHERE id = ?').run(seqKey(SEEDED_FINE.lastEventSeq), template.session);
    })();
    expect(db.pragma('integrity_check', {simple: true})).toBe('ok');
    expect(db.pragma('foreign_key_check')).toEqual([]);
  } finally { db.close(); }
}

describe('a trip with more than 5,000 money amounts and more than 100 intervals (J5; REG-014)', () => {
  it('pages its events and intervals with cursors and marks its money totals incomplete beyond 5,000 amounts', async () => {
    const big = await workspace();
    try {
      let st = await big.open();
      const s = new Script(ETS2_A), trip = '7b000000-0000-4000-8000-000000000001';
      ok(st.upsertSession({message: s.welcome()}));
      const commit = (record: Parameters<Script['event']>[0], effects: TripEffect[]) => expect(ok(st.commitEvent({message: s.event(record), effects})).status).toBe('committed');
      commit(r.jobConfigured(), [{kind: 'trip.open', tripUuid: trip, game: 'ets2', gameMode: {mode: 'unknown', method: 'none', confidence: 'none'}, jobConfiguration: 'this-event',
        recordingCompleteness: 'unknown', startedUtcMs: BASE_UTC}]);
      // Through the real core: the first 121 fines (eventSeqs 2 to 122), the first 120 with an interval each.
      for (let i = 1; i <= SEEDED_FINE.coreFines; i++) {
        commit(r.fined('2'), [{kind: 'event.attribute', tripUuid: trip, attribution: 'trip'},
          ...(i <= 120 ? [{kind: 'completeness.add', interval: {tripUuid: trip, kind: 'sample-loss', detail: {cause: 'reading-hole', holes: i}}} as TripEffect] : [])]);
      }
      // The other 4,879 fines are copies of the core-written fine at eventSeq 122 (seedFineCopies), so the case does not
      // pay 5,000 synchronous commits; the core then commits the next item at eventSeq 5,002 as usual.
      ok(st.close());
      seedFineCopies(big.database);
      {const db=new Database(big.database);try {projectEffects(db,[{kind:'trip.update',tripUuid:trip,set:{}}]);}finally{db.close();}}
      st = await big.open(); s.next = BigInt(SEEDED_FINE.lastEventSeq) + 1n;
      expect(ok(st.journalTrip(trip)).money).toEqual({incomplete: false, unavailable: [], totals: [{category: 'fine', sdkType: 's64', currency: EUR, raw: '10000', count: 5_000}]});
      // All 5,000 fines occur after a small recorded drive and its rollback, before the first fine at 1001.999 s.
      const shared = {recording: {job: job(), truck: 'recorded-truck', processInstanceId: s.welcome().source.processInstanceId},
        fuel: {available: true as const, value: 50}, speed: {available: true as const, value: 5}};
      const point = (offsetMs: number, odo: number, x: number, clockId: string) => ({...seedSample(s, trip, 0, BASE_UTC + 1000 + offsetMs,
        {...shared, odometer: {available: true, value: odo}, position: {available: true, value: {x, y: 0, z: 0}},
          gameTime: {minutes: {available: true, value: 600}, clockId}}),
      monotonicNs: (1_001_000_000_000n + BigInt(offsetMs) * 1_000_000n).toString()});
      ok(st.appendSamples(s.session, [point(100, 1000, 0, GAME_CLOCK_1), point(300, 1020, 1, GAME_CLOCK_1), point(500, 1000, 0, GAME_CLOCK_2)]));
      expect(ok(st.journalTrip(trip)).money).toEqual({incomplete: true, totals: [], unavailable: [], retainedSubtotal: {
        totals: [{category: 'fine', sdkType: 's64', currency: EUR, raw: '10000', count: 5_000}], unavailable: []
      }});
      commit(r.fined('3'), [{kind: 'event.attribute', tripUuid: trip, attribution: 'trip'}]);
      const detail = ok(st.journalTrip(trip));
      expect(detail.money).toEqual({incomplete: true, totals: [], unavailable: []});
      // The first 50 intervals, the total and the cursor of the next page.
      expect(detail.intervals.items.map(i => i.id)).toEqual(Array.from({length: JOURNAL_DETAIL_INTERVALS}, (_, i) => String(i + 1)));
      expect(detail.intervals).toMatchObject({total: 120, nextCursor: expect.stringMatching(/:i:50$/)});
      expect(ok(st.journalIntervals(trip, {limit: 100, cursor: '50'}))).toMatchObject({total: 120, nextCursor: null});
      expect(ok(st.journalIntervals(trip, {limit: 100, cursor: '50'})).intervals.map(i => i.id)).toEqual(Array.from({length: 70}, (_, i) => String(i + 51)));
      const first = ok(st.journalIntervals(trip, {limit: 100}));
      expect([first.intervals.length, first.nextCursor]).toEqual([100, expect.stringMatching(/:i:100$/)]);
      expect(ok(st.journalIntervals(trip, {limit: 100, cursor: first.nextCursor!})).intervals).toHaveLength(20);
      // 5,002 events in the open window: ten full export pages with cursors, then two events and no cursor.
      const seen: string[] = [], sizes: number[] = [];
      let cursor: string | undefined;
      for (let round = 0; round < 100; round++) {
        const page = ok(st.journalEvents(trip, {limit: 500, cursor}));
        sizes.push(page.events.length); seen.push(...page.events.map(e => e.eventSeq));
        if (page.events.length === 500) expect(page.nextCursor).toMatch(new RegExp(':e:'+page.events.at(-1)!.id+'$')); else expect(page.nextCursor).toBeNull();
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      expect(sizes).toEqual([...Array(10).fill(500), 2]);
      expect(seen).toEqual(Array.from({length: 5_002}, (_, i) => String(i + 1)));
      const ui = ok(st.journalEvents(trip, {limit: 100}));
      expect([ui.events.length, ui.nextCursor, ui.events[0].eventSeq]).toEqual([100, expect.stringMatching(/:e:100$/), '1']);
    } finally { await big.dispose(); }
  }, 240_000);
});

it('REG-014 omits upload facts from synthetic-purpose Journal pages', async () => {
  const isolated = await workspace();
  try {const storage = await isolated.open(); expect(ok(storage.journalTrips()).sync).toBeUndefined(); storage.close();} finally {await isolated.dispose();}
});
