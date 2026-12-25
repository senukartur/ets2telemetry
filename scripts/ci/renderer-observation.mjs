import {dashboardObservation} from './dashboard-observation.mjs';
// Self-contained browser callback: Playwright serializes this function without module closures.
export const currentTelemetryObservation = dashboardObservation;

export async function waitForCurrentTelemetry(page) {
  const handle = await page.waitForFunction(currentTelemetryObservation, undefined, {timeout: 10000});
  try {return await handle.jsonValue();} finally {await handle.dispose();}
}

// ET-010b live telemetry card. Expected texts are written by hand from tests/fixtures/protocol-v0/checkpoint.json with
// the live smoke source's speed 25 m/s and fuel 73 L, in the ETS2 metric profile; live-dashboard-text.test.ts ties
// them to the card builder. Each entry is [data-testid, exact innerText]; a row lists its value, then its reason and note.
export const SYNTHETIC_V0_LIVE_ROWS = Object.freeze([
  ['live-gear', 'R1'],
  ['live-engine-rpm', '600 rpm'],
  ['live-fuel-capacity', '1000 L'],
  ['live-fuel-level', '7%'],
  ['live-sdk-average-consumption', '25.0 L/100 km'],
  ['live-sdk-average-consumption-note', 'SDK mean, not a trip average'],
  ['live-estimated-range', 'unavailable'],
  ['live-estimated-range-reason', 'not yet observed'],
  ['live-estimated-range-note', "the game's estimate"],
  ['live-odometer', '1234.6 km'],
  ['live-game-time', 'Day 8574, 09:18'],
  ['live-game-time-note', 'game time'],
  ['live-cargo', 'cargo.logs'],
  ['live-destination-city', 'city.warszawa'],
  ['live-planned-distance', '200 km'],
  ['live-planned-distance-note', 'from the job offer, excludes ferries'],
  ['live-expected-income', '9007199254740993.123456 (currency unknown)'],
  ['live-truck', 'truck.volvo']
].map(row => Object.freeze(row)));
/** Value elements of the rows above, without their reason and note elements. */
export const SYNTHETIC_V0_VALUE_IDS = Object.freeze(SYNTHETIC_V0_LIVE_ROWS.map(([id]) => id).filter(id => !/-(reason|note)$/.test(id)));
/** Elements that must not exist for that observation: speed and fuel stay legacy rows, v0 does not carry the rest. */
export const SYNTHETIC_V0_HIDDEN_ROWS = Object.freeze([
  'live-speed', 'live-fuel', 'live-route-remaining', 'live-deadline', 'live-source-city', 'live-source-company', 'live-destination-company',
  'live-cargo-mass', 'live-market', 'live-special-job', 'live-cargo-loaded', 'live-truck-plate', 'live-trailers', 'live-position', 'live-bearing',
  'live-game-mode', 'live-event-loss', 'live-mandatory-break', 'live-cruise-control', 'live-speed-limit', 'live-rest-state', 'live-paused', 'live-job-missing'
]);

// Self-contained browser callback. Every expected element exists exactly once, is visible with a non-empty box and has
// the exact text; card rows may lie below the fold, so they need no viewport intersection (decision B6). A value row
// has no reason or note element unless one is expected, and no hidden element exists.
export function completeLiveObservation({rows, hidden}) {
  // ET-057: the Live field list is collapsed by default; the observation opens it (again after a reload) before reading.
  for (const details of globalThis.document.querySelectorAll('[data-testid="live.details"]')) if (!details.open) details.open = true;
  const observation = {};
  const shown = element => {
    const bounds = element.getBoundingClientRect();
    return globalThis.getComputedStyle(element).visibility === 'visible' && bounds.width > 0 && bounds.height > 0;
  };
  const expected = new Set(rows.map(([id]) => id));
  for (const [id, text] of rows) {
    const elements = globalThis.document.querySelectorAll(`[data-testid="${id}"]`);
    if (elements.length !== 1 || !shown(elements[0]) || elements[0].innerText !== text) return false;
    observation[id] = text;
    if (/-(reason|note)$/.test(id)) continue;
    for (const extra of [`${id}-reason`, `${id}-note`]) if (!expected.has(extra) && globalThis.document.querySelectorAll(`[data-testid="${extra}"]`).length) return false;
  }
  for (const id of hidden) if (globalThis.document.querySelectorAll(`[data-testid="${id}"]`).length) return false;
  return observation;
}

// Self-contained browser callback for a non-current dashboard: the status matches `status` (a RegExp source), the legacy
// speed and fuel lines read unavailable in the viewport, and every listed value row reads `unavailable` with the reason
// `not current`. No hidden element exists.
export const notCurrentLiveObservation = dashboardObservation;

export async function waitForCompleteLive(page, rows = SYNTHETIC_V0_LIVE_ROWS, hidden = SYNTHETIC_V0_HIDDEN_ROWS) {
  const handle = await page.waitForFunction(completeLiveObservation, {rows, hidden}, {timeout: 10000});
  try {return await handle.jsonValue();} finally {await handle.dispose();}
}
export async function waitForNotCurrentLive(page, values, status, hidden = []) {
  const handle = await page.waitForFunction(notCurrentLiveObservation, {values, status, hidden}, {timeout: 10000});
  try {return await handle.jsonValue();} finally {await handle.dispose();}
}

