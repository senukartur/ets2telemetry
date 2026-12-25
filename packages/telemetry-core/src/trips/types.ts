// Trip reducer inputs, state and results (ET-014). Everything is plain data: uint64 values stay decimal strings, and
// the state survives structured cloning and JSON. Effects use the storage TripEffect contract, imported as types only
// from packages/storage/src/api.ts (T2); see docs/trips.md.
import type {Available, Currency, GameMode, JobConfiguration, Money, ServerMessage, Uint64} from '../../../contracts/src/protocol-v1';
import type {RecordingCompleteness, TripEffect, TripOutcome, CloseReason} from '../../../storage/src/api';
import type {StepSample} from '../derived';
import type {GameTimeWindow, ReadingPoint, RoadsidePause, RunClock, TransferMark, TripAccounting} from './accounting';

export type {RecordingCompleteness, TripEffect};
/** Equals storage's MAX_EFFECTS (tests/unit/trip-reducer.test.ts checks it): the most effects one commit may carry. */
export const MAX_EFFECTS = 16;
/** T18: at most this many annotations per commit; the rest wait, in order, for later commits of the same game. */
export const MAX_ANNOTATIONS_PER_COMMIT = 8;

export type TripGame = 'ets2' | 'ats';
export type WelcomeMessage = Extract<ServerMessage, {kind: 'welcome'}>;
export type CheckpointMessage = Extract<ServerMessage, {kind: 'checkpoint'}>;
export type EventMessage = Extract<ServerMessage, {kind: 'event'}>;
export type GapMessage = Extract<ServerMessage, {kind: 'gap'}>;
export type GameModeEvidence = Pick<GameMode, 'mode' | 'method' | 'confidence'>;
/**
 * A stored open trip of the welcome's game, supplied at a session input for a session the reducer does not know yet
 * (a cold start, ET-015a). A trip of another plugin session is closed with reason `restart` (T11). A trip of the same
 * session resumes, partial, because the consumer was not running for part of it: active, or awaiting its outcome. `jobKey` is
 * `jobKey()` of the trip's stored job configuration (its job.configured event, or the checkpoint job of a late-attach
 * trip, J9); null when it cannot be rebuilt, so no later job matches it.
 * `lastObservedUtcMs` is the label of the trip session's last stored item, the lower bound of a restart close.
 * `observedDistanceM` is the trip's stored observed distance when it is available; a resumed trip accumulates from it.
 * `fuelUsedL` is the trip's stored fuel used when it is available; a resumed trip accumulates fuel used from it (J8).
 * `awaitingOutcome` is true when the trip's job was cleared before the stop: the session's last stored `job.configured`
 * or `job.cleared` event after the trip's opening event (`openedEventSeq`, which can follow the job configuration, for
 * example for a reload trip) is a `job.cleared`. The trip then resumes awaiting its outcome and counts no distance.
 */
export interface TripSeed {
  profileScope?:string; tripUuid: string; pluginSessionId: string; game: TripGame; jobKey: string | null;
  startedUtcMs: number; recordingCompleteness: RecordingCompleteness; lastObservedUtcMs?: number; observedDistanceM?: number; fuelUsedL?: number;
  /** Newest v1 configuration revision witnessed by a stored event at or after opening the trip. */
  configurationRevision?: Uint64;
  awaitingOutcome?: boolean;
  /**
   * The session's newest stored reading and the running simulation since it (storage `resumePoint`). Without it a
   * resumed trip cannot tell how long the service was away, so the restart is a loss. `loadCheck`: the trip waits for a
   * load or reload check whose state the stopped service did not store. `pendingLoss`: the stopped service may have
   * decided a loss that it had not stored yet. Either makes the restart a loss too.
   */
  resume?: {utcMs: number; monotonicNs: Uint64; clockId: string; runClock: RunClock | null; loadCheck: boolean; pendingLoss: boolean};
}

