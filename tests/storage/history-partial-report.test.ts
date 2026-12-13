// Synthetic protocol messages only. The history purpose admits game-shaped sessions in this disposable workspace.
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {afterEach, beforeEach, expect, it} from 'vitest';
import type {Storage} from '../../packages/storage/src';
import type {RecordingCompleteness} from '../../packages/storage/src/api';
import {MIGRATIONS, supportedVersion} from '../../packages/storage/src/sqlite/migrations';
import {tripUuidFor} from '../../packages/telemetry-core/src';
import {QUANTITY_FLAGS as F} from '../../packages/telemetry-core/src/trips/quantities';
import {parseArgs, readReport, render} from '../../scripts/history-partial-report.js';
import {deliveredSamples} from '../shared/journal-seed';
import {ATS_A, ETS2_A, ETS2_B, job, r, Script} from '../shared/trip-messages';
import {files, ok, sha256, uploadGame, uploadProof, workspace} from './helpers';

let ws: Awaited<ReturnType<typeof workspace>>, checkout: string;
beforeEach(async () => {
  ws = await workspace();
  checkout = path.join(ws.directory, 'checkout');
  mkdirSync(checkout);
});
afterEach(async () => { await ws.dispose(); });

const read = (...args: string[]) => readReport(parseArgs(['--db', ws.database, ...args]), checkout, ws.directory);
function snapshot(directory: string) {
  return files(directory).map(name => {
    const file = path.join(directory, name);
    return [name, statSync(file).isFile() ? sha256(file) : null];
  });
}
function editFixture(edit: (db: Database.Database) => void) {
  const db = new Database(ws.database, {fileMustExist: true});
  try { edit(db); } finally { db.close(); }
}

function openTrip(storage: Storage, script: Script, startedUtcMs: number, proven = false) {
  ok(storage.upsertSession({message: uploadGame(script.welcome())}));
  const tripUuid = tripUuidFor(script.session, '1');
  const gameMode = script.session === ETS2_A ? {mode: 'truckersmp', method: 'module-scan', confidence: 'strong'} as const
    : {mode: 'unknown', method: 'none', confidence: 'none'} as const;
  ok(storage.commitEvent({message: uploadGame(script.event(r.jobConfigured())), profile: proven ? uploadProof(script) : undefined,
    effects: [{kind: 'trip.open', tripUuid, game: script.game, gameMode, jobConfiguration: 'this-event', recordingCompleteness: 'complete', startedUtcMs}]}));
  return {
    tripUuid,
    close(outcome: 'none' | 'delivered' | 'cancelled', recordingCompleteness: RecordingCompleteness) {
      const record = outcome === 'none' ? r.timersRestart() : outcome === 'delivered' ? r.delivered() : r.cancelled();
      ok(storage.commitEvent({message: uploadGame(script.event(record)), effects: [{kind: 'trip.close', tripUuid, outcome, recordingCompleteness,
        endedUtcMs: startedUtcMs + 5000, ...(outcome === 'none' ? {closeReason: 'restart'} : {closeReason: 'outcome', outcomeEvent: 'this-event'})}]}));
    }
  };
}

