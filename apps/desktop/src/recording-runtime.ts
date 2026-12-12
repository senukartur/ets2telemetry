import type {ProfileObservation} from '../../../packages/telemetry-core/src/trips/continuation';
// The recording runtime of the telemetry service (ET-015a R3, R10, R14; ET-015c G13, G14, G20): the recording plan,
// the history or recording-target database, the trip recorder and the protocol v1 ingestion, wired exactly as the
// service runs them, their three shutdown steps and the recording status they report (ET-015c G3-G5). telemetry-service.ts
// owns the process, the parent port, v0
// ingestion, captures and the storage probe, and uses this module for everything that records. The storage suite drives
// the same wiring in process with the real or the fault storage worker (tests/storage/recording-runtime.test.ts).
// Node-safe: it never loads native SQLite; the database lives in the storage worker that `createWorker` starts. See
// docs/telemetry-service-v1.md#service-wiring.
import type {HardModeDetails, HardModeObservation} from '../../../packages/contracts/src/hard-mode';
import type {RecordingHealth, SourceSelection} from '../../../packages/contracts/src';
import type {StorageClient, StorageWorkerHandle} from '../../../packages/storage/src/client';
import type {DiagnosticFacts} from './diagnostics';
import {HistoryStorage, HISTORY_CLOSE_BUDGET_MS, HISTORY_STORAGE_STEP_NAME, recorderClient, type HistoryStorageOptions} from './history-storage';
import {recordingPlan, type RecordingPlan} from './recording-policy';
import {addLosses, deriveRecordingStatus, RecordingStatusPublisher, ZERO_LOSSES, type RecordingStatusTimers} from './recording-status';
import type {ShutdownSequence} from './shutdown-sequence';
import {reconnectRefusalLog, TripRecorderSink, type TripRecorderOptions} from './trip-recorder';
import {V1Ingestion, type V1IngestionOptions, type V1SourceState} from './v1-ingestion';
import type {ProfileObserverStatus} from './profile-observation';
import path from 'node:path';
import {dataPaths} from './paths';
import {EmergencyDelivery} from './emergency-delivery';
import {EmergencyJournal} from './emergency-journal';

/** Budget of the `v1-ingestion` step in the `intake` shutdown phase. */
export const V1_INTAKE_BUDGET_MS = 1000;
/** Budget of the `recording-flush` step, the only step of the `flush` shutdown phase. */
export const RECORDING_FLUSH_BUDGET_MS = 500;

/** Ingestion options a test may set; the wiring (sources, sink, selections, readiness, diagnostics, state) stays the runtime's. */
export type RecordingIngestionOverrides = Omit<V1IngestionOptions, 'connect' | 'connectGame' | 'broker' | 'sink' | 'delivery' | 'durableSelections' | 'durableReady' | 'diagnose' | 'onState' | 'onHealthy'>;

export interface RecordingRuntimeOptions {
  /** The service environment; only ETS2TELEMETRY_RECORDING is read (recording-policy.ts). */
  env: Readonly<Record<string, string | undefined>>;
  /** GAME_HISTORY_RECORDING in production. */
  gameHistory: boolean;
  /** Use separate on-disk intake for the supported recording target. */
  emergencyJournal?: 'game' | 'test';
  /** The service's LOCALAPPDATA; the database path is derived from it at start. */
  localAppData: string | undefined;
  /** Fixed codes and numbers only. */
  log: (event: string, detail?: unknown, facts?: DiagnosticFacts) => void;
  /** Starts the storage worker of the database; the service passes the physical worker beside its bundle. */
  createWorker: () => StorageWorkerHandle;
  /** The native broker in v1 mode for game selections. */
  connectGame?: V1IngestionOptions['connectGame'];
  /** Fixture sockets for synthetic or replay endpoints; `net.connect` when omitted. */
  connect?: V1IngestionOptions['connect'];
  /** Every v1 source state change. */
  onV1State: (state: V1SourceState) => void;
  /** The active v1 connection's E9 health boundary for coordinated game recovery. */
  onV1Healthy?: V1IngestionOptions['onHealthy'];
  /** Tests only: bounds, timers and clocks of the ingestion and its pipeline. */
  ingestionOverrides?: RecordingIngestionOverrides;
  /** Tests only: the stamped application version and timing overrides of the database. */
  historyOverrides?: Pick<HistoryStorageOptions, 'appVersion' | 'closeGraceMs' | 'reopenBackoffMs' | 'maxReopenAttempts' | 'timers'>;
  /** ET-015c (G4, G5): every recording status to send to main, from `start()` until `stopStatus()`. */
  onRecordingStatus?: (status: RecordingHealth) => void;
  /** Tests only: the coalescing interval (G5) and timers of the recording status; 250 ms and the system timers by default. */
  profileEvidence?: () => ProfileObservation | undefined;
  profileStatus?: () => ProfileObserverStatus;
  hardModeEvidence?: () => HardModeObservation;
  onHardModeTrip?: (details: HardModeDetails | null) => void;
  cargoLookup?: TripRecorderOptions['cargoLookup'];
  statusOverrides?: {intervalMs?: number; timers?: RecordingStatusTimers};
}

