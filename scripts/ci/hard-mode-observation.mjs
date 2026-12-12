import {chooseSource, chooseLanguage, screen, isolateDashboardPointer} from './ui-navigation.mjs';
// Isolated ET-026 app journey: production file reader/monitor -> recorder -> real SQLite worker -> UI/journal/export.
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {randomUUID} from 'node:crypto';
import {mkdir, readFile, writeFile, rm, open} from 'node:fs/promises';
import path from 'node:path';
import {until} from './lifecycle-observation.mjs';
import {clickTestId, openDetail, stubSaveDialog, exportValidator} from './journal-observation.mjs';
import {waitForHardModeProof} from './hard-mode-proof-observation.mjs';
import {hardModeFixtureSnapshot, waitForHardModeFixture, hardModeTooltipDiagnostics, observeHardModeTooltip} from './hard-mode-fixture-observation.mjs';
import {smokeDataRoot} from './smoke-build.mjs';
export const HARD_MODE_TARGET = 'synthetic:hard-mode';
const CONFIG = `uset g_fuel_simulation "1"
uset g_hardcore_simulation "1"
uset g_police "1"
uset g_fatigue "1"
uset g_use_speed_limiter "1"
uset g_truck_stability "0"
uset g_trailer_stability "0"
uset g_simple_parking_doubles "1"
uset g_parking_difficulty "2"
uset g_bad_weather_factor "0.12"
uset g_road_events "0.30"
uset g_brake_intensity "0.75"
uset g_traffic "1.0"
uset g_trailer_advanced_coupling "1"`;
export async function startHardModeSource(config) {
  const directory = path.join(smokeDataRoot(config), 'synthetic', 'hard-mode-fixture', 'Documents', 'Euro Truck Simulator 2');
  const id = Buffer.from('Synthetic Hard Mode').toString('hex').toUpperCase(), profile = path.join(directory, 'profiles', id);
  await mkdir(profile, {recursive: true});
  await writeFile(path.join(directory, 'game.log.txt'), `************ : log created on : Tuesday October 20 2026 @ 12:00:00\n00:00:01.000 : New profile selected: 'Synthetic Hard Mode'\n00:00:02.000 : Loading save. Type: 0, path: <MEMFILE><UFS>/home/profiles/${id}/save/autosave/game.sii\n`);
  await writeFile(path.join(directory, 'config.cfg'), 'uset g_traffic "1.0"');
  await writeFile(path.join(profile, 'config_local.cfg'), 'uset g_brake_intensity "0.75"');
  const profileConfig = path.join(profile, 'config.cfg');
  // Missing config initially proves unknown. The driver writes fail and pass bytes in order after the UI is ready.
  const fixture = async name => JSON.parse(await readFile(path.join(config.checkout, 'tests', 'fixtures', 'protocol-v1', `${name}.json`), 'utf8'));
  const welcome = await fixture('welcome'), checkpoint = await fixture('checkpoint'), configured = await fixture('event-job-configured'), delivered = await fixture('event-job-delivered');
  const endpoint = `\\\\.\\pipe\\ETS2Telemetry-SYNTHETIC-TEST-v1-${process.pid}-${randomUUID()}`;
  let connection, stopping, stopped = false, next = 1n, acked = 0n, revision = 1n, order = 1n, ns = 1000000000000n;
  const events = [], errors = [], peerDisconnects = [], state = structuredClone(checkpoint.data.state);
  state.configuration.job = {available: false, reason: 'not-observed'}; state.configuration.revision = '1'; state.boundaryOrder = '1';
  const capture = () => ({clockId: welcome.capture.clockId, monotonicNs: (ns += 100000000n).toString()});
  const active = peer => !stopped && peer && connection === peer && !peer.closed && !peer.socket.destroyed;
  const retire = (peer, error) => {
    if (!peer || peer.closed) return;
    peer.closed = true; clearInterval(peer.timer);
    // This fixture does not redeliver events. Any disconnect before ACK is fatal, even when the failed frame is a
    // snapshot or the peer closes cleanly; only an idle/fully acknowledged peer may report a benign EPIPE.
    if (!stopped && peer.durable && acked + 1n < next) {
      if (errors.length < 5) errors.push(error?.code ?? 'UNACKNOWLEDGED_EVENTS');
    } else if (error?.code === 'EPIPE') {
      if (peerDisconnects.length < 5) peerDisconnects.push({code: error.code, durable: peer.durable});
    } else if (error && errors.length < 5) errors.push(error.code ?? 'SOCKET_ERROR');
    if (connection === peer) connection = undefined;
    peer.socket.destroy();
  };
  const status = peer => ({...checkpoint.data.status, delivery: {durable: peer.durable, ackedThroughEventSeq: acked.toString(), nextEventSeq: next.toString(), retainedEvents: 0, retainedBytes: 0, oldestRetainedMonotonicNs: {available: false, reason: 'not-observed'}}});
  const send = (peer, kind, data) => {
    if (!active(peer)) return;
    const message = {...welcome, kind, seq: (++peer.seq).toString(), capture: capture(), data};
    if (kind === 'checkpoint') data.boundarySeq = message.seq;
    const bytes = Buffer.from(JSON.stringify(message)), header = Buffer.alloc(4); header.writeUInt32LE(bytes.length);
    peer.socket.write(Buffer.concat([header, bytes]), error => {if (error) retire(peer, error);});
    return message;
  };
  const snapshot = peer => {
    if (!active(peer)) return;
    state.captureUtcUnixMs = {available: true, value: String(Date.now())}; state.boundaryOrder = (++order).toString();
    send(peer, 'snapshot', {state, status: status(peer), continuity: {coalescedSnapshots: '0', offlineTransitions: '0'}});
  };
  const server = createServer(incoming => {
    if (stopped) {incoming.destroy(); return;}
    retire(connection);
    const peer = connection = {socket: incoming, seq: 0n, durable: false, closed: false, timer: undefined};
    incoming.on('error', error => retire(peer, error));
    let bytes = Buffer.alloc(0), greeted = false;
    incoming.on('data', chunk => {
      if (!active(peer)) return;
      bytes = Buffer.concat([bytes, chunk]); if (bytes.length > 8192) {incoming.destroy(); return;}
      while (bytes.length >= 4 && bytes.length >= 4 + bytes.readUInt32LE(0)) {
        const length = bytes.readUInt32LE(0); if (length > 4096) {incoming.destroy(); return;}
        const message = JSON.parse(bytes.subarray(4, 4 + length).toString('utf8')); bytes = bytes.subarray(4 + length);
        if (message.kind === 'hello' && !greeted) {
          greeted = true; peer.durable = message.data.durableEvents;
          send(peer, 'welcome', {...welcome.data, durableEvents: peer.durable});
          send(peer, 'checkpoint', {...checkpoint.data, state, status: status(peer), continuity: {coalescedSnapshots: '0', offlineTransitions: '0'}});
          if (active(peer)) peer.timer = setInterval(() => snapshot(peer), 100);
        } else if (message.kind === 'clock.probe') send(peer, 'clock.reply', {probeId: message.data.probeId, receivedMonotonicNs: (ns + 1n).toString(), sentMonotonicNs: (ns + 2n).toString()});
        else if (message.kind === 'ack') acked = BigInt(message.data.throughEventSeq);
      }
    });
    incoming.on('end', () => retire(peer));
    incoming.on('close', () => retire(peer));
  });
  await new Promise((resolve, reject) => {server.once('error', reject); server.listen(endpoint, resolve);});
  const event = record => {
    const peer = connection;
    assert.ok(active(peer) && peer.durable); state.boundaryOrder = (++order).toString();
    const data = {eventSeq: (next++).toString(), redelivered: false, occurred: {...configured.data.occurred, monotonicNs: {available: true, value: (ns + 100000000n).toString()},
      utcUnixMs: {available: true, value: String(Date.now())}, configurationRevision: revision.toString(), boundaryOrder: order.toString()}, record};
    const m = send(peer, 'event', data); events.push(m); snapshot(peer); return m.data.eventSeq;
  };
  return {endpoint, errors, peerDisconnects, connected: () => !!(active(connection) && connection.durable), acked: () => acked.toString(),
    settings: async kind => {if (kind === 'unknown') await rm(profileConfig, {force: true}); else await writeFile(profileConfig, kind === 'fail' ? CONFIG.replace('g_fatigue "1"', 'g_fatigue "0"') : CONFIG);},
    begin: label => {revision++; state.configuration.revision = revision.toString(); const job = {...configured.data.record, cargoId: {available: true, value: `synthetic_${label}`}, cargo: {available: true, value: `Synthetic ${label}`}}; const {type, ...value} = job; void type; state.configuration.job = {available: true, value}; return event(job);},
    deliver: () => event({...delivered.data.record, autoParkUsed: {available: true, value: true}}),
    stop: () => {
      if (!stopping) {stopped = true; retire(connection); stopping = new Promise(resolve => server.close(resolve));}
      return stopping;
    }
  };
}
const current = page => page.evaluate(() => globalThis.desktop.getHardModeStatus());
const trips = page => page.evaluate(async () => {const result = await globalThis.desktop.listJournalTrips(); return result.ok ? result.value.trips : [];});
// ET-070: every fixed Hard Mode indicator the overlay page shows, as main's projection reached it through the overlay
// preload: its state, accessible name, text and strike. The smoke's overlay keeps the default strip layout.
const overlayIndicators = page => page.evaluate(() => [...globalThis.document.querySelectorAll('[data-testid="overlay-hard-mode"]')].map(node => ({
  state: node.getAttribute('data-state'), name: node.getAttribute('aria-label'), text: node.textContent, struck: node.querySelector('.overlay-hm-struck') !== null})));
