import type {HardModeDetails} from '../../contracts/src/hard-mode';
import type {ProfileObservation} from '../../telemetry-core/src/trips/continuation';
// Typed storage commands, results, errors and trip effects. Node-safe: no native SQLite, Electron or filesystem
// access, so the Node-safe test suite and a future worker client can import it. See docs/storage.md.
import type {Available, GameMode, JobConfiguration, Uint64} from '../../contracts/src/protocol-v1';
import type {JournalQuantityStatus} from '../../contracts/src/journal';

export type {Uint64};
/** Private full checkpoint evidence; no public preload or native protocol change. */
export interface TrailerBaselineInput {message: unknown}
/** What a database file holds. History accepts only game data; synthetic and replay data live in separate files. */
export type Purpose = 'history' | 'synthetic' | 'replay';
export type Origin = 'game' | 'synthetic' | 'replay';
/** Each purpose accepts exactly one envelope origin, enforced by a schema trigger as well. */
export const ACCEPTED_ORIGIN: Readonly<Record<Purpose, Origin>> = {history: 'game', synthetic: 'synthetic', replay: 'replay'};

export type StorageErrorCode =
  | 'DATABASE_LOCKED' | 'PERMISSION_DENIED' | 'DISK_FULL' | 'IO_ERROR' | 'DATABASE_CORRUPT' | 'CONSTRAINT_VIOLATION'
  | 'INVALID_INPUT' | 'UNKNOWN_SESSION' | 'UNKNOWN_TRIP' | 'SESSION_CONFLICT' | 'VALUE_OUT_OF_RANGE'
  | 'STORAGE_CLOSED' | 'STORAGE_BUSY' | 'WORKER_FAILED' | 'TIMEOUT' | 'DATA_PATH_INVALID'
  | 'DATABASE_UNRECOGNIZED' | 'SCHEMA_NEWER' | 'PURPOSE_MISMATCH' | 'DURABILITY_UNVERIFIED' | 'BACKUP_FAILED' | 'MIGRATION_FAILED'
  // An unexpected failure inside the storage code itself; never retried automatically.
  | 'INTERNAL';
/**
 * A failed command. `message` is fixed text for the code and never contains a filesystem path or SQLite message.
 * `cause` refines BACKUP_FAILED and MIGRATION_FAILED; `backupFileName` is a bare file name, never a path.
 */
export interface StorageError {
  code: StorageErrorCode; retryable: boolean; message: string;
  sqliteCode?: string; cause?: StorageErrorCode; backupFileName?: string;
}
export type Result<T> = {ok: true; value: T} | {ok: false; error: StorageError};
export {REOPEN_RETRYABLE_CODES, isReopenRetryable} from './errors';

/** Read back on every writer open; a write is refused unless every value matched. */
export interface Durability {journalMode: 'wal'; synchronous: 'full'; lockingMode: 'exclusive'; foreignKeys: true}
/** `removedPartialBackups` is present only when the open removed stale partial backup files of this database. */
export interface OpenSummary {schemaVersion: number; created: boolean; migratedFrom?: number; backupFileName?: string; databaseUuid: string; purpose: Purpose; removedPartialBackups?: number}

export type SampleField = 'speed' | 'fuel' | 'averageConsumption' | 'estimatedRange' | 'engineRpm' | 'gear' | 'odometer' | 'position' | 'gameTime';
/**
 * One 1 Hz history sample in canonical units: m/s, L, L/100 km, m, rpm, gear index and game-world coordinates.
 * `monotonicNs` is in the source clock `sourceClockId`; `utcMs` is a label only. Game minutes, when present, are in
 * their own game clock. Not observed, not supported and invalid readings stay distinct from zero.
 */
