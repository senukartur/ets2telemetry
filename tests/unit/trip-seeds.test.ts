// ET-015a cold-start seeds (R4): seedFromStored() derives a TripSeed from stored rows by fixed rules, and readTripSeeds()
// reads them page by page through the storage client. Expected seeds are written by hand from the R4 rules in
// docs/trips.md and the TripSeed contract; job keys come from jobKey() (T6), never from the code under test.
import {describe, expect, it} from 'vitest';
import type {JobConfiguration} from '../../packages/contracts/src/protocol-v1';
import {storageError} from '../../packages/storage/src/errors';
import type {EventRow, Result, ResumePoint, TripList, TripPage, TripRecord} from '../../packages/storage/src/api';
import {jobKey} from '../../packages/telemetry-core/src/index';
import {readTripSeeds, seedFromStored, type TripSeedReader} from '../../apps/desktop/src/trip-seeds';
import {job, otherJob} from '../shared/trip-messages';

const S1 = '10000000-0000-4000-8000-0000000000a1', S2 = '10000000-0000-4000-8000-0000000000b2';
const T1 = '70000000-0000-4000-8000-000000000001', T2 = '70000000-0000-4000-8000-000000000002', T3 = '70000000-0000-4000-8000-000000000003';
const UTC = 1_791_676_800_000;
const NOT_OBSERVED = {available: false as const, reason: 'not-observed' as const};

/** A stored open trip opened by its job configuration event `opened`. */
function trip(overrides: Partial<TripRecord> = {}): TripRecord {
  return {isHardMode: false, hardModeDetails: null,
    tripUuid: T1, pluginSessionId: S1, game: 'ets2', gameMode: {mode: 'unknown', method: 'none', confidence: 'none'}, gameModeAmbiguous: false,
    jobSource: 'event', jobConfigurationEventSeq: '2', checkpointJob: null, truckConfigurationEventSeq: null, trailerConfigurationEventSeqs: [], openedBy: 'event', openedEventSeq: '2',
    outcome: 'open', outcomeEventSeq: null,
    closeReason: null, recordingCompleteness: 'complete', startedUtcMs: UTC, endedUtcMs: null, observedDistanceM: NOT_OBSERVED, fuelUsedL: NOT_OBSERVED, createdUtcMs: UTC,
    updatedUtcMs: UTC, ...overrides
  };
}
/** A stored event row; `utc` is its `occurred.utcUnixMs` label (a decimal string) or null for an unavailable label. */
function event(eventSeq: string, type: string, utc: string | null, record: Record<string, unknown> = {}): EventRow {
  return {
    eventSeq, type, record: {type, ...record}, firstRedelivered: false, protocolMinor: 0, committedUtcMs: UTC,
    occurred: {utcUnixMs: utc === null ? NOT_OBSERVED : {available: true, value: utc}}
  };
}
const configured = (eventSeq: string, utc: string | null, configuration: JobConfiguration = job()) => event(eventSeq, 'job.configured', utc, {...configuration});