export async function runHardModeSmoke({application, dashboard, overlay, source, config, record}) {
  assert.ok(overlay, 'HARD_MODE_OVERLAY_PAGE');
  record.errors = source.errors; record.peerDisconnects = source.peerDisconnects;
  // ET-067: the rule and caveat hints below open on hover, which a desktop cursor move can cancel (isolateDashboardPointer).
  await isolateDashboardPointer(application, dashboard); record.osPointerIsolated = true;
  const healthy = () => assert.deepEqual(source.errors, [], 'HARD_MODE_SOURCE_ERROR');
  // Exactly one indicator with the expected state, name and strip text ("HM", struck through only on a loss).
  const overlayPhase = async (phase, state, name) => {
    const [indicator] = await until(() => overlayIndicators(overlay), list => list.length === 1 && list[0].state === state && list[0].name === name &&
      list[0].text === 'HM' && list[0].struck === (state === 'lost'), `HARD_MODE_OVERLAY_${phase.toUpperCase()}`, 5000);
    (record.overlay ??= {})[phase] = indicator;
  };
  const readStatus = () => {healthy(); return current(dashboard);};
  const readTrips = () => {healthy(); return trips(dashboard);};
  const proof = (message, accept, timeoutMs = 8000) => {
    const observation = {message}; (record.proofWaits ??= []).push(observation);
    return waitForHardModeProof({message, accept, timeoutMs, record: observation, read: () => readStatus(),
      refresh: () => dashboard.evaluate(() => globalThis.desktop.refreshHardMode())});
  };
  const tooltipPhase = (phase, criterion, language, action) => {
    const input = {phase, criterion, language, token: (record.tooltipPhases?.length ?? 0) + 1};
    return observeHardModeTooltip({record, phase, criterion, language, action,
      start: () => dashboard.evaluate(hardModeTooltipDiagnostics, {...input, action: 'start'}),
      stop: () => dashboard.evaluate(hardModeTooltipDiagnostics, {...input, action: 'stop'}),
      native: () => application.evaluate(({BrowserWindow}, url) => {
        const window = BrowserWindow.getAllWindows().find(window => !window.isDestroyed() && !window.webContents.isDestroyed() && window.webContents.getURL() === url);
        return window ? {visible: window.isVisible(), focused: window.isFocused(), minimized: window.isMinimized()} : null;
      }, dashboard.url())});
  };
  await chooseSource(dashboard, 'synthetic');
  await screen(dashboard, 'hardMode');
  await until(() => {healthy(); return source.connected();}, Boolean, 'HARD_MODE_DURABLE_SOURCE', 10000);
  await until(async () => (await readStatus()).assessment.state, value => value === 'unknown', 'HARD_MODE_UNKNOWN', 5000); record.unknown = true;
  await overlayPhase('unknown', 'inactive', 'Hard Mode not active'); await until(() => dashboard.locator('[data-testid^="hard-mode-rule-"][data-state="unknown"]').count(), count => count === 13, 'HARD_MODE_UNKNOWN_NAMES', 5000); await dashboard.getByTestId('hard-mode-card').screenshot({path: path.join(config.output, 'hard-mode-unknown.png')});
  await source.settings('fail');
  await until(async () => (await readStatus()).assessment.state, value => value === 'fail', 'HARD_MODE_FAIL', 8000); record.fail = true;
  // Twelve of the thirteen rules pass (fatigue is off); the strip shows no count (D2), only the name carries it.
  await overlayPhase('fail', 'inactive', 'Hard Mode not active, 12 of 13');
  // Accumulate real scheduled failures during the required bilingual hint journey, rather than after it.
  // The separate qualifying trip starts only after verified recovery; the product's 5 s cadence stays unchanged.
  await source.begin('ratio');
  const [ratioTrip] = await until(readTrips, rows => rows.length === 1 && rows[0].outcome === 'open', 'HARD_MODE_RATIO_OPEN', 5000);
  const hints = [
    ['fuel', 'On (1)', 'On (1)', 'Meets the required setting'], ['air', 'On (1)', 'On (1)', 'Meets the required setting'],
    ['police', 'On (1)', 'On (1)', 'Meets the required setting'], ['fatigue', 'Off (0)', 'On (1)', 'Does not meet the required setting'],
    ['limiter', 'On (1)', 'On (1)', 'Meets the required setting'], ['truck', '0% (0)', '0% (0)', 'Meets the required setting'],
    ['trailer', '0% (0)', '0% (0)', 'Meets the required setting'], ['parking', 'Simplified double-trailer parking: On (1) / Normal (2)', 'Normal (2)', 'Meets the required setting'],
    ['rain', '12% (0.12)', '≥ 12% (0.12)', 'Meets the required setting'], ['events', '30% (0.3)', '≥ 30% (0.3)', 'Meets the required setting'],
    ['braking', '75% (0.75)', '≤ 75% (0.75)', 'Meets the required setting'], ['traffic', '100% (1)', '≥ 100% (1)', 'Meets the required setting'],
    ['coupling', 'On (1)', 'On (1)', 'Meets the required setting']
  ];
  const language = async value => {
    await chooseLanguage(dashboard, value);
    await until(() => dashboard.evaluate(() => globalThis.desktop.getAppState()), state => state.settings?.language === value, 'HARD_MODE_LANGUAGE_SAVED', 5000);
  };
  const localizedHints = value => value === 'en' ? hints : hints.map(([id, detected, required, reason]) => [id,
    detected.replaceAll('On', 'Вкл.').replaceAll('Off', 'Выкл.').replaceAll('Normal', 'Нормальная').replaceAll('Simplified double-trailer parking', 'Упрощённая парковка двойных прицепов'),
    id === 'parking' ? 'Нормальная (2)' : required.replaceAll('On', 'Вкл.'),
    reason === 'Meets the required setting' ? 'Соответствует требуемой настройке' : 'Не соответствует требуемой настройке']);
  let englishFixture;
  for (const lang of ['en', 'ru']) {
    await language(lang);
    const names = lang === 'en' ? ['Realistic fuel consumption', 'Air brake simulation', 'Police and fines', 'Fatigue simulation', 'Speed limiter', 'Truck stability', 'Trailer stability', 'Configured Normal parking', 'Rain probability', 'Random road events', 'Braking intensity', 'Traffic density', 'Advanced trailer coupling'] : ['Реалистичный расход топлива', 'Пневмотормоза', 'Штрафы / полиция', 'Усталость', 'Ограничитель скорости', 'Стабилизация тягача', 'Стабилизация прицепа', 'Настроенная нормальная парковка', 'Вероятность дождя', 'Случайные события', 'Интенсивность торможения', 'Плотность трафика', 'Продвинутая симуляция сцепки прицепа'];
    const expected = localizedHints(lang), fail = lang === 'en' ? 'fail' : 'не выполнено', pass = lang === 'en' ? 'pass' : 'выполнено';
    const detectedLabel = lang === 'en' ? 'Detected' : 'Обнаружено', requiredLabel = lang === 'en' ? 'Required' : 'Требуется', reasonLabel = lang === 'en' ? 'Reason' : 'Причина';
    const values = [[1],[1],[1],[0],[1],[0],[0],[1,2],[0.12],[0.3],[0.75],[1],[1]], short = text => text.replace(/ \([^)]*\)/g, '');
    const fixtureRules = expected.map(([id, detected, required, reason], index) => {
      const label = `${names[index]}: ${id === 'fatigue' ? fail : pass}`;
      return {id, state: id === 'fatigue' ? 'fail' : 'pass', values: values[index], reason: id === 'fatigue' ? 'outside-limit' : 'compliant',
        label, name: names[index], tooltip: [label, `${detectedLabel}: ${detected}`, `${requiredLabel}: ${required}`, `${reasonLabel}: ${reason}`],
        // The grid line drops the config values in parentheses; it is read only for the failing rule.
        details: [lang === 'en' ? `Now ${short(detected)} · required ${short(required)}` : `Сейчас ${short(detected)} · нужно ${short(required)}`]};
    });
    const renderedFixture = (message, options = {}) => {
      const observation = {message}; (record.fixtureWaits ??= []).push(observation);
      return waitForHardModeFixture({refresh: () => dashboard.evaluate(() => globalThis.desktop.refreshHardMode()),
        observe: () => dashboard.evaluate(hardModeFixtureSnapshot, {hint: options.hint, details: options.details, tripBanners: Boolean(options.tripBanners)}),
        expected: {language: lang, rules: fixtureRules, ...options}, record: observation, message});
    };
    if (lang === 'en') englishFixture = renderedFixture;
    assert.equal(await dashboard.locator('[data-testid^="hard-mode-rule-"]').count(), 13);
    // Journal opening can precede the dashboard poll that inserts the banners above the rule triggers.
    const tripBanners = lang === 'en'
      ? {ratio: /Required: ≥95%/, diagnostic: /^Verified setting does not meet the rule · .* · Fatigue simulation: 0$/}
      : {ratio: /Порог: ≥95%/, diagnostic: /^Подтверждённая настройка не соответствует правилу · .* · Усталость: 0$/};
    await renderedFixture('HARD_MODE_RENDERED_FAIL_' + lang, {tripBanners});
    await dashboard.getByTestId('hard-mode-name-fuel').focus(); await dashboard.keyboard.press('Shift+Tab');
    for (const [id] of expected) {
      const trigger = dashboard.getByTestId(`hard-mode-name-${id}`), hint = dashboard.getByTestId(`hard-mode-hint-${id}`);
      await renderedFixture(`HARD_MODE_RULE_${lang}_${id}`);
      await tooltipPhase('hover', id, lang, async () => {
        await trigger.hover(); await hint.waitFor({state: 'visible'});
        await renderedFixture(`HARD_MODE_HOVER_${lang}_${id}`, {hint: id});
        await dashboard.keyboard.press('Escape'); await hint.waitFor({state: 'hidden'});
      });
      await dashboard.mouse.move(0, 0);
      await tooltipPhase('keyboard', id, lang, async () => {
        await dashboard.keyboard.press('Tab');
        assert.equal(await trigger.evaluate(element => element === globalThis.document.activeElement), true, `Tab did not focus ${lang}/${id}`);
        await hint.waitFor({state: 'visible'}); await renderedFixture(`HARD_MODE_KEYBOARD_${lang}_${id}`, {hint: id});
        if (id === 'fatigue') {
          await renderedFixture('HARD_MODE_HINT_CAPTURE_' + lang, {hint: id});
          await dashboard.screenshot({path: path.join(config.output, `hard-mode-parameter-hint-${lang}.png`)});
        }
        await dashboard.keyboard.press('Escape'); await hint.waitFor({state: 'hidden'});
        assert.equal(await trigger.evaluate(element => element === globalThis.document.activeElement), true, `Escape moved focus from ${lang}/${id}`);
      });
    }
    const details = dashboard.getByTestId('hard-mode-details'); await details.waitFor({state: 'visible'});
    assert.equal(await details.locator('[data-testid^="hard-mode-detail-rule-"]').count(), 1);
    await renderedFixture('HARD_MODE_INLINE_' + lang, {details: true});
    // ET-057: the caveats are the headline's hint. Open it by hover and by keyboard and read the tooltip a driver sees.
    const caveatButton = dashboard.locator('[data-testid="hard-mode-card"] h2 .yu-info-hint'), caveatTip = dashboard.getByTestId('hard-mode-caveats-tooltip');
    assert.equal(await caveatButton.evaluate(node => {const b = node.getBoundingClientRect(); return Math.round(b.width) === 22 && Math.round(b.height) === 22;}), true, `Hard Mode caveat hint is not a 22x22 circle (${lang})`);
    const hoverText = await tooltipPhase('hover', 'caveats', lang, async () => {
      await caveatButton.hover(); await caveatTip.waitFor({state: 'visible'});
      const text = await caveatTip.innerText();
      await dashboard.keyboard.press('Escape'); await caveatTip.waitFor({state: 'hidden'}); return text;
    });
    await dashboard.mouse.move(0, 0);
    await tooltipPhase('keyboard', 'caveats', lang, async () => {
      await caveatButton.focus(); await caveatTip.waitFor({state: 'visible'});
      assert.equal(await caveatTip.innerText(), hoverText, `Hard Mode caveat tooltip differs between hover and focus (${lang})`);
      await dashboard.keyboard.press('Escape'); await caveatTip.waitFor({state: 'hidden'});
      assert.equal(await caveatButton.evaluate(element => element === globalThis.document.activeElement), true, `Escape moved focus from the ${lang} caveat hint`);
    });
    const pageText = await dashboard.getByTestId('hard-mode-card').innerText();
    for (const caveat of (lang === 'en' ? ['Read-only checks observe persisted settings.', 'Unpersisted menu or console changes and transient changes between checks are not verified.', 'Parking is checked only through its settings; actual parking at delivery is not checked.', 'Current settings and the trip check ratio are separate. Unknown checks are excluded from the ratio.'] : ['Проверка только читает сохранённые настройки.', 'Несохранённые изменения в меню или консоли и временные изменения между проверками не проверяются.', 'Парковка проверяется только по настройкам; фактическая парковка при доставке не проверяется.', 'Текущие настройки и доля успешных проверок рейса показаны отдельно. Неизвестные проверки не входят в расчёт.'])) assert.ok(hoverText.includes(caveat), `Missing ${lang} caveat in the tooltip: ${caveat}`);
    if (lang === 'ru') assert.doesNotMatch(pageText, /Detected:|Required:|Reason:|Check again|Current settings|Read-only/);
    await dashboard.getByTestId('shell.content').evaluate(node => {node.scrollTop = 0;});
    await dashboard.screenshot({path: path.join(config.output, `hard-mode-checklist-${lang}.png`)});
    await clickTestId(dashboard, 'hard-mode-refresh');
    assert.equal(await dashboard.getByRole('dialog').count(), 0);
  }
  await language('en');
  const sourceText = /Synthetic \/ replay settings.*s since observation/;
  // Language readiness does not reacquire retired proof. Accept backend, rules and source in the same bounded snapshot.
  const finalEnglish = await englishFixture('HARD_MODE_FINAL_ENGLISH_SOURCE', {sourceText});
  assert.match(finalEnglish.source.text, sourceText);
  await clickTestId(dashboard, 'hard-mode-refresh');
  record.hints = true; record.hover = true; record.inlineDetails = true; record.bilingual = true; record.keyboard = true; record.refresh = true;
  const beforeUnknown = await until(readStatus, value => value.trip?.version === 2 && value.trip.failingChecks > 0, 'HARD_MODE_SCHEDULED_FAILURE', 8000);
  assert.ok(beforeUnknown.trip.passingChecks * 100 < (beforeUnknown.trip.passingChecks + beforeUnknown.trip.failingChecks) * 95);
  assert.match(await dashboard.getByTestId('hard-mode-trip-ratio').innerText(), /Required: ≥95%/);
  await overlayPhase('belowThreshold', 'inactive', 'Hard Mode not active, 12 of 13');
  record.belowThreshold = true;
  await dashboard.getByTestId('hard-mode-card').screenshot({path: path.join(config.output, 'hard-mode-below-threshold.png')});
  await source.settings('unknown');
  const pendingUnknown = await until(readStatus, value => value.assessment.state === 'unknown' && value.trip?.version === 2, 'HARD_MODE_UNKNOWN_TRANSITION', 8000);
  const unavailable = await until(readStatus, value => value.assessment.state === 'unknown' && value.trip?.version === 2 && value.trip.unknownChecks > pendingUnknown.trip.unknownChecks, 'HARD_MODE_UNKNOWN_EXCLUDED', 8000);
  assert.equal(unavailable.trip.failingChecks, pendingUnknown.trip.failingChecks);
  assert.equal(unavailable.trip.firstLoss, null);
  await until(() => dashboard.getByTestId('hard-mode-card').getAttribute('data-state'), state => state === 'unknown', 'HARD_MODE_RENDERED_UNKNOWN', 5000);
  // The dashboard polls separately from the backend read; observe its persisted counter on the next rendered poll.
  await until(() => dashboard.getByTestId('hard-mode-trip-ratio').innerText(), text => /Unknown: [1-9].*excluded/.test(text), 'HARD_MODE_RENDERED_UNKNOWN_COUNT', 5000);
  await overlayPhase('unavailable', 'inactive', 'Hard Mode not active');
  record.unknownExcluded = true;
  // The read that notices the rewrite reports it as changing; a later read confirms it. Scheduled reads are 5 s apart, so
  // drive the trusted refresh boundary instead of waiting for two ticks. Refreshes carry no sampling weight.
  await source.settings('pass'); await proof('HARD_MODE_RESTORED_SETTINGS', value => value.assessment.state === 'pass');
  await until(() => dashboard.locator('[data-testid="hard-mode-card"] .yu-hard-mode-progress [role="status"]').innerText(), text => text === '13 of 13', 'HARD_MODE_RENDERED_RESTORATION', 5000);
  assert.equal(await dashboard.getByTestId('hard-mode-card').getAttribute('data-state'), 'pass');
  assert.doesNotMatch(await dashboard.getByTestId('hard-mode-card').innerText(), /lost for this trip|cannot be restored/);
  await overlayPhase('restored', 'active', 'Hard Mode active, 13 of 13');
  const recovered = await readStatus();
  assert.ok(recovered.trip.passingChecks * 100 < (recovered.trip.passingChecks + recovered.trip.failingChecks) * 95);
  await overlayPhase('belowThresholdRecovered', 'active', 'Hard Mode active, 13 of 13');
  record.pass = true; await overlayPhase('pass', 'active', 'Hard Mode active, 13 of 13');
  await dashboard.getByTestId('hard-mode-card').screenshot({path: path.join(config.output, 'hard-mode-pass.png')});
  await dashboard.evaluate(() => globalThis.desktop.setLanguage('ru'));
  await until(() => dashboard.getByTestId('hard-mode-trip-ratio').innerText(), text => text.includes('Неизвестно:') && text.includes('Порог: ≥95%'), 'HARD_MODE_PAGE_HOT_LANGUAGE', 5000);
  assert.equal(await dashboard.locator('[data-testid="hard-mode-card"] .yu-hard-mode-progress [role="status"]').innerText(), '13 из 13');
  await overlayPhase('restoredRu', 'active', 'Hard Mode активен, 13 из 13');
  assert.doesNotMatch(await dashboard.getByTestId('hard-mode-card').innerText(), /Detected:|Required:|Current settings|Qualification cannot/);
  await dashboard.screenshot({path: path.join(config.output, 'hard-mode-recovered-ru.png')});
  await screen(dashboard, 'live'); await screen(dashboard, 'hardMode');
  assert.match(await dashboard.getByTestId('hard-mode-trip-ratio').innerText(), /Порог: ≥95%/);
  record.languageHotChange = true; await language('en');
  await source.deliver();
  await until(readTrips, rows => rows.length === 1 && rows[0].outcome === 'delivered' && !rows[0].isHardMode, 'HARD_MODE_RATIO_DELIVERED', 5000);
  // Reacquire current positive proof after screenshots/navigation. Refreshes have no sampling weight.
  const beforeOpening = (await readStatus()).assessment.observedUtcMs;
  await proof('HARD_MODE_ARMED_PASS', value => value.assessment.state === 'pass' && value.assessment.observedUtcMs !== beforeOpening);
  await source.begin('qualifying');
  await proof('HARD_MODE_OPEN', async () => {const rows = await readTrips(); return rows.length === 2 && rows[0].outcome === 'open';}, 5000);
  let observed = (await proof('HARD_MODE_OPEN_AUDIT', value => value.trip?.latest.state === 'pass' && value.trip.firstLoss === null, 5000)).trip.latest.observedUtcMs;
  for (let refresh = 0; refresh < 2; refresh++) {
    const next = await proof('HARD_MODE_OPEN_PASSING_REFRESH', async value => {
      if (value.trip?.latest.state !== 'pass' || value.trip.firstLoss !== null || value.trip.latest.observedUtcMs === observed) return false;
      assert.equal((await readTrips())[0].outcome, 'open'); return true;
    });
    observed = next.trip.latest.observedUtcMs;
  }
  // Read the current member's persisted audit, so the earlier trip's positive count cannot satisfy this wait.
  await until(readTrips, rows => rows[0].outcome === 'open' && rows[0].hardModeDetails?.version === 2 && rows[0].hardModeDetails.passingChecks > 0, 'HARD_MODE_SCHEDULED_PASS', 8000);
  await source.deliver();
  let rows;
  await proof('HARD_MODE_QUALIFIED', async () => {
    rows = await readTrips(); return rows.length === 2 && rows.every(row => row.outcome === 'delivered') && rows[0].isHardMode === true;
  }, 5000);
  record.qualified = rows[0].tripUuid;
  assert.deepEqual(rows.map(row => [row.tripUuid, row.isHardMode]), [[record.qualified, true], [ratioTrip.tripUuid, false]]); record.knownRatio = true;
  await clickTestId(dashboard, 'tab-journal');
  await dashboard.getByTestId('journal-row').first().waitFor({state: 'visible'});
  assert.equal(await dashboard.getByTestId('hard-mode-badge').count(), 1); record.badge = true;
  await openDetail(dashboard, record.qualified);
  // The check names the result for assistive technology; the audit stays under Technical details.
  await dashboard.getByTestId('trip.conditions.hardMode').getByRole('img', {name: 'Qualifies', exact: true}).waitFor();
  assert.equal(await dashboard.getByTestId('trip.conditions.qualification').count(), 0);
  await dashboard.getByTestId('trip.technical.toggle').click({timeout: 5000});
  assert.match(await dashboard.getByTestId('trip-hard-mode').innerText(), /This trip qualifies/);
  await dashboard.evaluate(() => globalThis.desktop.setLanguage('ru'));
  await until(() => dashboard.getByTestId('trip-hard-mode').innerText(), text => text.includes('Рейс засчитывается как Hard Mode'), 'HARD_MODE_RUSSIAN_TRIP_AUDIT', 5000);
  assert.doesNotMatch(await dashboard.getByTestId('trip-hard-mode').innerText(), /At opening:|Latest observation:|Manual delivery:|Settings snapshots|Read-only/);
  assert.match(await dashboard.getByTestId('journal-detail').innerText(), /Synthetic qualifying/); // SDK cargo text is never translated.
  await dashboard.screenshot({path: path.join(config.output, 'hard-mode-trip-ru.png')});
  await dashboard.evaluate(() => globalThis.desktop.setLanguage('en'));
  await until(() => dashboard.getByTestId('trip-hard-mode').innerText(), text => text.includes('This trip qualifies'), 'HARD_MODE_ENGLISH_TRIP_AUDIT', 5000);
  const file = path.join(config.output, 'hard-mode-export.json'); await stubSaveDialog(application, {canceled: false, filePath: file});
  await clickTestId(dashboard, 'journal-export-button');
  await dashboard.getByTestId('journal-export-result').filter({hasText: 'Saved the trip as JSON'}).waitFor({state: 'visible', timeout: 10000});
  const exported = JSON.parse(await readFile(file, 'utf8'));
  const validate = await exportValidator(config); assert.deepEqual(validate(exported), []);
  assert.equal(exported.formatVersion, 7); assert.equal(exported.trip.is_hard_mode, true); assert.equal(exported.trip.hard_mode_details.manualDelivery, null);
  assert.deepEqual(exported.outcomeDetails.record.autoParkUsed, {available: true, value: true});
  // Receipt flags retain their semantic order [ratio, qualifying], independently of newest-first Journal rows.
  record.export = true; record.flags = [rows[1].isHardMode, rows[0].isHardMode]; healthy();
  assert.equal(await overlay.evaluate(() => typeof globalThis.overlay.getHardModeStatus), 'undefined'); record.overlayExcluded = true;
}
export async function verifyHardModeRun({config, record}) {
  const filename = path.join(smokeDataRoot(config), 'synthetic', 'hard-mode.sqlite');
  const file = await open(filename, 'r'), bytes = Buffer.alloc(100);
  try {await file.read(bytes, 0, 100, 0);} finally {await file.close();}
  assert.equal(bytes.readUInt32BE(60), 13); record.schemaVersion = 13;
  // Running-app journal and export are read through the real worker; independent SQL reconciliation is in storage tests.
  assert.deepEqual(record.flags, [false, true]); record.persisted = true;
}