export const ACCOUNTING_PREDECESSOR_RESETS = ['snapshot-coalesced','offline-transition','source-change','checkpoint','event-gap','game-clock-reset','trip-changed','profile-unavailable','profile-changed','profile-handoff-unsafe'] as const;
export interface SampleInput {
  /** Private recorder evidence; never part of a renderer sample. Captured at the reading, not at write time. */
  recording?: {predecessorReset?: typeof ACCOUNTING_PREDECESSOR_RESETS[number]; profile?: ProfileObservation; job: JobConfiguration; truck: string | null; processInstanceId: string;
    /** Previous sampled row in this uninterrupted connection; storage must match it to the persisted accounting head. */
    previous?: {tripUuid:string;sourceClockId:string;monotonicNs:Uint64}};
  tripUuid?: string | null; utcMs: number; sourceClockId: string; monotonicNs: Uint64;
  gameTime: {minutes: Available<number>; clockId: string} | null;
  speed: Available<number>; fuel: Available<number>; averageConsumption: Available<number>; estimatedRange: Available<number>;
  engineRpm: Available<number>; gear: Available<number>; odometer: Available<number>;
  position: Available<{x: number; y: number; z: number}>;
  /** Observed damage fraction for the recorded job, in [0, 1]. Absent when unavailable. */
  cargoDamage?: number;
}
export interface SampleRecord extends Omit<SampleInput, 'recording'> {powertrain?: import('../../contracts/src/truck-powertrain').TruckPowertrain; id: string; tripUuid: string | null; pluginSessionId?: string; rawTripUuid?: string; accountingIncluded?: boolean}
/**
 * `uniqueSeconds` (ET-015b, H6): keep at most one row per plugin session, source clock and source second, where the
 * source second is floor(monotonicNs / 1e9). Inside the transaction, each row is compared with the session's latest
 * stored row (by insertion order) and with the rows accepted earlier in the same batch: a row whose second is at or below
 * the last accepted second of its own source clock is skipped, and a row on another clock is accepted. Across commands
 * only the latest stored row is read, so a row that returns to a clock after a row on another clock is compared with
 * nothing stored for that clock; a plugin session's capture clock is constant, so the producer never does this. Every
 * row is still validated, including the trip reference of a skipped row, and an invalid row stores none of the batch.
 * A skipped row writes nothing, not even its clock rows.
 */
export interface SampleAppendOptions {uniqueSeconds?: boolean}
/** `skipped` counts the rows `uniqueSeconds` left out; it is 0 without the option. */
export interface SampleAppendResult {appended: number; skipped: number}

export type CompletenessKind = 'event-loss' | 'not-connected' | 'storage-unavailable' | 'sample-loss' | 'discontinuity' | 'restore-loss';
/** A known missing or discontinuous interval. It records the gap; it never fabricates data for it. */
export interface CompletenessInterval {
  tripUuid?: string | null; kind: CompletenessKind;
  startUtcMs?: number; endUtcMs?: number;
  /** Source monotonic bounds, both in `sourceClockId`. */
  startMonotonicNs?: Uint64; endMonotonicNs?: Uint64; sourceClockId?: string;
  firstEventSeq?: Uint64; lastEventSeq?: Uint64; detail?: Record<string, unknown>;
}

export type TripOutcome = 'open' | 'delivered' | 'cancelled' | 'none';
export type CloseReason = 'outcome' | 'configuration-cleared' | 'different-job' | 'restart' | 'discontinuity' | 'gap';
export type RecordingCompleteness = 'complete' | 'partial' | 'unknown';
export type Attribution = 'trip' | 'trip-before-loaded' | 'free-driving' | 'ambiguous';
/**
 * A configuration event of the same plugin session, identified by its eventSeq; or the event being committed. In
 * openAttachedTrip, `this-event` as a trip's job configuration names the checkpoint job configuration the command stores.
 */
export type EventReference = 'this-event' | {eventSeq: Uint64};
/**
 * Trip changes computed by the domain (ET-014) and applied in the same transaction as the event or gap that caused
 * them, only when that event or gap is inserted for the first time. Any failure rolls back the event as well.
 *
 * Every trip reference (trip.update, trip.close, event.attribute, completeness.add and sample tripUuid) must name a
 * trip of the current session's game; otherwise the command is INVALID_INPUT. A trip of an earlier plugin session of
 * the same game is allowed, because a new session closes it with close_reason 'restart'. A closed trip accepts only
 * trip.update of recordingCompleteness, observedDistanceM and fuelUsedL. Observed distance and fuel used (litres, S-1)
 * are finite and not negative when available.
 */
