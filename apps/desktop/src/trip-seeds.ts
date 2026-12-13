// Cold-start trip seeds read from storage (ET-015a, R4). When the trip recorder first sees a durable welcome of a game,
// the reducer gets that game's stored open trips as TripSeed values (docs/trips.md, "Cold start"). The seeds are built
// from stored rows by fixed rules, mirroring TripStorageModel.seeds() in tests/shared/trip-replay.ts; they are not
// derived by running the reducer over stored items. Node-safe: it reads through the StorageClient interface only.
import type {Available, Uint64} from '../../../packages/contracts/src/protocol-v1';
import {isUint64} from '../../../packages/contracts/src/protocol-v0';
import {MAX_EVENT_PAGE, MAX_TRIP_PAGE, type EventRow, type Result, type ResumePoint, type TripRecord} from '../../../packages/storage/src/api';
import type {StorageClient} from '../../../packages/storage/src/client';
import {jobKey} from '../../../packages/telemetry-core/src/trips/identity';
import type {TripGame, TripSeed} from '../../../packages/telemetry-core/src/trips/types';

/** The storage reads a cold start needs; without `resumePoint` a resumed trip cannot measure the restart (docs/trips.md). */
export type TripSeedReader = Pick<StorageClient, 'listTrips' | 'getEvent' | 'listEvents'> & Partial<Pick<StorageClient, 'resumePoint'>>;

type JobConfiguredRecord = Parameters<typeof jobKey>[0] & {type: 'job.configured'};
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isJobConfigured = (record: unknown): record is JobConfiguredRecord => isRecord(record) && record.type === 'job.configured';
/**
 * The UTC label of a stored event: `occurred.utcUnixMs` when it is available and a safe integer, as the reducer reads a
 * label (T15); otherwise none.
 */
