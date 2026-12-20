import {candidate as uploadCandidate,discoverRevision,syncEnabled,redirectReservation} from './upload-discovery';
import {advanceCoverage as advanceLogicalCoverage, applyCoverage, cleanLoadWindow, COVERAGE_LOSS, latestCoverage, originalCoverage, validCoverage, validCapturedEndpoint, type CoverageEndpoint, type LogicalCoverage} from './logical-coverage';
import {gameDistanceStep} from '../../../telemetry-core/src/trips/game-distance';
import {loadedStartCorroborated, matchesSavedEndpoint, savedEndpointLimits} from '../../../telemetry-core/src/trips/saved-endpoint';
import type Database from 'better-sqlite3';
import type {JobConfiguration} from '../../../contracts/src/protocol-v1';
import {compatibleContinuation, continuationFingerprint, learnContinuationConstraints, type ContinuationConstraints, type ProfileObservation} from '../../../telemetry-core/src/trips/continuation';
import {decideMembership, decideRetroactive, type MembershipCandidate} from '../../../telemetry-core/src/trips/membership';
import {advanceProgress, restoredProgress, type ProgressAnchor, type ProgressCheckpoint} from '../../../telemetry-core/src/trips/progress';
import type {CapturedEndpoint, CapturedRunning, SampleInput, TripEffect} from '../api';
import {fail} from '../errors';
import {jobValues} from './journal';
import {advanceHardMode, hardModeLoss, emptyHardModeCounts, qualifiesHardMode} from '../../../telemetry-core/src/hard-mode';
import {readHardModeDetails} from './hard-mode';
import {rootBound} from './identity-pending';
import {applyQuantities, chargeRetroactiveSplice, defaultEngine, junctionCoverage, projectQuantitySample, proofWait, quantitiesEnabled, spliceMember} from './quantities';

export type LogicalRow = Record<string, unknown>;
const get = (db: Database.Database, sql: string, ...args: unknown[]) => db.prepare(sql).get(...args) as LogicalRow | undefined;
export const logicalEnabled = (db: Database.Database) => Number(db.pragma('user_version', {simple: true})) >= 4;
/** Schema 9 records membership decisions and per-session profile boundaries. */
export const decisionsEnabled = (db: Database.Database) => Number(db.pragma('user_version', {simple: true})) >= 9;
/**
 * Inserts the pending decision of a raw trip unless it already has one. `raw_closed_event_seq` copies the trip's close
 * carrier, which a trip.close earlier in the same transaction may already have written.
 */
function pendingDecision(db: Database.Database, row: LogicalRow): void {
  db.prepare(`INSERT OR IGNORE INTO logical_membership_decisions(trip_ref, game, plugin_session_ref, rule_version, state, reason, raw_closed_event_seq)
    VALUES (?, ?, ?, 1, 'pending', 'profile-unverified', ?)`).run(row.id, row.game, row.plugin_session_ref, row.closed_by_event_seq ?? null);
}
/**
 * Records a final decision of a still pending row. `decided_revision` is the highest logical revision id when the decision
 * row is written; a decided row never changes (I3).
 */
function recordDecision(db: Database.Database, trip: unknown, state: 'joined' | 'root' | 'separate', reason: string, target: unknown): void {
  db.prepare(`UPDATE logical_membership_decisions SET state = ?, reason = ?, target_logical_ref = ?, decided_revision = (SELECT coalesce(max(id), 0) FROM logical_revisions)
    WHERE trip_ref = ? AND state = 'pending'`).run(state, reason, target, trip);
}
export const encodeRow = (value: unknown) => JSON.stringify(value, (_key, v: unknown) => typeof v === 'bigint' ? {$integer: v.toString()} : v);
export const decodeRow = (value: unknown): LogicalRow => {
  const row = JSON.parse(String(value), (_key, v: unknown) => v && typeof v === 'object' && '$integer' in v ? BigInt((v as {$integer: string}).$integer) : v) as LogicalRow;
  if (Object.hasOwn(row, '_coverage') && (!validCoverage(row._coverage) || row._coverage.acceptancePending===true)) row.recording_completeness = 'partial';
  return row;
};
const raw = (db: Database.Database, id: unknown) => get(db, 'SELECT * FROM trips WHERE id = ?', id)!;
const job = (db: Database.Database, row: LogicalRow) => jobValues(get(db, 'SELECT * FROM job_configurations WHERE id = ?', row.job_configuration_ref)!);
export function logicalFor(db: Database.Database, trip: unknown): bigint {
  const row = get(db, 'SELECT logical_ref FROM logical_memberships WHERE trip_ref = ?', trip);
  if (!row) fail('DATABASE_CORRUPT');
  return row.logical_ref as bigint;
}
function createGroup(db: Database.Database, row: LogicalRow): void {
  const created = db.prepare('INSERT OR IGNORE INTO logical_trips(id, trip_uuid, latest_trip_ref, game) VALUES (?, ?, ?, ?)').run(row.id, row.trip_uuid, row.id, row.game).changes;
  db.prepare('INSERT OR IGNORE INTO logical_memberships(trip_ref, logical_ref, decision_key) VALUES (?, ?, ?)').run(row.id, row.id, `open-v1:${String(row.trip_uuid)}`);
  if (created && decisionsEnabled(db)) pendingDecision(db, row);
  if (created && quantitiesEnabled(db)) db.prepare('UPDATE logical_trips SET accounting_engine = ? WHERE id = ?').run(defaultEngine(db), row.id);
  if (created) revise(db, row.id as bigint, originalCoverage(db, row));
}
/** Private proof is source-qualified and bounded. Events older than this boundary cannot borrow it. */
export function admittedProfile(proof: ProfileObservation | undefined, source: {game: string; pluginSessionId: string; processInstanceId: string}, clock: string, at: string): ProfileObservation | undefined {
  if (proof === undefined) return undefined;
  if (typeof proof !== 'object' || proof === null || Object.keys(proof).sort().join(',') !== 'afterMonotonicNs,binding,game,loadGeneration,pluginSessionId,processInstanceId,scope,sourceClockId,version'
    || proof.version !== 1 || !/^[0-9a-f]{64}$/.test(proof.scope) || !/^[0-9a-f]{64}$/.test(proof.binding)
    || !Number.isSafeInteger(proof.loadGeneration) || proof.loadGeneration < 0 || !/^(0|[1-9][0-9]{0,19})$/.test(proof.afterMonotonicNs)
    || BigInt(proof.afterMonotonicNs) > 18_446_744_073_709_551_615n) fail('INVALID_INPUT');
  return proof.game === source.game && proof.pluginSessionId === source.pluginSessionId && proof.processInstanceId === source.processInstanceId
    && proof.sourceClockId === clock && BigInt(at) >= BigInt(proof.afterMonotonicNs) ? proof : undefined;
}
/**
 * Bounded unresolved slot lookup; migrated history and already decided recordings never participate. Candidates share the
 * segment's game, profile scope and job fingerprint; decideMembership owns the rules.
 */
