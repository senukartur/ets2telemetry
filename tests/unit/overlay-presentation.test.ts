import {readFileSync} from 'node:fs';
import {expect, it} from 'vitest';
import type {GearDisplayModes, LiveTelemetry, OverlayPresentation, OverlaySectionView} from '../../packages/contracts/src';
import {validateMessage} from '../../packages/contracts/src/protocol-v0';
import {NOT_SUPPORTED_GEARBOX} from '../../packages/contracts/src/protocol-v1';
import {initialLive} from '../../apps/desktop/src/live-state';
import {overlayPresentation} from '../../apps/desktop/src/overlay-presentation';
import {DEFAULT_OVERLAY_SETTINGS, OVERLAY_PRESETS} from '../../apps/desktop/src/overlay-sections';
import {DEFAULT_OVERLAY_PLACEMENTS} from '../../apps/desktop/src/overlay-placement';
import {overlayView} from '../../apps/desktop/src/overlay-view';
import {
  SYNTHETIC_V1_OVERLAY_CURRENT, SYNTHETIC_V1_OVERLAY_STOPPED, SYNTHETIC_V1_OVERLAY_V0_STALE, SYNTHETIC_V1_OVERLAY_V1_STALE, SYNTHETIC_V1_STRIP_SECTIONS
} from '../../scripts/ci/renderer-observation.mjs';
import {gearboxPair, smokePair, smokeV0, v1Projection, type V1Options} from '../shared/live-v1-fixtures';

// REG-009 partial (ET-012a): the overlay sections over the v0 snapshot fixture. Expected texts are hand-computed from the
// fixture: speed 0 m/s, fuel not observed, capacity 1000 L, 600 rpm, gear -1, SDK mean 25 L/100 km, range not observed,
// game minute 12345678 (day 8574, minute 558 of the day), cargo.logs to city.warszawa and an expected income of
// 9007199254740993.123456 in an unknown currency.
function live(): LiveTelemetry {
  const snapshot = validateMessage(JSON.parse(readFileSync('tests/fixtures/protocol-v0/snapshot.json', 'utf8')));
  if (snapshot.kind !== 'snapshot') throw new Error('Expected snapshot');
  return {...initialLive('ets2'), status: 'connected', fresh: true, observation: {
    source: {...snapshot.source, origin: 'game'}, state: snapshot.data.state, capture: snapshot.capture, seq: snapshot.seq,
    receivedMonotonicMs: 0, windowReceivedMonotonicMs: 0, windowFresh: true,
    applied: {hydration: false, skippedSequences: '0', continuity: snapshot.data.continuity}
  }};
}
const ALL = OVERLAY_PRESETS['everything'];
// ET-012b: the placements do not affect the projection; only main's window placement uses them.
const PLACEMENTS = DEFAULT_OVERLAY_PLACEMENTS;
const ids = (sections: readonly OverlaySectionView[]) => sections.map(section => section.id);

it('shows the v0 sections of the fixture in metric for ETS2, in canonical order, with absent ones left out', () => {
  expect(overlayPresentation(live()).sections).toEqual([
    {id: 'speed', state: 'value', text: '0 km/h', speedRing: 0},
    {id: 'gear', state: 'value', text: 'R1'},
    {id: 'rpm', state: 'value', text: '600 rpm', ring: 0.2},
    // Fuel is not observed: the baseline section stays as a dash, never 0.
    {id: 'fuel', state: 'unavailable'},
    {id: 'sdk-consumption', state: 'value', text: '25 L/100 km'},
    {id: 'cargo', state: 'value', text: 'cargo.logs'},
    {id: 'destination', state: 'value', text: 'city.warszawa'},
    {id: 'expected-income', state: 'value', text: '9007199254740993.123456 (currency unknown)'},
    {id: 'cargo-damage', state: 'unavailable'},
    {id: 'game-time', state: 'value', text: '09:18'}
  ]);
});

it('formats every section in the US customary profile for ATS, leaving canonical values unchanged', () => {
  const current = live(), state = current.observation!.state;
  current.selection = 'ats'; current.observation!.source.game = 'ats';
  state.fuel = {available: true, value: 250, unit: 'L'}; state.estimatedRange = {available: true, value: 160934.4, unit: 'm'};
  state.speed = {available: true, value: 25, unit: 'm/s'};
  const before = structuredClone(current);
  const presentation = overlayPresentation(current, {ets2: 'metric', ats: 'us-customary'});
  expect(presentation).toMatchObject({source: 'ATS', speed: '56', speedUnit: 'mph', fuel: '66', fuelUnit: 'US gal', freshness: 'current'});
  expect(presentation.sections.slice(0, 6)).toEqual([
    {id: 'speed', state: 'value', text: '56 mph', speedRing: expect.closeTo(55.92340730136005 / 80, 12)},
    {id: 'gear', state: 'value', text: 'R1'},
    {id: 'rpm', state: 'value', text: '600 rpm', ring: 0.2},
    {id: 'fuel', state: 'value', text: '66 US gal', detail: '25%'},
    {id: 'range', state: 'value', text: '100 mi'},
    {id: 'sdk-consumption', state: 'value', text: '9 US mpg'}
  ]);
  expect(current).toStrictEqual(before);
});

it('keeps the speed section text equal to the legacy speed number and unit', () => {
  const current = live();
  current.observation!.state.speed = {available: true, value: 25, unit: 'm/s'};
  const presentation = overlayPresentation(current);
  // ET-045f: 90 km/h on the 130 km/h gauge scale is 9/13.
  expect(presentation.sections[0]).toEqual({id: 'speed', state: 'value', text: `${presentation.speed} ${presentation.speedUnit}`, speedRing: expect.closeTo(9 / 13, 12)});
  expect(presentation.speed).toBe('90');
});

// ET-045d: the digit-count transitions the strip must absorb without a jump, hand-computed from each profile's rounding to
// whole numbers (toFixed(0), so 9.5 rounds up): 2.5 m/s is 9 km/h, 10/3.6 m/s 10 km/h, 27.5 m/s 99 km/h and 100/3.6 m/s
// 100 km/h; 4.02336 m/s is 9 mph, 4.4704 m/s 10 mph, 44.25696 m/s 99 mph and 44.704 m/s 100 mph. Reverse is negative.
// ET-045f: each row's speed arc is the whole number over the 130 km/h or 80 mph gauge scale (these readings convert to
// whole numbers), 0 at 0 and in reverse, and capped at 1 above the scale (99 and 100 mph).
it.each([
  ['metric', [[0, '0', 0], [2.5, '9', 9 / 130], [10 / 3.6, '10', 10 / 130], [27.5, '99', 99 / 130], [100 / 3.6, '100', 100 / 130], [-1.3889, '-5', 0]], 'km/h'],
  ['us-customary', [[0, '0', 0], [4.02336, '9', 9 / 80], [4.4704, '10', 10 / 80], [44.25696, '99', 1], [44.704, '100', 1], [-2.2352, '-5', 0]], 'mph']
] as const)('formats the speed digit-count transitions in the %s profile and RPM 999 and 1000', (profile, rows, unit) => {
  for (const [metersPerSecond, number, fraction] of rows) {
    const current = live(), state = current.observation!.state;
    state.speed = {available: true, value: metersPerSecond, unit: 'm/s'};
    const presentation = overlayPresentation(current, {ets2: profile, ats: profile});
    expect(presentation.speed, String(metersPerSecond)).toBe(number);
    expect(presentation.sections[0], String(metersPerSecond)).toEqual({id: 'speed', state: 'value', text: `${number} ${unit}`, speedRing: fraction === 0 || fraction === 1 ? fraction : expect.closeTo(fraction, 12)});
  }
  for (const [rpm, text] of [[999, '999 rpm'], [1000, '1000 rpm']] as const) {
    const current = live(); current.observation!.state.engineRpm = {available: true, value: rpm, unit: 'rpm'};
    expect(overlayPresentation(current, {ets2: profile, ats: profile}).sections.find(section => section.id === 'rpm')).toEqual({id: 'rpm', state: 'value', text, ring: rpm / 3000});
  }
});

it('shows zero speed and zero fuel as values, distinct from an unavailable dash', () => {
  const current = live(), state = current.observation!.state;
  state.fuel = {available: true, value: 0, unit: 'L'};
  expect(overlayPresentation(current).sections.filter(section => section.id === 'speed' || section.id === 'fuel')).toEqual([
    {id: 'speed', state: 'value', text: '0 km/h', speedRing: 0}, {id: 'fuel', state: 'value', text: '0 L', detail: '0%'}]);
  state.speed = {available: false, reason: 'not-observed', unit: 'm/s'};
  expect(overlayPresentation(current).sections[0]).toEqual({id: 'speed', state: 'unavailable'});
});

it('leaves the fuel level out while the capacity is unknown', () => {
  const current = live(), state = current.observation!.state;
  state.fuel = {available: true, value: 250, unit: 'L'}; state.fuelCapacity = {available: false, reason: 'not-supported', unit: 'L'};
  expect(overlayPresentation(current).sections.find(section => section.id === 'fuel')).toEqual({id: 'fuel', state: 'value', text: '250 L'});
});