// Only wait for the intended transition. Read its presentation in the same renderer turn so a v1 freshness change
// cannot mix a partial banner with a stale badge. The caller asserts the presentation even if it is wrong.
export function partialLiveObservation() {
  const elements = id => globalThis.document.querySelectorAll(`[data-testid="${id}"]`);
  const only = nodes => nodes.length === 1 ? nodes[0] : null;
  if (!only(elements('telemetry-status'))?.innerText.startsWith('stale:') ||
      only(elements('live-telemetry'))?.getAttribute('data-live-state') !== 'partial') return false;
  const banner = only(elements('live.waiting'));
  const bounds = banner?.getBoundingClientRect();
  return {
    gauge: only(elements('live-speed-number'))?.textContent ?? null,
    bannerVisible: Boolean(bounds && bounds.width > 0 && bounds.height > 0 && globalThis.getComputedStyle(banner).visibility === 'visible'),
    title: banner ? only(banner.querySelectorAll('strong'))?.innerText ?? null : null,
    text: banner?.innerText ?? null,
    staleBadges: elements('live.stale').length,
  };
}

export async function waitForPartialLive(page) {
  const handle = await page.waitForFunction(partialLiveObservation, undefined, {timeout: 5000});
  try {return await handle.jsonValue();} finally {await handle.dispose();}
}

// Self-contained browser callback for the display hold right after both streams stop (REG-002, REG-009): the page is still
// the dashboard, its state is stale or waiting and the status matches `status` (a RegExp source). It returns what the
// held dashboard shows, so the caller asserts that values became dashes instead of staying frozen. The hold lasts three
// seconds, so the wait polls every 50 ms instead of on animation frames.
export function heldNotCurrentLiveObservation({status}) {
  const one = id => {const nodes = globalThis.document.querySelectorAll('[data-testid="' + id + '"]'); return nodes.length === 1 ? nodes[0] : null;};
  const count = id => globalThis.document.querySelectorAll('[data-testid="' + id + '"]').length;
  const root = one('live-telemetry'), state = root?.getAttribute('data-live-state');
  if (root?.getAttribute('data-live-display') !== 'dashboard' || state !== 'stale' && state !== 'waiting') return false;
  if (!new RegExp(status).test(one('telemetry-status')?.textContent ?? '')) return false;
  return {state, gauge: one('live-speed-number')?.textContent ?? null, staleBadges: count('live.stale'), banners: count('live.waiting'), placeholders: count('live.placeholder')};
}
export async function waitForHeldNotCurrentLive(page, status) {
  const handle = await page.waitForFunction(heldNotCurrentLiveObservation, {status}, {timeout: 8000, polling: 50});
  try {return await handle.jsonValue();} finally {await handle.dispose();}
}

// Self-contained browser callback for the Live page without current game data, once its display hold has passed
// (live-display-hold.ts): the status matches `status` (a RegExp source), the visible placeholder scene reads `caption`
// exactly, and neither the instrument, the waiting banner, a stale badge nor the field list exists.
export function placeholderLiveObservation({status, caption}) {
  const one = id => {const nodes = globalThis.document.querySelectorAll('[data-testid="' + id + '"]'); return nodes.length === 1 ? nodes[0] : null;};
  const root = one('live-telemetry'), scene = one('live.placeholder'), text = one('live.placeholder.caption');
  if (root?.getAttribute('data-live-display') !== 'placeholder' || !scene || !text) return false;
  const box = scene.getBoundingClientRect();
  if (!(box.width > 0 && box.height > 0) || globalThis.getComputedStyle(scene).visibility !== 'visible') return false;
  if (!new RegExp(status).test(one('telemetry-status')?.textContent ?? '') || text.textContent !== caption) return false;
  for (const id of ['live.instrument', 'live.waiting', 'live.stale', 'live.details']) if (globalThis.document.querySelectorAll('[data-testid="' + id + '"]').length) return false;
  return {state: root.getAttribute('data-live-state'), caption: text.textContent};
}
/** The Live placeholder's caption while no condition needs the driver (live.placeholder in the dictionaries). */
export const LIVE_PLACEHOLDER_CAPTION = Object.freeze({en: 'The instruments appear when you get behind the wheel', ru: 'Приборы появятся, когда вы сядете за руль'});
export async function waitForPlaceholderLive(page, status, caption = LIVE_PLACEHOLDER_CAPTION.en) {
  // The wait covers the stream's freshness expiry (up to five seconds) plus the three-second hold, with margin.
  const handle = await page.waitForFunction(placeholderLiveObservation, {status, caption}, {timeout: 12000});
  try {return await handle.jsonValue();} finally {await handle.dispose();}
}