export function associate(db: Database.Database, row: LogicalRow, proof: ProfileObservation | undefined, currentJob: JobConfiguration): bigint {
  if(syncEnabled(db))uploadCandidate(db,row.id);
  createGroup(db, row);
  let id = logicalFor(db, row.id);const group=get(db,'SELECT * FROM logical_trips WHERE id=?',id)!;
  const membership = get(db, 'SELECT proof_json FROM logical_memberships WHERE trip_ref = ?', row.id)!;
  // An open raw trip recorded before schema 9 without proof is still undecided; a closed or proof-bearing one never gets a row.
  const decisions = decisionsEnabled(db);
  if (decisions && row.outcome === 'open' && membership.proof_json === null) pendingDecision(db, row);
  if (!proof || group.retired === 1n || row.outcome !== 'open') return id;
  // I4: the same admitted proof first resolves the session's earlier closed pending segments, oldest first; while any is
  // left, this segment stays pending too, so its own decision always sees its resolved predecessors. It runs only while
  // this segment is undecided: once its proof is stored, every earlier segment of the session was already resolved.
  if (decisions && membership.proof_json === null && resolvePendingInSession(db, row.plugin_session_ref as bigint, proof, row.id as bigint, 8).remaining > 0) return id;
  const recordedJob=job(db,row),known=JSON.parse(String(group.canonical_constraints)) as ContinuationConstraints;
  const recorded=learnContinuationConstraints(known,recordedJob);
  const learned = recorded===null?null:learnContinuationConstraints(recorded,currentJob);
  if (membership.proof_json !== null) {
    if (learned) db.prepare('UPDATE logical_trips SET canonical_constraints=? WHERE id=?').run(JSON.stringify(learned),id);
    else db.prepare('UPDATE logical_trips SET retired=1 WHERE id=?').run(id);
    return id;
  }
  const fingerprint = continuationFingerprint(currentJob);
  // The logical_candidates index bounds the lookup; two matching rows already make the segment ambiguous.
  const rows = fingerprint === null ? [] : db.prepare(`SELECT * FROM logical_trips WHERE game = ? AND profile_scope = ? AND fingerprint = ? AND retired = 0 AND id <> ? ORDER BY id LIMIT 2`)
    .all(row.game, proof.scope, fingerprint, id) as LogicalRow[];
  const combinedFor = (candidate: LogicalRow) => {
    const candidateRecorded = learnContinuationConstraints(JSON.parse(String(candidate.canonical_constraints)) as ContinuationConstraints, recordedJob);
    return candidateRecorded === null ? null : learnContinuationConstraints(candidateRecorded, currentJob);
  };
  const candidates: MembershipCandidate<LogicalRow>[] = rows.map(candidate => ({ref: candidate,
    compatible: rows.length === 1 && combinedFor(candidate) !== null && compatibleContinuation(job(db, raw(db, candidate.id)), currentJob)}));
  const decision = decideMembership({profileVerified: true, recordedJob, currentJob, consistent: learned !== null, candidates});
  // Missing evidence retires nothing; a later proof-bearing reading of this open raw trip decides again.
  if (decision.state === 'pending') {
    if (decisions) db.prepare(`UPDATE logical_membership_decisions SET reason = ? WHERE trip_ref = ? AND state = 'pending'`).run(decision.reason, row.id);
    return id;
  }
  let pendingCoverage: LogicalCoverage | undefined, combined: ContinuationConstraints | null = null;
  if (decision.state === 'joined') {
    const candidate = decision.target;
    combined = combinedFor(candidate);
    redirectReservation(db,row.id,candidate.id);
    // Keep the public UUID of the original recording. Never change a raw trip's session or event identity.
    db.prepare('UPDATE logical_memberships SET logical_ref = ?, previous_logical_ref = ?, joined_after_revision = (SELECT coalesce(max(id),0) FROM logical_revisions) WHERE trip_ref = ?').run(candidate.id, id, row.id);
    const coverage = latestCoverage(db, candidate.id).value;
    const ownAcceptancePending=latestCoverage(db,id).value?.acceptancePending===true;
    const abandonedGroup = id;
    db.prepare('UPDATE logical_trips SET retired = 1 WHERE id = ?').run(id);
    id = candidate.id as bigint;
    const originalAudit = readHardModeDetails(raw(db, id).hard_mode_details), memberAudit = readHardModeDetails(row.hard_mode_details);
    if (originalAudit?.version === 1 && memberAudit?.version === 2) {
      // A continued legacy trip keeps its original strict interruption policy.
      const legacy = hardModeLoss(advanceHardMode(advanceHardMode(null, memberAudit.opening), memberAudit.latest), memberAudit.opening.observedUtcMs, 'source-changed');
      db.prepare('UPDATE trips SET hard_mode_details=?, is_hard_mode=0 WHERE id=?').run(JSON.stringify(legacy), row.id);
    }

    db.prepare('UPDATE logical_trips SET latest_trip_ref = ?, member_count = member_count + 1, accounting_rebased=1,canonical_constraints=? WHERE id = ?').run(row.id,JSON.stringify(combined), id);
    revise(db,abandonedGroup);
    // A previous member's junction still waiting for its proof (ET-112k) never got it: an unknown loss.
    if (coverage) pendingCoverage = {...coverage,...(ownAcceptancePending?{acceptancePending:true}:{}), sampleResumePending:false, proofPending: undefined,
      losses: coverage.losses | (coverage.proofPending === undefined ? 0 : COVERAGE_LOSS.unknown), member: String(row.id), phase: 'pending', endpoint: latestEndpoint(db, coverage.endpoint, candidate.progress_head, candidate.latest_trip_ref),
      window: {session: String(row.plugin_session_ref), opened: row.opened_event_ref === null ? null : (row.opened_event_ref as bigint).toString()}};
  } else if (decision.interrupt) {
    // Complete verified evidence of another, conflicting or ambiguous job replaces the other unresolved trips of the profile
    // permanently; their outcome remains unknown.
    const previous = db.prepare('SELECT id FROM logical_trips WHERE game = ? AND profile_scope = ? AND retired = 0 AND id <> ? ORDER BY id').pluck().all(row.game, proof.scope, id) as bigint[];
    db.prepare('UPDATE logical_trips SET retired = 1, interrupted = 1 WHERE game = ? AND profile_scope = ? AND retired = 0 AND id <> ?').run(row.game, proof.scope, id);
    for (const ref of previous) revise(db, ref);
  }
  db.prepare('UPDATE logical_memberships SET proof_json = ? WHERE trip_ref = ?').run(JSON.stringify(proof), row.id);
  db.prepare('UPDATE logical_trips SET profile_scope = ?, fingerprint = ?,canonical_constraints=? WHERE id = ?').run(proof.scope,decision.fingerprint,JSON.stringify(decision.state === 'joined' ? combined : learned ?? recorded ?? known),id);
  if (decision.state === 'joined') pendingCoverage = junctionCoverage(db, row, pendingCoverage, spliceMember(db, id, row), true) ?? pendingCoverage;
  if (pendingCoverage) revise(db, id, pendingCoverage);
  if (decisions) recordDecision(db, row.id, decision.state, decision.reason, decision.state === 'joined' ? id : null);
  return id;
}

/**
 * Schema 9, inside the caller's transaction: decides one closed pending segment S from a later admitted proof of its own
 * plugin session (retroactiveGate, then the live rules with the recorded job). `skipped` when S is no closed, pending,
 * proof-less self-root. A separate segment keeps its singleton and stores no proof; a root or join stores the proof as
 * the live decision does. A joined target becomes partial (sticky unknown loss) and is retired when S was delivered or
 * cancelled, or interrupted when S was replaced by a different job.
 */
export function resolveClosed(db: Database.Database, tripRef: bigint, proof: ProfileObservation): 'joined' | 'root' | 'separate' | 'skipped' {
  const pending = get(db, 'SELECT * FROM logical_membership_decisions WHERE trip_ref = ?', tripRef), row = raw(db, tripRef);
  const membership = get(db, 'SELECT logical_ref, proof_json FROM logical_memberships WHERE trip_ref = ?', tripRef);
  if (pending?.state !== 'pending' || row.outcome === 'open' || !membership || membership.logical_ref !== row.id || membership.proof_json !== null) return 'skipped';
  const id = row.id as bigint, group = get(db, 'SELECT * FROM logical_trips WHERE id = ?', id)!;
  const boundary = (get(db, 'SELECT through_event_seq FROM session_profile_boundaries WHERE plugin_session_ref = ?', row.plugin_session_ref)?.through_event_seq ?? null) as string | null;
  // Mirrors the reading switch close: a decision of this session after its last boundary under another scope means the
  // session's profile changed while no trip was open.
  const sessionScopeConflict = get(db, `SELECT 1 FROM logical_membership_decisions d JOIN logical_memberships m ON m.trip_ref = d.trip_ref
    WHERE d.plugin_session_ref = ? AND d.state IN ('joined','root') AND (d.raw_closed_event_seq IS NULL OR d.raw_closed_event_seq > ?)
      AND json_extract(m.proof_json, '$.scope') <> ? LIMIT 1`, row.plugin_session_ref, boundary ?? '', proof.scope) !== undefined;
  const {recordedJob, known, recorded, learned, candidates, combinedFor} = closedCandidates(db, row, group, proof.scope);
  const decision = decideRetroactive({closedByOwnSession: row.closed_by_session_ref === row.plugin_session_ref, rawClosedEventSeq: (pending.raw_closed_event_seq ?? null) as string | null,
    boundaryThroughEventSeq: boundary, sessionScopeConflict, ownRootBound: rootBound(db, id)}, {recordedJob, consistent: learned !== null, candidates},
  target => target.latest_trip_ref as bigint, id);
  if (decision.state === 'pending') return 'skipped';
  if (decision.state === 'separate') {
    recordDecision(db, id, 'separate', decision.reason, null);
    revise(db, id);
    return 'separate';
  }
  if (decision.state === 'root') {
    // A retroactive root retires no other trip (decideRetroactive): the later proof does not verify S's profile at the
    // time S was recorded, and only complete, live, verified evidence replaces other unresolved trips.
    db.prepare('UPDATE logical_memberships SET proof_json = ? WHERE trip_ref = ?').run(JSON.stringify(proof), id);
    db.prepare('UPDATE logical_trips SET profile_scope = ?, fingerprint = ?, canonical_constraints = ? WHERE id = ?').run(proof.scope, decision.fingerprint, JSON.stringify(learned ?? recorded ?? known), id);
    recordDecision(db, id, 'root', decision.reason, null);
    revise(db, id);
    return 'root';
  }
  joinClosedMember(db, row, decision.target, {proof, combined: combinedFor(decision.target), fingerprint: decision.fingerprint});
  return 'joined';
}
/**
 * The bounded candidate lookup of the closed self-root segment `row` of group `group`, with the recorded job as the current
 * reading: unretired groups of the same game and job fingerprint other than the segment's own, at most two, of profile
 * scope `scope` or, when `scope` is null (the history repair), of any known scope. Only a single candidate can be
 * compatible, as in the live lookup.
 */