describe('seedFromStored (R4)', () => {
  it('restores a configuration revision only from events at or after the trip opened', () => {
    const opening = {...configured('2', null), occurred: {configurationRevision: '7'}};
    const later = {...event('4', 'truck.configured', null), occurred: {configurationRevision: '8'}};
    expect(seedFromStored(trip(), opening, [later, opening]).configurationRevision).toBe('8');
    const checkpoint = trip({openedBy: 'checkpoint', openedEventSeq: null, jobSource: 'checkpoint',
      checkpointJob: {nextEventSeq: '4', values: job()}});
    expect(seedFromStored(checkpoint, undefined, [opening]).configurationRevision).toBeUndefined();
    expect(seedFromStored(checkpoint, undefined, [later, opening]).configurationRevision).toBe('8');
  });

  it('builds the seed of a stored open trip from its job row, the session labels and its stored distance', () => {
    const rows = [event('1', 'simulation.started', '1791676801000'), configured('2', '1791676802000'), event('3', 'player.fined', '1791676803000')];
    expect(seedFromStored(trip({observedDistanceM: {available: true, value: 1234.5}, recordingCompleteness: 'partial'}), rows[1], rows)).toEqual({
      tripUuid: T1, pluginSessionId: S1, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: UTC, recordingCompleteness: 'partial',
      lastObservedUtcMs: 1_791_676_803_000, observedDistanceM: 1234.5
    });
  });

  it('derives jobKey only from a job.configured row at the trip job eventSeq; otherwise it is null', () => {
    const rows = [configured('2', null)];
    // The key ignores cargoLoaded (T6), so a pickup re-send of the same job has the same key.
    expect(seedFromStored(trip(), configured('2', null, job({cargoLoaded: {available: true, value: false}})), rows).jobKey).toBe(jobKey(job()));
    expect(seedFromStored(trip(), configured('2', null, otherJob()), rows).jobKey).toBe(jobKey(otherJob()));
    expect(seedFromStored(trip(), configured('2', null, otherJob()), rows).jobKey).not.toBe(jobKey(job()));
    expect(seedFromStored(trip(), undefined, rows).jobKey).toBeNull();
    expect(seedFromStored(trip(), event('2', 'job.cleared', null), rows).jobKey).toBeNull();
    expect(seedFromStored(trip(), configured('3', null), rows).jobKey).toBeNull();
  });

  it('takes the label of the highest stored eventSeq with a usable label, in any row order', () => {
    const rows = [configured('2', '1791676802000'), event('5', 'player.fined', '1791676805000'), event('6', 'player.fined', null),
      // A label beyond the safe integer range is not a usable label (T15), so it is skipped like an unavailable one.
      event('7', 'player.fined', '18446744073709551615'), event('4', 'player.fined', '1791676809000')];
    expect(seedFromStored(trip(), rows[0], rows).lastObservedUtcMs).toBe(1_791_676_805_000);
    expect(seedFromStored(trip(), rows[0], [...rows].reverse()).lastObservedUtcMs).toBe(1_791_676_805_000);
    const unlabelled = [configured('2', null), event('3', 'player.fined', null)];
    expect(seedFromStored(trip(), unlabelled[0], unlabelled)).not.toHaveProperty('lastObservedUtcMs');
  });

  it('passes the resume point and adds the checks that only the stopped service held (REG-012)', () => {
    const C1 = '30000000-0000-4000-8000-0000000000a1', clock = {clockId: C1, running: true, markNs: '1000', runningNs: '0'};
    const point: ResumePoint = {utcMs: UTC, sourceClockId: C1, monotonicNs: '1000', runClock: clock, loadCheck: false, pendingLoss: false};
    const as = (simulation: string, row: EventRow): EventRow => ({...row, occurred: {...row.occurred as object, simulation}});
    const resume = (rows: EventRow[], stored: ResumePoint = point) => seedFromStored(trip(), rows[0], rows, stored).resume;
    expect(seedFromStored(trip(), configured('2', null), [configured('2', null)])).not.toHaveProperty('resume');
    expect(resume([as('running', configured('2', null))])).toEqual({utcMs: UTC, monotonicNs: '1000', clockId: C1, runClock: clock, loadCheck: false, pendingLoss: false});
    expect(resume([as('running', configured('2', null))], {...point, loadCheck: true, pendingLoss: true})).toMatchObject({loadCheck: true, pendingLoss: true});
    // Opened while paused, an outcome before the first start is ambiguous (T14); the first start ends that.
    expect(resume([as('paused', configured('2', null))])?.loadCheck).toBe(true);
    expect(resume([as('paused', configured('2', null)), as('running', event('3', 'simulation.started', null))])?.loadCheck).toBe(false);
    // A clear and an identical re-send start a reload check (T8).
    expect(resume([as('running', configured('2', null)), as('running', event('3', 'job.cleared', null)), as('running', configured('4', null))])?.loadCheck).toBe(true);
  });
  it('marks a trip awaiting its outcome when the last job event after its opening is a clear', () => {
    const cleared = [configured('2', null), event('3', 'job.cleared', null), event('4', 'player.fined', null)];
    expect(seedFromStored(trip(), cleared[0], cleared).awaitingOutcome).toBe(true);
    // A later configuration (the re-send after a save load) cancels it.
    const resent = [...cleared, configured('5', null)];
    expect(seedFromStored(trip(), resent[0], resent)).not.toHaveProperty('awaitingOutcome');
    // A clear at or before the trip's opening event is not the trip's clear.
    const earlier = [event('1', 'job.cleared', null), configured('2', null)];
    expect(seedFromStored(trip(), earlier[1], earlier)).not.toHaveProperty('awaitingOutcome');
    // The rule counts from the opening event, not the job event: a trip opened at 4 for the job configured at 2 is not
    // awaiting its outcome because of the clear at 3.
    const openedLater = [configured('2', null), event('3', 'job.cleared', null), event('4', 'simulation.started', null)];
    expect(seedFromStored(trip({openedEventSeq: '4'}), openedLater[0], openedLater)).not.toHaveProperty('awaitingOutcome');
    expect(seedFromStored(trip({openedEventSeq: '2'}), openedLater[0], openedLater).awaitingOutcome).toBe(true);
    // Rows in another order give the same answer.
    expect(seedFromStored(trip(), cleared[0], [...cleared].reverse()).awaitingOutcome).toBe(true);
    expect(seedFromStored(trip(), resent[0], [...resent].reverse())).not.toHaveProperty('awaitingOutcome');
  });

  it('seeds a late-attach trip from its stored checkpoint job, with its opening at the checkpoint\'s nextEventSeq − 1 (ET-016 PR-7, J9)', () => {
    const attached = trip({jobSource: 'checkpoint', jobConfigurationEventSeq: null, checkpointJob: {nextEventSeq: '4', values: job()}, openedBy: 'checkpoint', openedEventSeq: null,
      recordingCompleteness: 'partial'});
    // No job event exists: the key comes from the checkpoint job, whatever row is passed. With no stored event at or after
    // the checkpoint, the last observed label is the trip's start label, the label the attach gave the session (review round 1).
    expect(seedFromStored(attached, undefined, [])).toEqual({tripUuid: T1, pluginSessionId: S1, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: UTC, recordingCompleteness: 'partial',
      lastObservedUtcMs: UTC});
    expect(seedFromStored(attached, configured('3', null, otherJob()), []).jobKey).toBe(jobKey(job()));
    // A clear replayed before the checkpoint (3) is not the trip's; a live clear at 4 or later is.
    expect(seedFromStored(attached, undefined, [event('3', 'job.cleared', null)])).not.toHaveProperty('awaitingOutcome');
    expect(seedFromStored(attached, undefined, [event('4', 'job.cleared', '1791676804000')])).toMatchObject({awaitingOutcome: true, lastObservedUtcMs: 1_791_676_804_000});
  });

  it('never takes a label from before the checkpoint for a late-attach trip: its start label is the later point (PR-7 review round 1)', () => {
    const attached = trip({jobSource: 'checkpoint', jobConfigurationEventSeq: null, checkpointJob: {nextEventSeq: '3', values: job()}, openedBy: 'checkpoint', openedEventSeq: null,
      startedUtcMs: UTC + 10_000});
    // Events 1 and 2 (labels UTC + 1 s and UTC + 2 s) happened before the checkpoint, which opened the trip at UTC + 10 s.
    const before = [event('1', 'player.fined', String(UTC + 1_000)), event('2', 'simulation.paused', String(UTC + 2_000))];
    expect(seedFromStored(attached, undefined, before).lastObservedUtcMs).toBe(UTC + 10_000);
    // An unlabelled live event keeps the start label; a labelled one replaces it, also when the clock was set back.
    expect(seedFromStored(attached, undefined, [...before, event('3', 'player.fined', null)]).lastObservedUtcMs).toBe(UTC + 10_000);
    expect(seedFromStored(attached, undefined, [...before, event('3', 'player.fined', String(UTC + 12_000))]).lastObservedUtcMs).toBe(UTC + 12_000);
    expect(seedFromStored(attached, undefined, [...before, event('3', 'player.fined', String(UTC + 9_000))]).lastObservedUtcMs).toBe(UTC + 9_000);
    // An event-opened trip keeps the session-wide rule.
    expect(seedFromStored(trip({openedEventSeq: '1', jobConfigurationEventSeq: '1'}), undefined, before).lastObservedUtcMs).toBe(UTC + 2_000);
  });

  it('passes an available stored distance through and leaves a not-observed one out', () => {
    expect(seedFromStored(trip({observedDistanceM: {available: true, value: 0}}), undefined, []).observedDistanceM).toBe(0);
    expect(seedFromStored(trip(), undefined, [])).toEqual({tripUuid: T1, pluginSessionId: S1, game: 'ets2', jobKey: null, startedUtcMs: UTC, recordingCompleteness: 'complete'});
  });

  it('passes an available stored fuel used through, zero as a value, and leaves an unavailable one out (S-1, J8)', () => {
    expect(seedFromStored(trip({fuelUsedL: {available: true, value: 37.25}}), undefined, []).fuelUsedL).toBe(37.25);
    expect(seedFromStored(trip({fuelUsedL: {available: true, value: 0}}), undefined, []).fuelUsedL).toBe(0);
    // A negative total is stored as invalid; like any unavailable value it is not resumed.
    expect(seedFromStored(trip({fuelUsedL: {available: false, reason: 'invalid'}}), undefined, [])).not.toHaveProperty('fuelUsedL');
    expect(seedFromStored(trip(), undefined, [])).not.toHaveProperty('fuelUsedL');
  });
});

