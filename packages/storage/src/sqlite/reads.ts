import {ACCOUNTING_PATH, INCLUDED_SAMPLE, logicalEnabled} from './logical-trips';
import {needsSnapshot,readSnapshotToken} from './logical-snapshot';
import {isJournalSnapshotCursor} from '../../../contracts/src/journal';
// Read commands over the writer connection. Integers arrive as BigInt (safe integers) and become numbers only within a
// proven bound; wire uint64 keys return to their canonical decimal form. Pages are bounded.
import type Database from 'better-sqlite3';
import type {GameMode} from '../../../contracts/src/protocol-v1';
import {
  ACCEPTED_ORIGIN, MAX_EVENT_PAGE, MAX_SAMPLE_BATCH, MAX_TRIP_PAGE, RESUME_EVENT_LIMIT, RESUME_SAMPLE_LIMIT, type EventRow, type ResumePoint, type Purpose, type SampleRecord, type SessionRecord, type StorageInfo, type TripList,
  type TripPage, type TripRecord, type Uint64
} from '../api';
import {fromAvailability, fromMask, fromU64Key, isUuid, SAMPLE_FIELDS, toReal, toSafeNumber, u64Key} from '../codec';
import {fail} from '../errors';
import {readHardModeDetails} from './hard-mode';
import type {StorageConnection} from './connection';
import {jobValues} from './journal';
import {statement} from './writes';
import {samplePowertrain} from './truck-energy';
import {isLongRun, runningNsAt, switchRunClock} from '../../../telemetry-core/src/trips/accounting';