function labelOf(occurred: unknown): number | null {
  if (!isRecord(occurred) || !isRecord(occurred.utcUnixMs)) return null;
  const label = occurred.utcUnixMs as Available<Uint64>;
  if (!label.available || typeof label.value !== 'string') return null;
  const value = Number(label.value);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Running values of one session's stored events, kept instead of the rows: the usable label with the highest eventSeq
 * and configuration revision, and, per open trip, the last `job.configured` or `job.cleared` after opening. Events may be
 * observed in any order and more than once; each value keeps the highest eventSeq.
 */
interface SessionScan {
  lastLabel: {eventSeq: bigint; utcMs: number} | null;
  lastConfiguration: {eventSeq: bigint; revision: Uint64} | null;
  trips: Map<string, {opened: bigint; byEvent: boolean; lastJobEvent: {eventSeq: bigint; type: string} | null; cleared: boolean;
    /** The first start (T14): whether the opening event was not running, and whether a `simulation.started` follows it. */
    openedPaused: boolean; started: boolean}>;
}
/**
 * Where a trip opened in its session's event order: its opening event, or for a trip opened from a checkpoint (ET-016
 * PR-7, J9) the checkpoint's nextEventSeq - 1, so every event at or after the checkpoint's nextEventSeq follows the opening.
 */
function openedAt(trip: TripRecord): bigint {
  if (trip.openedEventSeq !== null) return BigInt(trip.openedEventSeq);
  return trip.checkpointJob === null ? 0n : BigInt(trip.checkpointJob.nextEventSeq) - 1n;
}
const newScan = (trips: readonly TripRecord[]): SessionScan =>
  ({lastLabel: null, lastConfiguration: null, trips: new Map(trips.map(trip => [trip.tripUuid, {opened: openedAt(trip), byEvent: trip.openedBy !== 'checkpoint', lastJobEvent: null, cleared: false,
    openedPaused: false, started: false}]))});
function observe(scan: SessionScan, event: EventRow, labelOnly = false): void {
  const eventSeq = BigInt(event.eventSeq), label = labelOf(event.occurred);
  if (label !== null && (scan.lastLabel === null || eventSeq > scan.lastLabel.eventSeq)) scan.lastLabel = {eventSeq, utcMs: label};
  if (labelOnly) return;
  const revision = isRecord(event.occurred) ? event.occurred.configurationRevision : undefined;
  if (isUint64(revision) && (scan.lastConfiguration === null || eventSeq > scan.lastConfiguration.eventSeq)) {
    scan.lastConfiguration = {eventSeq, revision};
  }
  for (const trip of scan.trips.values()) {
    if (trip.byEvent && eventSeq === trip.opened && isRecord(event.occurred) && event.occurred.simulation !== 'running') trip.openedPaused = true;
    if (eventSeq <= trip.opened) continue;
    if (event.type === 'simulation.started') trip.started = true;
    if (event.type !== 'job.configured' && event.type !== 'job.cleared') continue;
    if (trip.lastJobEvent === null || eventSeq > trip.lastJobEvent.eventSeq) trip.lastJobEvent = {eventSeq, type: event.type};
    if (event.type === 'job.cleared') trip.cleared = true;
  }
}
function seedOf(trip: TripRecord, jobRow: EventRow | undefined, scan: SessionScan, resume: ResumePoint | null | undefined): TripSeed {
  // A checkpoint job (J9) is read with the trip; an event job from its stored job.configured record.
  const job = trip.jobSource === 'checkpoint' ? trip.checkpointJob === null ? null : jobKey(trip.checkpointJob.values)
    : jobRow !== undefined && jobRow.eventSeq === trip.jobConfigurationEventSeq && isJobConfigured(jobRow.record) ? jobKey(jobRow.record) : null;
  const lastJobEvent = scan.trips.get(trip.tripUuid)?.lastJobEvent ?? null;
  // A job configured again after a clear starts a reload check (T8), and an outcome before the first start of a trip
  // opened while not running is ambiguous (T14); the stopped service held both in memory only. After the first start
  // the reducer's remaining load window only keeps a load from closing the trip, so its loss is conservative.
  const entry = scan.trips.get(trip.tripUuid);
  const reloadCheck = entry?.cleared === true && lastJobEvent?.type === 'job.configured';
  const loadWindow = entry?.openedPaused === true && !entry.started;
  // A trip opened from a checkpoint (J9) is itself the session's labelled point at nextEventSeq - 1: the reducer made its
  // start label the session's last label, and storage holds no event at it (PR-7 review round 1). A stored label counts
  // only when its event follows the checkpoint, as the reducer's own last label would.
  const opened = scan.trips.get(trip.tripUuid)?.opened ?? 0n;
  const firstEvent = trip.openedBy === 'checkpoint' ? opened + 1n : opened;
  const configuration = scan.lastConfiguration;
  const lastObserved = trip.openedBy !== 'checkpoint' ? scan.lastLabel?.utcMs
    : scan.lastLabel !== null && scan.lastLabel.eventSeq > opened ? scan.lastLabel.utcMs : trip.startedUtcMs;
  return {
    ...(trip.profileScope?{profileScope:trip.profileScope}:{}),tripUuid: trip.tripUuid, pluginSessionId: trip.pluginSessionId, game: trip.game, jobKey: job, startedUtcMs: trip.startedUtcMs,
    recordingCompleteness: trip.recordingCompleteness, ...(lastObserved !== undefined ? {lastObservedUtcMs: lastObserved} : {}),
    ...(configuration && configuration.eventSeq >= firstEvent ? {configurationRevision: configuration.revision} : {}),
    ...(trip.observedDistanceM.available ? {observedDistanceM: trip.observedDistanceM.value} : {}),
    ...(trip.fuelUsedL.available ? {fuelUsedL: trip.fuelUsedL.value} : {}),
    ...(lastJobEvent?.type === 'job.cleared' ? {awaitingOutcome: true} : {}),
    ...(resume ? {resume: {utcMs: resume.utcMs, monotonicNs: resume.monotonicNs, clockId: resume.sourceClockId, runClock: resume.runClock, loadCheck: resume.loadCheck || reloadCheck || loadWindow, pendingLoss: resume.pendingLoss}} : {})
  };
}

/**
 * The seed of one stored open trip (R4):
 * - `jobKey`: jobKey() of the stored job configuration record. Null when the row is missing, is not a `job.configured`
 *   record or is not at the trip's job configuration eventSeq, so no later job matches the trip. For a trip opened from a
 *   checkpoint (ET-016 PR-7, J9) it is jobKey() of the stored checkpoint job, `TripRecord.checkpointJob`; `jobRow` is unused.
 * - `lastObservedUtcMs`: the label of the session's stored event with the highest eventSeq that has a usable label. For a
 *   trip opened from a checkpoint it is that label only when the event is at or after the checkpoint's nextEventSeq, and
 *   otherwise the trip's start label, the label the reducer gave the session at the attach.
 * - `observedDistanceM`: the stored observed distance when it is available.
 * - `fuelUsedL`: the stored fuel used when it is available (S-1, J8).
 * - `configurationRevision`: the most recent stored configuration evidence at or after the trip's opening.
 * - `awaitingOutcome`: true when the session's last `job.configured` or `job.cleared` event after the trip's opening
 *   event is `job.cleared`: the job was cleared and not configured again before the stop.
 * - `resume`: the trip's `resumePoint`, read by readTripSeeds(); seedFromStored() takes it as given. Its `loadCheck` is also
 *   true after a `job.cleared` and a later `job.configured` after the opening (a reload check, T8), and for a trip opened
 *   while not running until a `simulation.started` follows (T14).
 * `sessionEvents` are the stored events of the trip's plugin session, in any order. readTripSeeds() applies the same
 * rules while it pages, without keeping the rows.
 */
export function seedFromStored(trip: TripRecord, jobRow: EventRow | undefined, sessionEvents: readonly EventRow[], resume?: ResumePoint | null): TripSeed {
  const scan = newScan([trip]);
  for (const event of sessionEvents) observe(scan, event);
  return seedOf(trip, jobRow, scan, resume);
}

/**
 * Scans the stored events one session's seeds need, in pages of MAX_EVENT_PAGE, keeping only running values. The
 * forward read starts at the earliest opening event S of the session's open trips (`afterEventSeq` S - 1), because
 * every job event that decides `awaitingOutcome` comes after an opening event; its cost grows with the open trips'
 * part of the session, not with the session's history. Only when no event at or after S has a usable label is the
 * range before S read as well, from the session's first event, for the label only, until a page reaches S - 1: that
 * fallback costs one page per 500 events before S and is needed only when the opening event and everything after it
 * are unlabelled.
 */
async function scanSession(reader: TripSeedReader, pluginSessionId: string, trips: readonly TripRecord[]): Promise<Result<SessionScan>> {
  const scan = newScan(trips);
  const first = trips.reduce((min, trip) => { const opened = openedAt(trip); return opened < min ? opened : min; }, openedAt(trips[0]));
  const before = first > 0n ? first - 1n : 0n;
  for (let after = before; ;) {
    const page = await reader.listEvents(pluginSessionId, {limit: MAX_EVENT_PAGE, afterEventSeq: after.toString()});
    if (!page.ok) return page;
    for (const event of page.value) observe(scan, event);
    if (page.value.length < MAX_EVENT_PAGE) break;
    after = BigInt(page.value[page.value.length - 1].eventSeq);
  }
  if (scan.lastLabel !== null || before === 0n) return {ok: true, value: scan};
  for (let after = 0n; ;) {
    const page = await reader.listEvents(pluginSessionId, {limit: MAX_EVENT_PAGE, afterEventSeq: after.toString()});
    if (!page.ok) return page;
    for (const event of page.value) if (BigInt(event.eventSeq) <= before) observe(scan, event, true);
    if (page.value.length < MAX_EVENT_PAGE) break;
    after = BigInt(page.value[page.value.length - 1].eventSeq);
    if (after >= before) break;
  }
  return {ok: true, value: scan};
}

/**
 * The seeds of every stored open trip of `game`, in trip creation order. Open trips are listed with the storage filter,
 * page by page; each trip session is scanned once, when its first trip is seeded (scanSession). The first failed read
 * is returned as the result.
 */
export async function readTripSeeds(reader: TripSeedReader, game: TripGame): Promise<Result<TripSeed[]>> {
  const trips: TripRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await reader.listTrips({game, outcome: 'open', limit: MAX_TRIP_PAGE, ...(cursor !== undefined ? {cursor} : {})});
    if (!page.ok) return page;
    trips.push(...page.value.trips);
    cursor = page.value.nextCursor ?? undefined;
  } while (cursor !== undefined);
  const scans = new Map<string, SessionScan>(), seeds: TripSeed[] = [];
  for (const trip of trips) {
    let scan = scans.get(trip.pluginSessionId);
    if (scan === undefined) {
      const read = await scanSession(reader, trip.pluginSessionId, trips.filter(other => other.pluginSessionId === trip.pluginSessionId));
      if (!read.ok) return read;
      scan = read.value;
      scans.set(trip.pluginSessionId, scan);
    }
    const resume = reader.resumePoint === undefined ? undefined : await reader.resumePoint(trip.tripUuid);
    if (resume !== undefined && !resume.ok) return resume;
    // A checkpoint job (J9) comes with the trip record, so no event is read for it.
    if (trip.jobConfigurationEventSeq === null) { seeds.push(seedOf(trip, undefined, scan, resume?.value)); continue; }
    const job = await reader.getEvent(trip.pluginSessionId, trip.jobConfigurationEventSeq);
    if (!job.ok) return job;
    seeds.push(seedOf(trip, job.value, scan, resume?.value));
  }
  return {ok: true, value: seeds};
}