/**
 * One reducer input. `event` and `gap` are commit carriers: their effects go into the storage commit of that message.
 * `coveredThrough` is the session's committed coverage read right before that commit (docs/storage.md, caller rule);
 * for `session` it is the coverage that upsertSession returned. `receivedUtcMs` is the consumer's UTC label at receipt,
 * used only when the session has no earlier label. `reading` is one normalized state of the current connection (the
 * checkpoint's and each snapshot's), in stream order with the events; `utcMs` is its capture UTC label. Readings are
 * not commit carriers: what they decide waits for the game's next carrier (T16, T17).
 *
 * ET-016 PR-7 (J9): a checkpoint's optional `receivedUtcMs` is its receipt label, the start label of a late-attach trip
 * when the checkpoint has no capture UTC label and the session none yet. `attach` opens the pending late-attach trip of
 * the current connection once `pendingAttach()` reports it; its effects belong to the storage command openAttachedTrip,
 * never to an event or gap commit. Its `receivedUtcMs` is the last fallback of the start label.
 */
export type TripInput =
  | {kind: 'session'; welcome: WelcomeMessage; coveredThrough: Uint64; openTrips: TripSeed[]}
  | {kind: 'checkpoint'; message: CheckpointMessage; receivedUtcMs?: number; staleJob?: boolean}
  | {kind: 'attach'; receivedUtcMs: number}
  | {kind: 'event'; message: EventMessage; coveredThrough: Uint64; receivedUtcMs: number}
  | {kind: 'gap'; message: GapMessage; coveredThrough: Uint64; receivedUtcMs: number}
  | {kind: 'reading'; sample: StepSample & {utcMs?: number}; currentJob?: JobConfiguration | null; profileScope?:string}
  | {kind: 'disconnected'};

/**
 * `ORDER_VIOLATION`: an eventSeq or gap start beyond the next expected eventSeq, an item stepped while a late-attach trip
 * is due and not yet opened, or an `attach` input with none due. `COVERAGE_MISMATCH`: the caller's committed coverage
 * differs from what the reducer has processed. `UNKNOWN_SESSION`: an item or checkpoint of a session that is not the
 * current connection's session. All three fail closed: the state is unchanged.
 */
export type TripErrorCode = 'ORDER_VIOLATION' | 'COVERAGE_MISMATCH' | 'UNKNOWN_SESSION';
/**
 * Why a connection loss within a plugin session was recorded as `not-connected` instead of a short one without losses
 * (docs/trips.md, short connection losses). Diagnostics only: no effect, interval or completeness depends on it.
 */
export type ReconnectRefusal = 'no-earlier-reading' | 'load-check' | 'pending-loss' | 'source-clock-changed' | 'checkpoint-coverage' | 'event-before-reading' | 'event-time' | 'event-gap' | 'running-time';
/** `connection` names the refused connection: stepping the same welcome again, after a restored state, gives the same value. */
export interface RefusedReconnect {reason: ReconnectRefusal; connection: string}
/** `reconnectRefused` is present only on the step that decided a refusal for the open trip. */
export type TripStepResult = {ok: true; state: TripState; effects: TripEffect[]; reconnectRefused?: RefusedReconnect} | {ok: false; code: TripErrorCode};

/** Phases of an open trip. With no open trip the game slot is idle. */
export type TripPhase = 'active' | 'awaiting-outcome' | 'reload-check';
/**
 * Whether the session is inside a load: `loading` from the session start until its first `simulation.started` (O1),
 * and again after `timers.restart` until the next start. A `gameTime.regression` never starts a load, because it
 * follows the start of the load it ends (O10): it leaves the state unchanged, or sets `running` when it occurred while
 * running. `unknown` after a gap or when the reducer joins a session that already has committed events.
 */
export type LoadState = 'loading' | 'running' | 'unknown';

/** Exact sums of raw money by currency (status, code and source), never converted or netted. */
export interface MoneyTally {currency: Currency; sdkType: Money['sdkType']; total: string; count: number}
export interface MoneyTotals {byCurrency: MoneyTally[]; unavailable: number}