const U32 = 4_294_967_295;
function limit(value: unknown, max: number): number {
  if (value === undefined) return max;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) fail('INVALID_INPUT');
  return value;
}
/** Page and scope arguments must be plain objects; anything else is INVALID_INPUT rather than a TypeError. */
function plainObject(value: unknown): void { if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_INPUT'); }
function sessionId(db: Database.Database, pluginSessionId: unknown): bigint {
  if (!isUuid(pluginSessionId)) fail('INVALID_INPUT');
  const id = statement(db, 'SELECT id FROM plugin_sessions WHERE plugin_session_uuid = ?').pluck().get(pluginSessionId) as bigint | undefined;
  if (id === undefined) fail('UNKNOWN_SESSION');
  return id;
}

export function getSession(conn: StorageConnection, pluginSessionId: string): SessionRecord {
  const db = conn.reader(); sessionId(db, pluginSessionId);
  const r = statement(db, 'SELECT * FROM plugin_sessions WHERE plugin_session_uuid = ?').get(pluginSessionId) as Record<string, unknown>;
  const n = (column: string, max = 65_535) => toSafeNumber(r[column], max, 0);
  return {
    pluginSessionId, game: r.game as SessionRecord['game'], origin: r.origin as SessionRecord['origin'], processInstanceId: String(r.process_instance_uuid),
    processId: n('process_id', U32), windowsSessionId: n('windows_session_id', U32), protocolMinor: n('protocol_minor'),
    telemetryApi: {major: n('telemetry_api_major'), minor: n('telemetry_api_minor')}, gameTelemetry: {major: n('game_telemetry_major'), minor: n('game_telemetry_minor')},
    sdkArchive: String(r.sdk_archive), gameplayEvents: r.gameplay_events as SessionRecord['gameplayEvents'], eventTypes: JSON.parse(String(r.event_types_json)) as string[],
    gameMode: {mode: r.game_mode, method: r.game_mode_method, confidence: r.game_mode_confidence, module: fromAvailability(r.game_mode_module, r.game_mode_module_state, String)} as GameMode,
    committedThroughEventSeq: fromU64Key(r.committed_through_event_seq), firstSeenUtcMs: toSafeNumber(r.first_seen_utc_ms)
  };
}
/** The contiguous committed coverage of a session: the `committedThroughEventSeq` input of DurableAckCursor. */
export function committedThrough(conn: StorageConnection, pluginSessionId: string): Uint64 {
  const db = conn.reader(), id = sessionId(db, pluginSessionId);
  return fromU64Key(statement(db, 'SELECT committed_through_event_seq FROM plugin_sessions WHERE id = ?').pluck().get(id));
}

const EVENT_COLUMNS = 'event_seq, type, payload_json, first_redelivered, protocol_minor, committed_utc_ms';
function eventRow(r: Record<string, unknown>): EventRow {
  const payload = JSON.parse(String(r.payload_json)) as {occurred: unknown; record: unknown};
  return {eventSeq: fromU64Key(r.event_seq), type: String(r.type), occurred: payload.occurred, record: payload.record,
    firstRedelivered: toSafeNumber(r.first_redelivered, 1, 0) === 1, protocolMinor: toSafeNumber(r.protocol_minor, 65_535, 0), committedUtcMs: toSafeNumber(r.committed_utc_ms)};
}
export function getEvent(conn: StorageConnection, pluginSessionId: string, eventSeq: Uint64): EventRow | undefined {
  const db = conn.reader(), id = sessionId(db, pluginSessionId);
  const r = statement(db, `SELECT ${EVENT_COLUMNS} FROM events WHERE plugin_session_id = ? AND event_seq = ?`).get(id, u64Key(eventSeq)) as Record<string, unknown> | undefined;
  return r && eventRow(r);
}
/** Events of a session in eventSeq order after `afterEventSeq` (exclusive), at most 500 per page. */
export function listEvents(conn: StorageConnection, pluginSessionId: string, page: {afterEventSeq?: Uint64; limit?: number} = {}): EventRow[] {
  plainObject(page);
  const db = conn.reader(), id = sessionId(db, pluginSessionId);
  return (statement(db, `SELECT ${EVENT_COLUMNS} FROM events WHERE plugin_session_id = ? AND event_seq > ? ORDER BY event_seq LIMIT ?`)
    .all(id, u64Key(page.afterEventSeq ?? '0'), limit(page.limit, MAX_EVENT_PAGE)) as Record<string, unknown>[]).map(eventRow);
}

const seqOf = (db: Database.Database, eventRef: unknown) => fromU64Key(statement(db, 'SELECT event_seq FROM events WHERE id = ?').pluck().get(eventRef));
/**
 * The trip's job configuration: its job.configured event's eventSeq, or since ET-016 PR-7 (J9) the checkpoint's
 * nextEventSeq and stored values. A version 1 database (no `source` column) holds only event configurations.
 */
function jobOf(db: Database.Database, ref: unknown): Pick<TripRecord, 'jobSource' | 'jobConfigurationEventSeq' | 'checkpointJob'> {
  const job = statement(db, 'SELECT * FROM job_configurations WHERE id = ?').pluck(false).get(ref) as Record<string, unknown> | undefined;
  if (!job) fail('DATABASE_CORRUPT');
  if (job.source === 'checkpoint') return {jobSource: 'checkpoint', jobConfigurationEventSeq: null, checkpointJob: {nextEventSeq: fromU64Key(job.checkpoint_next_event_seq), values: jobValues(job)}};
  return {jobSource: 'event', jobConfigurationEventSeq: seqOf(db, job.event_ref), checkpointJob: null};
}
function tripRecord(db: Database.Database, r: Record<string, unknown>): TripRecord {
  const configSeq = (table: string, ref: unknown) => seqOf(db, statement(db, `SELECT event_ref FROM ${table} WHERE id = ?`).pluck().get(ref));
  // A trip opened from a checkpoint has no opening event (opened_by 'checkpoint'); version 1 trips always opened at one.
  const openedBy = r.opened_by === 'checkpoint' ? 'checkpoint' : 'event';
  const trailers = statement(db, `SELECT e.event_seq FROM trip_trailers t JOIN trailer_configurations c ON c.id = t.trailer_configuration_ref JOIN events e ON e.id = c.event_ref
    WHERE t.trip_ref = ? ORDER BY e.event_seq`).pluck().all(r.id).map(fromU64Key);
  const proof=logicalEnabled(db)?statement(db,'SELECT proof_json FROM logical_memberships WHERE trip_ref=?').pluck().get(r.id):null;
  const profileScope=typeof proof==='string'?(JSON.parse(proof) as {scope:string}).scope:undefined;
  return {
    ...(profileScope?{profileScope}:{}),isHardMode: r.is_hard_mode === 1n || r.is_hard_mode === 1, hardModeDetails: readHardModeDetails(r.hard_mode_details),
    tripUuid: String(r.trip_uuid), pluginSessionId: String(statement(db, 'SELECT plugin_session_uuid FROM plugin_sessions WHERE id = ?').pluck().get(r.plugin_session_ref)),
    game: r.game as TripRecord['game'], gameMode: {mode: r.game_mode, method: r.game_mode_method, confidence: r.game_mode_confidence} as TripRecord['gameMode'],
    gameModeAmbiguous: toSafeNumber(r.game_mode_ambiguous, 1, 0) === 1, ...jobOf(db, r.job_configuration_ref),
    truckConfigurationEventSeq: r.truck_configuration_ref === null ? null : configSeq('truck_configurations', r.truck_configuration_ref), trailerConfigurationEventSeqs: trailers,
    openedBy, openedEventSeq: openedBy === 'checkpoint' ? null : seqOf(db, r.opened_event_ref), outcome: r.outcome as TripRecord['outcome'], outcomeEventSeq: r.outcome_event_ref === null ? null : seqOf(db, r.outcome_event_ref),
    closeReason: r.close_reason as TripRecord['closeReason'], recordingCompleteness: r.recording_completeness as TripRecord['recordingCompleteness'],
    startedUtcMs: toSafeNumber(r.started_utc_ms), endedUtcMs: r.ended_utc_ms === null ? null : toSafeNumber(r.ended_utc_ms),
    observedDistanceM: fromAvailability(r.observed_distance_m, r.observed_distance_m_state, toReal),
    // A version 1 database, opened only with the version 1 migrations (tests of an older build), has no fuel used
    // column (S-1): nothing was observed, as migration 0002 records for every existing trip.
    fuelUsedL: Object.hasOwn(r, 'fuel_used_l_state') ? fromAvailability(r.fuel_used_l, r.fuel_used_l_state, toReal) : {available: false, reason: 'not-observed'},
    createdUtcMs: toSafeNumber(r.created_utc_ms), updatedUtcMs: toSafeNumber(r.updated_utc_ms)
  };
}
export function getTrip(conn: StorageConnection, tripUuid: string): TripRecord | undefined {
  const db = conn.reader(); if (!isUuid(tripUuid)) fail('INVALID_INPUT');
  const r = statement(db, 'SELECT * FROM trips WHERE trip_uuid = ?').get(tripUuid) as Record<string, unknown> | undefined;
  return r && tripRecord(db, r);
}
const TRIP_GAMES: readonly unknown[] = ['ets2', 'ats'], TRIP_OUTCOMES: readonly unknown[] = ['open', 'delivered', 'cancelled', 'none'];
/**
 * Trips in creation order; `cursor` is the opaque `nextCursor` of the previous page. The optional `game` and `outcome`
 * filter is applied in SQL before the limit, so a filtered page is full whenever more matching trips exist (ET-015a).
 */
export function listTrips(conn: StorageConnection, page: TripPage = {}): TripList {
  plainObject(page);
  const db = conn.reader(), max = limit(page.limit, MAX_TRIP_PAGE);
  if (page.cursor !== undefined && !/^(0|[1-9][0-9]{0,18})$/.test(page.cursor)) fail('INVALID_INPUT');
  if (page.game !== undefined && !TRIP_GAMES.includes(page.game)) fail('INVALID_INPUT');
  if (page.outcome !== undefined && !TRIP_OUTCOMES.includes(page.outcome)) fail('INVALID_INPUT');
  const game = page.game ?? null, outcome = page.outcome ?? null;
  const rows = statement(db, 'SELECT * FROM trips WHERE id > ? AND (? IS NULL OR game = ?) AND (? IS NULL OR outcome = ?) ORDER BY id LIMIT ?')
    .all(BigInt(page.cursor ?? '0'), game, game, outcome, outcome, max) as Record<string, unknown>[];
  return {trips: rows.map(r => tripRecord(db, r)), nextCursor: rows.length === max ? String(rows[rows.length - 1].id) : null};
}

/**
 * The newest sample of the trip's session and the running time since it (ResumePoint); null when the session has no
 * sample. The session's last stored event is the last commit carrier, so it stored every effect queued before it. The
 * samples after it are read newest first, at most RESUME_SAMPLE_LIMIT, down to the newest one at or before it (the
 * base). A running step of READING_HOLE_SECONDS or more between them is a loss that the stopped service may have decided
 * without storing it (`pendingLoss`). The running time from the base switches at the stored events after it, at most
 * RESUME_EVENT_LIMIT, read newest first and stepped in stream order.
 */
export function resumePoint(conn: StorageConnection, tripUuid: string): ResumePoint | null {
  const db = conn.reader();
  if (!isUuid(tripUuid)) fail('INVALID_INPUT');
  const trip = statement(db, 'SELECT id, plugin_session_ref, opened_event_ref FROM trips WHERE trip_uuid = ?').get(tripUuid) as
    {id: bigint; plugin_session_ref: bigint; opened_event_ref: bigint | null} | undefined;
  if (trip === undefined) fail('UNKNOWN_TRIP');
  const id = trip.plugin_session_ref;
  type Row = {utc_ms: unknown; source_clock_ref: unknown; monotonic_ns: unknown};
  const samples = statement(db, 'SELECT utc_ms, source_clock_ref, monotonic_ns FROM samples WHERE plugin_session_ref = ? ORDER BY plugin_session_ref DESC, id DESC');
  const newest = samples.get(id) as Row | undefined;
  if (newest === undefined) return null;
  const clockRef = newest.source_clock_ref, clockId = String(statement(db, 'SELECT clock_uuid FROM clocks WHERE id = ?').pluck().get(clockRef));
  const nsOf = (value: unknown) => BigInt(value as string | bigint);
  const loadCheck = Number(statement(db, `SELECT EXISTS (SELECT 1 FROM completeness_intervals WHERE trip_ref = ?
    AND json_extract(detail_json, '$.cause') IN ('opened-at-load', 'save-load')) OR EXISTS (SELECT 1 FROM events WHERE plugin_session_id = ?
    AND type IN ('timers.restart', 'gameTime.regression') AND event_seq > COALESCE((SELECT event_seq FROM events WHERE id = ?), ''))`).pluck()
    .get(trip.id, id, trip.opened_event_ref)) === 1;
  const point = (runClock: ResumePoint['runClock'], pendingLoss: boolean): ResumePoint =>
    ({utcMs: toSafeNumber(newest.utc_ms), sourceClockId: clockId, monotonicNs: String(newest.monotonic_ns), runClock, loadCheck, pendingLoss});
  const last = statement(db, 'SELECT source_clock_ref, occurred_monotonic_ns FROM events WHERE plugin_session_id = ? ORDER BY plugin_session_id DESC, event_seq DESC LIMIT 1')
    .get(id) as Record<string, unknown> | undefined;
  if (last !== undefined && (last.source_clock_ref !== clockRef || last.occurred_monotonic_ns === null)) return point(null, false);
  const lastNs = last === undefined ? null : nsOf(last.occurred_monotonic_ns);
  const later: bigint[] = [];
  let base: bigint | null = null, bounded = true;
  for (const row of samples.iterate(id) as IterableIterator<Row>) {
    if (row.source_clock_ref !== clockRef) break;
    const ns = nsOf(row.monotonic_ns);
    if (lastNs !== null && ns <= lastNs) { base = ns; break; }
    if (later.length === RESUME_SAMPLE_LIMIT) { bounded = false; break; }
    later.push(ns);
  }
  later.reverse();
  // The running time of the first step starts at the base sample. Without one, the stopped service saw no running sample
  // before the last event, so it starts, running, at the oldest event read; without events, at the oldest sample.
  let clock: ResumePoint['runClock'] = lastNs === null ? {clockId, running: true, markNs: later[0].toString(), runningNs: '0'} : null;
  if (lastNs !== null) {
    const recent = statement(db, `SELECT source_clock_ref, occurred_monotonic_ns, occurred_simulation FROM events WHERE plugin_session_id = ?
      ORDER BY plugin_session_id DESC, event_seq DESC LIMIT ?`).all(id, RESUME_EVENT_LIMIT + 1) as Record<string, unknown>[];
    const before = base === null ? -1 : recent.findIndex(e => e.source_clock_ref === clockRef && e.occurred_monotonic_ns !== null && nsOf(e.occurred_monotonic_ns) <= base);
    const walked = (before === -1 ? recent : recent.slice(0, before)).reverse(), oldest = walked[0];
    const start = base ?? (oldest?.source_clock_ref === clockRef && oldest.occurred_monotonic_ns !== null ? nsOf(oldest.occurred_monotonic_ns) : null);
    if (start !== null && !(before === -1 && recent.length > RESUME_EVENT_LIMIT)) clock = {clockId, running: true, markNs: start.toString(), runningNs: '0'};
    for (const event of walked) {
      if (clock === null) break;
      if (event.source_clock_ref !== clockRef || event.occurred_monotonic_ns === null) clock = null;
      else clock = switchRunClock(clock, clockId, nsOf(event.occurred_monotonic_ns).toString(), event.occurred_simulation as 'running' | 'paused' | 'unavailable');
    }
  }
  if (clock === null) return point(null, false);
  // Every stored sample was taken while the simulation ran, so the steps between the samples after the last event are
  // plain time differences.
  let pendingLoss = !bounded;
  later.forEach((ns, index) => { if (isLongRun(index === 0 ? runningNsAt(clock, ns.toString()) : ns - later[index - 1])) pendingLoss = true; });
  // A stored sample is taken while the simulation runs, so the time since the newest one runs until an event says otherwise.
  return point(later.length === 0 ? clock : {clockId, running: true, markNs: String(newest.monotonic_ns), runningNs: '0'}, pendingLoss);
}

/** Samples of one trip or one session in insertion order, at most 3,600 per page. `afterId` is the last `id` read. */
export function listSamples(conn: StorageConnection, scope: {tripUuid: string} | {pluginSessionId: string}, page: {afterId?: string; limit?: number; includeExcluded?: boolean} = {}): SampleRecord[] {
  plainObject(scope); plainObject(page);
  if (Object.keys(page).some(key => !['afterId', 'limit', 'includeExcluded'].includes(key)) || page.includeExcluded !== undefined && typeof page.includeExcluded !== 'boolean') fail('INVALID_INPUT');
  const db = conn.reader(), max = limit(page.limit, MAX_SAMPLE_BATCH);
  if (page.afterId !== undefined && !isJournalSnapshotCursor(page.afterId) && !/^(0|[1-9][0-9]{0,18})$/.test(page.afterId)) fail('INVALID_INPUT');
  const after = BigInt(page.afterId?.startsWith('v4:') ? page.afterId.split(':')[5] : page.afterId ?? '0');
  let logicalUuid: string | undefined, eventBound: bigint | undefined;
  const ledger = logicalEnabled(db)
    ? 'LEFT JOIN logical_progress p ON p.sample_ref=s.id LEFT JOIN logical_trucks k ON k.id=p.truck_ref' : '';
  const identity = ledger ? 'k.identity_key' : 'NULL';
  let rows: Record<string, unknown>[];
  if ('tripUuid' in scope) {
    if (!isUuid(scope.tripUuid)) fail('INVALID_INPUT');
    const trip = statement(db, 'SELECT id FROM trips WHERE trip_uuid = ?').pluck().get(scope.tripUuid); if (trip === undefined) fail('UNKNOWN_TRIP');
    if (logicalEnabled(db) && (page.afterId?.startsWith('v4:') || needsSnapshot(db,scope.tripUuid))) {
      const {snap} = readSnapshotToken(db,scope.tripUuid,page.afterId,'s'); logicalUuid = scope.tripUuid; eventBound = snap.events;
      rows = statement(db, `${ACCOUNTING_PATH} SELECT s.*,ps.plugin_session_uuid,ps.game,${identity} AS truck_identity,t.trip_uuid AS raw_trip_uuid,(@head IS NULL OR ${INCLUDED_SAMPLE}) AS accounting_included
        FROM logical_snapshot_memberships x JOIN samples s ON s.trip_ref=x.trip_ref JOIN trips t ON t.id=x.trip_ref JOIN plugin_sessions ps ON ps.id=s.plugin_session_ref ${ledger}
        WHERE x.logical_ref=@logical AND x.trip_ref<=@members AND x.from_revision<@revision AND (x.through_revision IS NULL OR x.through_revision>=@revision)
        AND s.id>@after AND s.id<=@through AND (@all=1 OR @head IS NULL OR ${INCLUDED_SAMPLE}) ORDER BY s.id LIMIT @limit`).all({head:snap.head,logical:snap.logical,members:snap.members,revision:snap.revision,
          after,through:snap.samples,all: page.includeExcluded === true ? 1 : 0,limit:max}) as Record<string,unknown>[];
    } else rows = statement(db, `SELECT s.*,ps.game,${identity} AS truck_identity FROM samples s JOIN plugin_sessions ps ON ps.id=s.plugin_session_ref ${ledger} WHERE s.trip_ref = ? AND s.id > ? ORDER BY s.trip_ref,s.id LIMIT ?`).all(trip, after, max) as Record<string, unknown>[];
  } else rows = statement(db, 'SELECT * FROM samples WHERE plugin_session_ref = ? AND id > ? ORDER BY plugin_session_ref, id LIMIT ?').all(sessionId(db, scope.pluginSessionId), after, max) as Record<string, unknown>[];
  const clock = (ref: unknown) => String(statement(db, 'SELECT clock_uuid FROM clocks WHERE id = ?').pluck().get(ref));
  const tripUuid = (ref: unknown) => ref === null ? null : String(statement(db, 'SELECT trip_uuid FROM trips WHERE id = ?').pluck().get(ref));
  return rows.map(r => {
    const notSupported = toSafeNumber(r.not_supported_mask, 511, 0), invalid = toSafeNumber(r.invalid_mask, 511, 0);
    const field = (name: string) => { const f = SAMPLE_FIELDS.find(s => s.field === name)!; const v = r[f.columns[0]]; return fromMask(v === null ? null : f.integer ? toSafeNumber(v) : toReal(v), f.bit, notSupported, invalid); };
    const position = fromMask(r.x === null ? null : {x: toReal(r.x), y: toReal(r.y), z: toReal(r.z)}, 128, notSupported, invalid);
    const minutes = fromMask(r.game_minutes === null ? null : toSafeNumber(r.game_minutes, U32, 0), 256, notSupported, invalid);
    return {
      ...('tripUuid' in scope ? {powertrain: samplePowertrain(db, r.game as 'ets2' | 'ats', r.truck_identity, r.plugin_session_ref, r.source_clock_ref, r.monotonic_ns as bigint, eventBound)} : {}),
      ...(logicalUuid ? {pluginSessionId:String(r.plugin_session_uuid),rawTripUuid:String(r.raw_trip_uuid),accountingIncluded:r.accounting_included===1n} : {}),
      id: String(r.id), tripUuid: logicalUuid ?? tripUuid(r.trip_ref), utcMs: toSafeNumber(r.utc_ms), sourceClockId: clock(r.source_clock_ref), monotonicNs: String(r.monotonic_ns),
      gameTime: r.game_clock_ref === null ? null : {minutes, clockId: clock(r.game_clock_ref)},
      speed: field('speed'), fuel: field('fuel'), averageConsumption: field('averageConsumption'), estimatedRange: field('estimatedRange'),
      engineRpm: field('engineRpm'), gear: field('gear'), odometer: field('odometer'), position,
      ...(r.cargo_damage_fraction != null ? {cargoDamage: toReal(r.cargo_damage_fraction)} : {})
    };
  });
}

/** Database identity, verified durability and page usage; `pageSize × pageCount` is the main file size. */
export function storageInfo(conn: StorageConnection): StorageInfo {
  const db = conn.reader();
  const info = statement(db, 'SELECT database_uuid, purpose FROM database_info WHERE id = 1').get() as {database_uuid: string; purpose: Purpose};
  const pragma = (name: string) => toSafeNumber(db.prepare(`PRAGMA ${name}`).pluck().get());
  if (!conn.durability) fail('DURABILITY_UNVERIFIED');
  return {schemaVersion: pragma('user_version'), databaseUuid: info.database_uuid, purpose: info.purpose, acceptedOrigin: ACCEPTED_ORIGIN[info.purpose], durability: conn.durability,
    pageSize: pragma('page_size'), pageCount: pragma('page_count'), freelistCount: pragma('freelist_count')};
}