it('hides current sections without data, except speed and fuel (decision L5)', () => {
  const current = live(), state = current.observation!.state;
  state.speed = {available: false, reason: 'not-supported', unit: 'm/s'};
  state.gear = {available: false, reason: 'invalid', unit: 'index'};
  state.engineRpm = {available: false, reason: 'not-observed', unit: 'rpm'};
  state.averageConsumption = {available: false, reason: 'not-observed', unit: 'L/100km'};
  state.gameTime = {available: false, reason: 'not-observed', unit: 'min', clockId: state.gameTime.clockId};
  state.configuration = {...state.configuration, job: {available: false, reason: 'not-observed'}};
  expect(overlayPresentation(current).sections).toEqual([{id: 'speed', state: 'unavailable'}, {id: 'fuel', state: 'unavailable'}]);
});

it('never shows origin, distance driven, distance remaining or the deadline under protocol v0', () => {
  const presentation = overlayPresentation(live());
  for (const id of ['origin', 'distance-driven', 'distance-remaining', 'deadline']) expect(ids(presentation.sections)).not.toContain(id);
  // Not even as placeholders while not current: v0 does not carry them.
  const stale = {...live(), fresh: false, status: 'stale' as const};
  for (const id of ['origin', 'distance-driven', 'distance-remaining', 'deadline']) expect(ids(overlayPresentation(stale).sections)).not.toContain(id);
});

it.each([
  ['stale', (current: LiveTelemetry) => {current.fresh = false; current.status = 'stale';}, 'stale'],
  ['disconnected', (current: LiveTelemetry) => {current.status = 'disconnected';}, 'unavailable'],
  ['a game origin mismatch', (current: LiveTelemetry) => {current.observation!.source.game = 'ats';}, 'unavailable'],
  ['a synthetic origin under a game selection', (current: LiveTelemetry) => {current.observation!.source.origin = 'synthetic';}, 'unavailable']
])('keeps the previous shape with every shown section unavailable while %s (decisions L5 and L6)', (_name, fault, freshness) => {
  const previous = overlayPresentation(live());
  const current = live(); fault(current);
  const presentation = overlayPresentation(current, undefined, undefined, previous);
  expect(presentation).toMatchObject({freshness, paused: false, speed: '—', fuel: '—'});
  // Range was hidden while current (not observed in the fixture), so it stays hidden.
  expect(presentation.sections).toEqual(['speed', 'gear', 'rpm', 'fuel', 'sdk-consumption', 'cargo', 'destination', 'expected-income', 'cargo-damage', 'game-time']
    .map(id => ({id, state: 'unavailable'})));
});

it('keeps hidden sections hidden when current data with no job goes stale', () => {
  // Advisory review on PR #70: the stale projection must not add back the sections hidden while current.
  const noJob = live();
  noJob.observation!.state.configuration = {...noJob.observation!.state.configuration, job: {available: false, reason: 'not-observed'}};
  const previous = overlayPresentation(noJob);
  expect(ids(previous.sections)).toEqual(['speed', 'gear', 'rpm', 'fuel', 'sdk-consumption', 'game-time']);
  const stale = {...noJob, fresh: false, status: 'stale' as const};
  const presentation = overlayPresentation(stale, undefined, undefined, previous);
  expect(presentation.sections).toEqual(['speed', 'gear', 'rpm', 'fuel', 'sdk-consumption', 'game-time'].map(id => ({id, state: 'unavailable'})));
  // A further stale delivery keeps the same shape, and current data with a job shows the job sections again.
  expect(overlayPresentation(stale, undefined, undefined, presentation).sections).toEqual(presentation.sections);
  expect(ids(overlayPresentation(live(), undefined, undefined, presentation).sections)).toContain('cargo');
});

it('shows only the speed and fuel placeholders while not current without a previous projection', () => {
  const stale = {...live(), fresh: false, status: 'stale' as const};
  expect(overlayPresentation(stale).sections).toEqual([{id: 'speed', state: 'unavailable'}, {id: 'fuel', state: 'unavailable'}]);
  // A section disabled since the previous projection is left out.
  const previous = overlayPresentation(live());
  expect(ids(overlayPresentation(stale, undefined, {enabled: true, backgroundOpacity: 80, layout: 'strip', sections: {...ALL, gear: false, fuel: false}, placements: PLACEMENTS}, previous).sections))
    .toEqual(['speed', 'rpm', 'sdk-consumption', 'cargo', 'destination', 'expected-income', 'cargo-damage', 'game-time']);
});

it('shows placeholders before the first observation', () => {
  expect(overlayPresentation(initialLive('game'))).toMatchObject({source: 'No game', freshness: 'unavailable', layout: 'strip', paused: false});
  expect(overlayPresentation(initialLive('game')).sections.every(section => section.state === 'unavailable')).toBe(true);
});

it('leaves disabled sections out and passes the layout through', () => {
  const presentation = overlayPresentation(live(), undefined, {enabled: true, backgroundOpacity: 80, layout: 'cluster', sections: OVERLAY_PRESETS['driving-only'], placements: PLACEMENTS});
  expect(presentation.layout).toBe('cluster');
  expect(ids(presentation.sections)).toEqual(['speed', 'gear', 'rpm', 'fuel']);
  const stale = {...live(), fresh: false, status: 'stale' as const};
  const jobFocus = {enabled: true, backgroundOpacity: 80, layout: 'hud' as const, sections: OVERLAY_PRESETS['job-focus'], placements: PLACEMENTS};
  expect(ids(overlayPresentation(stale, undefined, jobFocus, overlayPresentation(live(), undefined, jobFocus)).sections))
    .toEqual(['speed', 'gear', 'fuel', 'cargo', 'destination']);
  // The legacy speed and fuel fields stay in the projection whatever the sections are.
  expect(overlayPresentation(live(), undefined, {enabled: true, backgroundOpacity: 80, layout: 'strip', sections: {...ALL, speed: false, fuel: false}, placements: PLACEMENTS})).toMatchObject({speed: '0', fuel: '—'});
});

it('reports a paused game only while current', () => {
  const current = live(); current.status = 'paused';
  expect(overlayPresentation(current)).toMatchObject({paused: true, freshness: 'current'});
  current.observation!.state.simulation = 'paused'; current.status = 'connected';
  expect(overlayPresentation(current).paused).toBe(true);
  current.fresh = false; current.status = 'stale';
  expect(overlayPresentation(current).paused).toBe(false);
});

it.each([
  {rpm: 0, ring: 0},
  {rpm: 1500, ring: 0.5},
  {rpm: 3000, ring: 1},
  {rpm: 4000, ring: 1}
])('maps $rpm rpm to a ring fraction of $ring on the fixed 3000 rpm scale', ({rpm, ring}) => {
  const current = live(); current.observation!.state.engineRpm = {available: true, value: rpm, unit: 'rpm'};
  expect(overlayPresentation(current).sections.find(section => section.id === 'rpm')).toEqual({id: 'rpm', state: 'value', text: `${rpm} rpm`, ring});
});

// ET-045f (REG-009, REG-002): the Cluster speed arc fraction rides only on a current speed value. 25 m/s is 90 km/h, 9/13
// of the 130 km/h scale, in both languages; a paused current game keeps it, and stale, disconnected or unavailable speed
// carries none.
it('attaches the speed arc fraction only to a current speed value, in both languages and while paused', () => {
  const moving = () => {const current = live(); current.observation!.state.speed = {available: true, value: 25, unit: 'm/s'}; return current;};
  const en = overlayPresentation(moving()), ru = overlayPresentation(moving(), undefined, undefined, undefined, false, 'ru');
  expect(en.sections[0]).toEqual({id: 'speed', state: 'value', text: '90 km/h', speedRing: expect.closeTo(9 / 13, 12)});
  expect(ru.sections[0]).toEqual(en.sections[0]);
  for (const presentation of [en, ru]) expect(presentation.sections.filter(section => 'speedRing' in section).map(section => section.id)).toEqual(['speed']);
  const paused = {...moving(), status: 'paused' as const};
  expect(overlayPresentation(paused)).toMatchObject({paused: true, freshness: 'current'});
  expect(overlayPresentation(paused).sections[0]).toEqual(en.sections[0]);
  for (const status of ['stale', 'disconnected'] as const) {
    const presentation = overlayPresentation({...moving(), fresh: false, status}, undefined, undefined, en);
    expect(presentation.sections[0], status).toEqual({id: 'speed', state: 'unavailable'});
    expect(presentation.sections.some(section => 'speedRing' in section || 'ring' in section), status).toBe(false);
  }
  const unavailable = moving(); unavailable.observation!.state.speed = {available: false, reason: 'not-observed', unit: 'm/s'};
  expect(overlayPresentation(unavailable).sections[0]).toEqual({id: 'speed', state: 'unavailable'});
  const disabled = overlayPresentation(moving(), undefined, {...DEFAULT_OVERLAY_SETTINGS, layout: 'cluster', sections: {...ALL, speed: false}});
  expect(ids(disabled.sections)).not.toContain('speed');
  expect(disabled.sections.some(section => 'speedRing' in section)).toBe(false);
  expect(disabled.sections.find(section => section.id === 'rpm')).toEqual({id: 'rpm', state: 'value', text: '600 rpm', ring: 0.2});
});