// ET-010c protocol v1 rows. Expected texts are written by hand from tests/fixtures/protocol-v1/snapshot-live.json with
// the job's cargo and destination city ids set to the v0 checkpoint's (cargo.logs, city.warszawa), as the v1 smoke source
// serves it, in the ETS2 metric profile: 151000 m remaining, deadline minute 13000 at game minute 12345 (10 h 55 min),
// 18000 kg, plate SYN 0001, an unnamed dryvan trailer, heading 0.25 (bearing 270°) and two events lost without a durable
// consumer. live-dashboard-text.test.ts ties them to the card builder. ET-052: the smoke source's protocol v1 minor 2 states
// carry the next mandatory break, 95 game minutes ("1 h 35 min"), which is soon (an urgency badge, asserted by the UI case).
// ET-071: its states carry a cruise control set speed of 25 m/s, 90.0 km/h in the metric profile. ET-084: and a speed limit
// of 22.5 m/s, 22.5 × 3.6 = 81 km/h in whole units.
export const SYNTHETIC_V1_LIVE_ROWS = Object.freeze([
  ['live-cruise-control', '90.0 km/h'],
  ['live-speed-limit', '81 km/h'],
  ['live-route-remaining', '151.0 km'],
  ['live-deadline', 'in 10 h 55 min'],
  ['live-deadline-note', 'game time'],
  ['live-mandatory-break', '1 h 35 min'],
  ['live-mandatory-break-note', 'game time'],
  ['live-rest-state', '8 h 20 min'],
  ['live-rest-state-note', 'game time'],
  ['live-source-city', 'Synthetic City A'],
  ['live-source-company', 'Synthetic Company A'],
  ['live-destination-company', 'Synthetic Company B'],
  ['live-cargo-mass', '18.0 t'],
  ['live-market', 'Freight market'],
  ['live-special-job', 'no'],
  ['live-truck-plate', 'SYN 0001'],
  ['live-trailers', 'dryvan'],
  ['live-position', 'x -31234.5, y 42.3, z 18800.8'],
  ['live-position-note', 'game-world coordinates, not GPS'],
  ['live-bearing', '270°'],
  ['live-bearing-note', 'game-world coordinates, not GPS'],
  ['live-v1-status', 'connected: Validated current observation'],
  ['live-game-mode', 'single-player (weak evidence, module-scan)'],
  ['live-event-loss', '2'],
  ['live-event-loss-note', 'this version records no gameplay events']
].map(row => Object.freeze(row)));
/** The v1-only value elements above, without reason, note and status elements. */
export const SYNTHETIC_V1_VALUE_IDS = Object.freeze(SYNTHETIC_V1_LIVE_ROWS.map(([id]) => id).filter(id => !/-(reason|note)$/.test(id) && id !== 'live-v1-status'));
/**
 * The card for the v0 smoke checkpoint with that v1 projection (decision F4): rows v0 carries stay v0's, in section
 * order, except that cargo and destination city show v1's names for the same job; the v1 rows follow in their sections
 * and the Protocol v1 source section comes last.
 */
export const SYNTHETIC_V0V1_LIVE_ROWS = Object.freeze([
  ['live-gear', 'R1'],
  ['live-engine-rpm', '600 rpm'],
  ['live-cruise-control', '90.0 km/h'],
  ['live-speed-limit', '81 km/h'],
  ['live-fuel-capacity', '1000 L'],
  ['live-fuel-level', '7%'],
  ['live-sdk-average-consumption', '25.0 L/100 km'],
  ['live-sdk-average-consumption-note', 'SDK mean, not a trip average'],
  ['live-estimated-range', 'unavailable'],
  ['live-estimated-range-reason', 'not yet observed'],
  ['live-estimated-range-note', "the game's estimate"],
  ['live-odometer', '1234.6 km'],
  ['live-route-remaining', '151.0 km'],
  ['live-game-time', 'Day 8574, 09:18'],
  ['live-game-time-note', 'game time'],
  ['live-deadline', 'in 10 h 55 min'],
  ['live-deadline-note', 'game time'],
  ['live-mandatory-break', '1 h 35 min'],
  ['live-mandatory-break-note', 'game time'],
  ['live-rest-state', '8 h 20 min'],
  ['live-rest-state-note', 'game time'],
  ['live-cargo', 'Synthetic Cargo'],
  ['live-source-city', 'Synthetic City A'],
  ['live-source-company', 'Synthetic Company A'],
  ['live-destination-city', 'Synthetic City B'],
  ['live-destination-company', 'Synthetic Company B'],
  ['live-cargo-mass', '18.0 t'],
  ['live-market', 'Freight market'],
  ['live-special-job', 'no'],
  ['live-planned-distance', '200 km'],
  ['live-planned-distance-note', 'from the job offer, excludes ferries'],
  ['live-expected-income', '9007199254740993.123456 (currency unknown)'],
  ['live-truck', 'truck.volvo'],
  ['live-truck-plate', 'SYN 0001'],
  ['live-trailers', 'dryvan'],
  ['live-position', 'x -31234.5, y 42.3, z 18800.8'],
  ['live-position-note', 'game-world coordinates, not GPS'],
  ['live-bearing', '270°'],
  ['live-bearing-note', 'game-world coordinates, not GPS'],
  ['live-v1-status', 'connected: Validated current observation'],
  ['live-game-mode', 'single-player (weak evidence, module-scan)'],
  ['live-event-loss', '2'],
  ['live-event-loss-note', 'this version records no gameplay events']
].map(row => Object.freeze(row)));
/** Elements that must not exist for that pair: the legacy rows, cargo loaded outside the cargo market, no pause, a job. */
export const SYNTHETIC_V0V1_HIDDEN_ROWS = Object.freeze(['live-speed', 'live-fuel', 'live-cargo-loaded', 'live-paused', 'live-job-missing']);

