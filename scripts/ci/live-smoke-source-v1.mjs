import assert from 'node:assert/strict';
import net from 'node:net';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';

// Isolated synthetic protocol v1 test endpoint for the telemetry smoke (ET-010c decision F8), never a production
// peer-identity claim. It serves the shared live fixtures: welcome-live, checkpoint-live, then snapshot-live every 50 ms
// with a new seq and SDK boundary on a monotonic capture clock. The job's cargo and destination city ids are set to the
// v0 smoke checkpoint's in memory (fixture files are untouched), so the dashboard shows both sources for the same job.
// The fixtures' game window is kept, so the service's projection must strip it. Clock probes are read and ignored.
// ET-050b: every state carries the gearbox of the minor-1 fixture checkpoint-ats-mack (the CAP-01 ATS Mack 18F/4R layout).
// ET-052: it answers the service's minor-2 offer with minor 2, as a current plugin does, and every state carries the next
// mandatory break, 95 minutes ("1 h 35 min", soon) until `setBreak` names another reading. ET-071: it answers the minor-3
// offer with minor 3, and every state carries a cruise control set speed of 25 m/s ("90 km/h" metric) until
// `setCruiseControl` names another reading. ET-084: it answers the minor-4 offer with minor 4, and every state carries a
// speed limit of 22.5 m/s ("81 km/h" metric, deliberately not the 90 km/h of speed and cruise control) until `setSpeedLimit`
// names another reading. The v1 truck's model id differs
// from the v0 smoke checkpoint's (truck.volvo), so the dashboard keeps the GD2 formula until `setTruckId('truck.volvo')`
// makes both sources describe the same truck (ET-050b B6).
const CLIENT_FRAME_BYTES = 4096;
/** Every capture is at least snapshot-live's own capture, so its oldest retained event never lies in the future. */
const CAPTURE_BASE_NS = 1_000_250_000_000n;
/** The protocol v1 minor this source selects (ET-050b minor 1, ET-052 minor 2, ET-071 minor 3, ET-084 minor 4). */
const MINOR = 8;
/** The next mandatory break every state carries until `setBreak` changes it: 1 h 35 min, which is soon (ET-052 D3). */
const DEFAULT_BREAK = Object.freeze({available: true, value: 95, unit: 'min'});
/** The cruise control set speed every state carries until `setCruiseControl` changes it: 25 m/s, 90 km/h (ET-071). */
const DEFAULT_CRUISE = Object.freeze({available: true, value: 25, unit: 'm/s'});
/** The speed limit every state carries until `setSpeedLimit` changes it: 22.5 m/s, 81 km/h (ET-084). */
const DEFAULT_LIMIT = Object.freeze({available: true, value: 22.5, unit: 'm/s'});
const DEFAULT_REST_STATE = Object.freeze({available: true, value: 500, unit: 'min'});