// ET-045a (owner request): the overlay drops the "(SDK-documented)" provenance suffix; the dashboard, journal and export keep it.
it('keeps the exact raw income digits without grouping and states a documented currency without the SDK suffix', () => {
  const current = live(), job = current.observation!.state.configuration.job;
  if (!job.available) throw new Error('Expected job');
  job.value.expectedIncome = {rawValue: '1234567', currency: {status: 'verified', code: 'EUR', source: 'scssdk_telemetry_job.h'}};
  expect(overlayPresentation(current).sections.find(section => section.id === 'expected-income')).toEqual(
    {id: 'expected-income', state: 'value', text: '1234567 EUR'});
});
it('states an unknown income currency as unknown and keeps digits beyond 2^53 exact (ET-045a)', () => {
  const current = live(), job = current.observation!.state.configuration.job;
  if (!job.available) throw new Error('Expected job');
  job.value.expectedIncome = {rawValue: '9007199254740993', currency: {status: 'unknown'}};
  expect(overlayPresentation(current).sections.find(section => section.id === 'expected-income')).toEqual(
    {id: 'expected-income', state: 'value', text: '9007199254740993 (currency unknown)'});
  job.value.expectedIncome = {rawValue: '18446744073709551615', currency: {status: 'verified', code: 'USD', source: 'scssdk_telemetry_job.h'}};
  expect(overlayPresentation(current).sections.find(section => section.id === 'expected-income')).toEqual(
    {id: 'expected-income', state: 'value', text: '18446744073709551615 USD'});
});
it('keeps the income section shape as a dash while stale, and leaves it out while current without a job (ET-045a)', () => {
  const current = live(), job = current.observation!.state.configuration.job;
  if (!job.available) throw new Error('Expected job');
  job.value.expectedIncome = {rawValue: '1234567', currency: {status: 'verified', code: 'EUR', source: 'scssdk_telemetry_job.h'}};
  const previous = overlayPresentation(current);
  const stale = overlayPresentation({...current, fresh: false, status: 'stale'}, undefined, undefined, previous);
  expect(stale.sections.find(section => section.id === 'expected-income')).toEqual({id: 'expected-income', state: 'unavailable'});
  const noJob = live(); noJob.observation!.state.configuration.job = {available: false, reason: 'not-observed'};
  expect(overlayPresentation(noJob).sections.find(section => section.id === 'expected-income')).toBeUndefined();
});

// ET-010c decision F7: protocol v1 sections from the same combiner as the card. The v1 input is the hand projection of
// tests/fixtures/protocol-v1/snapshot-live.json with the v0 job ids (cargo.logs, city.warszawa), under the same ETS2
// game origin: 151000 m remaining, deadline minute 13000 at game minute 12345 (10 h 55 min), 18000 kg of Synthetic
// Cargo from Synthetic City A (Synthetic Company A) to Synthetic City B (Synthetic Company B).
function withV1(options: V1Options = {}, v0 = live()): LiveTelemetry {
  const v1 = v1Projection('snapshot-live', {selection: v0.selection, origin: 'game', ...options});
  // Real v0/v1 streams share the plugin producer identity; independent protocol fixtures do not.
  v1.observation!.source = {...v0.observation!.source, origin: options.origin ?? 'game', ...(options.game ? {game: options.game} : {})};
  return {...v0, v1};
}
const V1_STALE: V1Options = {status: 'stale', fresh: false, reason: 'Main has no recent v1 SDK capture'};
it.each([
  {distance: 0, fuel: 0, consumption: 0, mass: 0, expected: ['0 km', '0 L', '0 L/100 km', '0 t']},
  {distance: 400, fuel: 0.4, consumption: 0.4, mass: 400, expected: ['0 km', '0 L', '0 L/100 km', '0 t']},
  {distance: 200200, fuel: 200.2, consumption: 33.2, mass: 14200, expected: ['200 km', '200 L', '33 L/100 km', '14 t']},
  {distance: 200490, fuel: 200.49, consumption: 33.49, mass: 14490, expected: ['200 km', '200 L', '33 L/100 km', '14 t']},
  {distance: 200500, fuel: 200.5, consumption: 33.5, mass: 14500, expected: ['201 km', '201 L', '34 L/100 km', '15 t']}
])('rounds canonical overlay measurements once to whole units: $distance m', ({distance, fuel, consumption, mass, expected}) => {
  const current = withV1(), v0 = current.observation!.state, v1 = current.v1!.observation!.state;
  v0.fuel = {available: true, value: fuel, unit: 'L'};
  v0.averageConsumption = {available: true, value: consumption, unit: 'L/100km'};
  v1.navigationDistance = {available: true, value: distance, unit: 'm'};
  if (!v1.configuration.job.available) throw new Error('Expected a job');
  v1.configuration.job.value.cargoMass = {available: true, value: mass, unit: 'kg'};
  const before = structuredClone(current), presentation = overlayPresentation(current);
  const text = (id: string) => {
    const section = presentation.sections.find(section => section.id === id);
    return section?.state === 'value' ? section : undefined;
  };
  expect([text('distance-remaining')?.text, text('fuel')?.text, text('sdk-consumption')?.text, text('cargo')?.detail]).toEqual(expected);
  expect(presentation.fuel).toBe(expected[1].slice(0, -2));
  expect(current).toStrictEqual(before);
});

it.each([
  {quantity: 0.4, mpg: 0.4, expected: ['0 mi', '0 US gal', '0 US mpg', '0 lb']},
  {quantity: 200.49, mpg: 9.49, expected: ['200 mi', '200 US gal', '9 US mpg', '200 lb']},
  {quantity: 200.5, mpg: 9.5, expected: ['201 mi', '201 US gal', '10 US mpg', '201 lb']}
])('rounds US customary measurements after conversion: $quantity units and $mpg mpg', ({quantity, mpg, expected}) => {
  const current = withV1(), v0 = current.observation!.state, v1 = current.v1!.observation!.state;
  // Independent canonical inputs from the exact international mile, US gallon and avoirdupois pound definitions.
  v0.fuel = {available: true, value: quantity * 3.785411784, unit: 'L'};
  v0.averageConsumption = {available: true, value: (100 * 3.785411784 / 1.609344) / mpg, unit: 'L/100km'};
  v1.navigationDistance = {available: true, value: quantity * 1609.344, unit: 'm'};
  if (!v1.configuration.job.available) throw new Error('Expected a job');
  v1.configuration.job.value.cargoMass = {available: true, value: quantity * 0.45359237, unit: 'kg'};
  const before = structuredClone(current);
  const presentation = overlayPresentation(current, {ets2: 'us-customary', ats: 'us-customary'});
  const value = (id: string) => {
    const section = presentation.sections.find(section => section.id === id);
    expect(section?.state).toBe('value');
    return section?.state === 'value' ? id === 'cargo' ? section.detail : section.text : undefined;
  };
  expect(['distance-remaining', 'fuel', 'sdk-consumption', 'cargo'].map(value)).toEqual(expected);
  expect(presentation.fuel).toBe(expected[1].slice(0, -7));
  expect(current).toStrictEqual(before);
});

it.each(['en', 'ru'] as const)('shows city names intact and a compact deadline in %s, preserving overdue warnings', language => {
  const current = withV1(), job = current.v1!.observation!.state.configuration.job;
  if (!job.available) throw new Error('Expected a job');
  job.value.sourceCity = {available: true, value: 'City, North'};
  job.value.destinationCity = {available: true, value: 'City, South'};
  const items = () => overlayView(overlayPresentation(current, undefined, undefined, undefined, false, language)).items;
  expect(items().find(item => item.id === 'origin')?.value).toBe('City, North');
  expect(items().find(item => item.id === 'destination')?.value).toBe('City, South');
  expect(items().find(item => item.id === 'deadline')?.value).toBe(language === 'ru' ? '10 ч 55 мин' : '10 h 55 min');
  job.value.deliveryDeadline = {available: true, value: '12345', unit: 'min'};
  expect(items().find(item => item.id === 'deadline')?.value).toBe(language === 'ru' ? '0 мин' : '0 min');
  job.value.deliveryDeadline.value = '12344';
  expect(items().find(item => item.id === 'deadline')?.value).toBe(language === 'ru' ? 'опоздание на 1 мин' : 'late by 1 min');
});

it.each(['en', 'ru'] as const)('shows only HH:MM across midnight in %s for every overlay layout', language => {
  const current = withV1();
  for (const [minutes, expected] of [['1439', '23:59'], ['1440', '00:00'], ['1441', '00:01']] as const) {
    current.observation!.state.gameTime = {...current.observation!.state.gameTime, available: true, value: minutes};
    for (const layout of ['strip', 'card', 'cluster', 'hud'] as const) {
      const settings = {...DEFAULT_OVERLAY_SETTINGS, layout};
      const view = overlayView(overlayPresentation(current, undefined, settings, undefined, false, language));
      expect(view.items.find(item => item.id === 'game-time')?.value).toBe(expected);
    }
  }
});