// Self-contained browser callback for a dashboard whose v1 data is not current while v0 still is: the v1 status line
// matches `status` (a RegExp source), the legacy speed line reads exactly `speed` in the viewport, and every listed v1
// value row reads `unavailable` with the reason `not current`.
export const v1NotCurrentObservation = dashboardObservation;
export async function waitForV1NotCurrentLive(page, values, status, speed) {
  const handle = await page.waitForFunction(v1NotCurrentObservation, {values, status, speed, statusId: 'live-v1-status', omitFuel: true}, {timeout: 10000});
  try {return await handle.jsonValue();} finally {await handle.dispose();}
}

// ET-010c overlay sections that need protocol v1, read from the hidden overlay document (the strip by default). Expected
// texts are written by hand from the same pair; a dash is an unavailable section, never zero (REG-009).
export const SYNTHETIC_V1_OVERLAY_CURRENT = Object.freeze({
  'overlay-origin': 'Synthetic City A', 'overlay-distance-remaining': '151 km', 'overlay-deadline': '10 h 55 min',
  'overlay-cargo': 'Synthetic Cargo', 'overlay-cargo-detail': '18 t', 'overlay-destination': 'Synthetic City B',
  // ET-052: the smoke source's states carry a next mandatory break of 95 game minutes (1 h 35 min). ET-071: and a cruise
  // control set speed of 25 m/s, shown like speed as the whole number 90 with its unit km/h.
  // ET-084: and a limit of 22.5 m/s, whose sign holds the whole number 81 and no unit in the strip.
  'overlay-cargo-damage': '13%', 'overlay-mandatory-break': '1 h 35 min', 'overlay-rest-state': '8 h 20 min', 'overlay-cruise-control': '90', 'overlay-cruise-control-unit': 'km/h', 'overlay-speed-limit': '81', 'overlay-speed': '90', 'freshness': 'current'
});
/** The strip sections the pair shows, in canonical order: range stays hidden (its estimate is not observed). */
export const SYNTHETIC_V1_STRIP_SECTIONS = Object.freeze(['speed', 'gear', 'rpm', 'cruise-control', 'speed-limit', 'fuel', 'sdk-consumption', 'cargo', 'origin', 'destination',
  'distance-remaining', 'deadline', 'expected-income', 'cargo-damage', 'game-time', 'mandatory-break', 'rest-state']);
/** v0 not current: every shown section is a dash and no detail remains. */
export const SYNTHETIC_V1_OVERLAY_V0_STALE = Object.freeze({
  'overlay-origin': '—', 'overlay-distance-remaining': '—', 'overlay-deadline': '—', 'overlay-cargo': '—', 'overlay-cargo-detail': null,
  'overlay-destination': '—', 'overlay-cargo-damage': '—', 'overlay-mandatory-break': '—', 'overlay-rest-state': '—', 'overlay-cruise-control': '—', 'overlay-cruise-control-unit': null, 'overlay-speed-limit': '—', 'overlay-speed': '—', 'freshness': 'stale'
});
/** v1 not current while v0 is: the v1 sections are dashes, the mixed sections keep their v0 part (game ids, no mass). */
export const SYNTHETIC_V1_OVERLAY_V1_STALE = Object.freeze({
  'overlay-origin': '—', 'overlay-distance-remaining': '—', 'overlay-deadline': '—', 'overlay-cargo': 'cargo.logs', 'overlay-cargo-detail': null,
  'overlay-destination': 'city.warszawa', 'overlay-cargo-damage': '—', 'overlay-mandatory-break': '—', 'overlay-rest-state': '—', 'overlay-cruise-control': '—', 'overlay-cruise-control-unit': null, 'overlay-speed-limit': '—', 'overlay-speed': '90', 'freshness': 'current'
});
/** Both sources stopped: dashes only; the freshness depends on which status arrives first, so it is not compared. */
export const SYNTHETIC_V1_OVERLAY_STOPPED = Object.freeze({
  'overlay-origin': '—', 'overlay-distance-remaining': '—', 'overlay-deadline': '—', 'overlay-cargo': '—', 'overlay-cargo-detail': null,
  'overlay-destination': '—', 'overlay-cargo-damage': '—', 'overlay-mandatory-break': '—', 'overlay-rest-state': '—', 'overlay-cruise-control': '—', 'overlay-cruise-control-unit': null, 'overlay-speed-limit': '—', 'overlay-speed': '—'
});