export type TripEffect =
  | {kind: 'trip.open'; tripUuid: string; game: 'ets2' | 'ats'; gameMode: Pick<GameMode, 'mode' | 'method' | 'confidence'>; gameModeAmbiguous?: boolean;
    jobConfiguration: EventReference; truckConfiguration?: EventReference; trailerConfigurations?: EventReference[];
    recordingCompleteness: RecordingCompleteness; startedUtcMs: number}
  | {kind: 'trip.update'; tripUuid: string; set: {recordingCompleteness?: RecordingCompleteness; gameModeAmbiguous?: boolean;
    observedDistanceM?: Available<number>; fuelUsedL?: Available<number>; truckConfiguration?: EventReference; trailerConfigurations?: EventReference[]}}
  | {kind: 'trip.close'; tripUuid: string; outcome: Exclude<TripOutcome, 'open'>; closeReason: CloseReason; outcomeEvent?: EventReference;
    recordingCompleteness: RecordingCompleteness; endedUtcMs: number;
    /**
     * The reducer's close of a trip whose verified profile scope changed at a reading: outcome 'none' and closeReason
     * 'different-job' only. Schema 9 records the close carrier as the session's profile boundary in the same transaction.
     */
    profileChange?: true}
  | {kind: 'event.attribute'; tripUuid: string | null; attribution: Attribution}
  | {kind: 'completeness.add'; interval: CompletenessInterval};
/**
 * A `listTrips` page with an optional filter, applied in SQL before the page limit (ET-015a, R12). `game` and `outcome`
 * narrow the trips; without them every trip is listed. `cursor` is the opaque `nextCursor` of the previous page read
 * with the same filter.
 */
export interface TripPage {cursor?: string; limit?: number; game?: 'ets2' | 'ats'; outcome?: TripOutcome}
export interface TripList {trips: TripRecord[]; nextCursor: string | null}
/**
 * `ifAbsent` (ET-015a, R12): skip the insert when the session already holds an interval with the same trip reference,
 * kind, first and last eventSeq and canonical detail, so a loss recorded again after a service restart adds no second
 * row. Labels and monotonic bounds are not compared. The result is the same whether or not a row was inserted.
 * `ifAbsent` requires both `firstEventSeq` and `lastEventSeq`; without them the command is INVALID_INPUT, because
 * two distinct outages that differ only in their labels would compare equal. It is meant for eventSeq-bounded
 * intervals such as the restore-loss interval (R9).
 */
export interface CompletenessOptions {ifAbsent?: boolean}
/** Options of `deleteTrip` (ET-065). `rejectIfOpen`: fails with STORAGE_BUSY if the trip is currently open. */
/** Options for deleting a trip (ET-065). When rejectIfOpen is true (the default), refuses with STORAGE_BUSY if any trip in the group has outcome = 'open'. */
export interface DeleteTripOptions {readonly rejectIfOpen?: boolean;}
export const MAX_EFFECTS = 16;
export const MAX_SAMPLE_BATCH = 3_600;
export const MAX_EVENT_PAGE = 500;
export const MAX_TRIP_PAGE = 100;

/**
 * openAttachedTrip (ET-016 PR-7, J9): a trip opened from a checkpoint job while the game's slot was idle. `nextEventSeq`
 * is the checkpoint's `status.delivery.nextEventSeq` (1 or more, at most the session's committed coverage + 1) and `job`
 * the checkpoint's job configuration in the protocol v1 shape. `effects` may start with the reducer's queued lifecycle
 * effects of earlier trips of the game (`trip.update`, a `trip.close` without an outcome of a trip of an earlier plugin
 * session, whose close carrier is this session and nextEventSeq, and `completeness.add`); then exactly one `trip.open`,
 * whose UUID is the late-attach derivation of this session and nextEventSeq, whose `jobConfiguration` is `this-event`
 * (the job stored by this command), which names no truck or trailer (J22) and which leaves the game with no other open
 * trip; then only `completeness.add` intervals of that trip. The command stores the job as a `checkpoint` configuration keyed UNIQUE(plugin session,
 * nextEventSeq) and the trip with `opened_by` `checkpoint`, in one transaction. It never changes coverage and is never
 * acknowledged. With `observeTripUuid`, this same private command instead records a causally admitted current-job
 * membership for an existing open raw trip: effects must be empty, proof/clock/time are required, and nextEventSeq
 * must follow current coverage. Exact persisted retries are duplicate even after terminal closure; new decisions
 * never associate a closed trip. This operation does not depend on sampling or simulation running.
 */