it.each(['strip', 'card', 'cluster', 'hud'] as const)('adjusts only the %s clock with the matching multiplayer offset', layout => {
  const current = withV1(), state = current.v1!.observation!.state;
  const settings = {...DEFAULT_OVERLAY_SETTINGS, layout};
  const items = (language: 'en' | 'ru') => overlayView(overlayPresentation(current, undefined, settings, undefined, false, language)).items;
  const clock = () => items('en').find(item => item.id === 'game-time')?.value;
  current.observation!.state.gameTime = {...current.observation!.state.gameTime, available: true, value: '1144'};
  expect(clock()).toBe('19:04');
  // HaulMP example: the offset includes 896 whole days and 93 minutes.
  state.multiplayerTimeOffset = {available: true, value: 1_290_333, unit: 'min'};
  const before = structuredClone(current);
  for (const language of ['en', 'ru'] as const) {
    const view = items(language);
    expect(view.find(item => item.id === 'game-time')?.value).toBe('20:37');
    expect(view.find(item => item.id === 'deadline')?.value).toBe(language === 'ru' ? '10 ч 55 мин' : '10 h 55 min');
  }
  expect(current).toStrictEqual(before);
  const previous = overlayPresentation(current, undefined, settings);
  const stale = {...current, status: 'stale' as const, fresh: false};
  expect(overlayPresentation(stale, undefined, settings).sections.find(item => item.id === 'game-time')).toBeUndefined();
  expect(overlayPresentation(stale, undefined, settings, previous).sections.find(item => item.id === 'game-time'))
    .toEqual({id: 'game-time', state: 'unavailable'});
  current.v1!.fresh = false;
  expect(clock()).toBe('19:04');
  current.v1!.fresh = true;
  current.v1!.observation!.source.game = 'ats';
  expect(clock()).toBe('19:04');
});

it.each([
  ['1439', 1, '00:00'], ['44', -240, '20:44'], ['0', -2147483648, '21:52'], ['0', 2147483647, '02:07'],
  ['1484', 0, '00:44']
] as const)('wraps game minute %s with offset %i to %s', (minutes, value, expected) => {
  const current = withV1();
  current.observation!.state.gameTime = {...current.observation!.state.gameTime, available: true, value: minutes};
  current.v1!.observation!.state.multiplayerTimeOffset = {available: true, value, unit: 'min'};
  expect(overlayPresentation(current).sections.find(item => item.id === 'game-time')).toMatchObject({text: expected});
});

it.each(['not-supported', 'not-observed', 'invalid'] as const)('falls back to the original clock when the offset is %s', reason => {
  const current = withV1();
  current.v1!.observation!.state.multiplayerTimeOffset = {available: false, reason, unit: 'min'};
  expect(overlayPresentation(current).sections.find(item => item.id === 'game-time')).toMatchObject({text: '09:18'});
});