export interface RecordingRuntime {
  observeHardMode(game: 'ets2' | 'ats', observation: HardModeObservation): void;
  readonly plan: RecordingPlan;
  readonly v1: V1Ingestion;
  readonly history: HistoryStorage;
  /** Opens the database without waiting for it and sends the first recording status; live telemetry never depends on storage. */
  start(): void;
  /** Registers `v1-ingestion` (intake), `recording-flush` (flush) and `history-storage` (storage). */
  register(shutdown: Pick<ShutdownSequence, 'register'>): void;
  /** ET-015c (G3): the recording status now. */
  recordingStatus(): RecordingHealth;
  /** ET-015c: sends no further recording status; the service calls it when its orderly stop begins. */
  stopStatus(): void;
}

/**
 * Builds the service's recording wiring from its environment (R3). Game selections stay live-only while `gameHistory`
 * is false. Only ETS2TELEMETRY_RECORDING=synthetic:<name>|replay:<name> constructs the trip recorder, over a database in
 * the synthetic directory that replaces history, and makes only the matching selection durable. A direct SQLite
 * connection waits for the database. Emergency intake waits only for its own journal.
 * ET-015c (G3-G5): the database, the ingestion, its pipeline's retry code and the recorder report their changes, and the
 * derived recording status goes to `onRecordingStatus`, coalesced by RecordingStatusPublisher. Without a recorder it is
 * always `disabled`.
 */
