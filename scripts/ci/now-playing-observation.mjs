import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {observeExit} from './exit-observation.mjs';
import {settingsPanel} from './ui-navigation.mjs';
import {until} from './lifecycle-observation.mjs';

const marker = 'ets2telemetry.now-playing.synthetic-smoke.v1\n';
/** A small independent journal survives a later stalled operation or Job termination; it is never a pass receipt. */
export function nowPlayingCheckpoints(filename, {write = writeFileSync, now = Date.now} = {}) {
  const rows = [], started = now(); let truncated = false;
  return (phase, observation) => {
    assert.match(phase, /^[a-z0-9-]{1,80}$/);
    if (rows.length >= 64) {truncated = true; rows.pop();}
    const row = {phase, milliseconds: now() - started};
    if (observation) row.exit = {mainPid: Number.isSafeInteger(observation.main?.pid) ? observation.main.pid : null,
      launcherPid: Number.isSafeInteger(observation.launcherPid) ? observation.launcherPid : null,
      mainIdentity: ['verified', 'captured'].includes(observation.main?.identity) ? observation.main.identity : 'unknown',
      mainTermination: ['exited', 'observing'].includes(observation.main?.termination) ? observation.main.termination : 'unknown',
      launcherExit: Number.isInteger(observation.launcherExit) ? observation.launcherExit : null,
      request: ['pending', 'fulfilled', 'rejected'].includes(observation.request) ? observation.request : 'unknown'};
    rows.push(row);
    try {write(filename, JSON.stringify({rows, truncated})); return true;} catch {return false;}
  };
}
export async function nowPlayingStage(phase, work, checkpoint, milliseconds) {
  checkpoint(`${phase}-started`); let timer;
  try {
    const value = await Promise.race([Promise.resolve().then(work), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`NOW_PLAYING_${phase.toUpperCase().replaceAll('-', '_')}_TIMEOUT`)), milliseconds);
    })]);
    checkpoint(`${phase}-fulfilled`); return value;
  } catch (error) {checkpoint(`${phase}-failed`); throw error;}
  finally {clearTimeout(timer);}
}
export async function finishNowPlayingFirstRun({application, launcher, record, checkpoint, observe = observeExit}) {
  const observation = record.firstExitObservation = {};
  checkpoint('first-exit-started');
  try {
    const exit = await observe({application, launcher, record: observation, requireRequest: true, message: 'NOW_PLAYING_FIRST_EXIT_TIMEOUT_8_SECONDS', request: async () => {
      const errors = [];
      checkpoint('tray-exit-request-started', observation);
      try {
        assert.equal(await application.evaluate(({app}) => app.emit('ets2telemetry:diagnostic-tray-action', 'exit')), true, 'NOW_PLAYING_TRAY_EXIT_NOT_DELIVERED');
        record.trayExitDelivered = true; checkpoint('tray-exit-request-fulfilled');
      } catch (error) {errors.push(error); checkpoint('tray-exit-request-failed');}
      checkpoint('first-transport-disposal-started', observation);
      try {await application.close(); checkpoint('first-transport-disposal-fulfilled');}
      catch (error) {errors.push(error); checkpoint('first-transport-disposal-failed');}
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'NOW_PLAYING_TRAY_AND_CLOSE_FAILED');
    }});
    record.firstExit = exit.code;
  } finally {checkpoint('first-exit-settled', observation);}
}
export async function restartNowPlayingAfterExit({exit, launch, checkpoint}) {
  await exit();
  // Playwright must dispose its first transport before another launch; the existing launch allowance remains 20 s.
  return nowPlayingStage('second-launch', launch, checkpoint, 20000);
}
export async function prepareNowPlayingSmoke(config) {await writeFile(path.join(config.profile, '.ets2telemetry-now-playing-smoke'), marker, {flag: 'wx'});}
const source = {id: 's1', sourceAppId: 'Synthetic Chrome', playback: 'playing', current: true};
const track = {id: 's1', revision: 1, title: 'Fictional northern road', artist: 'Synthetic artist', album: 'Fixture album', playback: 'playing', timeline: {start: 0, end: 240000, position: 60000, lastUpdatedUtc: 0, rate: null}, artwork: null};
const snapshot = (selected = track, sessions = [source]) => ({version: 1, type: 'snapshot', requestId: 1, sessions, selected, error: null});
const inject = async (application, value) => {assert.equal(await application.evaluate(({app}, value) => app.emit('ets2telemetry:diagnostic-now-playing', value), value), true, 'Isolated media fixture is not authorized');};
const widgetOf = application => until(() => Promise.resolve(application.windows().find(page => /now-playing\.html$/.test(page.url()))), Boolean, 'Current track renderer did not load');
const nativeWindow = application => application.evaluate(({BrowserWindow}) => {
  const widget = BrowserWindow.getAllWindows().find(window => /now-playing\.html$/.test(window.webContents.getURL()));
  if (!widget) return null;
  const prefs = widget.webContents.getLastWebPreferences();
  return {visible: widget.isVisible(), focusable: widget.isFocusable(), movable: widget.isMovable(), topmost: widget.isAlwaysOnTop(), bounds: widget.getBounds(), security: {sandbox: prefs.sandbox, isolation: prefs.contextIsolation, node: prefs.nodeIntegration}};
});
/** Diagnostic collection has its own short bound; it cannot replace a journey's original failure. */
export async function boundedNowPlayingEvidence(collect,budgetMs=250) {
  let timer;
  try {return await Promise.race([Promise.resolve().then(collect).then(value=>value===null||value===undefined?{available:false,reason:'unavailable'}:{available:true,value},()=>({available:false,reason:'collection-failed'})),
    new Promise(resolve=>{timer=setTimeout(()=>resolve({available:false,reason:'collection-deadline'}),budgetMs);})]);}
  finally {clearTimeout(timer);}
}
export async function observeNowPlayingEdit({record,phase,begin,wait,collect}) {
  const observation={phase};const observations=record.editObservations??=[];
  if(observations.length<4)observations.push(observation);
  observation.before=await boundedNowPlayingEvidence(collect);
  try {
    const beginResult=await begin();
    observation.begin=beginResult && typeof beginResult.active==='boolean' && ['visible','not-foreground','unavailable'].includes(beginResult.placement)
      ? {active:beginResult.active,placement:beginResult.placement}:{available:false};
    // Start the original wait immediately: collecting evidence must not grant the renderer an extra deadline.
    const waiting=Promise.resolve().then(wait).then(()=>({ok:true}),error=>({ok:false,error}));
    observation.afterBegin=await boundedNowPlayingEvidence(collect);
    const waited=await waiting;if(!waited.ok)throw waited.error;observation.waitCompleted=true;
  } catch(error) {observation.afterFailure=await boundedNowPlayingEvidence(collect);throw error;}
}
async function currentTrackFacts(application,dashboard,widget) {
  const evidence=collect=>boundedNowPlayingEvidence(collect,200);
  const [state,main,dom,native]=await Promise.all([
    evidence(()=>dashboard.evaluate(async()=>{const state=await globalThis.desktop.getAppState();return {state:state.nowPlaying.state,edit:state.nowPlaying.edit};})),
    evidence(()=>application.evaluate(({app})=>{let result=null;app.emit('ets2telemetry:diagnostic-lifecycle-state',state=>{result=state.nowPlayingDiagnostics??null;});return result;})),
    evidence(()=>widget.evaluate(()=>{const root=globalThis.document.getElementById('root'),editing=globalThis.document.querySelector('.np-editing');return {
      readyState:globalThis.document.readyState,rootPresent:!!root,rootChildren:Math.min(100,root?.childElementCount??0),panelPresent:!!globalThis.document.querySelector('.np-panel'),
      editingPresent:!!editing,editingVisible:!!editing && globalThis.getComputedStyle(editing).display!=='none' && globalThis.getComputedStyle(editing).visibility!=='hidden' && editing.getClientRects().length>0};})),
    evidence(()=>application.evaluate(({BrowserWindow})=>{const widget=BrowserWindow.getAllWindows().find(window=>!window.isDestroyed() && !window.webContents.isDestroyed() && /now-playing\.html$/.test(window.webContents.getURL()));
      return widget?{visible:widget.isVisible(),focused:widget.isFocused(),focusable:widget.isFocusable(),movable:widget.isMovable(),topmost:widget.isAlwaysOnTop()}:null;}))
  ]);
  return {state,main,dom,native};
}
export async function runNowPlayingSmoke({application, dashboard, config, checkpoint, record={origin:'synthetic',realMediaObserved:false}}) {
  const result = record;
  const edit=(phase,wait)=>observeNowPlayingEdit({record:result,phase,begin:()=>dashboard.evaluate(()=>globalThis.desktop.beginNowPlayingEdit()),wait,
    collect:()=>currentTrackFacts(application,dashboard,widget)});
  await settingsPanel(dashboard, 'general');
  assert.equal(await dashboard.locator('#now-playing-source').count(), 0);
  await dashboard.getByTestId('now-playing-enabled').click();
  await dashboard.locator('#now-playing-source').waitFor({state: 'visible'});
  result.enabled=true;
  const widget = await widgetOf(application);
  await widget.waitForFunction(() => typeof globalThis.nowPlaying === 'object');
  assert.deepEqual(await widget.evaluate(() => ({keys: Object.keys(globalThis.nowPlaying), frozen: Object.isFrozen(globalThis.nowPlaying), node: typeof globalThis.require, desktop: typeof globalThis.desktop})), {keys: ['subscribeNowPlaying'], frozen: true, node: 'undefined', desktop: 'undefined'});
  result.bridgeVerified=true;
  await inject(application, snapshot());
  await widget.getByTestId('now-playing-panel').waitFor({state: 'visible'});
  const native = await nativeWindow(application);
  assert.deepEqual(native.security, {sandbox: true, isolation: true, node: false}); assert.equal(native.focusable, false); assert.equal(native.movable, false);
  assert.equal(native.visible, false, 'Media without an active game must stay off the desktop'); result.desktopHidden = true;
  await dashboard.bringToFront();
  await edit('minimal-preview',()=>widget.locator('.np-editing').waitFor());
  assert.equal((await nativeWindow(application)).visible, true); result.editPreview = true;
  assert.equal(await widget.locator('.np-title').innerText(), track.title);
  assert.equal(await widget.locator('.np-panel').evaluate(element => element.classList.contains('np-minimal')), true);
  result.minimal = true; await widget.screenshot({path: path.join(config.output, 'now-playing-minimal.png'), omitBackground: true});
  assert.equal((await nativeWindow(application)).topmost, true);
  await dashboard.evaluate(() => globalThis.desktop.finishNowPlayingEdit('cancel'));
  await dashboard.evaluate(() => globalThis.desktop.setNowPlayingStyle('full'));
  await edit('full-preview',()=>widget.locator('.np-full').waitFor());
  assert.equal(await widget.locator('.np-album').innerText(), 'Fixture album');
  assert.equal(await widget.locator('.np-times').innerText(), '1:00\n4:00');
  result.full = true;
  // Real PNG bytes generated in the observer, then validated by the product's PNG boundary and CSP.
  for (const [width, height] of [[80, 80], [40, 80], [150, 83]]) {
    const png = await dashboard.evaluate(([width, height]) => {const canvas = globalThis.document.createElement('canvas'); canvas.width = width; canvas.height = height; const context = canvas.getContext('2d'); context.fillStyle = '#294761'; context.fillRect(0, 0, width, height); return canvas.toDataURL('image/png').split(',')[1];}, [width, height]);
    await inject(application, snapshot({...track, revision: width, artwork: {png, width, height}}));
    await widget.waitForFunction(([width, height]) => {const image = globalThis.document.querySelector('.np-artwork'); return image?.naturalWidth === width && image.naturalHeight === height && globalThis.getComputedStyle(image).objectFit === 'contain';}, [width, height]);
  }
  result.artworkShapes = ['square', 'portrait', 'wide']; await widget.screenshot({path: path.join(config.output, 'now-playing-full.png'), omitBackground: true});
  const spotify = {...source, sourceAppId: 'SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify'};
  await inject(application, snapshot(track, [spotify]));
  await dashboard.evaluate(() => globalThis.desktop.selectNowPlayingSource({kind: 'session', id: 's1'}));
  await inject(application, snapshot(track, [spotify]));
  await until(() => dashboard.locator('#now-playing-source').innerText(), text => text === 'Spotify', 'Source selector did not normalize Spotify');
  await widget.getByText('Spotify', {exact: true}).waitFor();
  assert.equal((await dashboard.evaluate(async () => (await globalThis.desktop.getAppState()).nowPlaying.sources[0])).sourceAppId, spotify.sourceAppId);
  result.sourceNormalized = true;
  await dashboard.evaluate(() => globalThis.desktop.selectNowPlayingSource({kind: 'automatic'}));
  await dashboard.evaluate(() => globalThis.desktop.setNowPlayingBackgroundOpacity(40));
  await widget.waitForFunction(() => globalThis.getComputedStyle(globalThis.document.querySelector('.np-panel')).backgroundColor.includes('0.4'));
  assert.equal(await widget.locator('.np-title').evaluate(element => globalThis.getComputedStyle(element).opacity), '1'); result.backgroundOnlyOpacity = true;
  await inject(application, snapshot({...track, revision: 200, playback: 'paused'}, [{...source, playback: 'paused'}]));
  await widget.getByText('Paused', {exact: true}).waitFor(); assert.equal(await widget.locator('.np-artwork').count(), 0); result.pauseClearsArtwork = true;
  await dashboard.evaluate(() => globalThis.desktop.setLanguage('ru'));
  await widget.getByText('Пауза', {exact: true}).waitFor(); result.languages = ['en', 'ru'];
  await runNativeSelectionJourney({application, dashboard, widget, config, checkpoint}); result.nativeSelectionRoundTrip = true; result.nativeTransitionRecovered = true;
  await dashboard.evaluate(() => globalThis.desktop.selectNowPlayingSource({kind: 'automatic'}));
  await inject(application, snapshot({...track, playback: 'paused'}, [{...source, playback: 'paused'}]));
  await dashboard.evaluate(() => globalThis.desktop.finishNowPlayingEdit('cancel'));
  await inject(application, snapshot({...track, title: null, playback: 'paused'}, [{...source, playback: 'paused'}]));
  for (const language of ['en', 'ru']) {
    await dashboard.evaluate(language => globalThis.desktop.setLanguage(language), language);
    await widget.waitForFunction(label => !globalThis.document.querySelector('.np-title') && globalThis.document.querySelector('.np-status')?.textContent.includes(label), language === 'en' ? 'Paused' : 'Пауза', {polling: 100});
    assert.equal(await widget.locator('.np-artist').innerText(), 'Synthetic artist');
    assert.ok((await widget.locator('.np-status').innerText()).includes('Synthetic Chrome'));
  }
  await dashboard.evaluate(() => globalThis.desktop.selectNowPlayingSource({kind: 'session', id: 's1'}));
  await inject(application, snapshot(null, [{id: 's2', sourceAppId: 'Synthetic other player', playback: 'playing', current: true}]));
  await dashboard.waitForFunction(async () => (await globalThis.desktop.getAppState()).nowPlaying.state === 'unavailable');
  await until(() => nativeWindow(application), value => value?.visible === false, 'Unavailable explicit source stayed visible'); result.explicitSourceLoss = true;
  await dashboard.evaluate(() => globalThis.desktop.selectNowPlayingSource({kind: 'automatic'}));
  await inject(application, snapshot(null, []));
  await dashboard.waitForFunction(async () => (await globalThis.desktop.getAppState()).nowPlaying.state === 'no-session'); result.noSessionClears = true;
  await dashboard.bringToFront();
  await edit('empty-preview',()=>widget.locator('.np-editing').waitFor());
  assert.equal(await widget.locator('.np-title').innerText(), 'Текущий трек');
  assert.equal(await dashboard.evaluate(() => globalThis.desktop.beginOverlayEdit().then(() => false, () => true)), true); result.editExclusion = true;
  await dashboard.evaluate(() => globalThis.desktop.resetNowPlayingEditPlacement());
  await dashboard.evaluate(() => globalThis.desktop.finishNowPlayingEdit('cancel')); result.cancel = true;
  await edit('reset-preview',async()=>undefined);
  await dashboard.evaluate(() => globalThis.desktop.resetNowPlayingEditPlacement());
  await dashboard.evaluate(() => globalThis.desktop.finishNowPlayingEdit('save')); result.resetSave = true;
  await inject(application, snapshot());
  await widget.getByTestId('now-playing-panel').waitFor({state: 'visible'});
  await dashboard.close();
  assert.equal((await nativeWindow(application)).visible, false); result.closeToTray = true;
  await application.evaluate(({app}) => app.emit('ets2telemetry:diagnostic-tray-action', 'open'));
  return result;
}
export async function verifyNowPlayingRestart({application, dashboard, record}) {
  const settings = await dashboard.evaluate(async () => (await globalThis.desktop.getAppState()).settings.nowPlaying);
  assert.deepEqual(settings, {enabled: true, style: 'full', backgroundOpacity: 40, position: {displayId: null, x: 1, y: 0.75}});
  const widget = await widgetOf(application); await inject(application, snapshot());
  await widget.getByTestId('now-playing-panel').waitFor({state: 'visible'}); record.restartPreserved = true;
  assert.equal((await nativeWindow(application)).visible, false, 'Restarted media without a game must stay hidden');
  await dashboard.evaluate(() => globalThis.desktop.setNowPlayingEnabled(false));
  await until(() => nativeWindow(application), value => value === null, 'Disable did not destroy current track window'); record.disableRetires = true;
}