export function closedCandidates(db: Database.Database, row: LogicalRow, group: LogicalRow, scope: string | null) {
  const id = row.id as bigint;
  const recordedJob = job(db, row), known = JSON.parse(String(group.canonical_constraints)) as ContinuationConstraints;
  const recorded = learnContinuationConstraints(known, recordedJob), learned = recorded === null ? null : learnContinuationConstraints(recorded, recordedJob);
  const fingerprint = continuationFingerprint(recordedJob);
  const rows = fingerprint === null ? [] : (scope === null
    ? db.prepare(`SELECT * FROM logical_trips WHERE game = ? AND profile_scope IS NOT NULL AND fingerprint = ? AND retired = 0 AND id <> ? ORDER BY id LIMIT 2`).all(row.game, fingerprint, id)
    : db.prepare(`SELECT * FROM logical_trips WHERE game = ? AND profile_scope = ? AND fingerprint = ? AND retired = 0 AND id <> ? ORDER BY id LIMIT 2`).all(row.game, scope, fingerprint, id)) as LogicalRow[];
  const combinedFor = (candidate: LogicalRow) => {
    const candidateRecorded = learnContinuationConstraints(JSON.parse(String(candidate.canonical_constraints)) as ContinuationConstraints, recordedJob);
    return candidateRecorded === null ? null : learnContinuationConstraints(candidateRecorded, recordedJob);
  };
  const candidates: MembershipCandidate<LogicalRow>[] = rows.map(candidate => ({ref: candidate,
    compatible: rows.length === 1 && combinedFor(candidate) !== null && compatibleContinuation(job(db, raw(db, candidate.id)), recordedJob)}));
  return {recordedJob, known, recorded, learned, fingerprint, candidates, combinedFor};
}
/**
 * Joins the closed self-root segment `row` into `target` inside the caller's transaction: the join tail of resolveClosed,
 * shared with the owner-attested history repair (ET-112g). A `proof` is stored on the member and sets the target's scope;
 * without one (the repair) nothing is stored and the target keeps its scope. The target's member_count rises in the same
 * transaction, the member is spliced retroactively, the member's terminal ends the target, the member and then the target
 * are revised with partial coverage, and the member's decision row changes only while it is pending.
 */
export function joinClosedMember(db: Database.Database, row: LogicalRow, target: LogicalRow, options: {proof: ProfileObservation | null; combined: ContinuationConstraints | null; fingerprint: string}): void {
  const id = row.id as bigint, targetId = target.id as bigint, {proof, combined} = options;
  redirectReservation(db, id, targetId);
  db.prepare('UPDATE logical_memberships SET logical_ref = ?, previous_logical_ref = ?, joined_after_revision = (SELECT coalesce(max(id),0) FROM logical_revisions) WHERE trip_ref = ?').run(targetId, id, id);
  db.prepare('UPDATE logical_trips SET retired = 1 WHERE id = ?').run(id);
  const originalAudit = readHardModeDetails(raw(db, targetId).hard_mode_details), memberAudit = readHardModeDetails(row.hard_mode_details);
  if (originalAudit?.version === 1 && memberAudit?.version === 2) {
    // A continued legacy trip keeps its original strict interruption policy.
    const legacy = hardModeLoss(advanceHardMode(advanceHardMode(null, memberAudit.opening), memberAudit.latest), memberAudit.opening.observedUtcMs, 'source-changed');
    db.prepare('UPDATE trips SET hard_mode_details=?, is_hard_mode=0 WHERE id=?').run(JSON.stringify(legacy), id);
  }
  db.prepare(`UPDATE logical_trips SET latest_trip_ref = ?, member_count = member_count + 1, accounting_rebased = 1, canonical_constraints = ?, profile_scope = ?, fingerprint = ?
    WHERE id = ?`).run(id, JSON.stringify(combined), proof?.scope ?? target.profile_scope, options.fingerprint, targetId);
  if (proof) db.prepare('UPDATE logical_memberships SET proof_json = ? WHERE trip_ref = ?').run(JSON.stringify(proof), id);
  // The terminal of S ends the continued trip as it would have live; another close leaves the target unresolved.
  if (row.outcome === 'delivered' || row.outcome === 'cancelled') db.prepare('UPDATE logical_trips SET retired = 1, interrupted = 0 WHERE id = ?').run(targetId);
  else if (row.close_reason === 'different-job') db.prepare('UPDATE logical_trips SET retired = 1, interrupted = 1 WHERE id = ?').run(targetId);
  spliceMember(db, targetId, row, true);
  const prior = latestCoverage(db, targetId).value;
  revise(db, id);
  // S's quantities were recorded outside the target's accounting chain: the target stays partial with no endpoint.
  revise(db, targetId, {version: 1, start: prior?.start ?? 'unproven', losses: (prior?.losses ?? 0) | COVERAGE_LOSS.unknown, member: String(id), phase: 'active', endpoint: null, window: null});
  recordDecision(db, id, 'joined', 'matched', targetId);
}
/**
 * I4 and resolvePendingMemberships: resolves, oldest first, at most `limit` closed pending segments of one plugin session
 * with that session's admitted proof, optionally only those before `before`. `remaining` counts the same predicate after.
 * A proof of another session resolves nothing.
 */
export function resolvePendingInSession(db: Database.Database, sessionRef: bigint, proof: ProfileObservation, before: bigint | undefined, limit: number): {resolved: number; remaining: number} {
  if (get(db, 'SELECT plugin_session_uuid FROM plugin_sessions WHERE id = ?', sessionRef)?.plugin_session_uuid !== proof.pluginSessionId) return {resolved: 0, remaining: 0};
  const where = `WHERE plugin_session_ref = ? AND state = 'pending' AND raw_closed_event_seq IS NOT NULL${before === undefined ? '' : ' AND trip_ref < ?'}`;
  const args: unknown[] = before === undefined ? [sessionRef] : [sessionRef, before];
  const refs = db.prepare(`SELECT trip_ref FROM logical_membership_decisions ${where} ORDER BY trip_ref LIMIT ?`).pluck().all(...args, limit) as bigint[];
  let resolved = 0;
  // Engine 1: the write transaction's replay budget defers the rest; they stay pending for a later transaction.
  for (const ref of refs) {
    if (!chargeRetroactiveSplice(db, ref)) break;
    if (resolveClosed(db, ref, proof) !== 'skipped') resolved++;
  }
  const remaining = Number(db.prepare(`SELECT count(*) FROM logical_membership_decisions ${where}`).pluck().get(...args));
  return {resolved, remaining};
}
/**
 * Schema 9: a new plugin session of the game ends every earlier process, so at most `limit` closed pending segments of
 * earlier sessions (lower ids, in first-seen order) become separate/process-ended, oldest session first; a late commit of an
 * older session never finalizes a newer one. Open pending trips are left to their own rules.
 */
export function finalizePending(db: Database.Database, game: string, currentSessionRef: bigint, limit: number): number {
  if (!decisionsEnabled(db)) return 0;
  const refs = db.prepare(`SELECT trip_ref FROM logical_membership_decisions WHERE game = ? AND state = 'pending' AND plugin_session_ref < ? AND raw_closed_event_seq IS NOT NULL
    ORDER BY plugin_session_ref, trip_ref LIMIT ?`).pluck().all(game, currentSessionRef, limit) as bigint[];
  for (const ref of refs) {
    recordDecision(db, ref, 'separate', 'process-ended', null);
    revise(db, logicalFor(db, ref));
  }
  return refs.length;
}