export async function startLiveSmokeSourceV1(checkout) {
  const endpoint = `\\\\.\\pipe\\ETS2Telemetry-SYNTHETIC-TEST-v1-${process.pid}-${randomUUID()}`;
  const fixture = async name => JSON.parse(await readFile(`${checkout}/tests/fixtures/protocol-v1/${name}.json`, 'utf8'));
  const [welcome, checkpoint, snapshot, mack] = await Promise.all([fixture('welcome-live'), fixture('checkpoint-live'), fixture('snapshot-live'),
    fixture('minor1/checkpoint-ats-mack')]);
  const {data: {state: {configuration: {revision: v0ConfigurationRevision}}}} = JSON.parse(await readFile(`${checkout}/tests/fixtures/protocol-v0/checkpoint.json`, 'utf8'));
  welcome.data.minor = MINOR;
  welcome.data.limits.offlineRetentionMs = 300_000;
  const fixtureTruckId = checkpoint.data.state.configuration.truck.value.id.value;
  const source = {...welcome.source, pluginSessionId: randomUUID(), processInstanceId: randomUUID(), processId: process.pid};
  const clockId = randomUUID();
  for (const message of [checkpoint, snapshot]) {
    const job = message.data.state.configuration.job.value;
    job.cargoId = {available: true, value: 'cargo.logs'};
    job.destinationCityId = {available: true, value: 'city.warszawa'};
    message.data.state.gearbox = structuredClone(mack.data.state.gearbox);
    message.data.state.nextMandatoryBreak = structuredClone(DEFAULT_BREAK);
    message.data.state.cruiseControl = structuredClone(DEFAULT_CRUISE);
    message.data.state.speedLimit = structuredClone(DEFAULT_LIMIT);
    message.data.state.restState = structuredClone(DEFAULT_REST_STATE);
    message.data.state.multiplayerTimeOffset = {available: true, value: -240, unit: 'min'};
    message.data.state.cargoDamage = {available: true, value: 0.125, unit: 'fraction', v0ConfigurationRevision};
  }
  let seq = 0n, boundary = BigInt(checkpoint.data.state.boundaryOrder), connections = 0, frames = 0, probes = 0, stopped = false, held = false;
  const origin = performance.now(), clients = new Set();
  const frame = value => {
    const payload = Buffer.from(JSON.stringify(value)); assert.ok(payload.length <= 65536);
    const header = Buffer.alloc(4); header.writeUInt32LE(payload.length); return Buffer.concat([header, payload]);
  };
  const message = template => {
    const value = structuredClone(template);
    value.version = {major: 1, minor: MINOR}; value.source = source; value.seq = (++seq).toString();
    value.capture = {clockId, monotonicNs: (CAPTURE_BASE_NS + BigInt(Math.floor((performance.now() - origin) * 1e6))).toString()};
    if (value.kind === 'checkpoint') value.data.boundarySeq = value.seq;
    // Each state message is a new SDK boundary, which is what renews the service's v1 freshness.
    if (value.kind !== 'welcome') value.data.state.boundaryOrder = (++boundary).toString();
    return value;
  };
  const server = net.createServer(socket => {
    if (stopped || clients.size) {socket.destroy(); return;}
    clients.add(socket); connections++;
    let input = Buffer.alloc(0), started = false, timer;
    const deadline = setTimeout(() => socket.destroy(), 5000);
    const send = (template, then) => {
      if (stopped || socket.destroyed) return;
      socket.write(frame(message(template)), error => {if (error) socket.destroy(); else {frames++; then();}});
    };
    const loop = () => {timer = setTimeout(() => {if (held) loop(); else send(snapshot, loop);}, 50);};
    const accept = value => {
      if (!started) {
        assert.equal(value.kind, 'hello'); assert.deepEqual(value.version, {major: 1, minor: 0});
        // The service offers the current minor in a {1,0} hello, and the source selects it.
        assert.deepEqual({minMinor: value.data.minMinor, maxMinor: value.data.maxMinor, durableEvents: value.data.durableEvents}, {minMinor: 0, maxMinor: 8, durableEvents: false});
        started = true; clearTimeout(deadline);
        send(welcome, () => send(checkpoint, loop));
      } else {
        // The live-only client measures the source clock; no reply is required, so a probe stays outstanding.
        // Its probes carry the minor selected by the welcome.
        assert.equal(value.kind, 'clock.probe'); assert.deepEqual(value.version, {major: 1, minor: MINOR}); probes++;
      }
    };
    socket.on('data', bytes => {
      input = Buffer.concat([input, bytes]);
      try {
        while (input.length >= 4) {
          const length = input.readUInt32LE(0);
          assert.ok(length > 0 && length <= CLIENT_FRAME_BYTES);
          if (input.length < 4 + length) return;
          accept(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(input.subarray(4, 4 + length))));
          input = input.subarray(4 + length);
        }
      } catch {socket.destroy();}
    });
    socket.on('error', () => {});
    socket.on('close', () => {clearTimeout(deadline); clearTimeout(timer); clients.delete(socket);});
  });
  await new Promise((resolve, reject) => {server.once('error', reject); server.listen(endpoint, resolve);});
  const stop = async () => {
    if (stopped) return; stopped = true;
    const closed = [...clients].map(socket => new Promise(resolve => {socket.once('close', resolve); socket.destroy();}));
    await Promise.all([new Promise(resolve => server.close(resolve)), ...closed]);
  };
  return {endpoint, stop,
    hold: () => {held = true;}, resume: () => {held = false;},
    setCargoName: name => {
      assert.ok(name === undefined || (typeof name === 'string' && Buffer.byteLength(name, 'utf8') <= 256));
      for (const message of [checkpoint, snapshot]) message.data.state.configuration.job.value.cargo = {available: true, value: name ?? 'Synthetic Cargo'};
    },
    // ET-050b: the v1 truck's model id for the following state messages; undefined restores the fixture's own id.
    setTruckId: id => {
      assert.ok(id === undefined || (typeof id === 'string' && id.length > 0));
      for (const message of [checkpoint, snapshot]) message.data.state.configuration.truck.value.id = {available: true, value: id ?? fixtureTruckId};
    },
    // ET-052: the next mandatory break reading of the following state messages, a wire Measure of unit min; undefined restores 95.
    setBreak: measure => {
      assert.ok(measure === undefined || (typeof measure === 'object' && measure !== null && measure.unit === 'min'));
      for (const message of [checkpoint, snapshot]) message.data.state.nextMandatoryBreak = structuredClone(measure ?? DEFAULT_BREAK);
    },
    // ET-071: the cruise control reading of the following state messages, a wire Measure of unit m/s; undefined restores 25.
    setCruiseControl: measure => {
      assert.ok(measure === undefined || (typeof measure === 'object' && measure !== null && measure.unit === 'm/s'));
      for (const message of [checkpoint, snapshot]) message.data.state.cruiseControl = structuredClone(measure ?? DEFAULT_CRUISE);
    },
    // ET-084: the speed limit reading of the following state messages, a wire Measure of unit m/s; undefined restores 22.5.
    setSpeedLimit: measure => {
      assert.ok(measure === undefined || (typeof measure === 'object' && measure !== null && measure.unit === 'm/s'));
      for (const message of [checkpoint, snapshot]) message.data.state.speedLimit = structuredClone(measure ?? DEFAULT_LIMIT);
    },
    setRestState: measure => {
      assert.ok(measure === undefined || (typeof measure === 'object' && measure !== null && measure.unit === 'min'));
      for (const message of [checkpoint, snapshot]) message.data.state.restState = structuredClone(measure ?? DEFAULT_REST_STATE);
    },
    statistics: () => ({connections, frames, probes, activeClients: clients.size, held, stopped, origin: 'synthetic', history: false,
      identity: {...source, clockId}})};
}