export async function nowPlayingRendererPages(application) {
  return until(() => {
    const pages = application.windows();
    const dashboard = pages.filter(page => /renderer\/index\.html$/.test(page.url()));
    const overlay = pages.filter(page => /renderer\/index\.html\?view=overlay$/.test(page.url()));
    const widget = pages.filter(page => /renderer\/now-playing\.html$/.test(page.url()));
    return Promise.resolve(pages.length === 3 && dashboard.length === 1 && overlay.length === 1 && widget.length === 1 ? {dashboard: dashboard[0], overlay: overlay[0]} : null);
  }, Boolean, 'Expected exactly dashboard, overlay and current-track renderers');
}

// The nonshipping fixture signals readiness on stderr after apartment and reader initialization.
// Keep the response deadline independent of cold startup. Checkpoints contain only phases and request numbers.
export async function connectNativeProvider(child, checkpoint) {
  let pending, failure, buffer = Buffer.alloc(0), serial = 0;
  const fail = error => {
    failure ??= error;
    pending?.reject(failure);
    pending = undefined;
  };
  for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on('error', fail);
  child.on('exit', () => fail(new Error('Native provider exited early')));
  child.stderr.once('data', chunk => {
    if (pending?.id !== 0 || !chunk.equals(Buffer.from('R'))) return fail(new Error('Invalid native provider readiness'));
    pending.resolve();
    pending = undefined;
  });
  child.stdout.on('data', chunk => {
    try {
      buffer = Buffer.concat([buffer, chunk]);
      if (!pending?.id || buffer.length > 1048580) throw new Error('Invalid native provider frame');
      if (buffer.length < 4) return;
      const length = buffer.readUInt32LE(); if (length < 2 || length > 1048576) throw new Error('Invalid native provider length');
      if (buffer.length < length + 4) return;
      assert.equal(buffer.length, length + 4); const value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(buffer.subarray(4)));
      assert.equal(value.requestId, pending.id); assert.equal(value.version, 1); assert.equal(value.type, 'snapshot');
      const completed = pending; pending = undefined; buffer = Buffer.alloc(0); completed.resolve(value);
    } catch (error) {fail(error);}
  });
  const exchange = (id, frame) => nowPlayingStage(id ? `provider-request-${id}` : 'provider-ready', () => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    pending = {id, resolve, reject};
    if (frame) child.stdin.write(frame);
  }), checkpoint, id ? 5000 : 10000);
  await exchange(0);
  return selectedId => {
    const id = ++serial, bytes = Buffer.from(JSON.stringify({version: 1, type: 'snapshot', requestId: id, selectedId}));
    const header = Buffer.alloc(4); header.writeUInt32LE(bytes.length);
    return exchange(id, Buffer.concat([header, bytes]));
  };
}

