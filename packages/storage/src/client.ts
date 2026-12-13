import type {ResumePoint, TrailerBaselineInput} from './api';
import type {CargoOpening, FillCargoClassification, FillCargoResult} from './api';
import {QUALIFICATION_COMMAND_NAMES,isQualificationCommand,type QualificationCommands} from './qualification';
import {UPLOAD_SYNC_NAMES,isUploadSyncRequest,type UploadSyncCommands} from './upload-sync';
import type {ProfileObservation} from '../../telemetry-core/src/trips/continuation';
import type {HardModeObservation} from '../../contracts/src/hard-mode';
// The telemetry service's handle on the storage worker (ET-013). Node-safe: it never loads native SQLite; the worker
// owns the one connection. Commands are sent one at a time with monotonic request ids, each bounded by a deadline.
// A worker failure, a missed deadline or a malformed response fails the client closed: the command in flight and every
// queued command get an error, later commands fail at once, and no success is reported afterwards. See docs/storage.md.
import {cpus} from 'node:os';
import type {Worker} from 'node:worker_threads';
import type {
  AttachInput, AttachResult, CommitResult, CompletenessInterval, CompletenessOptions, DeleteTripOptions, EventRow, JournalEventPage, JournalResult, JournalIntervalPage, JournalPageQuery, JournalTripDetail, JournalTripPage, JournalTripsQuery,
  OpenSummary, ResolveMembershipsInput, ResolveMembershipsResult, Result, SampleAppendOptions, SampleAppendResult, SampleInput, SampleRecord, SessionRecord, StorageError, StorageErrorCode, StorageInfo, TripEffect, TripList,
  TripPage, TripRecord, Uint64
} from './api';
import {storageError} from './errors';
import type {UploadProjectionBegin, UploadProjectionPageQuery} from './upload-projection';
import type {WorkerActivity, WorkerProgress} from './worker/progress';
import {parseResponse, type CommandName, type CommandValue, type JournalCommandName, type StorageCommand, type StorageRequest, type WorkerOpenOptions} from './worker/protocol';

/** Deadline of one command after it was sent to the worker. */
export const COMMAND_DEADLINE_MS = 10_000;
/** Deadline of `open`, which can include a verified pre-migration backup and the migration of a large database. */
export const OPEN_DEADLINE_MS = 120_000;
/** Commands waiting behind the one in flight; one more is refused with STORAGE_BUSY. */
export const MAX_QUEUED_COMMANDS = 64;
/** Default wait for an orderly close (in-flight command, close, thread exit) before the worker is terminated. */
export const CLOSE_GRACE_MS = 2_000;

/** The worker as the client sees it; `workerHandle` adapts a worker_threads Worker. */
export interface StorageWorkerHandle {
  postMessage(message: StorageRequest): void;
  onMessage(listener: (message: unknown) => void): void;
  onError(listener: (error: unknown) => void): void;
  onExit(listener: (code: number) => void): void;
  terminate(): Promise<unknown>;
  /** What the worker is doing with a request, read without its help. Absent when the worker does not report it. */
  activity?(request: number): WorkerActivity;
}
/**
 * Why a command missed its deadline, in fixed codes and numbers. `queueMs` is the wait behind earlier commands, which the
 * deadline excludes. `cpuMs` is the CPU time of the whole service process during `elapsedMs`. `systemIdlePercent` is the
 * idle share of all processors in the second half of the deadline; null when this thread ran too late to observe it.
 */
export type CommandStall = Readonly<{command: CommandName; queueMs: number; elapsedMs: number; cpuMs: number; systemIdlePercent: number | null} & Partial<WorkerActivity>>;
/** `setImmediate` runs a callback after the event loop's next poll phase, which delivers the I/O that arrived before it. */
export interface ClientTimers {
  setTimeout(callback: () => void, milliseconds: number): unknown; clearTimeout(handle: unknown): void;
  setImmediate(callback: () => void): unknown; clearImmediate(handle: unknown): void;
}
export interface StorageClientOptions {
  timers?: ClientTimers; commandDeadlineMs?: number; openDeadlineMs?: number; closeGraceMs?: number; maxQueued?: number;
  /** Called once on worker failure with the reported error, the fixed name of any command in flight and, for a missed deadline, its timing. */
  onFailure?: (error: StorageError, command?: CommandName, stall?: CommandStall) => void;
  /**
   * Called when a journal answer broke the journal contract (ET-016): that command got JOURNAL_ANSWER_INVALID and the
   * client keeps running. The fact is the command name only; the owner logs it as a fixed code. It is called after the
   * command resolved and the next queued command was sent; anything it throws is ignored.
   */
  onJournalAnswerInvalid?: (facts: {command: JournalCommandName}) => void;
}
export type ClientState = 'running' | 'closing' | 'closed' | 'failed';