/**
 * A scripted reader: trips are served from `pages`, events of each session in pages of at most `limit`. `served`
 * records the eventSeq of every event row a listEvents page returned.
 */
function reader(pages: TripRecord[][], events: Record<string, EventRow[]>) {
  const calls: unknown[][] = [], served: bigint[] = [];
  const failures: Partial<Record<'listTrips' | 'listEvents' | 'getEvent', Result<never>>> = {};
  const fake: TripSeedReader = {
    listTrips(page?: TripPage): Promise<Result<TripList>> {
      calls.push(['listTrips', page]);
      if (failures.listTrips) return Promise.resolve(failures.listTrips);
      const index = page?.cursor === undefined ? 0 : Number(page.cursor);
      return Promise.resolve({ok: true, value: {trips: pages[index], nextCursor: index + 1 < pages.length ? String(index + 1) : null}});
    },
    listEvents(pluginSessionId: string, page?: {afterEventSeq?: string; limit?: number}): Promise<Result<EventRow[]>> {
      calls.push(['listEvents', pluginSessionId, page]);
      if (failures.listEvents) return Promise.resolve(failures.listEvents);
      const after = BigInt(page?.afterEventSeq ?? '0');
      const rows = (events[pluginSessionId] ?? []).filter(row => BigInt(row.eventSeq) > after).slice(0, page?.limit ?? 500);
      served.push(...rows.map(row => BigInt(row.eventSeq)));
      return Promise.resolve({ok: true, value: rows});
    },
    getEvent(pluginSessionId: string, eventSeq: string): Promise<Result<EventRow | undefined>> {
      calls.push(['getEvent', pluginSessionId, eventSeq]);
      if (failures.getEvent) return Promise.resolve(failures.getEvent);
      return Promise.resolve({ok: true, value: (events[pluginSessionId] ?? []).find(row => row.eventSeq === eventSeq)});
    }
  };
  return {isHardMode: false, hardModeDetails: null,reader: fake, calls, failures, served};
}
/** The seeds the pure rule gives with every stored event of each trip's session: what readTripSeeds must return. */
const pureSeeds = (trips: TripRecord[], events: Record<string, EventRow[]>) => trips.map(t =>
  seedFromStored(t, events[t.pluginSessionId].find(row => row.eventSeq === t.jobConfigurationEventSeq), events[t.pluginSessionId]));