async function runNativeSelectionJourney({application, dashboard, widget, config, checkpoint}) {
  const child = spawn(path.join(config.checkout, 'native/media-session-reader/build/Release/media-session-reader-provider-fixture.exe'), ['--parent', String(process.pid)], {shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
  const deliver = value => inject(application, {...value, requestId: 1});
  try {
    const request = await connectNativeProvider(child, checkpoint);
    const initial = await request(null); const [a, b] = initial.sessions;
    assert.equal(initial.selected.id, a.id); assert.equal(a.current, true); await deliver(initial);
    await dashboard.evaluate(id => globalThis.desktop.selectNowPlayingSource({kind: 'session', id}), b.id);
    const explicit = await request(b.id); assert.equal(explicit.selected.id, b.id); await deliver(explicit);
    await dashboard.evaluate(() => globalThis.desktop.selectNowPlayingSource({kind: 'automatic'}));
    const automatic = await request(null); assert.equal(automatic.selected.id, b.id); assert.equal(automatic.sessions[0].current, true); await deliver(automatic);
    await dashboard.waitForFunction(async () => {const state = (await globalThis.desktop.getAppState()).nowPlaying; return state.state === 'playing' && state.error === null && state.sources.length === 2;});
    await widget.waitForFunction(() => globalThis.document.querySelector('.np-title')?.textContent === 'Provider track B');
    await dashboard.evaluate(id => globalThis.desktop.selectNowPlayingSource({kind: 'session', id}), b.id);
    const changing = await request(b.id); assert.equal(changing.selected, null); assert.equal(changing.error, null); await deliver(changing);
    const paused = await request(b.id); assert.equal(paused.selected.id, b.id); assert.equal(paused.selected.playback, 'paused'); await deliver(paused);
    await dashboard.waitForFunction(async () => {const state = (await globalThis.desktop.getAppState()).nowPlaying; return state.state === 'paused' && state.error === null && state.sources.length === 2;});
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {const closed = once(child, 'close'); child.stdin.end(); const kill = setTimeout(() => child.kill(), 500); await closed; clearTimeout(kill);}
  }
}