// Self-contained browser callback for the overlay document. Each listed element exists once with exactly the expected
// text, or not at all for `null`; `freshness`, when given, is overlay-root's data-freshness. No geometry is required:
// the overlay window is hidden without a game.
export function overlayV1Observation(expected) {
  const observation = {};
  for (const [key, text] of Object.entries(expected)) {
    if (key === 'freshness') {
      const roots = globalThis.document.querySelectorAll('[data-testid="overlay-root"]');
      if (roots.length !== 1 || roots[0].getAttribute('data-freshness') !== text) return false;
      observation.freshness = text;
      continue;
    }
    const elements = globalThis.document.querySelectorAll(`[data-testid="${key}"]`);
    if (text === null ? elements.length !== 0 : elements.length !== 1 || elements[0].textContent !== text) return false;
    observation[key] = text;
  }
  return observation;
}
export async function waitForOverlayV1(page, expected) {
  const handle = await page.waitForFunction(overlayV1Observation, expected, {timeout: 10000});
  try {return await handle.jsonValue();} finally {await handle.dispose();}
}

// ET-052 (MB10): the next mandatory break's cues beside its text. 95 game minutes is "soon": the item carries
// data-urgency="soon" and an accessible name with the state word, and its value is the orange token #FB923C
// (--yu-ov-break-soon), not underlined (only due is). Hand-written from the 95-minute smoke value.
export const SYNTHETIC_V1_BREAK_CUE = Object.freeze({
  urgency: 'soon', label: 'Break: 1 h 35 min, soon', color: 'rgb(251, 146, 60)', textDecorationLine: 'none'
});
// Self-contained browser callback: false until the one break item and its value show exactly the expected cues.
export function overlayBreakCueObservation(expected) {
  const items = globalThis.document.querySelectorAll('[data-testid="overlay-section-mandatory-break"]');
  const values = globalThis.document.querySelectorAll('[data-testid="overlay-mandatory-break"]');
  if (items.length !== 1 || values.length !== 1) return false;
  const style = globalThis.getComputedStyle(values[0]);
  const observation = {urgency: items[0].getAttribute('data-urgency'), label: items[0].getAttribute('aria-label'), color: style.color,
    textDecorationLine: style.textDecorationLine};
  return Object.entries(expected).every(([key, value]) => observation[key] === value) ? observation : false;
}
export async function waitForOverlayBreakCue(page, expected) {
  const handle = await page.waitForFunction(overlayBreakCueObservation, expected, {timeout: 10000});
  try {return await handle.jsonValue();} finally {await handle.dispose();}
}

// Self-contained browser callback, for review only (coordinator decision C3): the sections whose box is not fully inside
// the overlay root, such as strip items wrapped onto its clipped second line, and the sections whose value text is cut
// off inside its own box (an ellipsis in the card or cluster rows).
export function overlayOverflow() {
  const root = globalThis.document.querySelector('[data-testid="overlay-root"]');
  if (!root) return {layout: null, root: null, sections: [], fixed: [], outside: [], truncated: []};
  const bounds = root.getBoundingClientRect(), sections = [], fixed = [], outside = [], truncated = [];
  const check = (id, element) => {
    const box = element.getBoundingClientRect();
    if (box.left < bounds.left || box.top < bounds.top || box.right > bounds.right || box.bottom > bounds.bottom) outside.push(id);
    if ([...element.querySelectorAll('.overlay-value')].some(value => value.scrollWidth > value.clientWidth)) truncated.push(id);
  };
  for (const element of globalThis.document.querySelectorAll('[data-testid^="overlay-section-"]')) {
    const id = element.getAttribute('data-testid').slice('overlay-section-'.length);
    sections.push(id); check(id, element);
  }
  // ET-070: the fixed Hard Mode indicator is checked like a section under the name 'hard-mode'; a missing or duplicated
  // indicator is reported as outside, because every layout must show exactly one.
  const indicators = [...globalThis.document.querySelectorAll('[data-testid="overlay-hard-mode"]')];
  if (indicators.length === 1) {fixed.push('hard-mode'); check('hard-mode', indicators[0]);} else outside.push('hard-mode');
  let alignment;
  const content = root.querySelector?.('[data-testid="overlay-content"]');
  if (content) {
    const painted = content.getBoundingClientRect(), fraction = Number(content.getAttribute('data-anchor-y'));
    const expectedTop = bounds.top + (bounds.height - painted.height) * fraction;
    const aligned = Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 && Math.abs(painted.top - expectedTop) <= 1;
    alignment = {fraction, capacityHeight: bounds.height, paintedHeight: painted.height, top: painted.top - bounds.top, expectedTop: expectedTop - bounds.top, aligned};
    if (!aligned) outside.push('content-anchor');
  }
  return {...(alignment ? {alignment} : {}), layout: root.getAttribute('data-layout'), root: {width: Math.round(bounds.width), height: Math.round(bounds.height)}, sections, fixed,
    outside, truncated};
}