const FULL: OverlaySectionView[] = [
  {id: 'speed', state: 'value', text: '0 km/h', speedRing: 0},
  {id: 'gear', state: 'value', text: 'R1'},
  {id: 'rpm', state: 'value', text: '600 rpm', ring: 0.2},
  // ET-071: the minor-0 stand-in carries cruise control as not-supported, so the section is a dash, never off or zero.
  {id: 'cruise-control', state: 'unavailable'},
  // ET-084: likewise the speed limit, which an older plugin does not carry.
  {id: 'speed-limit', state: 'unavailable'},
  {id: 'fuel', state: 'unavailable'},
  {id: 'sdk-consumption', state: 'value', text: '25 L/100 km'},
  {id: 'cargo', state: 'value', text: 'Synthetic Cargo', detail: '18 t'},
  {id: 'origin', state: 'value', text: 'Synthetic City A'},
  {id: 'destination', state: 'value', text: 'Synthetic City B'},
  {id: 'distance-remaining', state: 'value', text: '151 km'},
  {id: 'deadline', state: 'value', text: '10 h 55 min'},
  {id: 'expected-income', state: 'value', text: '9007199254740993.123456 (currency unknown)'},
  {id: 'cargo-damage', state: 'unavailable'},
  {id: 'game-time', state: 'value', text: '09:18'},
  // ET-052 (MB9): the minor-0 stand-in carries the break as not-supported, so the section is a dash, never a zero.
  {id: 'mandatory-break', state: 'unavailable'},
  {id: 'rest-state', state: 'unavailable'}
];
it('shows the v1 sections and names beside the v0 sections while both are current (ET-010c)', () => {
  const presentation = overlayPresentation(withV1());
  expect(presentation.sections).toEqual(FULL);
  expect(presentation).toMatchObject({source: 'ETS2', origin: 'game', freshness: 'current', speed: '0', paused: false});
});
it('formats the v1 sections in the ATS US customary profile: 18000 kg is 39683 lb', () => {
  const current = live(); current.selection = 'ats'; current.observation!.source.game = 'ats';
  const sections = overlayPresentation(withV1({game: 'ats'}, current)).sections;
  expect(sections.find(section => section.id === 'cargo')).toEqual({id: 'cargo', state: 'value', text: 'Synthetic Cargo', detail: '39683 lb'});
  expect(sections.find(section => section.id === 'distance-remaining')).toEqual({id: 'distance-remaining', state: 'value', text: '94 mi'});
});
it('keeps v1 sections as dashes when v1, then v0, stops being current, and drops them without v1 (ET-010c)', () => {
  const first = overlayPresentation(withV1());
  const v1Stale = overlayPresentation(withV1(V1_STALE), undefined, undefined, first);
  expect(v1Stale.sections).toEqual([
    {id: 'speed', state: 'value', text: '0 km/h', speedRing: 0},
    {id: 'gear', state: 'value', text: 'R1'},
    {id: 'rpm', state: 'value', text: '600 rpm', ring: 0.2},
    // ET-071: stale v1 data is a carried observation without a value, so cruise control is a dash like the break; ET-084: the speed limit too.
    {id: 'cruise-control', state: 'unavailable'},
    {id: 'speed-limit', state: 'unavailable'},
    {id: 'fuel', state: 'unavailable'},
    {id: 'sdk-consumption', state: 'value', text: '25 L/100 km'},
    // Mixed sections keep their v0 part: the game ids, without the v1 mass and company.
    {id: 'cargo', state: 'value', text: 'cargo.logs'},
    {id: 'origin', state: 'unavailable'},
    {id: 'destination', state: 'value', text: 'city.warszawa'},
    {id: 'distance-remaining', state: 'unavailable'},
    {id: 'deadline', state: 'unavailable'},
    {id: 'expected-income', state: 'value', text: '9007199254740993.123456 (currency unknown)'},
    {id: 'cargo-damage', state: 'unavailable'},
    {id: 'game-time', state: 'value', text: '09:18'},
    // ET-052: stale v1 data is a carried observation without a value, so the break is a dash.
    {id: 'mandatory-break', state: 'unavailable'},
    {id: 'rest-state', state: 'unavailable'}
  ]);
  expect(v1Stale.freshness).toBe('current');
  const v0Stale = overlayPresentation(withV1(V1_STALE, {...live(), fresh: false, status: 'stale'}), undefined, undefined, v1Stale);
  expect(v0Stale).toMatchObject({freshness: 'stale', speed: '—', fuel: '—', paused: false});
  expect(v0Stale.sections).toEqual(['speed', 'gear', 'rpm', 'cruise-control', 'speed-limit', 'fuel', 'sdk-consumption', 'cargo', 'origin', 'destination', 'distance-remaining', 'deadline',
    'expected-income', 'cargo-damage', 'game-time', 'mandatory-break', 'rest-state'].map(id => ({id, state: 'unavailable'})));
  // A new selection clears the v1 projection: v1 sections are no longer carried, even as placeholders.
  const cleared = overlayPresentation(initialLive('ats'), undefined, undefined, v0Stale);
  expect(cleared.sections).toEqual(['speed', 'gear', 'rpm', 'fuel', 'sdk-consumption', 'cargo', 'destination', 'expected-income', 'game-time']
    .map(id => ({id, state: 'unavailable'})));
});
it('shows no v1 value while v0 is not current, even with current v1 data', () => {
  const stale = overlayPresentation(withV1({}, {...live(), fresh: false, status: 'stale'}), undefined, undefined, overlayPresentation(withV1()));
  expect(stale.sections.every(section => section.state === 'unavailable')).toBe(true);
  expect(ids(stale.sections)).toEqual(ids(FULL));
  // Without a previous projection only the baseline placeholders appear.
  expect(overlayPresentation(withV1({}, {...live(), fresh: false, status: 'stale'})).sections).toEqual([{id: 'speed', state: 'unavailable'}, {id: 'fuel', state: 'unavailable'}]);
});
it('leaves out v1 job sections for another job unless they were shown, and keeps distance remaining', () => {
  const mismatch = overlayPresentation(withV1({ids: 'fixture'}));
  // ET-052: the break is not tied to the job, so it stays (as a dash for the minor-0 stand-in) beside another job's sections;
  // so does cruise control (ET-071) and the speed limit (ET-084).
  expect(ids(mismatch.sections)).toEqual(['speed', 'gear', 'rpm', 'cruise-control', 'speed-limit', 'fuel', 'sdk-consumption', 'cargo', 'destination', 'distance-remaining', 'expected-income', 'cargo-damage', 'game-time',
    'mandatory-break', 'rest-state']);
  expect(mismatch.sections.find(section => section.id === 'cargo')).toEqual({id: 'cargo', state: 'value', text: 'cargo.logs'});
  expect(mismatch.sections.find(section => section.id === 'distance-remaining')).toEqual({id: 'distance-remaining', state: 'value', text: '151 km'});
  const afterShown = overlayPresentation(withV1({ids: 'fixture'}), undefined, undefined, overlayPresentation(withV1()));
  expect(afterShown.sections.find(section => section.id === 'origin')).toEqual({id: 'origin', state: 'unavailable'});
  expect(afterShown.sections.find(section => section.id === 'deadline')).toEqual({id: 'deadline', state: 'unavailable'});
});
it('leaves the v1 job sections out once v0 reports no job, without keeping dashes', () => {
  const noJob = withV1();
  noJob.observation!.state.configuration = {...noJob.observation!.state.configuration, job: {available: false, reason: 'not-observed'}};
  const presentation = overlayPresentation(noJob, undefined, undefined, overlayPresentation(withV1()));
  expect(ids(presentation.sections)).toEqual(['speed', 'gear', 'rpm', 'cruise-control', 'speed-limit', 'fuel', 'sdk-consumption', 'distance-remaining', 'game-time', 'mandatory-break', 'rest-state']);
});
it('keeps v1 sections that were never shown absent without v1 data (fix round 1)', () => {
  // Fix round 1 checked this with a previous projection that showed v1 sections; the PR #73 advisory review changed that
  // case (a shown section now keeps a dash, below), so the no-v1 case is checked against a v0-only previous projection.
  const v0Only = overlayPresentation(live(), undefined, undefined, overlayPresentation(live()));
  for (const telemetry of [live(), {...live(), v1: v1Projection('snapshot-live', {selection: 'ats', origin: 'game'})}]) {
    const presentation = overlayPresentation(telemetry, undefined, undefined, overlayPresentation(live()));
    expect(presentation).toEqual(v0Only);
    expect(ids(presentation.sections)).toEqual(['speed', 'gear', 'rpm', 'fuel', 'sdk-consumption', 'cargo', 'destination', 'expected-income', 'cargo-damage', 'game-time']);
  }
});
// PR #73 advisory review: a v1-only section that was shown keeps an `unavailable` dash when its v1 carriage is lost while
// an update still carries a v0 observation (ET-012a L5), for example when main strips an invalid projection or the v1 origin stops
// matching. An update without a v0 observation (a selection change, a service restart or a lost channel) clears it.
const LOST_V1: OverlaySectionView[] = [
  {id: 'speed', state: 'value', text: '0 km/h', speedRing: 0},
  {id: 'gear', state: 'value', text: 'R1'},
  {id: 'rpm', state: 'value', text: '600 rpm', ring: 0.2},
  // ET-071: the minor-0 stand-in carries cruise control as not-supported, so the section is a dash, never off or zero.
  {id: 'cruise-control', state: 'unavailable'},
  // ET-084: likewise the speed limit, which an older plugin does not carry.
  {id: 'speed-limit', state: 'unavailable'},
  {id: 'fuel', state: 'unavailable'},
  {id: 'sdk-consumption', state: 'value', text: '25 L/100 km'},
  {id: 'cargo', state: 'value', text: 'cargo.logs'},
  {id: 'origin', state: 'unavailable'},
  {id: 'destination', state: 'value', text: 'city.warszawa'},
  {id: 'distance-remaining', state: 'unavailable'},
  {id: 'deadline', state: 'unavailable'},
  {id: 'expected-income', state: 'value', text: '9007199254740993.123456 (currency unknown)'},
  {id: 'cargo-damage', state: 'unavailable'},
  {id: 'game-time', state: 'value', text: '09:18'},
  // ET-052: a break section that was shown keeps its dash when the v1 carriage is lost while v0 continues (ET-012a L5).
  {id: 'mandatory-break', state: 'unavailable'},
  {id: 'rest-state', state: 'unavailable'}
];
it.each([
  ['main strips the projection', () => live()],
  ['the v1 origin stops matching', () => withV1({origin: 'replay'})],
  ['the v1 game stops matching', () => withV1({game: 'ats'})]
])('keeps shown v1 sections as dashes while v0 stays current when %s', (_name, lost) => {
  const shown = overlayPresentation(withV1());
  const presentation = overlayPresentation(lost(), undefined, undefined, shown);
  expect(presentation).toMatchObject({freshness: 'current', speed: '0'});
  expect(presentation.sections).toEqual(LOST_V1);
  // The dash stays while the same source continues without v1, and the value returns with v1.
  expect(overlayPresentation(lost(), undefined, undefined, presentation).sections).toEqual(LOST_V1);
  expect(overlayPresentation(withV1(), undefined, undefined, presentation).sections).toEqual(FULL);
});
it('keeps shown v1 sections as dashes while v0 is stale and the v1 projection is lost', () => {
  const stale = overlayPresentation({...live(), fresh: false, status: 'stale'}, undefined, undefined, overlayPresentation(withV1()));
  expect(stale.sections).toEqual(ids(FULL).map(id => ({id, state: 'unavailable'})));
});
it('clears shown v1 sections on an update without a v0 observation, such as a selection change', () => {
  const lost = overlayPresentation(live(), undefined, undefined, overlayPresentation(withV1()));
  const cleared = overlayPresentation(initialLive('ets2'), undefined, undefined, lost);
  expect(cleared.sections).toEqual(['speed', 'gear', 'rpm', 'fuel', 'sdk-consumption', 'cargo', 'destination', 'expected-income', 'game-time']
    .map(id => ({id, state: 'unavailable'})));
  // Current v0 data of the new selection without v1 then shows no v1 section at all.
  expect(ids(overlayPresentation(live(), undefined, undefined, cleared).sections))
    .toEqual(['speed', 'gear', 'rpm', 'fuel', 'sdk-consumption', 'cargo', 'destination', 'expected-income', 'cargo-damage', 'game-time']);
});
it('uses no v1 data of another origin or selection', () => {
  for (const telemetry of [{...live(), v1: v1Projection('snapshot-live', {selection: 'ets2'})}, {...live(), v1: v1Projection('snapshot-live', {selection: 'ats', origin: 'game'})}])
    expect(overlayPresentation(telemetry)).toEqual(overlayPresentation(live()));
});
// The telemetry smoke's overlay constants (scripts/ci/renderer-observation.mjs) against the projection and the overlay
// renderer's view for the same smoke pair, so a wrong constant fails here rather than only in the Electron smoke.
function rendered(presentation: OverlayPresentation): Record<string, string | null> {
  const view = overlayView(presentation), texts: Record<string, string | null> = {freshness: view.freshness};
  // The unit element is `${testId}-unit` (overlay-renderer.tsx), present only with a unit (ET-071 reads cruise control's).
  for (const item of view.items) {texts[item.testId] = item.value; if (item.unit) texts[`${item.testId}-unit`] = item.unit; if (item.detailTestId) texts[item.detailTestId] = item.detail ?? null;}
  return texts;
}
const expectRendered = (presentation: OverlayPresentation, expected: Readonly<Record<string, string | null>>) => {
  const texts = rendered(presentation);
  for (const [key, text] of Object.entries(expected)) expect(texts[key] ?? null, key).toBe(text);
};
it('produces the overlay texts the telemetry smoke expects for the smoke pair', () => {
  const current = overlayPresentation(smokePair({cargoDamage: {available: true, value: 0.125, unit: 'fraction', v0ConfigurationRevision: '9007199254740993'}}));
  expectRendered(current, SYNTHETIC_V1_OVERLAY_CURRENT);
  // The strip containment assertion (ET-012c) in the telemetry smoke expects exactly these sections for the pair.
  expect(ids(current.sections)).toEqual(SYNTHETIC_V1_STRIP_SECTIONS);
  expectRendered(overlayPresentation(smokePair({}, {status: 'stale', fresh: false}), undefined, undefined, current), SYNTHETIC_V1_OVERLAY_V0_STALE);
  expectRendered(overlayPresentation(smokePair({status: 'stale', fresh: false, reason: 'Main has no recent v1 SDK capture'}), undefined, undefined, current),
    SYNTHETIC_V1_OVERLAY_V1_STALE);
  expectRendered(overlayPresentation(smokePair({status: 'disconnected', fresh: false, reason: 'Source closed; interval coverage unknown'},
    {status: 'disconnected', fresh: false}), undefined, undefined, current), SYNTHETIC_V1_OVERLAY_STOPPED);
});
it('leaves disabled v1 sections out and passes no source identity, boundary, window or clock data to the renderer', () => {
  expect(ids(overlayPresentation(withV1(), undefined, {enabled: true, backgroundOpacity: 80, layout: 'hud', sections: OVERLAY_PRESETS['job-focus'], placements: PLACEMENTS}).sections))
    .toEqual(['speed', 'gear', 'fuel', 'cargo', 'destination', 'distance-remaining', 'deadline']);
  const json = JSON.stringify(overlayPresentation(withV1()));
  for (const text of ['10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', 'pluginSessionId', 'boundaryOrder', 'handle', '65538', 'clockMapping'])
    expect(json).not.toContain(text);
});
// ET-012b: the edit mode flag is display-only and changes no section, value or freshness.
it('marks the edit mode without changing any section or value, and defaults to driving mode', () => {
  const driving = overlayPresentation(live());
  expect(driving.editing).toBe(false);
  const editing = overlayPresentation(live(), undefined, undefined, undefined, true);
  expect(editing).toEqual({...driving, editing: true});
  const stale = {...live(), fresh: false, status: 'stale' as const};
  expect(overlayPresentation(stale, undefined, undefined, editing, true)).toMatchObject({freshness: 'stale', editing: true, speed: '—'});
  expect(overlayPresentation(initialLive('game'), undefined, undefined, undefined, true)).toMatchObject({source: 'No game', freshness: 'unavailable', editing: true});
});