export function createRecordingRuntime(options: RecordingRuntimeOptions): RecordingRuntime {
  const {log} = options;
  const plan = recordingPlan(options.env, {gameHistory: options.gameHistory, log: event => log(event)});
  // ET-015c (G5): every input of the recording status reports its changes here.
  const changed = () => status.changed();
  const onReconnectRefused = reconnectRefusalLog(facts => log('V1_RECONNECT_UNVERIFIED', undefined, facts));
  // Before the database opens, the recorder's storage requests answer STORAGE_CLOSED.
  const createRecorder = (client?: StorageClient) => {
    // Once bound, work from this recorder can only reach its own worker generation.
    let bound = client;
    return new TripRecorderSink(recorderClient({get client() {return bound ??= history.client;}}), {
      onChange: changed, onReconnectRefused,
      profileEvidence: options.profileEvidence, profileStatus: options.profileStatus,
      hardModeEvidence: options.hardModeEvidence, onHardModeTrip: options.onHardModeTrip, cargoLookup: options.cargoLookup
    });
  };
  let recorder = plan.durableSelections.length ? createRecorder() : undefined;
  let retiredLosses = ZERO_LOSSES;
  let emergency: EmergencyDelivery | undefined;
  const local = options.localAppData;
  const journalEnabled = options.emergencyJournal === 'game' && plan.database.purpose === 'history'
    || options.emergencyJournal === 'test' && plan.database.purpose !== 'history';
  const journal = journalEnabled && recorder && local && path.isAbsolute(local)
    ? new EmergencyJournal(path.join(dataPaths(local).emergencyJournal,
      plan.database.purpose === 'history' ? 'history' : `${plan.database.purpose}-${plan.database.name}`),
    plan.database.purpose === 'history' ? 'game' : plan.database.purpose) : undefined;
  // The selection that was recording or paused (durable delivery active, fresh v1 data) since it was selected: G3 rule 8.
  let recorded: SourceSelection | undefined;
  const v1 = new V1Ingestion({
    ...(options.connectGame ? {connectGame: options.connectGame} : {}),
    ...(options.connect ? {connect: options.connect} : {}),
    diagnose: (event, facts) => log(event, undefined, facts),
    onHealthy: options.onV1Healthy,
    onState: state => {
      if (recorded !== state.selection) recorded = state.durable.state === 'active' && (state.status === 'connected' || state.status === 'paused') ? state.selection : undefined;
      options.onV1State(state); if (recorder) changed();
    },
    ...(recorder ? {durableSelections: plan.durableSelections, durableReady: () => Boolean(journal) || history.state === 'open'} : {}),
    ...(!journal && recorder ? {sink: recorder} : {}),
    ...(journal ? {delivery: (report: () => void) => emergency = new EmergencyDelivery(journal, () => history.client, client => {
      retiredLosses = addLosses(retiredLosses, recorder!.losses());
      return recorder = createRecorder(client);
    }, report, () => v1.durableAvailabilityChanged(), (event, facts) => log(event, undefined, facts))} : {}),
    ...options.ingestionOverrides
  });
  // The durable history database (ET-013, OD-2), or the recording target that replaces it.
  let recovering = false;
  const history: HistoryStorage = new HistoryStorage({localAppData: options.localAppData, log, createWorker: options.createWorker,
    target: plan.database, emergencyRecovery: Boolean(emergency), ...(recorder ? {
      onOpened: () => {
        if (emergency) { emergency.storageChanged(); return; }
        if (!recovering) { v1.durableAvailabilityChanged(); return; }
        recovering = false;
        const client = history.client;
        void v1.resumeStorage(() => {
          retiredLosses = addLosses(retiredLosses, recorder!.losses());
          return recorder = createRecorder(client);
        }, () => history.client === client);
      },
      onRuntimeTimeout: () => { if (!emergency) { recovering = true; v1.suspendStorage(); } },
      onStateChange: changed
    } : {}), ...options.historyOverrides});
  /** G3: the status from the current state of the database, the ingestion, its pipeline and the recorder. */
  const recordingStatus = (): RecordingHealth => {
    if (!recorder) return {state: 'disabled'};
    const current = v1.current, game = current.observation?.source.game;
    const delivery = emergency?.status;
    return deriveRecordingStatus({recorder: true, target: plan.database.purpose,
      history: {state: history.state, code: history.failureCode, recovering: history.recovering},
      durableSelections: plan.durableSelections, v1: current, retryCode: v1.durableRetryCode ?? null, recorded: recorded === current.selection,
      buffered: emergency?.buffered, journalFailure: delivery?.state === 'failed' && delivery.code !== 'ACK_AHEAD_OF_STORAGE' ? delivery.code : undefined,
      losses: addLosses(retiredLosses, recorder.losses()), trip: game ? recorder.tripSummary(game) : null});
  };
  const status = new RecordingStatusPublisher(recordingStatus, next => options.onRecordingStatus?.(next), options.statusOverrides);
  return {
    plan, v1, history, recordingStatus, observeHardMode: (game, observation) => recorder?.observeHardMode(game, observation),
    start: () => {
      history.start();
      status.start();
      if (emergency) void emergency.start();
    },
    stopStatus: () => status.close(),
    register: shutdown => {
      // Ends the v1 source and waits for its broker process; nothing is acknowledged afterwards (R14).
      shutdown.register('intake', {name: 'v1-ingestion', budgetMs: V1_INTAKE_BUDGET_MS, run: () => v1.stopSource()});
      // Drops queued durable work and waits for the one storage command in flight before the database closes (R14); then,
      // unless durable delivery failed, writes the pending one-second samples (ET-015b, H11).
      shutdown.register('flush', {name: 'recording-flush', budgetMs: RECORDING_FLUSH_BUDGET_MS, run: async () => {await v1.flush(); await recorder?.flushHardMode();}});
      shutdown.register('storage', {name: HISTORY_STORAGE_STEP_NAME, budgetMs: HISTORY_CLOSE_BUDGET_MS, run: context => history.close(context?.graceMs)});
    }
  };
}
