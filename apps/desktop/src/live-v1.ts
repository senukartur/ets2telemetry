import {sameGameSource} from './live-state';
import type {LiveTelemetry, LiveTelemetryV1, LiveV1Status, SourceSelection} from '../../../packages/contracts/src';
import {NOT_SUPPORTED_BREAK, NOT_SUPPORTED_CARGO_DAMAGE, NOT_SUPPORTED_CRUISE_CONTROL, NOT_SUPPORTED_GEARBOX, NOT_SUPPORTED_REST_STATE, NOT_SUPPORTED_SPEED_LIMIT, validateLiveObservationV1, type CurrentState, type LiveStateV1} from '../../../packages/contracts/src/protocol-v1';
import type {V1SourceState} from './v1-ingestion';

// The protocol v1 live projection (ET-010c, decisions F1-F3). The telemetry service builds it from its service-internal
// v1 source state and attaches it to the coalesced live update; main and the dashboard preload validate it again and
// expire it on their own clocks. Pure, without Node built-ins, so the service, main and the sandboxed preload share it.

export const V1_LIVE_STATUSES: readonly LiveV1Status[] = Object.freeze(['waiting', 'connected', 'paused', 'stale', 'incompatible', 'disconnected', 'unavailable']);
/** v1 data expires after this long without a new SDK boundary in main and in the preload, as v0 data does. */
export const V1_LIVE_EXPIRY_MS = 500;
export const MAIN_V1_EXPIRED_REASON = 'Main has no recent v1 SDK capture';
export const RENDERER_V1_EXPIRED_REASON = 'Renderer has no recent v1 SDK capture';
const REASON_LIMIT = 256;
// eslint-disable-next-line no-control-regex -- C0 and DEL control characters are deliberately rejected.
const CONTROL = /[\u0000-\u001f\u007f]/u;

/**
 * The current state without the game window: an explicit whitelist, so a new wire field never leaks by default. The
 * gearbox (ET-050b B7) is a minor-1 or later connection's own; a minor-0 state carries none, so every part is
 * `not-supported`. The next mandatory break (ET-052 MB5) is a minor-2 or higher connection's own raw reading, signed and
 * unclamped (clamping and urgency are display rules in telemetry-core); a minor-0 or minor-1 state carries none, so it is
 * `NOT_SUPPORTED_BREAK`. The cruise speed and speed limit carry the raw SDK values from minors 3 and 4 onward.
 * From minor 5 Rest State carries signed minutes. From minor 6 cargo damage carries the active job fraction. Older connections project absent fields as
 * `not-supported`.
 */
function liveState(state: CurrentState): LiveStateV1 {
  return {
    simulation: state.simulation, speed: state.speed, fuel: state.fuel, fuelCapacity: state.fuelCapacity, engineRpm: state.engineRpm, gear: state.gear,
    odometer: state.odometer, averageConsumption: state.averageConsumption, estimatedRange: state.estimatedRange, navigationDistance: state.navigationDistance,
    gameTime: state.gameTime, captureUtcUnixMs: state.captureUtcUnixMs, boundaryOrder: state.boundaryOrder, worldPlacement: state.worldPlacement,
    configuration: state.configuration,
    gearbox: state.gearbox ? {forwardGears: state.gearbox.forwardGears, reverseGears: state.gearbox.reverseGears, hshifter: state.gearbox.hshifter} : NOT_SUPPORTED_GEARBOX,
    nextMandatoryBreak: state.nextMandatoryBreak ?? NOT_SUPPORTED_BREAK,
    cruiseControl: state.cruiseControl ?? NOT_SUPPORTED_CRUISE_CONTROL,
    speedLimit: state.speedLimit ?? NOT_SUPPORTED_SPEED_LIMIT,
    // Preserve the distinction between an older peer omitting the offset and a current peer reporting it unavailable.
    ...(state.multiplayerTimeOffset ? {multiplayerTimeOffset: state.multiplayerTimeOffset} : {}),
    restState: state.restState ?? NOT_SUPPORTED_REST_STATE,
    cargoDamage: state.cargoDamage ?? NOT_SUPPORTED_CARGO_DAMAGE
  };
}

/**
 * The whitelisted projection of the service's v1 source state (decision F2). It never carries the game window or its
 * handle, the clock mapping, the last `end`, durable status, the delivery cursor, continuity or the message kind.
 */
export function liveV1Projection(state: V1SourceState): LiveTelemetryV1 {
  const observation = state.observation;
  return {
    selection: state.selection, status: state.status, reason: state.reason, fresh: state.fresh,
    ...(observation ? {observation: {
      source: observation.source, seq: observation.seq, capture: observation.capture, state: liveState(observation.state),
      sourceStatus: {gameMode: observation.status.gameMode, eventLoss: observation.status.eventLoss},
      receivedMonotonicMs: observation.receivedMonotonicMs, hydration: observation.hydration
    }} : {})
  };
}

/** Attaches the v1 projection to a v0 update only when both follow the same selection. */
export function withV1(v0: LiveTelemetry, v1: LiveTelemetryV1 | undefined): LiveTelemetry {
  if (!v1 || v1.selection !== v0.selection) return v0;
  const left = v0.observation?.source, right = v1.observation?.source;
  if (left && right && (left.origin === 'game' || right.origin === 'game') && !sameGameSource(left, right)) {
    return {...v0, v1: {selection: v1.selection, status: 'incompatible', reason: 'Game protocol target mismatch', fresh: false}};
  }
  return {...v0, v1};
}

/**
 * Strict validation of an untrusted v1 projection for the given selection. Never throws: anything invalid, including a
 * game window, an extra key or another selection, returns undefined, and the caller strips the projection.
 */
export function parseLiveV1(value: unknown, selection: SourceSelection): LiveTelemetryV1 | undefined {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const v = value as Record<string, unknown>, keys = Object.keys(v);
    const observed = Object.hasOwn(v, 'observation');
    if (keys.length !== (observed ? 5 : 4) || !['selection', 'status', 'reason', 'fresh'].every(key => Object.hasOwn(v, key))) return undefined;
    if (v.selection !== selection || typeof v.status !== 'string' || !(V1_LIVE_STATUSES as readonly string[]).includes(v.status)) return undefined;
    if (typeof v.reason !== 'string' || v.reason.length < 1 || v.reason.length > REASON_LIMIT || CONTROL.test(v.reason)) return undefined;
    if (typeof v.fresh !== 'boolean' || (v.fresh && (!observed || (v.status !== 'connected' && v.status !== 'paused')))) return undefined;
    if (observed) validateLiveObservationV1(v.observation);
    return value as LiveTelemetryV1;
  } catch {
    return undefined;
  }
}

/** Receipt identity of a v1 observation: it changes only with the source, capture clock, SDK boundary or receipt time. */
export function liveV1Key(v1: LiveTelemetryV1 | undefined): string | undefined {
  const observation = v1?.observation;
  if (!observation) return undefined;
  return `${observation.source.pluginSessionId}|${observation.source.processInstanceId}|${observation.capture.clockId}|${observation.state.boundaryOrder}|${observation.receivedMonotonicMs}`;
}

/** The projection after its expiry: stale and not fresh; the observation stays, so its values read as not current. */
export function expiredV1(v1: LiveTelemetryV1, reason: string): LiveTelemetryV1 {
  return {...v1, status: 'stale', fresh: false, reason};
}