// ET-050: each live update uses its own displayed game's gear display mode; unavailable and stale gear stay as before.
it('formats the gear section in the displayed game\'s gear display mode only', () => {
  const modes = {ets2: 'manual', ats: 'automatic'} as const;
  const gearOf = (current: LiveTelemetry, gearDisplay?: GearDisplayModes) =>
    overlayPresentation(current, undefined, undefined, undefined, false, 'en', gearDisplay).sections.find(section => section.id === 'gear');
  const ets2 = live(); ets2.observation!.state.gear = {available: true, value: 3, unit: 'index'};
  expect(gearOf(ets2, modes)).toEqual({id: 'gear', state: 'value', text: '2L'});
  expect(gearOf(ets2)).toEqual({id: 'gear', state: 'value', text: '3'});
  const ats = live(); ats.selection = 'ats'; ats.observation!.source.game = 'ats'; ats.observation!.state.gear = {available: true, value: 3, unit: 'index'};
  expect(gearOf(ats, modes)).toEqual({id: 'gear', state: 'value', text: '3'});
  expect(gearOf(ats, {ets2: 'automatic', ats: 'manual'})).toEqual({id: 'gear', state: 'value', text: '2L'});
  // ET-050b owner option B: the crawler mode shows g − 1 above gear 1, which is C in ETS2 and L in ATS.
  expect(gearOf(ets2, {ets2: 'crawler', ats: 'automatic'})).toEqual({id: 'gear', state: 'value', text: '2'});
  expect(gearOf(ats, {ets2: 'automatic', ats: 'crawler'})).toEqual({id: 'gear', state: 'value', text: '2'});
  const first = live(); first.observation!.state.gear = {available: true, value: 1, unit: 'index'};
  expect(gearOf(first, {ets2: 'crawler', ats: 'automatic'})).toEqual({id: 'gear', state: 'value', text: 'C'});
  const atsFirst = live(); atsFirst.selection = 'ats'; atsFirst.observation!.source.game = 'ats'; atsFirst.observation!.state.gear = {available: true, value: 1, unit: 'index'};
  expect(gearOf(atsFirst, {ets2: 'automatic', ats: 'crawler'})).toEqual({id: 'gear', state: 'value', text: 'L'});
  expect(gearOf(live(), {ets2: 'crawler', ats: 'crawler'})).toEqual({id: 'gear', state: 'value', text: 'R1'});
  expect(gearOf(live(), modes)).toEqual({id: 'gear', state: 'value', text: 'R1'});
  const neutral = live(); neutral.observation!.state.gear = {available: true, value: 0, unit: 'index'};
  expect(gearOf(neutral, modes)).toEqual({id: 'gear', state: 'value', text: 'N'});
  // No game (an initial, observation-less update) uses automatic; unavailable and stale gear are unchanged by the mode.
  expect(overlayPresentation(initialLive('ets2'), undefined, undefined, undefined, false, 'en', {ets2: 'manual', ats: 'manual'}).sections)
    .toEqual(overlayPresentation(initialLive('ets2')).sections);
  const missing = live(); missing.observation!.state.gear = {available: false, reason: 'not-observed', unit: 'index'};
  expect(gearOf(missing, modes)).toEqual(gearOf(missing));
  const stale = {...ets2, fresh: false, status: 'stale' as const};
  expect(gearOf(stale, modes)).toEqual(gearOf(stale));
  expect(gearOf(stale, modes)?.state).not.toBe('value');
});

// ET-050b B6: the overlay's gear section uses the same labels as the dashboard, from the one liveSources point; every
// layout renders that text (overlay-rendering.test.ts).
it('formats the gear section with the current Mack layout labels in manual mode only', () => {
  // The Mack is an ATS truck: ATS sources name its crawler LL/LH (B5 as amended on October 26, 2026).
  const manual = {ets2: 'automatic', ats: 'manual'} as const, ATS = {game: 'ats'} as const;
  const gearOf = (current: LiveTelemetry, gearDisplay?: GearDisplayModes) =>
    overlayPresentation(current, undefined, undefined, undefined, false, 'ru', gearDisplay).sections.find(section => section.id === 'gear');
  for (const [gear, text] of [[1, 'LL'], [2, 'LH'], [3, '1L'], [18, '8H'], [-1, 'R1'], [0, 'N']] as const)
    expect(gearOf(gearboxPair(gear, ATS), manual)).toEqual({id: 'gear', state: 'value', text});
  expect(gearOf(gearboxPair(1, ATS))).toEqual({id: 'gear', state: 'value', text: '1'});
  expect(gearOf(gearboxPair(1, {...ATS, truckId: 'vehicle.synthetic_truck'}), manual)).toEqual({id: 'gear', state: 'value', text: '1L'});
  expect(gearOf(gearboxPair(1, {...ATS, v1: {status: 'stale', fresh: false}}), manual)).toEqual({id: 'gear', state: 'value', text: '1L'});
  // A minor-0 source: every gearbox part is not-supported (B7).
  expect(gearOf(gearboxPair(1, {...ATS, gearbox: NOT_SUPPORTED_GEARBOX}), manual)).toEqual({id: 'gear', state: 'value', text: '1L'});
});