export interface OpenTrip {
  profileScope?:string;
  tripUuid: string; pluginSessionId: string; jobKey: string | null; jobEventSeq: Uint64 | null;
  phase: TripPhase;
  /** The identical job re-send that started a reload check (T8). */
  reloadEventSeq: Uint64 | null;
  /**
   * The load window after opening: until the first `simulation.started` (`before-start`) and for the next event other
   * than `source.gameMode` after it (`after-start`). Mode notifications preserve this window. A timer restart or
   * game-time regression inside it is the load that restored this job, not a discontinuity of it (O1, O10);
   * an outcome before the start is ambiguous (T14).
   */
  loadCheck: 'before-start' | 'after-start' | null;
  /** A loaded job needs its delivery to corroborate its start (loadedStartCorroborated) before a complete close. */
  loadCoverage: boolean;
  completeness: RecordingCompleteness; gameMode: GameModeEvidence; gameModeAmbiguous: boolean;
  startedUtcMs: number; startedMonotonicNs: Uint64 | null; clockId: string | null;
  market: Available<string> | null; cargoLoaded: Available<boolean> | null;
  /** Value keys of the truck and of each trailer slot the trip references, to tell a change from a re-send. */
  truckKey: string | null; trailerKeys: (string | null)[];
  plannedDistance: Available<number> | null; expectedIncome: Available<Money> | null;
  fines: MoneyTotals; finesBeforeLoaded: MoneyTotals; tolls: MoneyTotals; transfers: MoneyTotals;
  /** Observed distance, fuel used and refuels from readings (T16). */
  accounting: TripAccounting;
}
export interface ClosedTrip extends Omit<OpenTrip, 'phase' | 'reloadEventSeq' | 'loadCheck'> {
  outcome: Exclude<TripOutcome, 'open'>; closeReason: CloseReason; endedUtcMs: number; endedMonotonicNs: Uint64 | null;
  revenue: Available<Money> | null; penalty: Available<Money> | null; deliveredDistance: Available<number> | null;
}
export interface ConfigurationRef {eventSeq: Uint64; key: string}
/**
 * ET-016 PR-7 (J9): a late-attach trip decided by the current connection's checkpoint, which showed job `job` (key
 * `key`) while the game's slot was idle. It opens once the session's processed point reaches `nextEventSeq − 1`, so the
 * retained events replayed after the checkpoint are stepped first. The other values describe the checkpoint, where the
 * trip starts: its UTC label (capture label, else the session's last label, else the receipt label; null without any),
 * capture time and clock, game mode and simulation state. `configurationRevision` is the checkpoint state's
 * `configuration.revision`: a replayed event with a newer revision proves that the state lagged the replayed events and
 * may show a job that had already ended (docs/trips.md, stale checkpoints).
 */