/** Private captured pause/load boundary; never a fabricated paused sample or a renderer command. */
export interface CapturedEndpoint {
  version: 1; simulation: 'running' | 'paused'; truck: string | null; odometerM: number | null; fuelL: number | null;
  speedMps: number | null; gameClockId: string | null; gameMinutes: string | null; position: {x: number; y: number; z: number} | null;
  previous?: {tripUuid: string; sourceClockId: string; monotonicNs: Uint64};
  running?: CapturedRunning;
}
/** One already-qualified running observation between captured pauses; it is not a history sample. */
export type CapturedRunning = Pick<CapturedEndpoint, 'truck'|'odometerM'|'fuelL'|'speedMps'|'gameClockId'|'gameMinutes'|'position'> & {
  tripUuid: string; pluginSessionId: string; sourceClockId: string; monotonicNs: Uint64; profile: ProfileObservation;
};
export interface AttachInput {pluginSessionId: string; nextEventSeq: Uint64; job: JobConfiguration; effects: TripEffect[]; profile?: ProfileObservation; sourceClockId?: string; monotonicNs?: Uint64;profileChange?:boolean;observeTripUuid?:string;endpoint?:CapturedEndpoint; cargoOpening?: CargoOpening}
export interface CargoOpening {generation: string; cargoId: string; classification: import('../../contracts/src/cargo-classification').CargoClassification | null}
export interface FillCargoClassification extends Omit<CargoOpening, 'classification'> {
  classification: import('../../contracts/src/cargo-classification').CargoClassification;
  game: 'ets2' | 'ats';
  pluginSessionId: string;
  tripUuid: string;
  opening: 'event' | 'checkpoint';
  boundary: Uint64;
}
export type FillCargoResult = 'filled' | 'unchanged' | 'retired';
/**
 * `committed`: the job, trip and intervals were stored. `duplicate`: the session already holds a checkpoint job at this
 * nextEventSeq, such as the same attach retried after a lost answer; nothing is written and the effects are not applied
 * again.
 */
export interface AttachResult {status: 'committed' | 'duplicate'}

/** The most closed pending membership decisions that one resolvePendingMemberships command resolves. */
export const MAX_RESOLVE_MEMBERSHIPS = 8;
/**
 * resolvePendingMemberships (ET-112b2b, schema 9): a later admitted in-process profile proof of a plugin session, captured
 * at `monotonicNs` in `sourceClockId`. `nextEventSeq` is the session's committed coverage + 1. Exactly these five fields.
 */
export interface ResolveMembershipsInput {pluginSessionId: string; nextEventSeq: Uint64; profile: ProfileObservation; sourceClockId: string; monotonicNs: Uint64}
/**
 * `resolved`: this many closed pending decisions became final (joined, root or separate). `none`: nothing was pending,
 * including a replay and any database below schema 9. `remaining` counts the session's closed pending decisions left.
 */
export interface ResolveMembershipsResult {status: 'none' | 'resolved'; resolved: number; remaining: number}

/**
 * History repair (ET-112g): the user-visible values of one logical root, read from its Journal detail. `sources` counts its
 * raw recordings; `deliveredDistanceM` and `revenue` come from its delivery record; `upload` is its source binding and
 * reservation hold state. `accounting`, present only for an engine-1 root, is the status of its distance and fuel.
 */