// ET-052 (MB6-MB9, REG-009): the next mandatory break section. Expected text and urgency are written by hand from the rules:
// the text clamps at zero and reads "H h M min" (telemetry-core's formatGameDuration), 1 to 119 minutes are soon, zero or
// less is due, 120 or more has no urgency. The smoke pair carries a 95-minute break unless a case replaces it.
const breakOf = (presentation: OverlayPresentation) => presentation.sections.find(section => section.id === 'mandatory-break');
const measure = (value: number) => ({available: true, value, unit: 'min'}) as const;
it.each([
  [95, '1 h 35 min', 'soon'], [1, '1 min', 'soon'], [59, '59 min', 'soon'], [60, '1 h 0 min', 'soon'], [119, '1 h 59 min', 'soon'],
  [120, '2 h 0 min', undefined], [121, '2 h 1 min', undefined], [600, '10 h 0 min', undefined], [2147483647, '35791394 h 7 min', undefined],
  [0, '0 min', 'due'], [-1, '0 min', 'due'], [-30, '0 min', 'due'], [-2147483648, '0 min', 'due']
] as const)('shows %d break minutes as %s with urgency %s', (minutes, text, urgency) => {
  const presentation = overlayPresentation(smokePair({nextMandatoryBreak: measure(minutes)}));
  expect(breakOf(presentation)).toEqual({id: 'mandatory-break', state: 'value', text, ...(urgency ? {urgency} : {})});
  // The break follows game time, and no raw number or other field travels to the renderer.
  expect(ids(presentation.sections).slice(-3)).toEqual(['game-time', 'mandatory-break', 'rest-state']);
  expect(Object.keys(breakOf(presentation)!).sort()).toEqual(urgency ? ['id', 'state', 'text', 'urgency'] : ['id', 'state', 'text']);
});
it('localizes the break text in Russian and keeps the urgency enum untouched', () => {
  const presentation = overlayPresentation(smokePair({nextMandatoryBreak: measure(95)}), undefined, undefined, undefined, false, 'ru');
  expect(breakOf(presentation)).toEqual({id: 'mandatory-break', state: 'value', text: '1 ч 35 мин', urgency: 'soon'});
  expect(breakOf(overlayPresentation(smokePair({nextMandatoryBreak: measure(0)}), undefined, undefined, undefined, false, 'ru')))
    .toEqual({id: 'mandatory-break', state: 'value', text: '0 мин', urgency: 'due'});
});
it.each(['not-observed', 'not-supported', 'invalid'] as const)('shows a dash, never a zero or an urgency, for a carried v1 break that is %s, also when it was never shown', reason => {
  const presentation = overlayPresentation(smokePair({nextMandatoryBreak: {available: false, reason, unit: 'min'}}));
  expect(breakOf(presentation)).toEqual({id: 'mandatory-break', state: 'unavailable'});
  expect(JSON.stringify(presentation)).not.toContain('urgency');
});
it('shows a dash while the v1 data is stale, and the value again once it is current', () => {
  const shown = overlayPresentation(smokePair());
  const stale = overlayPresentation(smokePair({status: 'stale', fresh: false, reason: 'Main has no recent v1 SDK capture'}), undefined, undefined, shown);
  expect(breakOf(stale)).toEqual({id: 'mandatory-break', state: 'unavailable'});
  expect(breakOf(overlayPresentation(smokePair(), undefined, undefined, stale))).toEqual({id: 'mandatory-break', state: 'value', text: '1 h 35 min', urgency: 'soon'});
  // Even a break never shown before is a dash while v1 is carried but stale.
  expect(breakOf(overlayPresentation(smokePair({status: 'stale', fresh: false, reason: 'Main has no recent v1 SDK capture'})))).toEqual({id: 'mandatory-break', state: 'unavailable'});
});
it('turns a shown break into a dash when v0 is not current, and leaves it out when it was not shown', () => {
  const shown = overlayPresentation(smokePair());
  const v0Stale = overlayPresentation(smokePair({}, {status: 'stale', fresh: false}), undefined, undefined, shown);
  expect(breakOf(v0Stale)).toEqual({id: 'mandatory-break', state: 'unavailable'});
  expect(breakOf(overlayPresentation(smokePair({}, {status: 'stale', fresh: false})))).toBeUndefined();
});
it('does not tie the break to the job: another job or no job changes nothing', () => {
  expect(breakOf(overlayPresentation(smokePair({ids: 'fixture', nextMandatoryBreak: measure(95)})))).toEqual({id: 'mandatory-break', state: 'value', text: '1 h 35 min', urgency: 'soon'});
  const noJob = smokePair({nextMandatoryBreak: measure(95)});
  noJob.observation!.state.configuration = {...noJob.observation!.state.configuration, job: {available: false, reason: 'not-observed'}};
  expect(breakOf(overlayPresentation(noJob))).toEqual({id: 'mandatory-break', state: 'value', text: '1 h 35 min', urgency: 'soon'});
});
it('keeps the break while the game is paused, and applies the L5 rule to a source without v1', () => {
  expect(breakOf(overlayPresentation(smokePair({nextMandatoryBreak: measure(0)}, {status: 'paused'})))).toEqual({id: 'mandatory-break', state: 'value', text: '0 min', urgency: 'due'});
  // A v0 source without a v1 observation: the section is left out unless it was shown before, and then it is a dash (ET-012a L5).
  expect(breakOf(overlayPresentation(live()))).toBeUndefined();
  const shown = overlayPresentation(smokePair());
  expect(breakOf(overlayPresentation(live(), undefined, undefined, shown))).toEqual({id: 'mandatory-break', state: 'unavailable'});
  expect(breakOf(overlayPresentation(initialLive('ets2'), undefined, undefined, shown))).toBeUndefined();
});
it('leaves the break out when it is switched off, and in the job-focus and driving-only presets', () => {
  for (const sections of [{...ALL, 'mandatory-break': false}, OVERLAY_PRESETS['job-focus'], OVERLAY_PRESETS['driving-only']])
    expect(breakOf(overlayPresentation(smokePair(), undefined, {enabled: true, backgroundOpacity: 80, layout: 'strip', sections, placements: PLACEMENTS}))).toBeUndefined();
  expect(breakOf(overlayPresentation(smokePair(), undefined, {enabled: true, backgroundOpacity: 80, layout: 'strip', sections: OVERLAY_PRESETS['everything'], placements: PLACEMENTS})))
    .toMatchObject({state: 'value'});
});

// ET-071 (REG-009): the cruise control section. Expected text is written by hand: a set speed is the speed section's whole
// number and unit (25 m/s = 90 km/h = 55.92 mph, so 56 mph; 22.5 m/s = 81 km/h), zero is the app word `off`, a value, and
// an unavailable reading is a dash. The smoke pair carries 25 m/s unless a case replaces it.
const cruiseOf = (presentation: OverlayPresentation) => presentation.sections.find(section => section.id === 'cruise-control');
const mps = (value: number) => ({available: true, value, unit: 'm/s'}) as const;
it.each([
  [25, 'metric', '90 km/h'], [25, 'us-customary', '56 mph'], [22.5, 'metric', '81 km/h'], [22.5, 'us-customary', '50 mph'], [1000, 'metric', '3600 km/h']
] as const)('shows %d m/s in the %s profile as %s, after rpm', (value, profile, text) => {
  const presentation = overlayPresentation(smokePair({cruiseControl: mps(value)}), {ets2: profile, ats: profile});
  expect(cruiseOf(presentation)).toEqual({id: 'cruise-control', state: 'value', text});
  expect(ids(presentation.sections).slice(0, 6)).toEqual(['speed', 'gear', 'rpm', 'cruise-control', 'speed-limit', 'fuel']);
});
it('shows off, a value and never a dash or zero, while cruise control is off', () => {
  expect(cruiseOf(overlayPresentation(smokePair({cruiseControl: mps(0)})))).toEqual({id: 'cruise-control', state: 'value', text: 'off'});
  expect(cruiseOf(overlayPresentation(smokePair({cruiseControl: mps(0)}), {ets2: 'us-customary', ats: 'us-customary'}))).toEqual({id: 'cruise-control', state: 'value', text: 'off'});
});
it.each(['not-observed', 'not-supported', 'invalid'] as const)('shows a dash for a carried cruise control that is %s, also when it was never shown', reason => {
  expect(cruiseOf(overlayPresentation(smokePair({cruiseControl: {available: false, reason, unit: 'm/s'}})))).toEqual({id: 'cruise-control', state: 'unavailable'});
});
it('shows a dash while the v1 data is stale and when v0 is not current, and the value again once current', () => {
  const shown = overlayPresentation(smokePair());
  const stale = overlayPresentation(smokePair({status: 'stale', fresh: false, reason: 'Main has no recent v1 SDK capture'}), undefined, undefined, shown);
  expect(cruiseOf(stale)).toEqual({id: 'cruise-control', state: 'unavailable'});
  expect(cruiseOf(overlayPresentation(smokePair(), undefined, undefined, stale))).toEqual({id: 'cruise-control', state: 'value', text: '90 km/h'});
  expect(cruiseOf(overlayPresentation(smokePair({}, {status: 'stale', fresh: false}), undefined, undefined, shown))).toEqual({id: 'cruise-control', state: 'unavailable'});
  expect(cruiseOf(overlayPresentation(smokePair({}, {status: 'stale', fresh: false})))).toBeUndefined();
});
it('does not tie cruise control to the job, keeps it while paused, and applies the L5 rule to a source without v1', () => {
  expect(cruiseOf(overlayPresentation(smokePair({ids: 'fixture'})))).toEqual({id: 'cruise-control', state: 'value', text: '90 km/h'});
  const noJob = smokePair();
  noJob.observation!.state.configuration = {...noJob.observation!.state.configuration, job: {available: false, reason: 'not-observed'}};
  expect(cruiseOf(overlayPresentation(noJob))).toEqual({id: 'cruise-control', state: 'value', text: '90 km/h'});
  expect(cruiseOf(overlayPresentation(smokePair({cruiseControl: mps(0)}, {status: 'paused'})))).toEqual({id: 'cruise-control', state: 'value', text: 'off'});
  expect(cruiseOf(overlayPresentation(live()))).toBeUndefined();
  expect(cruiseOf(overlayPresentation(live(), undefined, undefined, overlayPresentation(smokePair())))).toEqual({id: 'cruise-control', state: 'unavailable'});
});
it('leaves cruise control out when it is switched off and in the job-focus preset, and shows it in driving-only and everything', () => {
  for (const sections of [{...ALL, 'cruise-control': false}, OVERLAY_PRESETS['job-focus']])
    expect(cruiseOf(overlayPresentation(smokePair(), undefined, {enabled: true, backgroundOpacity: 80, layout: 'strip', sections, placements: PLACEMENTS}))).toBeUndefined();
  for (const sections of [OVERLAY_PRESETS['driving-only'], OVERLAY_PRESETS['everything']])
    expect(cruiseOf(overlayPresentation(smokePair(), undefined, {enabled: true, backgroundOpacity: 80, layout: 'strip', sections, placements: PLACEMENTS}))).toMatchObject({state: 'value', text: '90 km/h'});
});