/** Summary uses opening identity, final observed outcome, and irreversible evidence from every recording. */
export function projectionRow(db: Database.Database, id: bigint, includeProgress=true): LogicalRow {
  const group = get(db, 'SELECT * FROM logical_trips WHERE id = ?', id)!, first = raw(db, id), last = raw(db, group.latest_trip_ref);
  const row: LogicalRow = {...last, id, trip_uuid: first.trip_uuid, plugin_session_ref: first.plugin_session_ref, job_configuration_ref: first.job_configuration_ref,
    opened_by: first.opened_by, opened_event_ref: first.opened_event_ref, started_utc_ms: first.started_utc_ms, created_utc_ms: first.created_utc_ms,
    game_mode: first.game_mode, game_mode_method: first.game_mode_method, game_mode_confidence: first.game_mode_confidence};
  if (Object.hasOwn(first, 'cargo_classification')) row.cargo_classification = first.cargo_classification;
  delete row.cargo_classification_generation;
  const rawPath=Number(group.member_count)===1 && group.accounting_rebased===0n;
  row._moneyIncomplete=group.reconciliation_unknown===1n;
  row._currentProgress=group.progress_head===null || get(db,'SELECT trip_ref FROM logical_progress WHERE id=?',group.progress_head)!.trip_ref===group.latest_trip_ref;
  row._rawDistance=rawPath && row.observed_distance_m_state==='available';row._rawFuel=rawPath && row.fuel_used_l_state==='available';
  const coverage = latestCoverage(db, id);
  applyCoverage(row, group, coverage.value, coverage.present);
  if (group.mode_ambiguous === 1n || first.game_mode_ambiguous === 1n || last.game_mode_ambiguous === 1n
    || last.game_mode !== first.game_mode || last.game_mode_method !== first.game_mode_method || last.game_mode_confidence !== first.game_mode_confidence) row.game_mode_ambiguous = 1n;
  const opening = readHardModeDetails(first.hard_mode_details), latest = readHardModeDetails(last.hard_mode_details);
  const loss = group.first_loss_json === null ? null : JSON.parse(group.first_loss_json as string) as NonNullable<import('../../../contracts/src/hard-mode').HardModeDetails['firstLoss']>;
  if (opening?.version === 2) {
    const counts = emptyHardModeCounts();
    let firstDiagnostic = opening.firstDiagnostic, latestDiagnostic = opening.latestDiagnostic;
    const members = db.prepare('SELECT t.hard_mode_details FROM logical_memberships m JOIN trips t ON t.id=m.trip_ref WHERE m.logical_ref=? ORDER BY t.id').iterate(id);
    for (const member of members as Iterable<{hard_mode_details: unknown}>) {
      const audit = readHardModeDetails(member.hard_mode_details);
      if (audit?.version !== 2) continue;
      for (const key of ['passingChecks', 'failingChecks', 'unknownChecks'] as const) {counts[key] += audit[key]; if (!Number.isSafeInteger(counts[key])) fail('DATABASE_CORRUPT');}
      firstDiagnostic ??= audit.firstDiagnostic; latestDiagnostic = audit.latestDiagnostic ?? latestDiagnostic;
    }
    row.hard_mode_details = JSON.stringify({...opening, latest: latest?.latest ?? opening.latest, ...counts, checkpoint: null, firstDiagnostic, latestDiagnostic});
    row.is_hard_mode = qualifiesHardMode(counts, row.outcome === 'delivered') ? 1n : 0n;
  } else if (opening === null) {
    row.hard_mode_details = null; row.is_hard_mode = 0n;
  } else if (latest) row.hard_mode_details = JSON.stringify({...opening, latest: latest.latest, manualDelivery: latest.manualDelivery, firstLoss: loss ?? opening.firstLoss});
  if (opening?.version !== 2 && group.hard_mode_lost === 1n) row.is_hard_mode = 0n;
  if (group.interrupted === 1n && row.outcome !== 'delivered' && row.outcome !== 'cancelled') {
    row.outcome = 'none'; row.close_reason = 'different-job';
  } else if (group.profile_scope !== null && group.retired === 0n && row.outcome === 'none') {
    row.outcome = 'open'; row.close_reason = null; row.ended_utc_ms = null; row.closed_by_session_ref = null; row.closed_by_event_seq = null;
  }
  if (group.progress_head !== null && includeProgress) applyProgress(db,row,group.progress_head);
  else if(group.accounting_engine===1n){row.observed_distance_m=null;row.observed_distance_m_state='not-observed';row.fuel_used_l=null;row.fuel_used_l_state='not-observed';}
  else if(group.progress_head!==null || Number(group.member_count)>1){
    if(!row._rawDistance){row.observed_distance_m=null;row.observed_distance_m_state='not-observed';}
    if(!row._rawFuel){row.fuel_used_l=null;row.fuel_used_l_state='not-observed';}
  }

  return row;
}
function latchEvidence(db: Database.Database, id: bigint): void {
  const group = get(db, 'SELECT latest_trip_ref FROM logical_trips WHERE id = ?', id)!, first = raw(db,id), last = raw(db,group.latest_trip_ref);
  const details = readHardModeDetails(last.hard_mode_details), firstDetails = readHardModeDetails(first.hard_mode_details);
  const loss = firstDetails?.firstLoss ?? details?.firstLoss;
  db.prepare(`UPDATE logical_trips SET hard_mode_lost = max(hard_mode_lost, ?), first_loss_json = coalesce(first_loss_json, ?),
    mode_ambiguous = max(mode_ambiguous, ?) WHERE id = ?`).run(!details || details.firstLoss !== null || !firstDetails || firstDetails.firstLoss !== null ? 1 : 0,
      loss ? JSON.stringify(loss) : null, first.game_mode_ambiguous === 1n || last.game_mode_ambiguous === 1n || last.game_mode !== first.game_mode
      || last.game_mode_method !== first.game_mode_method || last.game_mode_confidence !== first.game_mode_confidence ? 1 : 0, id);
}
/**
 * Engine 1: the delivery of a job whose start a load left unproven, with no loss, confirms that start when the game's job
 * distance exceeds the trip's recorded distance by at most UNREAD_DRIVE_METERS. One raw trip is decided by the reducer's
 * check of the same rule; this one also covers a trip that continued across reconnections, game restarts and loads. Only
 * the first recording's load annotation, which advanceCoverage turns into an unproven start, qualifies: a start unproven
 * for another reason, such as a job configured without a clear before it, stays unproven.
 */
function confirmLoadedStart(db: Database.Database, id: bigint, group: LogicalRow, latest: LogicalRow, coverage: LogicalCoverage, head: unknown): void {
  if (group.accounting_engine !== 1n || latest.outcome !== 'delivered' || coverage.start !== 'unproven' || coverage.losses !== 0
    || coverage.phase === 'pending' || coverage.acceptancePending === true || coverage.rollback) return;
  const loadNote = (causes: string) => get(db, `SELECT id FROM completeness_intervals WHERE trip_ref=? AND json_extract(detail_json,'$.annotation')=1
    AND json_extract(detail_json,'$.rollbackVersion') IS NULL AND json_extract(detail_json,'$.cause') IN (${causes}) LIMIT 1`, id);
  // A start that the opening's own events leave unproven qualifies only when the job opened during the load.
  if (originalCoverage(db, raw(db, id)).start === 'observed' ? !loadNote(`'opened-at-load','save-load'`) : !loadNote(`'opened-at-load'`)) return;
  const delivery = get(db, 'SELECT distance_m,distance_m_state FROM job_deliveries WHERE event_ref=?', latest.outcome_event_ref);
  const observed = applyQuantities(db, {}, head)?.observed_distance_m;
  if (delivery?.distance_m_state === 'available' && loadedStartCorroborated(Number(delivery.distance_m), typeof observed === 'number' ? observed : null))
    coverage.start = 'observed';
}
export function revise(db: Database.Database, id: bigint, override?: LogicalCoverage): void {
  latchEvidence(db,id);
  const row = projectionRow(db, id,false), head = get(db, 'SELECT progress_head FROM logical_trips WHERE id = ?', id)!.progress_head;
  const group = get(db, 'SELECT * FROM logical_trips WHERE id=?', id)!;
  const latest = raw(db, group.latest_trip_ref), coverage = advanceLogicalCoverage(db, id, group, latest, override);
  if (coverage) confirmLoadedStart(db, id, group, latest, coverage, head);
  applyCoverage(row, group, coverage, latestCoverage(db,id).present || override !== undefined);
  const max = (table: string) => get(db, `SELECT coalesce(max(id),0) AS id FROM ${table}`)!.id;
  const member = get(db, 'SELECT max(trip_ref) AS id FROM logical_memberships WHERE logical_ref = ?', id)!.id;

  const metadata=encodeRow(row);
  db.prepare('INSERT OR IGNORE INTO logical_projection_states(row_json) VALUES(?)').run(metadata);
  const state=get(db,'SELECT id FROM logical_projection_states WHERE row_json=?',metadata)!.id;
  const revision=db.prepare(`INSERT INTO logical_revisions(logical_ref,state_ref,member_through,event_through,gap_through,sample_through,interval_through,progress_head) VALUES(?,?,?,?,?,?,?,?)`)
    .run(id, state, member ?? 0n, max('events'), max('event_gaps'), max('samples'), max('completeness_intervals'), head);
  discoverRevision(db,id,revision.lastInsertRowid);
}
export function projectEffects(db: Database.Database, effects: TripEffect[] | undefined, proof?: ProfileObservation): void {
  if (!logicalEnabled(db)) return;
  const affected = new Set<bigint>();
  for (const effect of effects ?? []) {
    const uuid = 'tripUuid' in effect ? effect.tripUuid : effect.kind === 'completeness.add' ? effect.interval.tripUuid : null;
    if (!uuid) continue;
    const row = get(db, 'SELECT * FROM trips WHERE trip_uuid = ?', uuid);
    if (!row) continue;
    createGroup(db, row);
    const id = effect.kind === 'trip.open' ? associate(db, row, proof, job(db, row)) : logicalFor(db, row.id);
    if (effect.kind === 'trip.close' && (effect.outcome === 'delivered' || effect.outcome === 'cancelled' || effect.closeReason === 'different-job'))
      db.prepare('UPDATE logical_trips SET retired = 1, interrupted = ? WHERE id = ?').run(effect.closeReason === 'different-job' ? 1 : 0, id);
    affected.add(id);
  }
  for (const id of affected) revise(db, id);
}