export interface RepairSummary {
  outcome: TripOutcome; recordingCompleteness: RecordingCompleteness; sources: number;
  distanceM: Available<number>; fuelUsedL: Available<number>;
  accounting?: {distance: JournalQuantityStatus; fuel: JournalQuantityStatus};
  /** The Journal's money totals are marked incomplete (an unresolved rollback, or a cut on the engine-1 path). */
  moneyIncomplete: boolean;
  deliveredDistanceM: Available<number> | null; revenue: Available<{raw: string; sdkType: string}> | null;
  hardMode: {passingChecks: number; failingChecks: number; unknownChecks: number; qualified: boolean} | null;
  upload: {bound: boolean; held: boolean; holdReason: string | null; identity: string | null};
}
/** One owner-attested join of a closed, proof-less singleton segment into the root of its earlier recordings. */
export interface RepairJoinAction {
  kind: 'join'; segmentTripUuid: string; targetTripUuid: string;
  /** SHA-256 of the segment's and the target's rows when the dry run planned the join; any recording into either changes it. */
  fingerprint: string;
  before: {segment: RepairSummary; target: RepairSummary};
  after: RepairSummary;
}
/**
 * ET-112g2: one engine-1 recalculation of a legacy engine-0 root's distance and fuel from its recorded samples, planned
 * after the joins. `logicalTripUuid` is the root's public trip UUID; the fingerprint covers the same rows as a join's.
 */
export interface RepairQuantitiesAction {
  kind: 'quantities'; logicalTripUuid: string; fingerprint: string;
  before: RepairSummary; after: RepairSummary;
}
export type RepairAction = RepairJoinAction | RepairQuantitiesAction;
/**
 * A legacy engine-0 root the dry run does not recalculate: `excluded` by `--exclude`, an `open-member`, more recorded
 * samples than one upgrade replays (`too-large`), no complete reading (`no-truck-evidence`), a recalculation that
 * would leave the shown distance, fuel and money completeness `unchanged`, or engine-1 rows already in the group
 * (`not-engine-0`). An `--exclude` UUID that names no legacy engine-0 root is listed as `unknown-exclude`.
 */
export interface RepairQuantityListing {
  logicalTripUuid: string; reason: 'excluded' | 'open-member' | 'too-large' | 'no-truck-evidence' | 'unchanged' | 'not-engine-0' | 'unknown-exclude';
}
/**
 * A segment the dry run reports without an action: `needs-attestation` (a candidate that needs the owner's evidence),
 * `reconciliation-required` (the segment was published separately and is never joined), `wait` (its decision is still
 * pending), `not-eligible` with the rule's reason, `already-joined`, or `unknown-trip` for an attested UUID.
 */
export interface RepairListing {
  segmentTripUuid: string; targetTripUuid: string | null;
  state: 'needs-attestation' | 'reconciliation-required' | 'wait' | 'not-eligible' | 'already-joined' | 'unknown-trip'; reason: string | null;
}
export const REPAIR_PLAN_FORMAT = 'ets2telemetry-history-repair-1';
/** The dry run's plan file. `confirmation` is the first 8 hex digits of the SHA-256 of the canonical `actions`. */
export interface RepairPlan {
  format: typeof REPAIR_PLAN_FORMAT; databaseUuid: string; schemaVersion: number; createdUtcMs: number; appVersion: string;
  attested: string[]; excluded: string[]; actions: RepairAction[]; listings: RepairListing[]; quantityListings: RepairQuantityListing[]; confirmation: string;
}
/**
 * The outcome of one planned action in its own transaction: `applied`; `already-applied` (the segment is already a member
 * of the target, or the root already on engine 1; nothing written); `stale` (a fingerprinted row changed since the dry
 * run); `differs` (the result is not the planned after-values, rolled back); `refused` (the rules no longer allow the
 * action, such as a bound segment or a root that gained an open member).
 */
export type RepairActionStatus = 'applied' | 'already-applied' | 'stale' | 'differs' | 'refused';
export interface RepairActionResult {status: RepairActionStatus; after: RepairSummary | null}
/** The candidates, the joins and the recalculations the dry run applied to its scratch copy, in order. */
export interface RepairScan {actions: RepairAction[]; listings: RepairListing[]; quantityListings: RepairQuantityListing[]}
/**
 * In-process test hooks and bounds of the history repair: `beforeCommit` runs inside each action's transaction after its
 * change; `quantitySampleLimit` replaces the upgrade's sample bound (UPGRADE_SAMPLE_LIMIT).
 */