// ET-045d stable numbers. Self-contained browser callback for the strip: it writes each step's texts into the existing text
// nodes of the speed, gear and RPM values and units (keys speed, speedUnit, gear, rpm, rpmUnit; a key a later step leaves
// out keeps step 0's text), forces a layout and measures every section and the strip row. A box that differs from step 0's
// by more than 0.01 px at any edge is `moved`; a speed, gear or RPM value cut off inside its box is `truncated`. Every
// original text is restored in `finally` within the same task, so React and the projection never see the probe. A missing
// strip or a text node a step needs fails closed.
export function stripNumberProbe(steps) {
  const ids = {speed: 'overlay-speed', speedUnit: 'overlay-speed-unit', gear: 'overlay-gear', rpm: 'overlay-rpm', rpmUnit: 'overlay-rpm-unit', clock: 'overlay-game-time'};
  const root = globalThis.document.querySelector('[data-testid="overlay-root"]');
  const row = root?.querySelector('.overlay-strip-row');
  if (!root || root.getAttribute('data-layout') !== 'strip' || !row || !Array.isArray(steps) || !steps.length) return {ok: false, reason: 'no-strip', restored: true, steps: []};
  const nodes = {};
  for (const [key, id] of Object.entries(ids)) {
    const element = root.querySelector(`[data-testid="${id}"]`), node = element?.firstChild;
    nodes[key] = element && element.childNodes.length === 1 && node.nodeType === 3 ? node : null;
  }
  const missing = [...new Set(steps.flatMap(step => Object.keys(step)))].filter(key => !(key in ids) || !nodes[key]);
  if (missing.length) return {ok: false, reason: `missing ${missing.join(',')}`, restored: true, steps: []};
  const original = Object.fromEntries(Object.entries(nodes).map(([key, node]) => [key, node ? node.nodeValue : null]));
  const edges = box => ({left: box.left, top: box.top, right: box.right, bottom: box.bottom});
  const measure = () => {
    const boxes = {row: edges(row.getBoundingClientRect())};
    for (const element of root.querySelectorAll('[data-testid^="overlay-section-"]')) boxes[element.getAttribute('data-testid').slice('overlay-section-'.length)] = edges(element.getBoundingClientRect());
    return boxes;
  };
  const results = [];
  let baseline, first;
  try {
    for (const [index, step] of steps.entries()) {
      const texts = {...(index === 0 ? original : first), ...step};
      if (index === 0) first = texts;
      for (const [key, node] of Object.entries(nodes)) if (node) node.nodeValue = texts[key];
      void root.offsetWidth;
      const boxes = measure();
      if (index === 0) baseline = boxes;
      const moved = [...new Set([...Object.keys(baseline), ...Object.keys(boxes)])].filter(id => !boxes[id] || !baseline[id] ||
        ['left', 'top', 'right', 'bottom'].some(edge => Math.abs(boxes[id][edge] - baseline[id][edge]) > 0.01));
      const truncated = ['speed', 'gear', 'rpm', 'clock'].filter(key => {const element = nodes[key]?.parentElement; return Boolean(element) && element.scrollWidth > element.clientWidth;});
      results.push({texts: Object.fromEntries(Object.keys(ids).filter(key => nodes[key]).map(key => [key, texts[key]])), moved, truncated});
    }
  } finally {
    for (const [key, node] of Object.entries(nodes)) if (node) node.nodeValue = original[key];
  }
  const restored = Object.entries(nodes).every(([key, node]) => !node || node.nodeValue === original[key]);
  return {ok: restored && results.every(result => !result.moved.length && !result.truncated.length), restored, baseline, steps: results};
}

// ET-045d Cluster containment. Self-contained browser callback for the Cluster gauge: like stripNumberProbe it writes each
// step's texts into the existing text nodes (a key a step leaves out keeps its original text) and restores them in
// `finally`. For each step every corner of the speed, speed unit, gear, RPM and RPM unit boxes and of the three centre parts
// must lie inside the inner edge of the innermost rendered track ring, (r - stroke / 2) x rendered width / 120, less
// 0.01 px; the RPM ring is innermost and the speed ring stands in while RPM is off. No shown speed, gear or RPM value may be
// cut off. A missing gauge, ring or needed text node fails closed.
export function clusterCentreProbe(steps) {
  const ids = {speed: 'overlay-speed', speedUnit: 'overlay-speed-unit', gear: 'overlay-gear', rpm: 'overlay-rpm', rpmUnit: 'overlay-rpm-unit'};
  const parts = ['overlay-speed', 'overlay-speed-unit', 'overlay-gear', 'overlay-rpm', 'overlay-rpm-unit', 'overlay-section-speed', 'overlay-section-gear', 'overlay-section-rpm'];
  const root = globalThis.document.querySelector('[data-testid="overlay-root"]');
  const svg = root?.querySelector('.overlay-ring');
  const track = root?.querySelector('[data-testid="overlay-rpm-track"]') ?? root?.querySelector('[data-testid="overlay-speed-track"]');
  if (!root || root.getAttribute('data-layout') !== 'cluster' || !svg || !track || !Array.isArray(steps) || !steps.length) return {ok: false, reason: 'no-gauge', restored: true, steps: []};
  const nodes = {};
  for (const [key, id] of Object.entries(ids)) {
    const element = root.querySelector(`[data-testid="${id}"]`), node = element?.firstChild;
    nodes[key] = element && element.childNodes.length === 1 && node.nodeType === 3 ? node : null;
  }
  const missing = [...new Set(steps.flatMap(step => Object.keys(step)))].filter(key => !(key in ids) || !nodes[key]);
  if (missing.length) return {ok: false, reason: `missing ${missing.join(',')}`, restored: true, steps: []};
  const original = Object.fromEntries(Object.entries(nodes).map(([key, node]) => [key, node ? node.nodeValue : null]));
  const results = [];
  let ring;
  try {
    for (const step of steps) {
      for (const [key, node] of Object.entries(nodes)) if (node) node.nodeValue = key in step ? step[key] : original[key];
      void root.offsetWidth;
      const frame = svg.getBoundingClientRect(), scale = frame.width / 120;
      const centre = {x: frame.left + frame.width / 2, y: frame.top + frame.height / 2};
      const stroke = Number.parseFloat(globalThis.getComputedStyle(track).strokeWidth);
      const limit = (Number(track.getAttribute('r')) - stroke / 2) * scale - 0.01;
      ring = {track: track.getAttribute('data-testid'), limit, centre};
      const outside = [], reach = {};
      for (const id of parts) {
        const element = root.querySelector(`[data-testid="${id}"]`);
        if (!element) continue;
        const box = element.getBoundingClientRect();
        const far = Math.max(...[[box.left, box.top], [box.right, box.top], [box.left, box.bottom], [box.right, box.bottom]].map(([x, y]) => Math.hypot(x - centre.x, y - centre.y)));
        reach[id] = far;
        if (!Number.isFinite(limit) || !(far <= limit)) outside.push(id);
      }
      const truncated = ['speed', 'gear', 'rpm'].filter(key => {const element = nodes[key]?.parentElement; return Boolean(element) && element.scrollWidth > element.clientWidth;});
      results.push({texts: Object.fromEntries(Object.keys(ids).filter(key => nodes[key]).map(key => [key, nodes[key].nodeValue])), reach, outside, truncated});
    }
  } finally {
    for (const [key, node] of Object.entries(nodes)) if (node) node.nodeValue = original[key];
  }
  const restored = Object.entries(nodes).every(([key, node]) => !node || node.nodeValue === original[key]);
  return {ok: restored && results.every(result => !result.outside.length && !result.truncated.length), restored, ring, steps: results};
}