/** Sample endpoints, membership and the selected accounting head commit together. Raw samples are never rewritten. */
export function projectSample(db: Database.Database, session: {game: string; process_instance_uuid: string}, pluginSessionId: string, sample: SampleInput, sampleId: bigint, now: number): void {
  if (!logicalEnabled(db) || !sample.tripUuid || !sample.recording) return;
  const row = get(db, 'SELECT * FROM trips WHERE trip_uuid = ?', sample.tripUuid)!;
  if(sample.recording.processInstanceId!==session.process_instance_uuid) fail('INVALID_INPUT');
  const proof = admittedProfile(sample.recording.profile, {game: session.game, processInstanceId: session.process_instance_uuid, pluginSessionId}, sample.sourceClockId, sample.monotonicNs);
  const id = associate(db, row, proof, sample.recording.job);
  let truckRef:unknown=null;
  if(sample.recording.truck!==null){db.prepare('INSERT OR IGNORE INTO logical_trucks(identity_key) VALUES(?)').run(sample.recording.truck);truckRef=get(db,'SELECT id FROM logical_trucks WHERE identity_key=?',sample.recording.truck)!.id;}
  const group = get(db, 'SELECT * FROM logical_trips WHERE id = ?', id)!;
  if (group.accounting_engine === 1n) {
    // A junction waiting for its proof (ET-112k) compares the sample with the ledger's last anchor before the ledger records it.
    const coverage = latestCoverage(db, id).value, waited = proofWait(db, id, row, coverage, sample, sampleId, proof !== undefined);
    const {junction, rollback} = projectQuantitySample(db, id, row, sample, sampleId, truckRef, now, coverage?.rollback ? {
      coverage, sameJob: compatibleContinuation(job(db, row), sample.recording.job), scope: group.profile_scope, profile: proof
    } : undefined);
    const decided = rollback ?? (coverage?.proofPending !== undefined ? waited : junctionCoverage(db, row, coverage, junction, proof !== undefined, {sample, sampleId}));
    if (decided) revise(db, id, decided);
    return;
  }
  const head = group.progress_head === null ? undefined : get(db, 'SELECT * FROM logical_progress WHERE id = ?', group.progress_head);
  const coverage = latestCoverage(db,id).value, predecessor = sample.recording.previous, endpoint = coverage?.endpoint;
  const captured = coverage?.phase !== 'pending' && endpoint?.trip === String(row.id) && predecessor?.tripUuid === sample.tripUuid
    && predecessor?.sourceClockId === endpoint?.anchor.sourceClockId && predecessor?.monotonicNs === endpoint?.anchor.monotonicNs
    && endpoint?.anchor.pluginSessionId === pluginSessionId ? endpoint : undefined;
  const previous = captured ?? (head ? progressCheckpoint(db,head) : null);
  const anchor: ProgressAnchor = {speedMps: sample.speed.available ? sample.speed.value : null, gameMinutes: sample.gameTime?.minutes.available ? String(sample.gameTime.minutes.value) : null, gameClockId:sample.gameTime?.clockId ?? null,position:sample.position.available?sample.position.value:null,pluginSessionId, sourceClockId: sample.sourceClockId, monotonicNs: sample.monotonicNs, truck: sample.recording.truck,
    odometerM: sample.odometer.available ? sample.odometer.value : null, fuelL: sample.fuel.available ? sample.fuel.value : null};
  const sameSource = previous?.anchor.pluginSessionId === pluginSessionId && previous.anchor.sourceClockId === sample.sourceClockId;
  let elapsed = sameSource ? Number(BigInt(sample.monotonicNs) - BigInt(previous.anchor.monotonicNs)) / 1e9 : 0;
  const delta = previous?.anchor.odometerM === null || !previous || anchor.odometerM === null ? null : anchor.odometerM - previous.anchor.odometerM;
  if (captured && elapsed >= 5) {
    const resumed = get(db, `SELECT e.occurred_monotonic_ns FROM events e JOIN clocks c ON c.id=e.source_clock_ref WHERE e.plugin_session_id=? AND c.clock_uuid=? AND e.type='simulation.started'
      AND e.occurred_monotonic_ns>? AND e.occurred_monotonic_ns<=? ORDER BY e.id DESC LIMIT 1`, row.plugin_session_ref, sample.sourceClockId,
      captured.anchor.monotonicNs.padStart(20,'0'), sample.monotonicNs.padStart(20,'0'));
    if (resumed) elapsed = Number(BigInt(sample.monotonicNs)-BigInt(String(resumed.occurred_monotonic_ns)))/1e9;
  }
  const linked=predecessor && (captured || head && head.trip_ref===row.id) && predecessor.tripUuid===sample.tripUuid && predecessor.sourceClockId===previous?.anchor.sourceClockId && predecessor.monotonicNs===previous?.anchor.monotonicNs;
  const distance = previous ? gameDistanceStep({...previous.anchor, speedMps: previous.anchor.speedMps ?? null, gameMinutes: previous.anchor.gameMinutes ?? null, position: previous.anchor.position ?? null},
    {...anchor, speedMps: anchor.speedMps ?? null, gameMinutes: anchor.gameMinutes ?? null, position: anchor.position ?? null}, elapsed) : null;
  const transfer = !!previous && transferBoundary(db,row,previous.anchor,anchor);
  const continuous = elapsed > 0 && elapsed < 5 && !!linked && sameSource && previous?.anchor.gameClockId===anchor.gameClockId && distance?.kind === 'continuous'
    && !transfer;
  const unchangedBoundary=!!captured && continuous && !!previous && matchesEndpoint(db,previous.anchor,anchor);
  let value = unchangedBoundary ? {...previous,anchor} : advanceProgress(previous, anchor, continuous);
  if(unchangedBoundary && !matchesSavedEndpoint(previous.anchor,anchor,false))db.prepare('UPDATE logical_trips SET accounting_rebased=1 WHERE id=?').run(id);
  let prefix: unknown = captured ? captured.head === null ? null : BigInt(captured.head) : head?.prefix_ref ?? null, start: unknown = captured ? null : head?.start_ref ?? head?.id ?? null;
  const unresolvedSaved=group.reconciliation_unknown===1n && !!coverage && (coverage.losses&COVERAGE_LOSS.unknown)!==0 && !!coverage.endpoint
    && !coverage.endpoint.distanceM.available && !coverage.endpoint.fuelUsedL.available;
  if(unresolvedSaved)value={anchor,distanceM:{available:false,reason:'not-observed'},fuelUsedL:{available:false,reason:'not-observed'}};
  const bootstrap = !unresolvedSaved && !captured && previous && head?.prefix_ref === null && head.start_ref === null && previous.distanceM.available && previous.distanceM.value === 0 && previous.anchor.gameMinutes === null;
  if (bootstrap && !continuous) value = advanceProgress(null, anchor, false);
  // Missing game minutes may defer the one saved-baseline search, while physical readings prove the same stopped point.
  const firstLoadedSample=!continuous && head?.trip_ref!==row.id;
  const waiting=coverage?.sampleResumePending===true;
  const stationary=coverage?.endpoint && Math.max(Math.abs(coverage.endpoint.anchor.speedMps??Infinity),Math.abs(anchor.speedMps??Infinity))<=0.05
    && matchesSavedEndpoint({...coverage.endpoint.anchor,gameMinutes:'0'},{...anchor,gameMinutes:'0'});
  const resumeSample=firstLoadedSample || waiting && continuous && stationary && Math.abs(previous?.anchor.speedMps??Infinity)<=0.05;
  const waitingForMinute=!!(resumeSample && stationary && anchor.gameMinutes===null && completeEndpoint({...anchor,gameMinutes:'0'}));
  const saved=resumeSample && completeEndpoint(anchor) && coverage?.phase==='pending' && proof!==undefined && cleanLoadWindow(db,row)
    ?retainedEndpoint(db,id,group.progress_head,coverage.endpoint,anchor):undefined;
  if(saved?.kind==='matched'){
    value={anchor,distanceM:saved.endpoint.distanceM,fuelUsedL:saved.endpoint.fuelUsedL};
    prefix=saved.endpoint.head===null?null:BigInt(saved.endpoint.head);start=null;
    db.prepare('UPDATE logical_trips SET accounting_rebased=1 WHERE id=?').run(id);
  } else if (!unresolvedSaved && previous && !captured && !bootstrap && (!continuous || delta !== null && delta < 0)) {
    // Walk span prefixes, not per-sample history. Every run points directly to its start and retained prefix.
    let cursor = head, matched: {value: ProgressCheckpoint; prefix: unknown; start: unknown; end: LogicalRow} | undefined;
    let runs = 0;
    while (cursor && ++runs <= 256) {
      const begin = get(db, 'SELECT * FROM logical_progress WHERE id = ?', cursor.start_ref ?? cursor.id)!;
      const a = progressCheckpoint(db,begin), b = progressCheckpoint(db,cursor);
      const restored = restoredProgress(a, b, anchor, coverage?.phase==='pending' && proof!==undefined && cleanLoadWindow(db,row));
      if (restored.distanceM.available) {matched = {value: restored, prefix: cursor.prefix_ref, start: begin.id, end: cursor}; break;}
      cursor = cursor.prefix_ref === null ? undefined : get(db, 'SELECT * FROM logical_progress WHERE id = ?', cursor.prefix_ref);
    }
    if (matched) {
      value = matched.value;db.prepare('UPDATE logical_trips SET accounting_rebased=1 WHERE id=?').run(id);
      // The cut references the old raw bounds and an odometer cutoff; it is not a fabricated sample/time/fuel reading.
      const cut = db.prepare(`INSERT INTO logical_progress(logical_ref,trip_ref,anchor_sample_ref,sample_ref,bound_sample_ref,prefix_ref,start_ref,cut_odometer_m,truck_ref,odometer_m,start_odometer_m,distance_m,fuel_used_l)
        VALUES(?,?,?,NULL,?,?,?,?,?,?,?,?,?)`).run(id, matched.end.trip_ref,sampleId, matched.end.bound_sample_ref, matched.prefix, matched.start, anchor.odometerM,
        truckRef, anchor.odometerM, matched.end.start_odometer_m, value.distanceM.available ? value.distanceM.value : null,
        value.fuelUsedL.available ? value.fuelUsedL.value : null);
      prefix = cut.lastInsertRowid; start = null;
    }
    else {
      db.prepare('UPDATE logical_trips SET accounting_rebased=1,reconciliation_unknown=1 WHERE id=?').run(id);
      // A known backward move abandons the old suffix even when no supported cut can recover its prefix.
      prefix = delta!==null && delta<0 ? null : head?.id ?? null; start = null;
    }
  }
  if(previous && (previous.distanceM.available && !value.distanceM.available || previous.fuelUsedL.available && !value.fuelUsedL.available)){
    const reason=!sameSource?'source-changed':!predecessor?'missing-predecessor':!linked?'predecessor-mismatch'
      :elapsed<=0?'nonpositive-time':elapsed>=5?'reading-hole':previous.anchor.truck!==anchor.truck?'truck-changed'
      :previous.anchor.gameClockId!==anchor.gameClockId?'game-clock-changed':transfer?'transfer-boundary'
      :distance?.kind==='discontinuity'?distance.cause:distance?.kind==='unavailable'?'channels-unavailable':'prefix-unproven';
    const detail={annotation:true,cause:'accounting-chain-break',version:1,reason,recorderReset:sample.recording.predecessorReset??null,
      distanceLost:previous.distanceM.available&&!value.distanceM.available,fuelLost:previous.fuelUsedL.available&&!value.fuelUsedL.available,
      predecessorPresent:!!predecessor,predecessorMatches:!!linked,profileQualified:!!proof,sameSource,elapsedSeconds:sameSource?elapsed:null,
      odometerDeltaM:delta,gameMinutesBefore:previous.anchor.gameMinutes??null,gameMinutesAfter:anchor.gameMinutes??null,
      sameTruck:previous.anchor.truck!==null&&previous.anchor.truck===anchor.truck,sameGameClock:previous.anchor.gameClockId===anchor.gameClockId,
      odometerStep:distance?.kind??null,transferBoundary:transfer,speedBeforeMps:previous.anchor.speedMps??null,speedAfterMps:anchor.speedMps??null,
      fuelDeltaL:previous.anchor.fuelL===null||anchor.fuelL===null?null:previous.anchor.fuelL-anchor.fuelL,
      positionDeltaM:previous.anchor.position&&anchor.position?Math.hypot(previous.anchor.position.x-anchor.position.x,previous.anchor.position.y-anchor.position.y,previous.anchor.position.z-anchor.position.z):null};
    db.prepare(`INSERT INTO completeness_intervals(plugin_session_ref,trip_ref,kind,end_utc_ms,end_monotonic_ns,source_clock_ref,detail_json,created_utc_ms)
      VALUES(?,?,'discontinuity',?,?,(SELECT source_clock_ref FROM samples WHERE id=?),?,?)`)
      .run(row.plugin_session_ref,row.id,sample.utcMs,sample.monotonicNs.padStart(20,'0'),sampleId,JSON.stringify(detail),now);
  }
  const result = db.prepare(`INSERT INTO logical_progress(logical_ref,trip_ref,anchor_sample_ref,sample_ref,bound_sample_ref,prefix_ref,start_ref,truck_ref,odometer_m,start_odometer_m,distance_m,fuel_used_l)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, row.id, sampleId,sampleId, sampleId, prefix, start, truckRef, anchor.odometerM,
    start === null ? captured?.anchor.odometerM ?? anchor.odometerM : get(db, 'SELECT odometer_m FROM logical_progress WHERE id = ?', start)?.odometer_m ?? null,
    value.distanceM.available ? value.distanceM.value : null, value.fuelUsedL.available ? value.fuelUsedL.value : null);
  if (captured && continuous && prefix === null) db.prepare('UPDATE logical_progress SET start_ref=id WHERE id=?').run(result.lastInsertRowid);
  db.prepare('UPDATE logical_trips SET progress_head = ? WHERE id = ?').run(result.lastInsertRowid, id);
  if ((firstLoadedSample || waiting) && coverage?.phase === 'pending' && coverage.member === String(row.id) && coverage.window?.session === String(row.plugin_session_ref) && coverage.endpoint) {
    if(saved?.kind==='matched')revise(db,id,{...coverage,phase:'resumed',window:null,sampleResumePending:false,
      endpoint:{...saved.endpoint,trip:String(row.id),anchor,head:String(result.lastInsertRowid),running:undefined}});
    else if(waitingForMinute && proof!==undefined && (waiting || cleanLoadWindow(db,row))){
      if(!waiting)revise(db,id,{...coverage,sampleResumePending:true});
    } else {
      // An incomplete or not-yet-qualified first reading is not evidence of a loss. A broken deferred chain is.
      const lost=(waiting && !resumeSample) || (proof!==undefined && completeEndpoint(coverage.endpoint.anchor) && completeEndpoint(anchor));
      revise(db,id,{...coverage,sampleResumePending:false,losses:coverage.losses|(lost?COVERAGE_LOSS.unknown:0)});
    }
  }
}

/** The existing session/sequence index bounds every check. An overflowing or unordered window cannot prove continuity. */
function transferBoundary(db: Database.Database, row: LogicalRow, a: ProgressAnchor, b: ProgressAnchor): boolean {
  const opening = row.opened_event_ref === null ? get(db,'SELECT checkpoint_next_event_seq AS seq FROM job_configurations WHERE id=?',row.job_configuration_ref)
    : get(db,'SELECT event_seq AS seq FROM events WHERE id=?',row.opened_event_ref);
  const events = db.prepare(`SELECT e.type,e.occurred_monotonic_ns,c.clock_uuid FROM events e JOIN clocks c ON c.id=e.source_clock_ref
    WHERE e.plugin_session_id=? AND e.event_seq>=? ORDER BY e.event_seq DESC LIMIT 65`).all(row.plugin_session_ref,opening?.seq ?? '00000000000000000000') as LogicalRow[];
  const sameClock=events.filter(e=>e.clock_uuid===b.sourceClockId), start=BigInt(a.monotonicNs),end=BigInt(b.monotonicNs);
  if(events.length===65 && !sameClock.some(e=>e.occurred_monotonic_ns!==null && BigInt(e.occurred_monotonic_ns as string)<=start))return true;
  let later:bigint|undefined;
  for(const event of sameClock){
    const at=event.occurred_monotonic_ns===null?null:BigInt(event.occurred_monotonic_ns as string);
    if(at!==null && later!==undefined && at>later)return true;
    if(at!==null)later=at;
    if((event.type==='player.use.ferry'||event.type==='player.use.train') && (at===null || at>start && at<=end))return true;
  }
  return false;
}

function completeEndpoint(a: ProgressAnchor): boolean {
  return a.truck !== null && a.odometerM !== null && a.fuelL !== null && a.gameMinutes !== null && a.gameMinutes !== undefined && a.position !== null && a.position !== undefined;
}
function matchesEndpoint(db: Database.Database, a: ProgressAnchor, b: ProgressAnchor): boolean {
  if(matchesSavedEndpoint(a,b))return true;
  if(a.truck!==b.truck || a.odometerM!==b.odometerM || a.speedMps===null || a.speedMps===undefined || b.speedMps===null || b.speedMps===undefined
    || Math.max(Math.abs(a.speedMps),Math.abs(b.speedMps))>0.05 || !validMinute(a.gameMinutes) || !validMinute(b.gameMinutes) || BigInt(b.gameMinutes)!==BigInt(a.gameMinutes)+1n)return false;
  // A pause callback can observe the next minute after the last physical frame. Require that actual source event.
  const pause=get(db,`SELECT e.event_seq,e.occurred_monotonic_ns,e.payload_json FROM events e
    JOIN plugin_sessions s ON s.id=e.plugin_session_id JOIN clocks c ON c.id=e.source_clock_ref
    WHERE s.plugin_session_uuid=? AND c.clock_uuid=? AND e.type='simulation.paused'
      AND e.occurred_monotonic_ns>=? AND e.occurred_monotonic_ns<=? ORDER BY e.event_seq LIMIT 1`,
    a.pluginSessionId,a.sourceClockId,a.monotonicNs.padStart(20,'0'),(BigInt(a.monotonicNs)+2_000_000_000n).toString().padStart(20,'0'));
  if(!pause || get(db,`SELECT e.id FROM events e JOIN plugin_sessions s ON s.id=e.plugin_session_id
    WHERE s.plugin_session_uuid=? AND e.occurred_monotonic_ns>? AND e.event_seq<=?
    AND e.type IN ('simulation.started','timers.restart','gameTime.regression','player.use.ferry','player.use.train') LIMIT 1`,
    a.pluginSessionId,a.monotonicNs.padStart(20,'0'),pause.event_seq))return false;
  try {
    const occurred=(JSON.parse(String(pause.payload_json)) as {occurred?:{gameTime?:{clockId?:string;minutes?:{available?:boolean;value?:string}}}}|null)?.occurred?.gameTime;
    return occurred?.clockId===a.gameClockId && occurred?.minutes?.available===true && validMinute(occurred.minutes.value)
      && matchesSavedEndpoint(a,b,true,occurred.minutes.value);
  } catch { return false; }
}
const validMinute=(value:unknown):value is string=>typeof value==='string' && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value)<=18_446_744_073_709_551_615n;
function endpointFromHead(db: Database.Database, head: unknown, trip: unknown): CoverageEndpoint | null {
  if (head === null) return null;
  const point = get(db, 'SELECT * FROM logical_progress WHERE id=?', head);
  return point ? {...progressCheckpoint(db, point), trip: String(trip), head: (head as bigint).toString(), prefixState: null} : null;
}
function latestEndpoint(db: Database.Database, captured: CoverageEndpoint | null, head: unknown, trip: unknown): CoverageEndpoint | null {
  const sampled = endpointFromHead(db,head,trip);
  return captured && captured.trip === String(trip) && (!sampled || captured.anchor.pluginSessionId === sampled.anchor.pluginSessionId
    && captured.anchor.sourceClockId === sampled.anchor.sourceClockId && BigInt(captured.anchor.monotonicNs) >= BigInt(sampled.anchor.monotonicNs)) ? captured : sampled;
}
/** A prefix lookup is confined to the selected path, not any abandoned/replayed sample with the same odometer. */
function retainedEndpoint(db: Database.Database, id: bigint, head: unknown, current: CoverageEndpoint | null, at: ProgressAnchor): {kind:'matched';endpoint:CoverageEndpoint}|{kind:'none'|'unsafe'} {
  const latest = head === null ? null : get(db,'SELECT distance_m FROM logical_progress WHERE id=? AND logical_ref=?',head,id);
  const limit = Math.max(latest?.distance_m === null || !latest ? -1 : Number(latest.distance_m), current?.distanceM.available ? current.distanceM.value : -1);
  if(head!==null && (!latest || get(db,ACCOUNTING_PATH+' SELECT 1 FROM path WHERE depth=256 AND prefix_ref IS NOT NULL LIMIT 1',{head})))return {kind:'unsafe'};
  let boundary = current,matched:CoverageEndpoint|undefined;
  // Verified restart aliases can have different source IDs/timestamps but the same accounting outcome.
  const sameAmount=(a:ProgressCheckpoint['distanceM'],b:ProgressCheckpoint['distanceM'])=>a.available?b.available && a.value===b.value:!b.available && a.reason===b.reason;
  const equivalent=(a:CoverageEndpoint,b:CoverageEndpoint)=>a.anchor.truck===b.anchor.truck
    && sameAmount(a.distanceM,b.distanceM) && sameAmount(a.fuelUsedL,b.fuelUsedL);
  for (let count=0; boundary && count<256; count++) {
    const selected = boundary.head === null ? boundary.distanceM.available && boundary.distanceM.value === 0 : get(db, ACCOUNTING_PATH + ` SELECT p.id FROM logical_progress p
      WHERE p.id=@point AND p.logical_ref=@logical AND EXISTS(SELECT 1 FROM ranges r WHERE coalesce(p.sample_ref,p.bound_sample_ref)>=r.first
        AND coalesce(p.sample_ref,p.bound_sample_ref)<=r.last AND (r.cut_odometer_m IS NULL OR @odo<=r.cut_odometer_m)) LIMIT 1`,
      {head,point:BigInt(boundary.head),logical:id,odo:boundary.anchor.odometerM});
    const owned=get(db,`SELECT t.id FROM trips t JOIN logical_memberships m ON m.trip_ref=t.id JOIN plugin_sessions s ON s.id=t.plugin_session_ref
      WHERE t.id=? AND m.logical_ref=? AND s.plugin_session_uuid=?`,BigInt(boundary.trip),id,boundary.anchor.pluginSessionId);
    if (selected && owned && (boundary.distanceM.available && boundary.distanceM.value<=limit
      || boundary===current && boundary.head===String(head) && !boundary.distanceM.available && !boundary.fuelUsedL.available
        && Math.max(Math.abs(boundary.anchor.speedMps??Infinity),Math.abs(at.speedMps??Infinity))<=0.05) && matchesEndpoint(db,boundary.anchor,at)) {
      if(matched && !equivalent(matched,boundary))return {kind:'unsafe'};
      matched??=boundary;
    }
    if (!boundary.prefixState) {boundary=null;break;}
    const state = get(db,'SELECT s.row_json FROM logical_projection_states s WHERE s.id=? AND EXISTS(SELECT 1 FROM logical_revisions r WHERE r.logical_ref=? AND r.state_ref=s.id)',BigInt(boundary.prefixState),id);
    const prior = state ? (JSON.parse(String(state.row_json)) as LogicalRow)._coverage : null;
    if(!validCoverage(prior))return {kind:'unsafe'};
    boundary = prior.endpoint;
  }
  if(boundary)return {kind:'unsafe'};
  if(matched)return {kind:'matched',endpoint:matched};
  if (head === null || !completeEndpoint(at)) return {kind:'none'};
  const limits=savedEndpointLimits(at);
  const points = db.prepare(ACCOUNTING_PATH + ` SELECT p.* FROM logical_progress p JOIN samples s ON s.id=p.sample_ref JOIN logical_trucks t ON t.id=p.truck_ref
    WHERE p.logical_ref=@logical AND t.identity_key=@truck AND s.odometer_m=@odo AND abs(s.fuel_l-@fuel)<=@fuelLimit AND s.game_minutes BETWEEN @minutes-1 AND @minutes
      AND (s.x-@x)*(s.x-@x)+(s.y-@y)*(s.y-@y)+(s.z-@z)*(s.z-@z)<=@positionSquared
      AND EXISTS(SELECT 1 FROM ranges r WHERE s.id>=r.first AND s.id<=r.last AND (r.cut_odometer_m IS NULL OR s.odometer_m<=r.cut_odometer_m)) ORDER BY p.id DESC LIMIT 65`).all(
    {head,logical:id,truck:at.truck,odo:at.odometerM,fuel:at.fuelL,fuelLimit:limits.fuel,positionSquared:limits.position**2,x:at.position!.x,y:at.position!.y,z:at.position!.z,minutes:BigInt(at.gameMinutes!)}) as LogicalRow[];
  if(points.length>64)return {kind:'unsafe'};
  for(const point of points){
    const endpoint={...progressCheckpoint(db,point),trip:String(point.trip_ref),head:String(point.id),prefixState:null};
    if(!matchesEndpoint(db,endpoint.anchor,at))continue;
    if(matched && !equivalent(matched,endpoint))return {kind:'unsafe'};
    matched??=endpoint;
  }
  return matched?{kind:'matched',endpoint:matched}:{kind:'none'};
}
/** Captured pause/load observations share the membership transaction; they never insert a paused sample. */
export function projectEndpoint(db: Database.Database, id: bigint, row: LogicalRow, source: {pluginSessionId: string}, clock: string, ns: string, input: CapturedEndpoint, profile: ProfileObservation): void {
  if (!validCapturedEndpoint(input)) fail('INVALID_INPUT');
  const group = get(db, 'SELECT * FROM logical_trips WHERE id=?', id)!, prior = latestCoverage(db,id), coverage = prior.value;
  if (group.accounting_engine === 1n) return;
  if (!coverage || group.latest_trip_ref !== row.id) return;
  const anchor: ProgressAnchor = {pluginSessionId:source.pluginSessionId,sourceClockId:clock,monotonicNs:ns,truck:input.truck,odometerM:input.odometerM,
    fuelL:input.fuelL,speedMps:input.speedMps,gameClockId:input.gameClockId,gameMinutes:input.gameMinutes,position:input.position};
  if (coverage.phase === 'pending') {
    if (!cleanLoadWindow(db,row,false)) return;
    if(group.reconciliation_unknown===1n && (coverage.losses&COVERAGE_LOSS.unknown)!==0 && coverage.endpoint && !coverage.endpoint.distanceM.available && !coverage.endpoint.fuelUsedL.available)return;
    const retained = retainedEndpoint(db,id,group.progress_head,coverage.endpoint,anchor);
    if (retained.kind==='unsafe') {
      db.prepare('UPDATE logical_trips SET accounting_rebased=1,reconciliation_unknown=1 WHERE id=?').run(id);
      revise(db,id,{...coverage,losses:coverage.losses|COVERAGE_LOSS.unknown,endpoint:{anchor,distanceM:{available:false,reason:'not-observed'},fuelUsedL:{available:false,reason:'not-observed'},trip:String(row.id),head:group.progress_head===null?null:(group.progress_head as bigint).toString(),prefixState:null}});
      return;
    }
    if (retained.kind==='matched') {
      const matched=retained.endpoint;
      db.prepare('UPDATE logical_trips SET progress_head=?,accounting_rebased=1 WHERE id=?').run(matched.head === null ? null : BigInt(matched.head),id);
      revise(db,id,{...coverage,sampleResumePending:false,phase:cleanLoadWindow(db,row)?'resumed':'pending',window:cleanLoadWindow(db,row)?null:coverage.window,endpoint:{...matched,trip:String(row.id),anchor,running:undefined,prefixState:prior.revision ? String(prior.revision.state_ref) : null}});
    } else if (coverage.endpoint && completeEndpoint(coverage.endpoint.anchor) && completeEndpoint(anchor)) revise(db,id,{...coverage,losses:coverage.losses|COVERAGE_LOSS.unknown});
    return;
  }
  if (input.simulation !== 'paused') return;
  const head = group.progress_head === null ? null : get(db,'SELECT * FROM logical_progress WHERE id=?',group.progress_head)!, predecessor=input.previous, endpoint=coverage.endpoint;
  const captured=endpoint?.trip===String(row.id) && predecessor?.tripUuid===row.trip_uuid && predecessor?.sourceClockId===endpoint.anchor.sourceClockId
    && predecessor?.monotonicNs===endpoint.anchor.monotonicNs && endpoint.anchor.pluginSessionId===source.pluginSessionId ? endpoint : null;
  const previous=captured ?? (head ? progressCheckpoint(db,head) : null),a=previous?.anchor;
  const linked = predecessor && predecessor.tripUuid === row.trip_uuid && predecessor.sourceClockId === a?.sourceClockId && predecessor.monotonicNs === a.monotonicNs
    && (captured || head?.trip_ref === row.id) && a.pluginSessionId === source.pluginSessionId && a.sourceClockId === clock && a.gameClockId === anchor.gameClockId;
  const supported=(from:ProgressAnchor,to:ProgressAnchor)=>{
    const elapsed=Number(BigInt(to.monotonicNs)-BigInt(from.monotonicNs))/1e9;
    return from.pluginSessionId===to.pluginSessionId && from.sourceClockId===to.sourceClockId && from.gameClockId===to.gameClockId && from.truck===to.truck
      && elapsed>0 && elapsed<5 && gameDistanceStep({...from,speedMps:from.speedMps??null,gameMinutes:from.gameMinutes??null,position:from.position??null},
        {...to,speedMps:to.speedMps??null,gameMinutes:to.gameMinutes??null,position:to.position??null},elapsed).kind==='continuous' && !transferBoundary(db,row,from,to);
  };
  const running=input.running;
  let midpoint:ProgressAnchor|undefined,qualifiedRunning:CapturedRunning|undefined;
  if(running && linked && a && running.tripUuid===row.trip_uuid && running.pluginSessionId===source.pluginSessionId && running.sourceClockId===clock
    && running.profile.scope===profile.scope && running.profile.binding===profile.binding && running.profile.loadGeneration===profile.loadGeneration
    && admittedProfile(running.profile,{game:profile.game,processInstanceId:profile.processInstanceId,pluginSessionId:source.pluginSessionId},clock,running.monotonicNs)){
    midpoint={pluginSessionId:source.pluginSessionId,sourceClockId:clock,monotonicNs:running.monotonicNs,truck:running.truck,odometerM:running.odometerM,
      fuelL:running.fuelL,speedMps:running.speedMps,gameClockId:running.gameClockId,gameMinutes:running.gameMinutes,position:running.position};
    if(supported(a,midpoint)&&supported(midpoint,anchor))qualifiedRunning=running;
  }
  const exactBoundary=previous && matchesSavedEndpoint(previous.anchor,anchor,false);
  const noisyBoundary=previous && !!linked && a && BigInt(anchor.monotonicNs)>BigInt(a.monotonicNs)
    && (!running || qualifiedRunning!==undefined) && matchesEndpoint(db,a,anchor) && !transferBoundary(db,row,a,anchor);
  const totals = previous && (exactBoundary || noisyBoundary) ? {...previous,anchor}
    : qualifiedRunning && previous && midpoint ? advanceProgress(advanceProgress(previous,midpoint,true),anchor,true)
      : advanceProgress(previous,anchor,!running && !!linked && !!a && supported(a,anchor));
  if(noisyBoundary && !exactBoundary)db.prepare('UPDATE logical_trips SET accounting_rebased=1 WHERE id=?').run(id);
  revise(db,id,{...coverage,endpoint:{anchor:totals.anchor,distanceM:totals.distanceM,fuelUsedL:totals.fuelUsedL,trip:String(row.id),running:qualifiedRunning,
    head:group.progress_head === null ? null : (group.progress_head as bigint).toString(),
    prefixState:prior.revision ? String(prior.revision.state_ref) : null}});
}

/** Selected run ranges are materialized once for each page, bounded by the persisted prefix path. */
export const ACCOUNTING_PATH = `WITH RECURSIVE path AS (
  SELECT p.*,0 AS depth FROM logical_progress p WHERE p.id = @head
  UNION ALL SELECT p.*,x.depth+1 FROM path x JOIN logical_progress p ON p.id=x.prefix_ref WHERE x.depth<256
), ranges AS (
  SELECT coalesce(b.sample_ref,p.bound_sample_ref) AS first,p.bound_sample_ref AS last,p.cut_odometer_m
  FROM path p LEFT JOIN logical_progress b ON b.id=p.start_ref
)`;
export const INCLUDED_SAMPLE = `EXISTS(SELECT 1 FROM ranges r WHERE s.id>=r.first AND s.id<=r.last AND (r.cut_odometer_m IS NULL OR s.odometer_m<=r.cut_odometer_m))`;

/** A terminal seen after a gap still vetoes future matching, even when it cannot establish a trip's outcome. */
export function retireObservedTerminal(db: Database.Database, session: bigint): void {
  if (!logicalEnabled(db)) return;
  const last=get(db,'SELECT id FROM trips WHERE plugin_session_ref=? ORDER BY id DESC LIMIT 1',session);
  if (!last) return;
  const id=logicalFor(db,last.id);
  db.prepare('UPDATE logical_trips SET retired=1 WHERE id=?').run(id);revise(db,id);
}

export function progressCheckpoint(db:Database.Database,row:LogicalRow):ProgressCheckpoint {
  const sample=get(db,`SELECT s.fuel_l,s.odometer_m,s.speed_mps,s.game_minutes,s.monotonic_ns,s.x,s.y,s.z,c.clock_uuid,g.clock_uuid AS game_clock_uuid,p.plugin_session_uuid FROM samples s JOIN clocks c ON c.id=s.source_clock_ref LEFT JOIN clocks g ON g.id=s.game_clock_ref
    JOIN plugin_sessions p ON p.id=s.plugin_session_ref WHERE s.id=?`,row.anchor_sample_ref)!;
  const truck=row.truck_ref===null?null:String(get(db,'SELECT identity_key FROM logical_trucks WHERE id=?',row.truck_ref)!.identity_key);
  const available=(n:unknown)=>n===null?{available:false as const,reason:'not-observed' as const}:{available:true as const,value:Number(n)};
  return {anchor:{speedMps: sample.speed_mps === null ? null : Number(sample.speed_mps), gameMinutes: sample.game_minutes === null ? null : (sample.game_minutes as bigint).toString(), gameClockId:sample.game_clock_uuid===null?null:sample.game_clock_uuid as string,position:sample.x===null?null:{x:Number(sample.x),y:Number(sample.y),z:Number(sample.z)},pluginSessionId:String(sample.plugin_session_uuid),sourceClockId:String(sample.clock_uuid),monotonicNs:String(sample.monotonic_ns),truck,
    odometerM:sample.odometer_m===null?null:Number(sample.odometer_m),fuelL:sample.fuel_l===null?null:Number(sample.fuel_l)},distanceM:available(row.distance_m),fuelUsedL:available(row.fuel_used_l)};
}
export function applyProgress(db:Database.Database,row:LogicalRow,head:unknown):LogicalRow {
  const quantities = applyQuantities(db,row,head);
  if (quantities) return quantities;
  const point = head === null ? null : get(db,'SELECT * FROM logical_progress WHERE id=?',head)!, sampled = point ? progressCheckpoint(db,point) : null;
  const c = validCoverage(row._coverage) ? row._coverage : undefined, endpoint = c?.phase !== 'pending' ? c?.endpoint : null;
  const boundary = endpoint && endpoint.trip === c?.member && (!point || String(point.trip_ref)!==endpoint.trip || sampled?.anchor.pluginSessionId===endpoint.anchor.pluginSessionId
    && sampled.anchor.sourceClockId===endpoint.anchor.sourceClockId && BigInt(sampled.anchor.monotonicNs)<=BigInt(endpoint.anchor.monotonicNs)) ? endpoint : null;
  const progress = boundary ?? sampled;
  if (!progress) return row;
  if (!boundary && row._currentProgress===false) {row.observed_distance_m=null;row.observed_distance_m_state='not-observed';row.fuel_used_l=null;row.fuel_used_l_state='not-observed';return row;}
  if (!boundary && point?.start_ref===null && point.prefix_ref===null) {progress.distanceM={available:false,reason:'not-observed'};progress.fuelUsedL={available:false,reason:'not-observed'};}
  for(const [column,reading] of [['observed_distance_m',progress.distanceM],['fuel_used_l',progress.fuelUsedL]] as const){if(!boundary && (column==='observed_distance_m'?row._rawDistance===true:row._rawFuel===true))continue;
    const invalid=reading.available && reading.value<0;row[column]=reading.available && !invalid?reading.value:null;row[`${column}_state`]=invalid?'invalid':reading.available?'available':reading.reason;}
  return row;
}

export function projectSessionBounds(db:Database.Database,session:bigint):void {
  if(!logicalEnabled(db))return;
  const rows=db.prepare("SELECT m.logical_ref FROM trips t JOIN logical_memberships m ON m.trip_ref=t.id WHERE t.plugin_session_ref=? AND t.outcome='open' ORDER BY t.id DESC LIMIT 1").all(session) as {logical_ref:bigint}[];
  for(const row of rows)revise(db,row.logical_ref);
}