export interface RepairOptions {testHooks?: {beforeCommit?: () => void}; quantitySampleLimit?: number}
/** The result file written beside the pre-repair backup: a join by its trips, a recalculation by its root. */
export interface RepairResult {
  format: 'ets2telemetry-history-repair-result-1'; databaseUuid: string; backupFileName: string; confirmation: string; completedUtcMs: number;
  actions: ({segmentTripUuid: string; targetTripUuid: string; status: RepairActionStatus} | {logicalTripUuid: string; status: RepairActionStatus})[];
}
/** A history repair refusal that is not a storage failure; `message` is fixed text. */
export interface RepairRefusal {
  code: 'REPAIR_REFUSED';
  reason: 'plan-invalid' | 'confirmation-mismatch' | 'database-mismatch' | 'working-history-flag' | 'working-history-schema' | 'path-invalid' | 'target-exists';
  /** Set when the refusal came after the pre-repair backup was taken. */
  backupFileName?: string;
  message: string;
}

export type CommitStatus = 'committed' | 'duplicate' | 'conflict' | 'covered';
/**
 * `committed`: the row and its effects were inserted. `duplicate`: the same key already held an identical payload, and
 * effects were not applied again. `conflict`: the key held a different payload; the stored row is kept (protocol v1 §9).
 * `covered`: a gap whose whole range is already inside committed coverage, such as a merged gap record redelivered
 * after an ACK inside it; nothing is stored and its effects are not applied, because rows for that range already exist.
 * `committedThroughEventSeq` is the session's contiguous coverage after the transaction, the input of DurableAckCursor.
 *
 * Gap rows may overlap other gap rows. The producer extends a retained gap record in place, so after an ACK inside it
 * the record is redelivered with a larger range that contains ranges already stored as separate rows (protocol v1 §9).
 * Each row keeps the cause counts of its own message: counts are per message, not additive across overlapping rows.
 * `previouslyCoveredThrough`, returned for every gap commit, is the coverage before this transaction. A stored gap is
 * new information only for (previouslyCoveredThrough, lastEventSeq]. Caller rule: effects supplied with a gap are
 * applied once, when its row is first stored, so derive them only for that suffix. Read committedThrough() right before
 * committing (the single writer keeps it unchanged until the commit) and check it against previouslyCoveredThrough.
 */
export interface CommitResult {status: CommitStatus; committedThroughEventSeq: Uint64; previouslyCoveredThrough?: Uint64}
/**
 * Where a service that starts inside a running plugin session resumes an open trip (docs/trips.md, cold start): the
 * newest stored sample of the trip's session and the running simulation time since it (T17).
 * - `runClock` is null when the session's last event has no source time or another source clock, or when the running
 *   time across the step over that event cannot be read: a stored event on that step without a source time or on
 *   another clock, or more than RESUME_EVENT_LIMIT events after the newest sample before it.
 * - `pendingLoss` is true when a running step between the samples after the session's last event reaches
 *   READING_HOLE_SECONDS, or when more than RESUME_SAMPLE_LIMIT samples follow that event: the stopped service may have
 *   decided a loss there and queued its effects for the next event, which never came.
 * - `loadCheck` is true when the trip has an `opened-at-load` or `save-load` interval, or its session has a
 *   `timers.restart` or `gameTime.regression` event after the trip's opening event: the check of a loaded job at its
 *   outcome uses state that is not stored.
 */
export interface ResumePoint {
  utcMs: number; sourceClockId: string; monotonicNs: Uint64;
  runClock: {clockId: string; running: boolean; markNs: Uint64; runningNs: Uint64} | null;
  loadCheck: boolean; pendingLoss: boolean;
}
export const RESUME_EVENT_LIMIT = 256;
/** Four hours of one-second samples. */
export const RESUME_SAMPLE_LIMIT = 14_400;
/** In-process test hooks of commitEvent, commitGap and appendSamples (ET-015b); never part of a worker message. */
export interface CommitOptions {testHooks?: {beforeCommit?: () => void}}