async function seedHistory() {
  const storage = await ws.open({purpose: 'history'});
  const first = openTrip(storage, new Script(ETS2_A), 86_400_000, true);
  ok(storage.recordCompleteness(ETS2_A, {tripUuid: first.tripUuid, kind: 'sample-loss', startUtcMs: 1000, endUtcMs: 1100, detail: {cause: 'reading-hole'}}));
  ok(storage.recordCompleteness(ETS2_A, {tripUuid: first.tripUuid, kind: 'discontinuity', detail: {annotation: true, cause: 'truck-change'}}));
  first.close('none', 'partial');
  const middle = openTrip(storage, new Script(ETS2_B), 90_000_000, true);
  middle.close('none', 'partial');
  const last = new Script(randomUUID()), joined = openTrip(storage, last, 172_800_000, true);
  ok(storage.recordCompleteness(last.session, {tripUuid: joined.tripUuid, kind: 'sample-loss', sourceClockId: last.clockId,
    startMonotonicNs: '18000000000000000001', endMonotonicNs: '18000000000001250001', detail: {cause: 'reading-hole', annotation: 'true'}}));
  ok(storage.recordCompleteness(last.session, {tripUuid: joined.tripUuid, kind: 'event-loss'}));
  ok(storage.recordCompleteness(last.session, {tripUuid: joined.tripUuid, kind: 'discontinuity', startUtcMs: 0, endUtcMs: 0, detail: {cause: 'other-loss'}}));
  joined.close('cancelled', 'partial');

  const ats = new Script(ATS_A, 'ats');
  const delivered = openTrip(storage, ats, 86_399_999);
  const sample = deliveredSamples(ats)[1];
  ok(storage.appendSamples(ATS_A, [{...sample, tripUuid: delivered.tripUuid,
    recording: {job: job(), truck: 'synthetic-truck', processInstanceId: ats.welcome().source.processInstanceId}}]));
  delivered.close('delivered', 'complete');
  openTrip(storage, new Script(randomUUID(), 'ats'), 100_000_000).close('none', 'partial');
  openTrip(storage, new Script(randomUUID()), 100_000_000);
  storage.close();
  editFixture(db => {
    // Pin exact combinations on a real ledger head. The last interval is beyond the closed revision's bounds.
    expect(db.prepare('UPDATE logical_progress SET quantity_flags = ?').run(F.distanceTruck | F.distanceGap | F.fuelBoundary | F.distanceBridged | F.base).changes).toBe(1);
    db.exec(`INSERT INTO completeness_intervals(plugin_session_ref,trip_ref,kind,created_utc_ms) VALUES(1,1,'restore-loss',1)`);
  });
}

it('REG-001/003/004/008/014 counts Journal roots, all bounded members, distinct causes and independent quantity breaks', async () => {
  await seedHistory();
  const before = snapshot(ws.directory);
  const report = read();
  expect(report.totals).toEqual({
    ets2: {finished: {total: 1, complete: 0, partial: 1}, openOrNone: {total: 1, complete: 1, partial: 0}},
    ats: {finished: {total: 1, complete: 1, partial: 0}, openOrNone: {total: 1, complete: 0, partial: 1}}
  });
  expect(report.finishedTrips).toEqual([
    {date: '1970-01-02', game: 'ets2', mode: 'truckersmp', outcome: 'cancelled', completeness: 'partial', memberCount: 3,
      distanceBreaks: null, fuelBreaks: null, members: [
        {member: 1, intervals: [{kind: 'sample-loss', cause: 'reading-hole', durationMs: 100}]},
        {member: 2, intervals: []},
        {member: 3, intervals: [{kind: 'sample-loss', cause: 'reading-hole', durationMs: 1.25},
          {kind: 'event-loss', cause: null, durationMs: null}, {kind: 'discontinuity', cause: 'other-loss', durationMs: 0}]}
      ]},
    {date: '1970-01-01', game: 'ats', mode: 'unknown', outcome: 'delivered', completeness: 'complete',
      distanceBreaks: ['distanceTruck', 'distanceGap'], fuelBreaks: ['fuelBoundary']}
  ]);
  expect(report.partialFinishedWithoutMemberLossIntervals).toBe(0);
  expect(report.causeCounts).toEqual([{cause: 'reading-hole', trips: 1}, {cause: null, trips: 1}, {cause: 'other-loss', trips: 1}]);
  const filtered = read('--since', '1970-01-02');
  expect(filtered.totals.ats.finished.total).toBe(0);
  expect(filtered.finishedTrips).toEqual([report.finishedTrips[0]]);
  expect(read('--since', '1970-01-03').finishedTrips).toEqual([]);
  expect(JSON.parse(render(report, true))).toEqual(report);
  expect(snapshot(ws.directory)).toEqual(before);
});