export interface PendingAttach {
  nextEventSeq: Uint64; key: string; job: JobConfiguration; labelUtcMs: number | null; monotonicNs: Uint64; clockId: string;
  gameMode: GameModeEvidence; simulation: 'running' | 'paused' | 'unavailable'; configurationRevision: Uint64;
}
/** What an `attach` input will store: openAttachedTrip's session, checkpoint key and job (docs/storage.md). */
export interface AttachRequest {pluginSessionId: string; nextEventSeq: Uint64; job: JobConfiguration; profileChange?:boolean}
export interface SessionState {
  /** Before the first v1.7 checkpoint's replay drains, track evidence of a new job, never a loaded one. */
  firstReplay?: {through: Uint64; interrupted?: boolean; started: boolean; idle: boolean; endNs: Uint64; read: ReadingPoint | null};
  emptyJobObserved?: boolean; hasStarted?: boolean; prestartBlocked?: boolean; initialTimerSeen?: boolean;
  profileScope?:string; profileChangePending?:boolean;
  pluginSessionId: string; game: TripGame; processedThrough: Uint64; load: LoadState; gameMode: GameModeEvidence;
  clockId: string | null; lastUtcMs: number | null; lastMonotonicNs: Uint64 | null;
  truck: ConfigurationRef | null; trailers: (ConfigurationRef | null)[];
  /**
   * A job that is known or likely active but that no trip tracks: a checkpoint job seen while idle until its late-attach
   * trip opens (J9), or the job of a trip a gap closed before its clear or outcome. Gameplay events meanwhile are
   * ambiguous, never free driving (DESIGN-DECISIONS.md, October 13, 2026). Cleared by `job.cleared`, an outcome or a
   * new trip; a later checkpoint while idle replaces or clears it, and a new plugin session starts with none. A
   * checkpoint job applies only from `attachedFromEventSeq` on, so a replayed clear or outcome below it does not end
   * it, unless its configuration revision proves that the checkpoint's state lagged the replay (docs/trips.md, stale
   * checkpoints).
   */
  untrackedJob: {key: string; source: 'checkpoint' | 'gap' | 'recovery'} | null;
  /** The current connection's late-attach trip still to open (J9); null when none is pending. */
  pendingAttach: PendingAttach | null;
  checkpointJob?: PendingAttach | null;
  /**
   * The current connection's checkpoint `nextEventSeq`. Events below it are replayed from the producer's retention: they
   * happened before the consumer attached (protocol v1 §7, §9). Null before the connection's checkpoint.
   */
  attachedFromEventSeq: Uint64 | null;
  /** The connection loss that started when the last connection of this session ended; null while connected. */
  disconnected: ConnectionLoss | null;
  /** The current connection's last reading; null before its first. Only a short connection loss is bridged (T16). */
  lastReading: ReadingPoint | null;
  /** The source time of the current connection's first reading: waiting reading holes from before it belong to an earlier connection. */
  connectionSinceNs: string | null;
  /** The session's last ferry or train event, which labels a jump next to it a crossing (T17). */
  lastTransfer: TransferMark | null;
  /** Running simulation time since the current connection's last reading, for reading holes (T17). */
  runClock: RunClock | null;
  /** Live pause and resume evidence, consumed by the first running reading or retired by a boundary. */
  roadsidePause?: RoadsidePause;
  /**
   * The last reading with an odometer, a position and a speed. A truck configuration empties them until its pause ends,
   * so a stop across that pause is proven from here.
   */
  stopReading?: ReadingPoint;
  /** The trip whose cargo was loaded since the last running reading: that pickup explains its game-time jump up to the next one. */
  cargoLoading?: string;
  /** Recent game-time readings of the current connection, for game-time jumps spread over many readings (T17). */
  gameTimeWindow: GameTimeWindow | null;
  /**
   * A game-time jump still holds at the last reading: the trip it was annotated on, if any, and the reading where it last
   * grew (its annotation grows only by advances faster than the jump rate from there).
   */
  jumpEpisode: {tripUuid: string | null; lastNs: string; lastMinutes: string} | null;
  /**
   * After a loss recorded before the new connection's first reading: the reading before the disconnection. The first
   * reading records the odometer change in the not-connected interval while that interval still waits to be sent.
   */
  bridge: {tripUuid: string; before: ReadingPoint | null} | null;
  /** The connection loss this connection ended, until its first reading and the events retained meanwhile were stepped. */
  reconnect: PendingReconnect | null;
  /** Set only inside a step: stepTrip moves it to the step's result, so no returned state carries it. */
  reconnectRefused?: RefusedReconnect;
  simulation: 'running' | 'paused' | 'unavailable';
}
/**
 * A connection loss within one plugin session. `utcMs`, `monotonicNs` and `clockId` are the last item before it. A loss that
 * is still undecided when the next connection ends goes on with its own start.
 */
export interface ConnectionLoss {
  utcMs: number | null; monotonicNs: Uint64 | null; clockId: string | null;
  /** The trip open during the loss, null while idle. A retained event can close it or open the next one. */
  tripUuid: string | null;
  /** The retained job configuration that opened `tripUuid` during the loss, null when the trip was open before it. */
  openedEventSeq: Uint64 | null;
  /** The last reading before the loss. The step from it counts only when the trip was active then and stayed so. */
  reading: ReadingPoint | null; active: boolean;
  /** The trip's running simulation time since its last reading, or since it opened during the loss; null without a reading. */
  runClock: RunClock | null;
  undecided: boolean;
  /** The service restarted during the loss: its trip resumed from storage, with no reading kept. */
  restart?: boolean;
}
export interface PendingReconnect extends ConnectionLoss {
  runClock: RunClock;
  /** The source time of the new connection's welcome. */
  endNs: Uint64;
  /** The last eventSeq before the checkpoint's nextEventSeq; null before the checkpoint. */
  through: Uint64 | null;
  /** The new connection's first reading. */
  read: ReadingPoint | null;
}
/** The last trip closed without an outcome, so an identical job opened next is marked as a continuation, never merged. */
export interface ContinuationCandidate {tripUuid: string; jobKey: string | null; cause: string}
export interface GameSlot {
  sessionId: string | null; trip: OpenTrip | null; lastClosed: ClosedTrip | null; continuation: ContinuationCandidate | null;
  /** Lifecycle effects decided outside a commit carrier (session changes), in order; never `this-event` references. */
  pending: TripEffect[];
  /** Annotation effects deferred by the per-commit cap, in order. */
  pendingAnnotations: TripEffect[];
}
export interface TripState {
  version: 1;
  /** The plugin session of the current connection, or null between connections. */
  connection: string | null;
  sessions: Record<string, SessionState>;
  games: Record<TripGame, GameSlot>;
}