const systemTimers: ClientTimers = {
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setImmediate: callback => setImmediate(callback),
  clearImmediate: handle => clearImmediate(handle as ReturnType<typeof setImmediate>)
};

/** `progress` must be the one whose buffer the worker got in its workerData. */
export function workerHandle(worker: Worker, progress?: WorkerProgress): StorageWorkerHandle {
  return {
    postMessage: message => worker.postMessage(message),
    onMessage: listener => { worker.on('message', listener); },
    onError: listener => { worker.on('error', listener); },
    onExit: listener => { worker.on('exit', listener); },
    terminate: () => worker.terminate(),
    ...(progress ? {activity: (request: number) => progress.activity(request)} : {})
  };
}

interface Pending {command: StorageCommand; queuedAt: number; resolve: (result: Result<unknown> | JournalResult<unknown>) => void}
interface InFlight extends Pending {id: number; timer: unknown; halfway: unknown; sentAt: number; cpu: NodeJS.CpuUsage; processors?: ProcessorTimes}
interface ProcessorTimes {idle: number; total: number; at: number}
/** Idle and total time of all logical processors since the system started. It takes milliseconds, so only a slow command reads it. */
function processorTimes(): ProcessorTimes {
  let idle = 0, total = 0;
  for (const {times} of cpus()) { idle += times.idle; total += times.user + times.nice + times.sys + times.idle + times.irq; }
  return {idle, total, at: performance.now()};
}
/** Whether an argument is an object whose fields can be copied; anything else is forwarded for the parser to refuse. */
const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;
const failure = (code: StorageErrorCode): {ok: false; error: StorageError} => ({ok: false, error: storageError(code)});
const backgroundCommands = new Set<CommandName>([...QUALIFICATION_COMMAND_NAMES,...UPLOAD_SYNC_NAMES,'beginUploadProjection','advanceUploadProjection','getUploadProjectionPreparation','readUploadProjectionPage','releaseUploadProjection']);
const isBackground = (name: CommandName) => backgroundCommands.has(name);