it('REG-008/014 reads the committed WAL, ignores quality and row bits and keeps zero distinct from unavailable', async () => {
  await seedHistory();
  editFixture(db => {
    db.pragma('wal_autocheckpoint = 0');
    for (const flags of [F.distanceBridged | F.distanceRestored | F.fuelRefuelExcluded | F.linked | F.base, 0, null]) {
      db.prepare('UPDATE logical_progress SET quantity_flags = ?').run(flags);
      expect(statSync(ws.database + '-wal').size).toBeGreaterThan(0);
      const before = snapshot(ws.directory);
      const breaks = flags === null ? null : [];
      expect(read().finishedTrips[1]).toMatchObject({completeness: 'complete', distanceBreaks: breaks, fuelBreaks: breaks});
      expect(snapshot(ws.directory)).toEqual(before);
    }
  });
});

it('REG-003/014 honors pending coverage even without loss intervals and counts a cause once per affected trip', async () => {
  const storage = await ws.open({purpose: 'history'});
  openTrip(storage, new Script(ETS2_A), 0).close('delivered', 'complete');
  for (const session of [ETS2_B, randomUUID()]) {
    const trip = openTrip(storage, new Script(session), 1000);
    ok(storage.recordCompleteness(session, {tripUuid: trip.tripUuid, kind: 'event-loss', detail: {cause: 'gap'}}));
    trip.close('delivered', 'partial');
  }
  openTrip(storage, new Script(ATS_A, 'ats'), 2000).close('cancelled', 'unknown');
  storage.close();
  editFixture(db => db.exec(`UPDATE logical_projection_states SET row_json=json_set(row_json,'$._coverage.acceptancePending',json('true'))
    WHERE id = (SELECT state_ref FROM logical_revisions WHERE logical_ref=1 ORDER BY id DESC LIMIT 1)`));
  const report = read();
  expect(report.totals.ets2.finished).toEqual({total: 3, complete: 0, partial: 3});
  expect(report.partialFinishedWithoutMemberLossIntervals).toBe(1);
  expect(report.finishedTrips[0]).toMatchObject({noMemberLossIntervals: true, memberCount: 1, members: [{member: 1, intervals: []}]});
  expect(report.totals.ats.finished).toEqual({total: 1, complete: 0, partial: 0, unknown: 1});
  expect(report.causeCounts).toEqual([{cause: 'gap', trips: 2}]);
});

it('REG-003/014 marks a partial trip without assigning a session loss to its member', async () => {
  const storage = await ws.open({purpose: 'history'});
  const trip = openTrip(storage, new Script(ETS2_A), 0);
  ok(storage.recordCompleteness(ETS2_A, {tripUuid: trip.tripUuid, kind: 'discontinuity', detail: {annotation: true, cause: 'truck-change'}}));
  ok(storage.recordCompleteness(ETS2_A, {tripUuid: null, kind: 'event-loss', detail: {cause: 'gap'}}));
  trip.close('delivered', 'complete');
  expect(ok(storage.journalTrips()).trips[0].recordingCompleteness).toBe('partial');
  storage.close();

  const report = read();
  expect(JSON.parse(render(report, true))).toMatchObject({
    partialFinishedWithoutMemberLossIntervals: 1, causeCounts: [],
    finishedTrips: [{completeness: 'partial', noMemberLossIntervals: true, members: [{member: 1, intervals: []}]}]
  });
  const text = render(report, false);
  expect(text).toContain('members 1  [no member loss intervals]');
  expect(text).toContain('Partial finished trips without member loss intervals: 1');
  expect(text).not.toContain('gap');
});

it('REG-014 excludes synthetic sessions', async () => {
  const storage = await ws.open(), script = new Script(ETS2_A);
  ok(storage.upsertSession({message: script.welcome()}));
  ok(storage.commitEvent({message: script.event(r.jobConfigured()), effects: [{kind: 'trip.open', tripUuid: tripUuidFor(script.session, '1'), game: 'ets2',
    gameMode: {mode: 'unknown', method: 'none', confidence: 'none'}, jobConfiguration: 'this-event', recordingCompleteness: 'complete', startedUtcMs: 1000}]}));
  expect(ok(storage.journalTrips()).trips).toHaveLength(1);
  storage.close();
  expect(read().totals.ets2.openOrNone.total).toBe(0);
});