// ET-045f Cluster speed arc. Self-contained browser callback that only reads the rendered Cluster gauge: whether the speed
// track is shown, the speed arc's radius, transform, dash array, inline dash offset (the target the transition eases to),
// computed transition, stroke and stroke width, and the RPM arc's dash array and stroke. An arc that is not drawn reads null. A missing Cluster
// gauge or ring SVG, a duplicated arc, or a speed arc without its track fails closed.
export function clusterSpeedArcProbe() {
  const root = globalThis.document.querySelector('[data-testid="overlay-root"]');
  const layout = root ? root.getAttribute('data-layout') : null;
  const svg = root?.querySelector('.overlay-ring');
  const empty = {layout, track: false, arc: null, rpmArc: null};
  if (!root || layout !== 'cluster' || !svg) return {ok: false, reason: 'no-gauge', ...empty};
  const arcs = [...root.querySelectorAll('[data-testid="overlay-speed-arc"]')], rpms = [...root.querySelectorAll('[data-testid="overlay-rpm-arc"]')];
  if (arcs.length > 1 || rpms.length > 1) return {ok: false, reason: 'duplicate-arc', ...empty};
  const track = Boolean(root.querySelector('[data-testid="overlay-speed-track"]'));
  let arc = null, rpmArc = null;
  if (arcs.length) {
    const style = globalThis.getComputedStyle(arcs[0]);
    arc = {r: Number(arcs[0].getAttribute('r')), transform: arcs[0].getAttribute('transform'), dasharray: arcs[0].getAttribute('stroke-dasharray'), offset: Number.parseFloat(arcs[0].style.getPropertyValue('stroke-dashoffset')),
      transitionProperty: style.transitionProperty, transitionDuration: style.transitionDuration, transitionTimingFunction: style.transitionTimingFunction, stroke: style.stroke, strokeWidth: style.strokeWidth};
  }
  if (rpms.length) rpmArc = {dasharray: rpms[0].getAttribute('stroke-dasharray'), stroke: globalThis.getComputedStyle(rpms[0]).stroke};
  if (arc && !track) return {ok: false, reason: 'arc-without-track', layout, track, arc, rpmArc};
  return {ok: true, layout, track, arc, rpmArc};
}

/** ET-015c PR-4, amended by the game recording enablement of October 25, 2026: the recording texts of a service over the history database whose selected source is not recorded (a synthetic source, or none yet). */
export const RECORDING_NOT_RECORDED_TEXT = Object.freeze({headline: 'Not recording the selected source', detail: null, losses: null, alert: null,
  notice: 'Prototype live display. Game history recording is new; check the recording status below.'});

/**
 * ET-019 PR-7, amended by the game recording enablement of October 25, 2026: the recording texts of a service over the
 * history database whose open was refused with SCHEMA_NEWER. `displayName` is the build channel's (ET-055, scripts/ci/smoke-build.mjs).
 */
export const recordingStoppedSchemaNewerText = displayName => Object.freeze({headline: `Stopped: the database was written by a newer version. Restart ${displayName} after fixing it`,
  detail: null, losses: null, alert: 'Recording stopped until the telemetry service starts again. Live telemetry and the overlay keep working.',
  notice: 'Prototype live display. Game history recording is new; check the recording status below.'});