export interface SessionRecord {
  pluginSessionId: string; game: 'ets2' | 'ats'; origin: Origin; processInstanceId: string; processId: number; windowsSessionId: number;
  protocolMinor: number; telemetryApi: {major: number; minor: number}; gameTelemetry: {major: number; minor: number}; sdkArchive: string;
  gameplayEvents: 'registered' | 'not-supported'; eventTypes: string[]; gameMode: GameMode;
  committedThroughEventSeq: Uint64; firstSeenUtcMs: number;
}
export interface EventRow {
  eventSeq: Uint64; type: string; occurred: unknown; record: unknown; firstRedelivered: boolean; protocolMinor: number; committedUtcMs: number;
}
/**
 * A stored trip. Since ET-016 PR-7 (J9) a trip can open from a checkpoint: `openedBy` is then `checkpoint` and
 * `openedEventSeq` null, and its job comes from that checkpoint (`jobSource` `checkpoint`, `jobConfigurationEventSeq`
 * null, `checkpointJob` its nextEventSeq and values). A trip opened at a job.configured event has `openedBy` and
 * `jobSource` `event`, an `openedEventSeq` and a `jobConfigurationEventSeq`, and `checkpointJob` null.
 */
export interface TripRecord {
  profileScope?:string;isHardMode: boolean; hardModeDetails: HardModeDetails | null;
  tripUuid: string; pluginSessionId: string; game: 'ets2' | 'ats'; gameMode: Pick<GameMode, 'mode' | 'method' | 'confidence'>; gameModeAmbiguous: boolean;
  jobSource: 'event' | 'checkpoint'; jobConfigurationEventSeq: Uint64 | null; checkpointJob: {nextEventSeq: Uint64; values: JobConfiguration} | null;
  truckConfigurationEventSeq: Uint64 | null; trailerConfigurationEventSeqs: Uint64[];
  openedBy: 'event' | 'checkpoint'; openedEventSeq: Uint64 | null; outcome: TripOutcome; outcomeEventSeq: Uint64 | null; closeReason: CloseReason | null;
  recordingCompleteness: RecordingCompleteness; startedUtcMs: number; endedUtcMs: number | null; observedDistanceM: Available<number>;
  /** Litres (S-1, schema version 2); `not-observed` until the trip's first fuel update. */
  fuelUsedL: Available<number>;
  createdUtcMs: number; updatedUtcMs: number;
}
export interface StorageInfo {
  schemaVersion: number; databaseUuid: string; purpose: Purpose; acceptedOrigin: Origin; durability: Durability;
  pageSize: number; pageCount: number; freelistCount: number;
}
/** Journal reads (ET-016 PR-2, J5): the query and page types live in the shared journal contract. */
export type {
  JournalEventPage, JournalIntervalPage, JournalPageQuery, JournalTripDetail, JournalTripPage, JournalTripsQuery
} from '../../contracts/src/journal';
/**
 * ET-016 review pass 1: the error of one journal command whose well-framed answer broke the journal contract. Only the
 * client produces it, for that command alone, and keeps running. It is not a StorageErrorCode: commits, sample appends,
 * the durable sink and the recording status never see it, and a worker cannot send it.
 */
export interface JournalAnswerError {code: 'JOURNAL_ANSWER_INVALID'; retryable: false; message: string}
export const JOURNAL_ANSWER_INVALID: Readonly<JournalAnswerError> = Object.freeze({code: 'JOURNAL_ANSWER_INVALID', retryable: false,
  message: 'The storage worker returned a journal page that does not match the journal contract.'});
/** The result of a journal command: a storage Result, or JOURNAL_ANSWER_INVALID for a page that broke the contract. */
export type JournalResult<T> = {ok: true; value: T} | {ok: false; error: StorageError | JournalAnswerError};
export type {UploadProjectionBegin, UploadProjectionPreparation, UploadProjection, UploadProjectionPage, UploadProjectionPageQuery} from './upload-projection';

export type * from './upload-sync';
export type * from './qualification';
