import {copyFileSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fromU64Key, toSafeNumber} from '../packages/storage/src/codec';
import {openReadOnly, type ReadOnlyDatabase} from '../packages/storage/src/sqlite/connection';
import {decodeRow} from '../packages/storage/src/sqlite/logical-trips';
import {APPLICATION_ID, MIGRATIONS, supportedVersion} from '../packages/storage/src/sqlite/migrations';
import {DISTANCE_BREAK_FLAGS, FUEL_BREAK_FLAGS, QUANTITY_FLAGS} from '../packages/telemetry-core/src/trips/quantities';

class ReportError extends Error {}
const usage = 'Usage: npm run history:partial-report -- --db <path> [--since YYYY-MM-DD] [--json]';

export function parseArgs(args: string[]) {
  let db: string | undefined, since: number | undefined, json = false;
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    if (option === '--json' && !json) { json = true; continue; }
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new ReportError(usage);
    if (option === '--db' && db === undefined) db = value;
    else if (option === '--since' && since === undefined) {
      since = Date.parse(value + 'T00:00:00Z');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(since) || new Date(since).toISOString().slice(0, 10) !== value) {
        throw new ReportError('Expected a valid UTC date for --since (YYYY-MM-DD).');
      }
    } else throw new ReportError(usage);
  }
  if (!db) throw new ReportError(usage);
  return {db, since, json};
}

function outsideCheckout(file: string, root: string) {
  const relative = path.relative(root, file);
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
    throw new ReportError('The database and WAL must be outside the repository.');
  }
}