export class StorageClient {
  readQualificationPreviewPins(input:QualificationCommands['readQualificationPreviewPins']['args']['input']) {return isQualificationCommand({name:'readQualificationPreviewPins',input})?this.#request({name:'readQualificationPreviewPins',input:structuredClone(input)}):Promise.resolve(failure('INVALID_INPUT'));}
  beginQualificationPreview(input:QualificationCommands['beginQualificationPreview']['args']['input']) {return isQualificationCommand({name:'beginQualificationPreview',input})?this.#request({name:'beginQualificationPreview',input:structuredClone(input)}):Promise.resolve(failure('INVALID_INPUT'));}
  advanceQualificationPreview(input:QualificationCommands['advanceQualificationPreview']['args']['input']) {return isQualificationCommand({name:'advanceQualificationPreview',input})?this.#request({name:'advanceQualificationPreview',input:structuredClone(input)}):Promise.resolve(failure('INVALID_INPUT'));}
  releaseQualificationPreview(input:QualificationCommands['releaseQualificationPreview']['args']['input']) {return isQualificationCommand({name:'releaseQualificationPreview',input})?this.#request({name:'releaseQualificationPreview',input:structuredClone(input)}):Promise.resolve(failure('INVALID_INPUT'));}
  readQualificationPreview(input:QualificationCommands['readQualificationPreview']['args']['input']) {return isQualificationCommand({name:'readQualificationPreview',input})?this.#request({name:'readQualificationPreview',input:structuredClone(input)}):Promise.resolve(failure('INVALID_INPUT'));}
  readQualificationCache(input:QualificationCommands['readQualificationCache']['args']['input']) {return isQualificationCommand({name:'readQualificationCache',input})?this.#request({name:'readQualificationCache',input:structuredClone(input)}):Promise.resolve(failure('INVALID_INPUT'));}
  setQualificationScope(input:QualificationCommands['setQualificationScope']['args']['input']) {return isQualificationCommand({name:'setQualificationScope',input})?this.#request({name:'setQualificationScope',input:structuredClone(input)}):Promise.resolve(failure('INVALID_INPUT'));}
  saveQualificationCache(input:QualificationCommands['saveQualificationCache']['args']['input']) {return isQualificationCommand({name:'saveQualificationCache',input})?this.#request({name:'saveQualificationCache',input:structuredClone(input)}):Promise.resolve(failure('INVALID_INPUT'));}
  pageQualificationSources(input:QualificationCommands['pageQualificationSources']['args']['input']) {return isQualificationCommand({name:'pageQualificationSources',input})?this.#request({name:'pageQualificationSources',input:structuredClone(input)}):Promise.resolve(failure('INVALID_INPUT'));}
  commitQualificationResults(input:QualificationCommands['commitQualificationResults']['args']['input']) {return isQualificationCommand({name:'commitQualificationResults',input})?this.#request({name:'commitQualificationResults',input:structuredClone(input)}):Promise.resolve(failure('INVALID_INPUT'));}
  saveQualificationRefresh(input:QualificationCommands['saveQualificationRefresh']['args']['input']) {return isQualificationCommand({name:'saveQualificationRefresh',input})?this.#request({name:'saveQualificationRefresh',input:structuredClone(input)}):Promise.resolve(failure('INVALID_INPUT'));}
  #state: ClientState = 'running';
  #nextId = 1;
  #inFlight: InFlight | undefined;
  readonly #queue: Pending[] = [];
  #exited = false;
  #resolveExit!: () => void;
  readonly #exitPromise = new Promise<void>(resolve => { this.#resolveExit = resolve; });
  #termination?: Promise<void>;
  #close: Promise<{clean: boolean}> | undefined;
  #finishClose: ((clean: boolean) => void) | undefined;
  #closeAcknowledged = false;
  #closeTimer: unknown;
  #closeVerdict: unknown;
  readonly #timers: ClientTimers;
  readonly #options: Required<Omit<StorageClientOptions, 'timers' | 'onFailure' | 'onJournalAnswerInvalid'>>;

  constructor(private readonly worker: StorageWorkerHandle, private readonly settings: StorageClientOptions = {}) {
    this.#timers = settings.timers ?? systemTimers;
    this.#options = {commandDeadlineMs: settings.commandDeadlineMs ?? COMMAND_DEADLINE_MS, openDeadlineMs: settings.openDeadlineMs ?? OPEN_DEADLINE_MS,
      closeGraceMs: settings.closeGraceMs ?? CLOSE_GRACE_MS, maxQueued: settings.maxQueued ?? MAX_QUEUED_COMMANDS};
    worker.onMessage(message => this.#receive(message));
    worker.onError(() => this.#fail('WORKER_FAILED'));
    worker.onExit(code => this.#exit(code));
  }

  get state(): ClientState { return this.#state; }

  /** Unlike close(), this waits for actual thread exit even when native I/O outlasts the shutdown budget. */
  waitForExit(): Promise<void> { return this.#exitPromise; }

  open(options: WorkerOpenOptions): Promise<Result<OpenSummary>> {
    return this.#request({name: 'open', options: {path: options.path, purpose: options.purpose, backupsDirectory: options.backupsDirectory, appVersion: options.appVersion}});
  }
  observeHardMode(game: 'ets2' | 'ats', observation: HardModeObservation, fresh = false): Promise<Result<undefined>> {return this.#request({name: 'observeHardMode', game, observation, fresh});}
  upsertSession(input: {message: unknown}) { return this.#request({name: 'upsertSession', input}); }
  recordTrailerBaseline(input: TrailerBaselineInput): Promise<Result<undefined>> {return this.#request({name:'recordTrailerBaseline',input});}
  commitEvent(input: {message: unknown; effects?: TripEffect[]; hardMode?: HardModeObservation; hardModeFresh?: boolean; hardModeLoss?: HardModeObservation; profile?: ProfileObservation; cargoOpening?: CargoOpening}): Promise<Result<CommitResult>> { return this.#request({name: 'commitEvent', input}); }
  commitGap(input: {message: unknown; effects?: TripEffect[]; hardMode?: HardModeObservation; hardModeFresh?: boolean; hardModeLoss?: HardModeObservation; profile?: ProfileObservation}): Promise<Result<CommitResult>> { return this.#request({name: 'commitGap', input}); }
  /**
   * Only `uniqueSeconds` of the options crosses the worker boundary (ET-015b). A value that is not an object is forwarded
   * as given, so the worker's request parser refuses it with INVALID_INPUT instead of the client throwing.
   */
  appendSamples(pluginSessionId: string, rows: SampleInput[], options?: SampleAppendOptions): Promise<Result<SampleAppendResult>> {
    if (options === undefined) return this.#request({name: 'appendSamples', pluginSessionId, rows});
    return this.#request({name: 'appendSamples', pluginSessionId, rows, options: isObject(options) ? {uniqueSeconds: options.uniqueSeconds} : options});
  }
  /**
   * Only `ifAbsent` of the options crosses the worker boundary. A value that is not an object is forwarded as given, so
   * the worker's request parser refuses it with INVALID_INPUT instead of the client throwing.
   */
  recordCompleteness(pluginSessionId: string, interval: CompletenessInterval, options?: CompletenessOptions): Promise<Result<undefined>> {
    if (options === undefined) return this.#request({name: 'recordCompleteness', pluginSessionId, interval});
    return this.#request({name: 'recordCompleteness', pluginSessionId, interval, options: isObject(options) ? {ifAbsent: options.ifAbsent} : options});
  }
  /**
   * ET-016 PR-7 (J9): opens a trip from a checkpoint job. The input is copied field by field; a value that is not an
   * object is forwarded as given, so the worker's request parser refuses it with INVALID_INPUT.
   */
  openAttachedTrip(input: AttachInput): Promise<Result<AttachResult>> {
    return this.#request({name: 'openAttachedTrip', input: isObject(input) ? {pluginSessionId: input.pluginSessionId, nextEventSeq: input.nextEventSeq, job: input.job, effects: input.effects,
      ...(input.profile?{profile:input.profile}:{}),...(input.sourceClockId?{sourceClockId:input.sourceClockId}:{}),...(input.monotonicNs?{monotonicNs:input.monotonicNs}:{}),
      ...(input.profileChange!==undefined?{profileChange:input.profileChange}:{}),...(input.observeTripUuid!==undefined?{observeTripUuid:input.observeTripUuid}:{}),...(input.endpoint!==undefined?{endpoint:structuredClone(input.endpoint)}:{}),
      ...(input.cargoOpening!==undefined?{cargoOpening:input.cargoOpening}:{})} : input});
  }
  fillCargoClassification(input: FillCargoClassification): Promise<Result<FillCargoResult>> { return this.#request({name: 'fillCargoClassification', input}); }
  /**
   * ET-112b2b: resolves closed pending membership decisions with a later proof. Exactly the five input fields are copied;
   * a value that is not an object is forwarded as given, so the worker's request parser refuses it with INVALID_INPUT.
   */
  resolvePendingMemberships(input: ResolveMembershipsInput): Promise<Result<ResolveMembershipsResult>> {
    return this.#request({name: 'resolvePendingMemberships', input: isObject(input) ? {pluginSessionId: input.pluginSessionId, nextEventSeq: input.nextEventSeq,
      profile: input.profile, sourceClockId: input.sourceClockId, monotonicNs: input.monotonicNs} : input});
  }
  committedThrough(pluginSessionId: string): Promise<Result<Uint64>> { return this.#request({name: 'committedThrough', pluginSessionId}); }
  getSession(pluginSessionId: string): Promise<Result<SessionRecord>> { return this.#request({name: 'getSession', pluginSessionId}); }
  getEvent(pluginSessionId: string, eventSeq: Uint64): Promise<Result<EventRow | undefined>> { return this.#request({name: 'getEvent', pluginSessionId, eventSeq}); }
  resumePoint(tripUuid: string): Promise<Result<ResumePoint | null>> { return this.#request({name: 'resumePoint', tripUuid}); }
  listEvents(pluginSessionId: string, page?: {afterEventSeq?: Uint64; limit?: number}): Promise<Result<EventRow[]>> { return this.#request({name: 'listEvents', pluginSessionId, page}); }
  getTrip(tripUuid: string): Promise<Result<TripRecord | undefined>> { return this.#request({name: 'getTrip', tripUuid}); }
  deleteTrip(tripUuid: string, options?: DeleteTripOptions): Promise<Result<void>> {
    if (options === undefined) return this.#request({name: 'deleteTrip', tripUuid});
    return this.#request({name: 'deleteTrip', tripUuid, options: isObject(options) ? {rejectIfOpen: options.rejectIfOpen} : options});
  }
  /**
   * The page is copied field by field: only the cursor, limit and the `game` and `outcome` filter cross the boundary.
   * A page that is not an object is forwarded as given, so the worker's request parser refuses it with INVALID_INPUT.
   */
  listTrips(page?: TripPage): Promise<Result<TripList>> {
    if (page === undefined) return this.#request({name: 'listTrips'});
    return this.#request({name: 'listTrips', page: isObject(page) ? {cursor: page.cursor, limit: page.limit, game: page.game, outcome: page.outcome} : page});
  }
  listSamples(scope: {tripUuid: string} | {pluginSessionId: string}, page?: {afterId?: string; limit?: number; includeExcluded?: boolean}): Promise<Result<SampleRecord[]>> { return this.#request({name: 'listSamples', scope: isObject(scope) ? ('tripUuid' in scope ? {tripUuid: scope.tripUuid} : {pluginSessionId: scope.pluginSessionId}) : scope,
    ...(page === undefined ? {} : {page: isObject(page) ? {afterId: page.afterId, limit: page.limit, includeExcluded: page.includeExcluded} : page})}); }
  storageInfo(): Promise<Result<StorageInfo>> { return this.#request({name: 'storageInfo'}); }
  beginUploadProjection(input: UploadProjectionBegin) {return this.#request({name:'beginUploadProjection',input:isObject(input)?{pinId:input.pinId,tripUuid:input.tripUuid}:input});}
  advanceUploadProjection(pinId: string) {return this.#request({name:'advanceUploadProjection',pinId});}
  getUploadProjectionPreparation(pinId: string) {return this.#request({name:'getUploadProjectionPreparation',pinId});}
  releaseUploadProjection(pinId: string) {return this.#request({name:'releaseUploadProjection',pinId});}
  readUploadProjectionPage(query: UploadProjectionPageQuery) {
    return this.#request({name: 'readUploadProjectionPage', query: isObject(query)
      ? {snapshot: query.snapshot, kind: query.kind, cursor: query.cursor, limit: query.limit} : query});
  }
  readRetainedUploadMaterializations(...args:unknown[]) {return args.length?Promise.resolve(failure('INVALID_INPUT')):this.#request({name:'readRetainedUploadMaterializations',input:{}});}
  getUploadConfiguration(...args:unknown[]) {return args.length?Promise.resolve(failure('INVALID_INPUT')):this.#request({name:'getUploadConfiguration'});}
  pageUploadScanRuns(input:UploadSyncCommands['pageUploadScanRuns']['args']['input']) {if(!isUploadSyncRequest({name:'pageUploadScanRuns',input}))return Promise.resolve(failure('INVALID_INPUT'));return this.#request({name:'pageUploadScanRuns',input:{registrationId:input.registrationId,after:input.after,limit:input.limit}});}
  pageUploadSources(input:UploadSyncCommands['pageUploadSources']['args']['input']) {if(!isUploadSyncRequest({name:'pageUploadSources',input}))return Promise.resolve(failure('INVALID_INPUT'));return this.#request({name:'pageUploadSources',input:{registrationId:input.registrationId,phase:input.phase,after:input.after,limit:input.limit}});}
  getUploadSchedulingHints(input:{registrationId:string}) {if(!isUploadSyncRequest({name:'getUploadSchedulingHints',input}))return Promise.resolve(failure('INVALID_INPUT'));return this.#request({name:'getUploadSchedulingHints',input:{registrationId:input.registrationId}});}
  ensureUploadInstallation() {return this.#request({name:'ensureUploadInstallation'});}
  recordUploadRegistration(input:UploadSyncCommands['recordUploadRegistration']['args']['input']) {return this.#request({name:'recordUploadRegistration',input:isObject(input)?{registrationId:input.registrationId,clientInstallationId:input.clientInstallationId,origin:input.origin,accountId:input.accountId,companyId:input.companyId,identityEpoch:input.identityEpoch,installationId:input.installationId,bindingId:input.bindingId}:input});}
  confirmUploadOwner(input:UploadSyncCommands['confirmUploadOwner']['args']['input']) {return this.#request({name:'confirmUploadOwner',input:isObject(input)?{confirmationId:input.confirmationId,registrationId:input.registrationId,credentialGeneration:input.credentialGeneration,expectedVersion:input.expectedVersion}:input});}
  disconnectUploadOwner(input:UploadSyncCommands['disconnectUploadOwner']['args']['input']) {return this.#request({name:'disconnectUploadOwner',input:isObject(input)?{expectedVersion:input.expectedVersion}:input});}
  getUploadStoreStatus(input:UploadSyncCommands['getUploadStoreStatus']['args']['input']) {return this.#request({name:'getUploadStoreStatus',input:isObject(input)?{registrationId:input.registrationId}:input});}
  advanceUploadScan(input:UploadSyncCommands['advanceUploadScan']['args']['input']) {return this.#request({name:'advanceUploadScan',input:isObject(input)?{runId:input.runId,registrationId:input.registrationId}:input});}
  pageUploadDiscovery(input:UploadSyncCommands['pageUploadDiscovery']['args']['input']) {return this.#request({name:'pageUploadDiscovery',input:isObject(input)?{registrationId:input.registrationId,after:input.after,limit:input.limit}:input});}
  beginUploadMaterialization(input:UploadSyncCommands['beginUploadMaterialization']['args']['input']) {return this.#request({name:'beginUploadMaterialization',input:isObject(input)?{workId:input.workId,tripUuid:input.tripUuid,registrationId:input.registrationId}:input});}
  advanceUploadMaterialization(input:UploadSyncCommands['advanceUploadMaterialization']['args']['input']) {return this.#request({name:'advanceUploadMaterialization',input:isObject(input)?{workId:input.workId}:input});}
  freezeUploadMaterialization(input:UploadSyncCommands['freezeUploadMaterialization']['args']['input']) {return this.#request({name:'freezeUploadMaterialization',input:isObject(input)?{workId:input.workId,producerVersion:input.producerVersion,createdUtcMs:input.createdUtcMs,...(input.contractMinor===undefined?{}:{contractMinor:input.contractMinor})}:input});}
  releaseUploadMaterialization(input:UploadSyncCommands['releaseUploadMaterialization']['args']['input']) {return this.#request({name:'releaseUploadMaterialization',input:isObject(input)?{workId:input.workId}:input});}
  claimUploadAttempt(input:UploadSyncCommands['claimUploadAttempt']['args']['input']) {return this.#request({name:'claimUploadAttempt',input:isObject(input)?{attemptId:input.attemptId,registrationId:input.registrationId,expectedVersion:input.expectedVersion,mode:input.mode,nowMs:input.nowMs}:input});}
  recordUploadAttemptOutcome(input:UploadSyncCommands['recordUploadAttemptOutcome']['args']['input']) {return this.#request({name:'recordUploadAttemptOutcome',input:isObject(input)?{attemptId:input.attemptId,kind:input.kind,retryAtMs:input.retryAtMs,nowMs:input.nowMs}:input});}
  recoverUploadAttempt(input:UploadSyncCommands['recoverUploadAttempt']['args']['input']) {
    if(!isUploadSyncRequest({name:'recoverUploadAttempt',input}))return Promise.resolve(failure('INVALID_INPUT'));
    return this.#request({name:'recoverUploadAttempt',input:'startup' in input?{startup:true}:{attemptId:input.attemptId}});
  }
  commitUploadReceipt(input:UploadSyncCommands['commitUploadReceipt']['args']['input']) {return this.#request({name:'commitUploadReceipt',input:isObject(input)?{attemptId:input.attemptId,statusCode:input.statusCode,body:input.body instanceof Uint8Array&&input.body.byteLength<=4096?new Uint8Array(input.body):input.body}:input});}
  reclaimUploadPayloads(input:UploadSyncCommands['reclaimUploadPayloads']['args']['input']) {return this.#request({name:'reclaimUploadPayloads',input:isObject(input)?{limit:input.limit}:input});}
  /**
   * Journal reads (ET-016, J5). Queries and pages are copied field by field, so only their listed fields cross the
   * boundary; a value that is not an object is forwarded as given, and the worker's request parser refuses it with
   * INVALID_INPUT. Every answer is validated against the journal contract and the requested page size: a well-framed answer
   * that breaks it resolves that command alone with JOURNAL_ANSWER_INVALID and the client keeps serving (review pass 1);
   * a malformed frame still fails the client closed.
   */
  journalTrips(query?: JournalTripsQuery): Promise<JournalResult<JournalTripPage>> {
    if (query === undefined) return this.#request({name: 'journalTrips'});
    return this.#request({name: 'journalTrips', query: isObject(query) ? {cursor: query.cursor, game: query.game, outcome: query.outcome, completeness: query.completeness, mode: query.mode, jobType: query.jobType, search: query.search, sort: query.sort, direction: query.direction, includeNetIncome: query.includeNetIncome} : query});
  }
  journalTrip(tripUuid: string): Promise<JournalResult<JournalTripDetail>> { return this.#request({name: 'journalTrip', tripUuid}); }
  journalEvents(tripUuid: string, page: JournalPageQuery): Promise<JournalResult<JournalEventPage>> {
    return this.#request({name: 'journalEvents', tripUuid, page: isObject(page) ? {cursor: page.cursor, limit: page.limit} : page});
  }
  journalIntervals(tripUuid: string, page: JournalPageQuery): Promise<JournalResult<JournalIntervalPage>> {
    return this.#request({name: 'journalIntervals', tripUuid, page: isObject(page) ? {cursor: page.cursor, limit: page.limit} : page});
  }

  /**
   * Orderly close: queued commands get STORAGE_CLOSED, the command in flight finishes with its real result, then the
   * worker closes the database (SQLite checkpoints the WAL) and its thread exits. Resolves `{clean: true}` only after
   * the worker acknowledged the close and its thread ended. When `closeGraceMs` runs out, the verdict waits one more turn
   * of the event loop (#graceExpired), so a close answer and exit that had already arrived still count. Then the worker
   * is terminated. The result is `{clean: true}` when the worker had acknowledged the close: its database is closed and
   * only the thread was still ending. Otherwise the command in flight gets WORKER_FAILED and the result is
   * `{clean: false}`. A client that already failed (worker error or exit, missed deadline, malformed answer) never closed
   * its database in order: closing waits for the terminated thread, within the grace, and always resolves `{clean: false}`.
   * An optional `graceMs` overrides the default `closeGraceMs` for this close call.
   */
  close(graceMs?: number): Promise<{clean: boolean}> {
    if (this.#close) return this.#close;
    this.#close = new Promise(resolve => {
      this.#finishClose = clean => { this.#timers.clearTimeout(this.#closeTimer); this.#timers.clearImmediate(this.#closeVerdict); resolve({clean}); };
    });
    const effectiveGrace = graceMs ?? this.#options.closeGraceMs;
    if (this.#state === 'failed') {
      this.#closeTimer = this.#timers.setTimeout(() => this.#finishClose?.(false), effectiveGrace);
      void this.#terminate().then(() => this.#finishClose?.(false));
      return this.#close;
    }
    this.#state = 'closing';
    for (const pending of this.#queue.splice(0)) pending.resolve(failure('STORAGE_CLOSED'));
    this.#closeTimer = this.#timers.setTimeout(() => this.#graceExpired(), effectiveGrace);
    if (!this.#inFlight) this.#sendClose();
    return this.#close;
  }

  #request<K extends CommandName>(command: StorageCommand & {name: K}): Promise<Result<CommandValue<K>>> {
    if (this.#close) return Promise.resolve(failure('STORAGE_CLOSED'));
    if (this.#state === 'failed') return Promise.resolve(failure('WORKER_FAILED'));
    if (this.#inFlight && this.#queue.length >= this.#options.maxQueued) {
      let newestBackground = -1;
      if (!isBackground(command.name)) for (let at=this.#queue.length-1;at>=0;at--) {
        if (isBackground(this.#queue[at].command.name)) {newestBackground=at;break;}
      }
      if (newestBackground < 0) return Promise.resolve(failure('STORAGE_BUSY'));
      // Queued work has never reached the worker: refusing it preserves the combined cap without an ambiguous write.
      this.#queue.splice(newestBackground,1)[0].resolve(failure('STORAGE_BUSY'));
    }
    return new Promise<Result<CommandValue<K>>>(resolve => {
      this.#queue.push({command, queuedAt: performance.now(), resolve: resolve as Pending['resolve']});
      this.#pump();
    });
  }

  #pump(): void {
    if (this.#inFlight || this.#state !== 'running') return;
    // Projection work yields after every bounded request; recorder requests retain FIFO priority.
    const ordinary = this.#queue.findIndex(pending => !isBackground(pending.command.name));
    const next = this.#queue.splice(ordinary<0?0:ordinary,1)[0];
    if (next) this.#send(next);
  }

  #send(pending: Pending): void {
    if (!Number.isSafeInteger(this.#nextId)) { pending.resolve(failure('WORKER_FAILED')); this.#fail('WORKER_FAILED'); return; }
    const id = this.#nextId++;
    const deadline = this.#deadline(pending.command.name);
    // The close command is bounded by the close grace instead.
    const timer = pending.command.name === 'close' ? undefined : this.#timers.setTimeout(() => this.#fail('TIMEOUT'), deadline);
    const halfway = timer === undefined ? undefined : this.#timers.setTimeout(() => { inFlight.processors = processorTimes(); }, deadline / 2);
    const inFlight: InFlight = {...pending, id, timer, halfway, sentAt: performance.now(), cpu: process.cpuUsage()};
    this.#inFlight = inFlight;
    try { this.worker.postMessage({type: 'storage.request', id, command: pending.command}); } catch { this.#fail('WORKER_FAILED'); }
  }

  #sendClose(): void {
    this.#send({command: {name: 'close'}, queuedAt: performance.now(), resolve: result => {
      this.#closeAcknowledged = result.ok;
      if (!result.ok) { this.#state = 'failed'; void this.#terminate().then(() => this.#finishClose?.(false)); }
      else if (this.#exited) this.#closed();
    }});
  }

  #receive(message: unknown): void {
    // Nothing is accepted once the client failed or closed: a late answer never turns into a success.
    if (this.#state === 'failed' || this.#state === 'closed') return;
    const inFlight = this.#inFlight;
    const response = inFlight ? parseResponse(message, inFlight.command) : undefined;
    if (!inFlight || !response || response.id !== inFlight.id) { this.#fail('WORKER_FAILED'); return; }
    this.#clearTimers(inFlight);
    this.#inFlight = undefined;
    inFlight.resolve(response.result);
    if (this.#state === 'closing') { if (inFlight.command.name !== 'close') this.#sendClose(); }
    else this.#pump();
    // A bad journal page fails only its own command (worker/protocol.ts, parseResponse); the client keeps serving. The
    // report runs last, after the call is resolved and the next command is sent, and nothing it throws reaches the client.
    if ('journalAnswerInvalid' in response) {
      try { this.settings.onJournalAnswerInvalid?.({command: inFlight.command.name as JournalCommandName}); } catch { /* a report never affects the client */ }
    }
  }

  #exit(code: number): void {
    this.#exited = true;
    this.#resolveExit();
    if (this.#state === 'closing' && this.#closeAcknowledged && code === 0) { this.#closed(); return; }
    this.#fail('WORKER_FAILED');
  }

  #closed(): void {
    this.#state = 'closed';
    this.#finishClose?.(true);
  }

  /**
   * Fails the client closed. The command in flight receives `code` (TIMEOUT or WORKER_FAILED); its outcome in the
   * database is unknown, so it is never reported as a success. Queued commands receive WORKER_FAILED.
   */
  #fail(code: StorageErrorCode): void {
    if (this.#state === 'failed' || this.#state === 'closed') return;
    const closing = this.#state === 'closing';
    this.#state = 'failed';
    const inFlight = this.#inFlight;
    this.#inFlight = undefined;
    // Read before the worker is terminated and before anything else runs on this thread.
    const stall = inFlight && code === 'TIMEOUT' ? this.#stall(inFlight) : undefined;
    if (inFlight) { this.#clearTimers(inFlight); inFlight.resolve(failure(code)); }
    for (const pending of this.#queue.splice(0)) pending.resolve(failure('WORKER_FAILED'));
    const terminated = this.#terminate();
    if (closing) void terminated.then(() => this.#finishClose?.(false));
    else this.settings.onFailure?.(storageError(code), inFlight?.command.name, stall);
  }

  #deadline(name: CommandName): number { return name === 'open' ? this.#options.openDeadlineMs : this.#options.commandDeadlineMs; }

  #clearTimers({timer, halfway}: InFlight): void { this.#timers.clearTimeout(timer); this.#timers.clearTimeout(halfway); }

  #stall({command, id, queuedAt, sentAt, cpu, processors}: InFlight): CommandStall {
    const {user, system} = process.cpuUsage(cpu), now = processorTimes();
    // A late first sample says nothing about the stall: both timers can run back to back once this thread runs again.
    const observed = processors && processors.at - sentAt < 0.75 * this.#deadline(command.name) && now.total > processors.total ? processors : undefined;
    return {command: command.name, queueMs: Math.round(sentAt - queuedAt), elapsedMs: Math.round(performance.now() - sentAt),
      cpuMs: Math.round((user + system) / 1000), systemIdlePercent: observed ? Math.round(100 * (now.idle - observed.idle) / (now.total - observed.total)) : null,
      ...this.worker.activity?.(id)};
  }

  /**
   * The close grace ran out. When the service thread was blocked or not scheduled, the due grace timer runs before the
   * next poll phase of the event loop delivers the I/O that arrived meanwhile, so the worker's close answer and exit can
   * wait behind it although the worker finished long before. The verdict therefore runs as an immediate, after that poll
   * phase; a close that completes there cancels it through #finishClose. Without a stall it adds one loop turn.
   */
  #graceExpired(): void {
    this.#closeVerdict = this.#timers.setImmediate(() => { void this.#forceClose(); });
  }

  async #forceClose(): Promise<void> {
    if (this.#state !== 'closing') return;
    if (this.#closeAcknowledged) {
      // The worker answered the close, so its connection is closed, and every commit it reported was already durable in
      // the WAL (synchronous FULL). Only the thread has not ended: terminating it loses nothing, and the close stays clean.
      this.#state = 'closed';
      await this.#terminate();
      this.#finishClose?.(true);
      return;
    }
    this.#state = 'failed';
    const inFlight = this.#inFlight;
    this.#inFlight = undefined;
    if (inFlight) { this.#clearTimers(inFlight); inFlight.resolve(failure('WORKER_FAILED')); }
    await this.#terminate();
    this.#finishClose?.(false);
  }

  #terminate(): Promise<void> {
    if (this.#exited) return Promise.resolve();
    return this.#termination ??= this.worker.terminate().then(() => undefined, () => undefined);
  }
}