/** `count` events from `first`; `labelled` decides which carry the label UTC + eventSeq seconds. */
const run = (first: number, count: number, labelled: (eventSeq: number) => boolean = () => false) => Array.from({length: count}, (_, i) =>
  event(String(first + i), 'player.fined', labelled(first + i) ? String(UTC + (first + i) * 1_000) : null));

describe('readTripSeeds', () => {
  it('lists the open trips of the game with the storage filter, page by page, and reads each session once', async () => {
    // Session S1 has 503 events: a full page of eventSeq 1-500, then 501-503. Trips T1 and T2 belong to it, T3 to S2.
    const s1 = [configured('1', '1791676801000'), ...Array.from({length: 500}, (_, i) => event(String(i + 2), 'player.fined', null)),
      event('502', 'job.cleared', '1791676900000'), configured('503', null, otherJob())];
    const s2 = [configured('7', null)];
    const f = reader([[trip({jobConfigurationEventSeq: '1', openedEventSeq: '1'}), trip({tripUuid: T2, jobConfigurationEventSeq: '503', openedEventSeq: '503'})],
      [trip({tripUuid: T3, pluginSessionId: S2, jobConfigurationEventSeq: '7', openedEventSeq: '7'})]], {[S1]: s1, [S2]: s2});
    const result = await readTripSeeds(f.reader, 'ets2');
    expect(result).toEqual({ok: true, value: [
      // T1: its job was configured again at 503 after the clear at 502, so it is not awaiting its outcome.
      {tripUuid: T1, pluginSessionId: S1, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: UTC, recordingCompleteness: 'complete', lastObservedUtcMs: 1_791_676_900_000},
      {tripUuid: T2, pluginSessionId: S1, game: 'ets2', jobKey: jobKey(otherJob()), startedUtcMs: UTC, recordingCompleteness: 'complete', lastObservedUtcMs: 1_791_676_900_000},
      {tripUuid: T3, pluginSessionId: S2, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: UTC, recordingCompleteness: 'complete'}
    ]});
    expect(f.calls).toEqual([
      ['listTrips', {game: 'ets2', outcome: 'open', limit: 100}],
      ['listTrips', {game: 'ets2', outcome: 'open', limit: 100, cursor: '1'}],
      // Advisory review: each session is read from its earliest open trip's opening event (eventSeq 1 for S1, 7 for S2).
      ['listEvents', S1, {limit: 500, afterEventSeq: '0'}],
      ['listEvents', S1, {limit: 500, afterEventSeq: '500'}],
      ['getEvent', S1, '1'],
      ['getEvent', S1, '503'],
      ['listEvents', S2, {limit: 500, afterEventSeq: '6'}],
      // S2 has no usable label at or after eventSeq 7, so the earlier range is read for the label only.
      ['listEvents', S2, {limit: 500, afterEventSeq: '0'}],
      ['getEvent', S2, '7']
    ]);
    expect(result).toEqual({ok: true, value: pureSeeds([trip({jobConfigurationEventSeq: '1', openedEventSeq: '1'}),
      trip({tripUuid: T2, jobConfigurationEventSeq: '503', openedEventSeq: '503'}), trip({tripUuid: T3, pluginSessionId: S2, jobConfigurationEventSeq: '7', openedEventSeq: '7'})],
    {[S1]: s1, [S2]: s2})});
  });

  it('reads a session from its earliest opening event and never reads the 699 events before it when a label follows', async () => {
    // T1 opens at 900 and T2 at 700 (listed in that order); 1-699 are labelled fines, a clear at 950 is the last label.
    const s1 = [...run(1, 699, () => true), configured('700', String(UTC + 700_000)), ...run(701, 199), configured('900', String(UTC + 900_000), otherJob()),
      ...run(901, 49), event('950', 'job.cleared', String(UTC + 950_000)), ...run(951, 250)];
    const trips = [trip({jobConfigurationEventSeq: '900', openedEventSeq: '900'}), trip({tripUuid: T2, jobConfigurationEventSeq: '700', openedEventSeq: '700'})];
    const f = reader([trips], {[S1]: s1});
    const result = await readTripSeeds(f.reader, 'ets2');
    expect(result).toEqual({ok: true, value: [
      {tripUuid: T1, pluginSessionId: S1, game: 'ets2', jobKey: jobKey(otherJob()), startedUtcMs: UTC, recordingCompleteness: 'complete', lastObservedUtcMs: UTC + 950_000, awaitingOutcome: true},
      {tripUuid: T2, pluginSessionId: S1, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: UTC, recordingCompleteness: 'complete', lastObservedUtcMs: UTC + 950_000, awaitingOutcome: true}
    ]});
    expect(result).toEqual({ok: true, value: pureSeeds(trips, {[S1]: s1})});
    expect(f.calls.filter(call => call[0] === 'listEvents')).toEqual([['listEvents', S1, {limit: 500, afterEventSeq: '699'}], ['listEvents', S1, {limit: 500, afterEventSeq: '1199'}]]);
    expect(f.served.every(eventSeq => eventSeq >= 700n)).toBe(true);
    expect(f.served).toHaveLength(501);
  });

  it('falls back to the events before the opening for the label only when none at or after it is usable', async () => {
    // The trip opens at 600; the last usable label is at 550, before it. 10 has an older label; nothing after 550 is labelled.
    const s1 = [...run(1, 599, eventSeq => eventSeq === 10 || eventSeq === 550), configured('600', null), ...run(601, 500)];
    const trips = [trip({jobConfigurationEventSeq: '600', openedEventSeq: '600'})];
    const f = reader([trips], {[S1]: s1});
    const result = await readTripSeeds(f.reader, 'ets2');
    expect(result).toEqual({ok: true, value: [
      {tripUuid: T1, pluginSessionId: S1, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: UTC, recordingCompleteness: 'complete', lastObservedUtcMs: UTC + 550_000}
    ]});
    expect(result).toEqual({ok: true, value: pureSeeds(trips, {[S1]: s1})});
    // The forward read from 599, then the earlier range from the start until a page reaches the opening event.
    expect(f.calls.filter(call => call[0] === 'listEvents')).toEqual([['listEvents', S1, {limit: 500, afterEventSeq: '599'}], ['listEvents', S1, {limit: 500, afterEventSeq: '1099'}],
      ['listEvents', S1, {limit: 500, afterEventSeq: '0'}], ['listEvents', S1, {limit: 500, afterEventSeq: '500'}]]);
  });

  it('reads a late-attach trip\'s session from the checkpoint\'s nextEventSeq − 1 and its job from the trip record, never as an event (ET-016 PR-7)', async () => {
    const attached = trip({jobSource: 'checkpoint', jobConfigurationEventSeq: null, checkpointJob: {nextEventSeq: '701', values: job()}, openedBy: 'checkpoint', openedEventSeq: null});
    const s1 = [...run(1, 699), event('700', 'job.cleared', null), event('701', 'player.fined', '1791677501000')];
    const f = reader([[attached]], {[S1]: s1});
    expect(await readTripSeeds(f.reader, 'ets2')).toEqual({ok: true, value: [{tripUuid: T1, pluginSessionId: S1, game: 'ets2', jobKey: jobKey(job()), startedUtcMs: UTC,
      recordingCompleteness: 'complete', lastObservedUtcMs: 1_791_677_501_000}]});
    // The scan starts after 699 (the opening point 700, less one), and no getEvent is made for the checkpoint job.
    expect(f.calls.filter(call => call[0] !== 'listTrips')).toEqual([['listEvents', S1, {limit: 500, afterEventSeq: '699'}]]);
  });

  it('asks for the requested game and returns no seeds when it has no open trip', async () => {
    const f = reader([[]], {});
    expect(await readTripSeeds(f.reader, 'ats')).toEqual({ok: true, value: []});
    expect(f.calls).toEqual([['listTrips', {game: 'ats', outcome: 'open', limit: 100}]]);
  });

  it.each(['listTrips', 'listEvents', 'getEvent'] as const)('returns the first failed %s read as the result', async name => {
    const f = reader([[trip()]], {[S1]: [configured('2', null)]});
    const failure = {ok: false as const, error: storageError('WORKER_FAILED')};
    f.failures[name] = failure;
    expect(await readTripSeeds(f.reader, 'ets2')).toEqual(failure);
    expect(f.calls.at(-1)?.[0]).toBe(name);
  });
});