function inspect(file: string, root: string, optional = false) {
  outsideCheckout(file, root);
  if (optional && !lstatSync(file, {throwIfNoEntry: false})) return;
  const canonical = realpathSync.native(file);
  outsideCheckout(canonical, realpathSync.native(root));
  const stats = statSync(canonical, {bigint: true});
  if (!stats.isFile()) throw new ReportError('Expected regular database and WAL files.');
  return {canonical, stamp: [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join('/')};
}

function inspectSource(source: string, checkout: string) {
  const main = inspect(source, checkout)!;
  const adjacent = inspect(source + '-wal', checkout, true);
  // A file symlink can have a different name from the database SQLite used to name its WAL.
  const canonical = main.canonical === source ? adjacent : inspect(main.canonical + '-wal', checkout, true);
  if (adjacent && canonical && adjacent.stamp !== canonical.stamp) throw new ReportError('Conflicting WAL files. Use the original database path.');
  return {main, wal: canonical ?? adjacent};
}

export function readReport(options: ReturnType<typeof parseArgs>, checkout: string, temp = tmpdir()) {
  const source = path.resolve(options.db);
  const {main, wal} = inspectSource(source, checkout);
  const directory = mkdtempSync(path.join(temp, 'history-partial-report-'));
  try {
    const copy = path.join(directory, 'history.sqlite');
    copyFileSync(main.canonical, copy);
    if (wal) copyFileSync(wal.canonical, copy + '-wal');
    const after = inspectSource(source, checkout);
    if (after.main.stamp !== main.stamp || after.wal?.stamp !== wal?.stamp) {
      throw new ReportError('History changed during the copy. Choose Exit in the tray before retrying.');
    }
    const reader = openReadOnly(copy);
    try {
      const db = reader.db.defaultSafeIntegers();
      const version = Number(db.pragma('user_version', {simple: true})), expected = supportedVersion(MIGRATIONS);
      if (version !== expected) throw new ReportError(`Unsupported history schema version ${version} (expected ${expected}).`);
      if (Number(db.pragma('application_id', {simple: true})) !== APPLICATION_ID) throw new ReportError('Invalid history application ID.');
      return summarize(db, options.since);
    } finally { reader.close(); }
  } finally { rmSync(directory, {recursive: true, force: true}); }
}

type Revision = {id: bigint; logical_ref: bigint; member_through: bigint; interval_through: bigint; row_json: string; quantity_flags: bigint | null};
type IntervalRow = {
  trip_ref: bigint; kind: string | null; detail_json: string | null;
  start_utc_ms: bigint | null; end_utc_ms: bigint | null; start_monotonic_ns: string | null; end_monotonic_ns: string | null;
};
type Loss = {kind: string; cause: string | null; durationMs: number | null};
type Member = {member: number; intervals: Loss[]};
type Game = 'ets2' | 'ats';
type FinishedTrip = {
  date: string; game: Game; mode: string; outcome: 'delivered' | 'cancelled'; completeness: 'complete' | 'partial' | 'unknown';
  distanceBreaks: string[] | null; fuelBreaks: string[] | null; memberCount?: number; members?: Member[]; noMemberLossIntervals?: true;
};

function durationMs(row: IntervalRow): number | null {
  const {start_utc_ms: start, end_utc_ms: end} = row;
  if (start !== null && end !== null && end >= start) return toSafeNumber(end - start);
  if (row.start_monotonic_ns === null || row.end_monotonic_ns === null) return null;
  const delta = BigInt(fromU64Key(row.end_monotonic_ns)) - BigInt(fromU64Key(row.start_monotonic_ns));
  return delta < 0n ? null : Number(delta) / 1_000_000;
}

function membersOf(rows: Iterable<IntervalRow>): Member[] {
  const members: Member[] = [];
  let previous: bigint | undefined;
  for (const row of rows) {
    if (row.trip_ref !== previous) {
      members.push({member: members.length + 1, intervals: []});
      previous = row.trip_ref;
    }
    if (row.kind === null) continue;
    const detail = row.detail_json === null ? null : JSON.parse(row.detail_json) as {annotation?: unknown; cause?: unknown} | null;
    if (detail?.annotation === true) continue;
    members.at(-1)!.intervals.push({kind: row.kind, cause: typeof detail?.cause === 'string' ? detail.cause : null, durationMs: durationMs(row)});
  }
  return members;
}

function breaks(flags: bigint | null, mask: number): string[] | null {
  if (flags === null) return null;
  return Object.entries(QUANTITY_FLAGS).filter(([, bit]) => (Number(flags) & mask & bit) !== 0).map(([name]) => name);
}

const counts = (): {total: number; complete: number; partial: number; unknown?: number} => ({total: 0, complete: 0, partial: 0});
const gameTotals = () => ({finished: counts(), openOrNone: counts()});

function summarize(db: ReadOnlyDatabase['db'], since?: number) {
  // Select the latest revision before excluding empty groups left behind by a join.
  const revisions = db.prepare<[], Revision>(`WITH latest AS (SELECT max(id) AS id FROM logical_revisions GROUP BY logical_ref)
    SELECT r.id, r.logical_ref, r.member_through, r.interval_through, state.row_json, p.quantity_flags
    FROM latest JOIN logical_revisions r ON r.id = latest.id
    JOIN logical_projection_states state ON state.id = r.state_ref
    JOIN plugin_sessions s ON s.id = CAST(json_extract(state.row_json, '$.plugin_session_ref."$integer"') AS INTEGER)
    LEFT JOIN logical_progress p ON p.id = r.progress_head
    WHERE r.member_through > 0 AND s.origin = 'game' ORDER BY r.logical_ref`);
  const intervals = db.prepare<bigint[], IntervalRow>(`SELECT x.trip_ref, c.kind, c.detail_json, c.start_utc_ms, c.end_utc_ms, c.start_monotonic_ns, c.end_monotonic_ns
    FROM logical_snapshot_memberships x LEFT JOIN completeness_intervals c ON c.trip_ref = x.trip_ref AND c.id <= ?
    WHERE x.logical_ref = ? AND x.trip_ref <= ? AND x.from_revision < ? AND (x.through_revision IS NULL OR x.through_revision >= ?)
    ORDER BY x.trip_ref, c.id`);
  const totals = {ets2: gameTotals(), ats: gameTotals()};
  const finishedTrips: FinishedTrip[] = [];
  const causes = new Map<string | null, number>();
  let partialFinishedWithoutMemberLossIntervals = 0;
  for (const revision of revisions.iterate()) {
    const row = decodeRow(revision.row_json);
    const started = toSafeNumber(row.started_utc_ms);
    if (since !== undefined && started < since) continue;
    const {game, outcome, recording_completeness: completeness} = row;
    if ((game !== 'ets2' && game !== 'ats') || (completeness !== 'complete' && completeness !== 'partial' && completeness !== 'unknown')
      || (outcome !== 'delivered' && outcome !== 'cancelled' && outcome !== 'open' && outcome !== 'none')) {
      throw new ReportError('Invalid projected trip.');
    }
    const finished = outcome === 'delivered' || outcome === 'cancelled';
    const group = finished ? totals[game].finished : totals[game].openOrNone;
    group.total++;
    group[completeness] = (group[completeness] ?? 0) + 1;
    if (!finished) continue;
    const trip: FinishedTrip = {
      date: new Date(started).toISOString().slice(0, 10), game, mode: String(row.game_mode), outcome, completeness,
      distanceBreaks: breaks(revision.quantity_flags, DISTANCE_BREAK_FLAGS), fuelBreaks: breaks(revision.quantity_flags, FUEL_BREAK_FLAGS)
    };
    if (completeness === 'partial') {
      trip.members = membersOf(intervals.iterate(revision.interval_through, revision.logical_ref, revision.member_through, revision.id, revision.id));
      trip.memberCount = trip.members.length;
      const distinct = new Set(trip.members.flatMap(member => member.intervals.map(interval => interval.cause)));
      if (distinct.size === 0) {
        trip.noMemberLossIntervals = true;
        partialFinishedWithoutMemberLossIntervals++;
      }
      for (const cause of distinct) causes.set(cause, (causes.get(cause) ?? 0) + 1);
    }
    finishedTrips.push(trip);
  }
  const causeCounts = Array.from(causes, ([cause, trips]) => ({cause, trips})).sort((a, b) => b.trips - a.trips);
  return {totals, finishedTrips, causeCounts, partialFinishedWithoutMemberLossIntervals};
}

export function render(report: ReturnType<typeof readReport>, json: boolean): string {
  if (json) return JSON.stringify(report);
  const formatCounts = (group: ReturnType<typeof counts>) => `${group.total} (complete ${group.complete}, partial ${group.partial}${group.unknown ? `, unknown ${group.unknown}` : ''})`;
  const formatBreaks = (names: string[] | null) => names === null ? 'unavailable' : names.join(', ') || 'none';
  const lines = Object.entries(report.totals).map(([game, totals]) =>
    `${game.toUpperCase()}  finished ${formatCounts(totals.finished)}  open/none ${formatCounts(totals.openOrNone)}`);
  lines.push('', 'Finished trips (UTC start date)');
  for (const trip of report.finishedTrips) {
    lines.push(`${trip.date} ${trip.game.toUpperCase()} ${trip.mode} ${trip.outcome} ${trip.completeness}` +
      (trip.members ? `  members ${trip.memberCount}` : '') + (trip.noMemberLossIntervals ? '  [no member loss intervals]' : ''),
      `  Distance breaks: ${formatBreaks(trip.distanceBreaks)}  Fuel breaks: ${formatBreaks(trip.fuelBreaks)}`);
    for (const member of trip.members ?? []) {
      lines.push(`  Member ${member.member}${member.intervals.length ? '' : ' (no loss intervals)'}`);
      for (const loss of member.intervals) {
        lines.push(`    ${loss.kind}  cause ${JSON.stringify(loss.cause)}  duration ${loss.durationMs === null ? 'unavailable' : loss.durationMs + ' ms'}`);
      }
    }
  }
  lines.push('', `Partial finished trips without member loss intervals: ${report.partialFinishedWithoutMemberLossIntervals}`, 'Partial finished trips by cause');
  for (const {cause, trips} of report.causeCounts) lines.push(`  ${JSON.stringify(cause)}  ${trips}`);
  return lines.join('\n');
}

export function main(args: string[], checkout: string) {
  try {
    const options = parseArgs(args);
    console.log(render(readReport(options, checkout), options.json));
  } catch (error) {
    console.error(error instanceof ReportError ? error.message : 'Cannot copy or read history. Check the path and permissions and choose Exit in the tray.');
    process.exitCode = 1;
  }
}