// ET-084 (REG-009): the speed limit section. Expected text is written by hand: 25 m/s = 90 km/h = 55.92 mph, so 56 mph;
// 13.888889 m/s = 50 km/h; 29.0576 m/s = 104.6 km/h and 65.0 mph, so 105 km/h and 65 mph; 33.3333 m/s = 120 km/h; 22.5 m/s, the
// smoke pair's limit, = 81 km/h. Zero and below are the word `none`, a value and never a zero; an unavailable reading is a dash.
const limitOf = (presentation: OverlayPresentation) => presentation.sections.find(section => section.id === 'speed-limit');
it.each([
  [25, 'metric', '90 km/h'], [25, 'us-customary', '56 mph'], [13.888889, 'metric', '50 km/h'], [29.0576, 'metric', '105 km/h'], [29.0576, 'us-customary', '65 mph'],
  [33.3333, 'metric', '120 km/h'], [22.5, 'metric', '81 km/h']
] as const)('shows a limit of %d m/s in the %s profile as %s, after cruise control', (value, profile, text) => {
  const presentation = overlayPresentation(smokePair({speedLimit: mps(value)}), {ets2: profile, ats: profile});
  expect(limitOf(presentation)).toEqual({id: 'speed-limit', state: 'value', text});
  expect(ids(presentation.sections).slice(3, 6)).toEqual(['cruise-control', 'speed-limit', 'fuel']);
});
it.each([0, -1, -1000])('shows no limit for %d m/s, a value and not a dash', value => {
  expect(limitOf(overlayPresentation(smokePair({speedLimit: mps(value)})))).toEqual({id: 'speed-limit', state: 'value', text: 'none'});
  expect(limitOf(overlayPresentation(smokePair({speedLimit: mps(value)}), {ets2: 'us-customary', ats: 'us-customary'}))).toEqual({id: 'speed-limit', state: 'value', text: 'none'});
});
it.each(['not-observed', 'not-supported', 'invalid'] as const)('shows a dash for a carried speed limit that is %s, also when it was never shown', reason => {
  expect(limitOf(overlayPresentation(smokePair({speedLimit: {available: false, reason, unit: 'm/s'}})))).toEqual({id: 'speed-limit', state: 'unavailable'});
});
it('shows the ATS limit in mph and keeps the source that selects the sign shape', () => {
  const current = live(); current.selection = 'ats'; current.observation!.source.game = 'ats';
  const presentation = overlayPresentation(withV1({game: 'ats', speedLimit: mps(29.0576)}, current));
  expect(limitOf(presentation)).toEqual({id: 'speed-limit', state: 'value', text: '65 mph'});
  expect(presentation).toMatchObject({source: 'ATS', speedUnit: 'mph'});
});
it('shows a dash while the v1 data is stale and when v0 is not current, never the last number, and the value again once current', () => {
  const shown = overlayPresentation(smokePair());
  const stale = overlayPresentation(smokePair({status: 'stale', fresh: false, reason: 'Main has no recent v1 SDK capture'}), undefined, undefined, shown);
  expect(limitOf(stale)).toEqual({id: 'speed-limit', state: 'unavailable'});
  expect(limitOf(overlayPresentation(smokePair(), undefined, undefined, stale))).toEqual({id: 'speed-limit', state: 'value', text: '81 km/h'});
  expect(limitOf(overlayPresentation(smokePair({}, {status: 'stale', fresh: false}), undefined, undefined, shown))).toEqual({id: 'speed-limit', state: 'unavailable'});
  expect(limitOf(overlayPresentation(smokePair({}, {status: 'stale', fresh: false})))).toBeUndefined();
});
it('does not tie the speed limit to the job, keeps it while paused, and applies the L5 rule to a source without v1', () => {
  expect(limitOf(overlayPresentation(smokePair({ids: 'fixture'})))).toEqual({id: 'speed-limit', state: 'value', text: '81 km/h'});
  const noJob = smokePair();
  noJob.observation!.state.configuration = {...noJob.observation!.state.configuration, job: {available: false, reason: 'not-observed'}};
  expect(limitOf(overlayPresentation(noJob))).toEqual({id: 'speed-limit', state: 'value', text: '81 km/h'});
  expect(limitOf(overlayPresentation(smokePair({speedLimit: mps(0)}, {status: 'paused'})))).toEqual({id: 'speed-limit', state: 'value', text: 'none'});
  expect(limitOf(overlayPresentation(live()))).toBeUndefined();
  expect(limitOf(overlayPresentation(live(), undefined, undefined, overlayPresentation(smokePair())))).toEqual({id: 'speed-limit', state: 'unavailable'});
});
it('leaves the speed limit out when it is switched off and in the job-focus preset, and shows it in driving-only and everything', () => {
  for (const sections of [{...ALL, 'speed-limit': false}, OVERLAY_PRESETS['job-focus']])
    expect(limitOf(overlayPresentation(smokePair(), undefined, {enabled: true, backgroundOpacity: 80, layout: 'strip', sections, placements: PLACEMENTS}))).toBeUndefined();
  for (const sections of [OVERLAY_PRESETS['driving-only'], OVERLAY_PRESETS['everything']])
    expect(limitOf(overlayPresentation(smokePair(), undefined, {enabled: true, backgroundOpacity: 80, layout: 'strip', sections, placements: PLACEMENTS}))).toMatchObject({state: 'value', text: '81 km/h'});
});

it('shows Rest State independently of the break and respects the section toggle (REG-009, REG-016)', () => {
  const restOf = (view: OverlayPresentation) => view.sections.find(section => section.id === 'rest-state');
  for (const [value, text] of [[500, '8 h 20 min'], [0, '0 min'], [-3, '0 min']] as const) {
    const presentation = overlayPresentation(smokePair({restState: measure(value)}));
    expect(restOf(presentation)).toEqual({id: 'rest-state', state: 'value', text});
    expect(breakOf(presentation)).toEqual({id: 'mandatory-break', state: 'value', text: '1 h 35 min', urgency: 'soon'});
  }
  for (const reason of ['not-supported', 'not-observed', 'invalid'] as const)
    expect(restOf(overlayPresentation(smokePair({restState: {available: false, unit: 'min', reason}})))).toEqual({id: 'rest-state', state: 'unavailable'});
  expect(restOf(overlayPresentation(smokePair({status: 'stale', fresh: false})))).toEqual({id: 'rest-state', state: 'unavailable'});
  const disabled = overlayPresentation(smokePair(), undefined, {enabled: true, backgroundOpacity: 80, layout: 'strip', sections: {...ALL, 'rest-state': false}, placements: PLACEMENTS});
  expect(restOf(disabled)).toBeUndefined();
  expect(breakOf(disabled)?.state).toBe('value');
});

it('shows localized whole cargo damage and a dash for an unavailable active job (REG-009)', () => {
  const value = (fraction: number) => smokePair({cargoDamage: {available: true, value: fraction, unit: 'fraction', v0ConfigurationRevision: '9007199254740993'}});
  const damage = (live: LiveTelemetry, language: 'en' | 'ru' = 'en') =>
    overlayPresentation(live, undefined, undefined, undefined, false, language).sections.find(section => section.id === 'cargo-damage');
  expect(damage(value(0))).toEqual({id: 'cargo-damage', state: 'value', text: '0%'});
  expect(damage(value(0.125))).toMatchObject({state: 'value', text: '13%'});
  expect(damage(value(0.125), 'ru')).toMatchObject({state: 'value', text: '13\u00a0%'});
  expect(damage(value(-0))).toMatchObject({state: 'value', text: '0%'});
  const unavailable = {id: 'cargo-damage', state: 'unavailable'};
  expect(damage(smokeV0())).toEqual(unavailable);
  expect(damage(smokePair())).toEqual(unavailable);
  for (const reason of ['not-observed', 'not-supported', 'invalid'] as const) {
    expect(damage(smokePair({cargoDamage: {available: false, reason, unit: 'fraction'}}))).toEqual(unavailable);
  }
  const off = {...DEFAULT_OVERLAY_SETTINGS, sections: {...ALL, 'cargo-damage': false}};
  expect(overlayPresentation(value(1), undefined, off).sections.find(section => section.id === 'cargo-damage')).toBeUndefined();
});

it('withholds cargo damage while identical-looking job replacements and connection changes settle (REG-003/004)', () => {
  const olderRevision = '9007199254740993', newerRevision = '9007199254740994';
  const earlier = smokePair({cargoDamage: {available: true, value: 0.5, unit: 'fraction', v0ConfigurationRevision: olderRevision}});
  const later = smokePair({cargoDamage: {available: true, value: 0.125, unit: 'fraction', v0ConfigurationRevision: newerRevision}});
  later.observation!.state.configuration.revision = newerRevision;
  const find = (overlay: OverlayPresentation) => overlay.sections.find(section => section.id === 'cargo-damage');
  const first = overlayPresentation(earlier);
  expect(find(first)).toMatchObject({state: 'value', text: '50%'});
  expect(find(overlayPresentation({...earlier, v1: later.v1}))).toMatchObject({state: 'unavailable'});
  expect(find(overlayPresentation({...later, v1: earlier.v1}))).toMatchObject({state: 'unavailable'});
  expect(find(overlayPresentation(later))).toMatchObject({state: 'value', text: '13%'});
  const v1 = later.v1!;
  expect(find(overlayPresentation({...later, v1: {...v1, status: 'stale', fresh: false}}))).toMatchObject({state: 'unavailable'});
  expect(find(overlayPresentation({...later, v1: undefined}))).toMatchObject({state: 'unavailable'});
  expect(find(overlayPresentation({...earlier, fresh: false, status: 'stale'}, undefined, undefined, first))).toMatchObject({state: 'unavailable'});
  expect(find(overlayPresentation({...earlier, observation: undefined, fresh: false, status: 'disconnected'}, undefined, undefined, first))).toBeUndefined();
  later.observation!.state.configuration.job = {available: false, reason: 'not-observed'};
  expect(find(overlayPresentation(later, undefined, undefined, first))).toBeUndefined();
});