it('REG-013 refuses older and newer schemas and foreign application IDs without migrating or leaving files', async () => {
  (await ws.open()).close();
  const supported = supportedVersion(MIGRATIONS);
  for (const version of [supported - 1, supported + 1, supported]) {
    editFixture(db => {
      db.pragma(`user_version = ${version}`);
      if (version === supported) db.pragma('application_id = 0');
    });
    const before = snapshot(ws.directory);
    expect(() => read()).toThrow(version === supported ? /application ID/ : /Unsupported history schema version/);
    expect(snapshot(ws.directory)).toEqual(before);
  }
});

it('REG-014 requires explicit arguments, a valid calendar date and a database outside the checkout including aliases', async () => {
  for (const args of [[], ['--db'], ['--db', '--json'], ['--db', 'a', '--db', 'b'], ['--db', 'a', '--bad'], ['--db', 'a', '--json', '--json'],
    ['--db', 'a', '--since', '2025-02-29'], ['--db', 'a', '--since', '2024-2-29'], ['--db', 'a', '--since', '2024-02-29', '--since', '2024-02-29']]) {
    expect(() => parseArgs(args)).toThrow();
  }
  (await ws.open()).close();
  const alias = path.join(ws.directory, 'checkout-other');
  symlinkSync(checkout, alias, 'junction');
  copyFileSync(ws.database, path.join(checkout, 'test.sqlite'));
  for (const directory of [checkout, alias]) {
    expect(() => readReport(parseArgs(['--db', path.join(directory, 'test.sqlite')]), checkout)).toThrow(/outside the repository/);
  }
  symlinkSync(checkout, ws.database + '-wal', 'junction');
  expect(() => read()).toThrow(/outside the repository/);
});

// Hang guard for the CLI build and Electron processes, independent of application deadlines.
const CLI_GUARD_MS = 60_000;
it('REG-014 runs the npm command in text and JSON modes against an external synthetic file', async () => {
  await seedHistory();
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('The history report smoke requires npm. Run npm run test:storage.');
  const temp = process.env.RUNNER_TEMP ?? (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp') : tmpdir());
  const directory = mkdtempSync(path.join(temp, 'history-report-test-'));
  try {
    const fixture = path.join(directory, 'synthetic history.sqlite');
    copyFileSync(ws.database, fixture);
    const before = snapshot(directory);
    const run = (...args: string[]) => {
      const result = spawnSync('node', [npm, 'run', '--silent', 'history:partial-report', '--', '--db', fixture, ...args],
        {windowsHide: true, timeout: CLI_GUARD_MS, encoding: 'utf8'});
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain(directory);
      if (process.env.ETS2TELEMETRY_REPORT_SMOKE_STDOUT === '1') console.log(result.stdout);
      return result.stdout;
    };
    const text = run();
    expect(text).toContain('1970-01-02 ETS2 truckersmp cancelled partial  members 3');
    expect(text).toContain('Distance breaks: distanceTruck, distanceGap  Fuel breaks: fuelBoundary');
    expect(text).toContain('cause "reading-hole"  duration 1.25 ms');
    expect(text).not.toContain('truck-change');
    expect(JSON.parse(run('--since', '1970-01-01', '--json'))).toEqual(read());
    const refused = spawnSync('node', [path.resolve('scripts/history-partial-report.mjs'), '--db', path.resolve('package.json'), '--json'],
      {cwd: directory, windowsHide: true, timeout: CLI_GUARD_MS, encoding: 'utf8'});
    expect(refused.status).toBe(1);
    expect(refused.stdout).toBe('');
    expect(refused.stderr).toContain('outside the repository');
    expect(snapshot(directory)).toEqual(before);
  } finally { rmSync(directory, {recursive: true, force: true}); }
}, 4 * CLI_GUARD_MS);