// ET-015c PR-4: the dashboard's recording status (dashboard-renderer.tsx). Self-contained browser callback: the
// headline and the alert as text, the detail and losses as their lines, and the prototype notice. An absent element
// reads null; a duplicated one makes the observation invalid (undefined).
export function recordingTextObservation() {
  const one = id => {
    const nodes = globalThis.document.querySelectorAll(`[data-testid="${id}"]`);
    return nodes.length === 1 ? nodes[0] : nodes.length ? undefined : null;
  };
  const text = id => {const node = one(id); return node ? node.textContent : node;};
  const lines = id => {const node = one(id); return node ? [...node.children].map(child => child.textContent) : node;};
  return {headline: text('health-recording'), detail: lines('health-recording-detail'), losses: lines('health-recording-losses'),
    alert: text('health-recording-alert'), notice: text('prototype-notice')};
}
// Self-contained browser callback: the observation when every key of `expected` matches it exactly, otherwise false.
export function recordingTextMatches(expected) {
  const one = id => {
    const nodes = globalThis.document.querySelectorAll(`[data-testid="${id}"]`);
    return nodes.length === 1 ? nodes[0] : nodes.length ? undefined : null;
  };
  const text = id => {const node = one(id); return node ? node.textContent : node;};
  const lines = id => {const node = one(id); return node ? [...node.children].map(child => child.textContent) : node;};
  const observation = {headline: text('health-recording'), detail: lines('health-recording-detail'), losses: lines('health-recording-losses'),
    alert: text('health-recording-alert'), notice: text('prototype-notice')};
  return Object.keys(expected).every(key => JSON.stringify(observation[key]) === JSON.stringify(expected[key])) ? observation : false;
}
/**
 * Waits until the dashboard shows the expected recording texts (only the keys given); a hang guard only. On expiry it
 * fails with `message` and the last observation.
 */
export async function waitForRecordingText(page, expected, message, timeoutMs = 10000) {
  let handle;
  try {handle = await page.waitForFunction(recordingTextMatches, expected, {timeout: timeoutMs});}
  catch (error) {
    const last = await page.evaluate(recordingTextObservation).catch(() => null);
    throw new Error(`${message} within ${timeoutMs} ms; last ${JSON.stringify(last)}`, {cause: error});
  }
  try {return await handle.jsonValue();} finally {await handle.dispose();}
}
/**
 * Starts recording every distinct recording text the dashboard shows, from now until its document is replaced, through a
 * MutationObserver, so a state shorter than any poll is still seen. At most 200 entries.
 */
export async function startRecordingTextLog(page) {
  // Self-contained: the page's CSP forbids building a function from text, so the reader is repeated here.
  await page.evaluate(() => {
    const one = id => {
      const nodes = globalThis.document.querySelectorAll(`[data-testid="${id}"]`);
      return nodes.length === 1 ? nodes[0] : nodes.length ? undefined : null;
    };
    const text = id => {const node = one(id); return node ? node.textContent : node;};
    const lines = id => {const node = one(id); return node ? [...node.children].map(child => child.textContent) : node;};
    const read = () => ({headline: text('health-recording'), detail: lines('health-recording-detail'), losses: lines('health-recording-losses'),
      alert: text('health-recording-alert'), notice: text('prototype-notice')});
    const entries = globalThis.__ets2telemetryRecordingText = [];
    const note = () => {const value = JSON.stringify(read()); if (entries.at(-1) !== value && entries.length < 200) entries.push(value);};
    note();
    new globalThis.MutationObserver(note).observe(globalThis.document.body, {subtree: true, childList: true, characterData: true});
  });
}
/** The distinct recording texts seen since startRecordingTextLog, in order. */
export async function recordingTextLog(page) {
  return (await page.evaluate(() => globalThis.__ets2telemetryRecordingText ?? [])).map(entry => JSON.parse(entry));
}

export function zeroLiveObservation(language) {
  const read = selector => globalThis.document.querySelector(selector);
  return !read('[data-testid="speed"]') && read('[data-testid="live-speed-number"]')?.textContent === '0' &&
    read('[data-testid="fuel"]')?.innerText === (language === 'en' ? 'Fuel: 0.0 L' : 'Топливо: 0.0 л') &&
    read('.yu-gauge-number')?.textContent === '0' && !read('.yu-gauge-speed') && read('[data-testid="live.instrument.tank"]')?.getAttribute('data-state') === 'value' && !read('.yu-tank-unavailable') && read('.yu-tank i')?.style.height === '0%';
}

export async function captureFailureScreenshot(page, file) {
  const timeout = 1000, started = performance.now();
  let timer;
  try {
    // Playwright writes the PNG on the client after its timed capture, so bound both steps here.
    const deadline = new Promise(resolve => {timer = setTimeout(() => resolve(false), timeout);});
    const saved = page.screenshot({path: file, timeout}).then(() => performance.now() - started < timeout);
    return await Promise.race([saved, deadline]);
  } catch {return false;}
  finally {clearTimeout(timer);}
}
