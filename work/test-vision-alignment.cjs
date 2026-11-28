'use strict';
// Exercise production controller/runner/transport with synthetic regions and fake workers only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const root = path.resolve(__dirname, '..');
const macro = require('../src/macro-runner');
const source = fs.readFileSync(path.join(root, 'src/vision-controller.js'), 'utf8');
const serviceSource = fs.readFileSync(path.join(root, 'src/vision-service.js'), 'utf8');
const baseRegion = { x: 100, y: 200, width: 600, height: 400, handle: '123', parentHandle: '456' };
const movedRegion = { ...baseRegion, x: 140, y: 220, width: 680, height: 450 };
const match = x => ({ x, y: 30, width: 50, height: 30, scale: 1 });
const hit = (x = 20) => ({ matched: true, score: .99, match: match(x) });
const movement = (code = 'WINDOW_MOVED', dispatched = false) => Object.assign(new Error('位置已变化'), { code, dispatched });
const step = overrides => ({ id: 'vision-a', type: 'vision', template: { path: 'data/vision-assets/a.png' }, targetImage: { path: 'data/vision-assets/b.png' }, target: { x: .5, y: .5 }, targetMode: 'image', matchMode: 'image', threshold: .85, maxAttempts: 2, confirmations: 1, intervalMs: 100, delayMs: 0, onFound: { action: 'left' }, onNotFound: { action: 'skip' }, ...overrides });
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

function fixture(options = {}) {
  const handlers = new Map(), calls = [], alignments = [], cancelled = [];
  let currentRegion = { ...baseRegion }, regionCount = 0;
  const counts = {};
  class FakeService {
    async request(command, payload) {
      counts[command] = (counts[command] || 0) + 1;
      calls.push({ command, payload: structuredClone(payload), number: counts[command] });
      if (options.request) return options.request(command, payload, counts[command]);
      return command === 'act' ? { dispatched: true } : hit();
    }
    cancel(reason) { cancelled.push(reason); }
  }
  const fakeImage = { isEmpty: () => false, getSize: () => ({ width: 600, height: 400 }), toDataURL: () => 'data:image/png;base64,fake' };
  const sandbox = {
    module: { exports: {} }, structuredClone,
    setTimeout(fn, ms) {
      if (ms === 120 && options.pause) return options.pause(fn);
      return setTimeout(fn, 0);
    },
    require(name) {
      if (name === './vision-service') return { VisionService: FakeService };
      if (name === './macro-runner') return { ...macro, recognizeConfirmed: (s, o) => macro.recognizeConfirmed(s, { ...o, delay: async () => {} }) };
      if (name === 'node:fs/promises') return { access: async () => {}, mkdir: async () => {} };
      return require(name);
    }
  };
  vm.runInNewContext(source, sandbox, { filename: 'vision-controller.js' });
  const controller = sandbox.module.exports.createVisionController({
    root, ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    nativeImage: { createFromPath: () => fakeImage }, dialog: {},
    getWindow: () => ({ isMinimized: () => false, focus() {} }),
    getRegion: async () => { regionCount++; return options.region ? options.region(regionCount, currentRegion) : { ...currentRegion }; },
    setModal: async () => {}, isBusy: () => false, onAlignment: value => alignments.push(value)
  });
  return { controller, calls, counts, alignments, cancelled,
    region: value => { currentRegion = { ...value }; },
    invoke: (name, arg) => handlers.get(name)(null, arg),
    run: (s, progress = []) => macro.runSequence([s], { recognize: controller.recognize, performAction: controller.performAction, delay: async () => {}, onProgress: p => progress.push(p) }) };
}

test('transient native region movement recovers without spending a recognition attempt', async () => {
  const f = fixture({ region: count => { if (count === 1) throw movement(); return { ...movedRegion }; } });
  const result = await macro.recognizeConfirmed(step({ maxAttempts: 1 }), { recognize: f.controller.recognize });
  assert.equal(result.matched, true); assert.equal(result.attempts, 1);
  assert.equal(f.counts.recognize, 1);
  assert.deepEqual(f.calls[0].payload.region, movedRegion);
  assert.deepEqual(f.alignments, [true, false]);
});

test('native foreground refresh waits without consuming recognition attempts',async()=>{
 const f=fixture({region:count=>{if(count<4)throw movement('FOREGROUND_PENDING');return {...baseRegion}}});
 const result=await macro.recognizeConfirmed(step({maxAttempts:1}),{recognize:f.controller.recognize});assert.equal(result.matched,true);assert.equal(result.attempts,1);assert.equal(f.counts.recognize,1);assert.deepEqual(f.alignments,[true,false]);
});
test('worker foreground loss before input rechecks condition and sends input once',async()=>{
 let dispatched=0;const f=fixture({request(command,payload,count){if(command==='act'){if(count===1)throw movement('FOREGROUND_PENDING');dispatched++;return {dispatched:true}}return hit()}});
 assert.equal((await f.run(step())).outcome,'complete');assert.equal(dispatched,1);assert.equal(f.counts.recognize,2);
});
test('foreground wait cancellation stops recognition without another request',async()=>{
 const entered=deferred(),release=deferred();const f=fixture({request:()=>{throw movement('FOREGROUND_PENDING')},pause(fn){entered.resolve();return release.promise.then(fn)}});const pending=f.controller.recognize(step()),rejected=assert.rejects(pending,/取消/);await entered.promise;f.controller.cancel();release.resolve();await rejected;assert.equal(f.calls.length,1);
});

test('worker recognition movement reloads region and does not exhaust maxAttempts', async () => {
  const f = fixture({ request(command, payload, count) { if (command === 'recognize' && count === 1) { f.region(movedRegion); throw movement(); } return hit(); } });
  const result = await macro.recognizeConfirmed(step({ maxAttempts: 1 }), { recognize: f.controller.recognize });
  assert.equal(result.matched, true); assert.equal(result.attempts, 1);
  assert.equal(f.counts.recognize, 2);
  assert.deepEqual(f.calls[1].payload.region, movedRegion);
});

test('capture retries with fresh region after screenshot geometry changes', async () => {
  const f = fixture({ request(command, payload, count) { assert.equal(command, 'capture'); if (count === 1) { f.region(movedRegion); throw movement(); } return {}; } });
  const asset = await f.invoke('vision:capture-image');
  assert.equal(f.counts.capture, 2);
  assert.deepEqual(f.calls[1].payload.region, movedRegion);
  assert.ok(asset.path.startsWith('data/vision-assets/'));
  assert.equal(f.controller.isEditing(), false);
});

test('cancel while waiting for alignment exits before another worker request', async () => {
  const entered = deferred(), release = deferred();
  const f = fixture({ request: () => { throw movement(); }, pause(fn) { entered.resolve(); return release.promise.then(fn); } });
  const pending = f.controller.recognize(step());
  const rejection = assert.rejects(pending, /取消/);
  await entered.promise; f.controller.cancel(); release.resolve(); await rejection;
  assert.equal(f.calls.length, 1); assert.equal(f.cancelled.length, 1);
  assert.deepEqual(f.alignments, [true, false]);
});

test('cancel during action alignment wait prevents condition retry and any input', async () => {
  const entered = deferred(), release = deferred();
  const f = fixture({ pause(fn) { entered.resolve(); return release.promise.then(fn); } });
  f.region(movedRegion);
  const pending = f.controller.performAction(step(), { ...hit(), _region: baseRegion }, { action: 'left' });
  const rejection = assert.rejects(pending, /取消/);
  await entered.promise; f.controller.cancel(); release.resolve(); await rejection;
  assert.equal(f.calls.length, 0);
});

test('moved and resized windows rerun IF and only act on the new geometry once', async () => {
  const f = fixture({ request(command, payload, count) {
    if (command === 'recognize') { if (count === 1) f.region(movedRegion); return hit(count * 10); }
    return command === 'act' ? { dispatched: true } : hit();
  } });
  const progress = [], result = await f.run(step(), progress);
  assert.equal(result.outcome, 'complete'); assert.equal(f.counts.recognize, 2); assert.equal(f.counts.act, 1);
  const action = f.calls.find(c => c.command === 'act');
  assert.deepEqual(action.payload.region, movedRegion); assert.equal(action.payload.match.x, 20);
  assert.equal(progress.filter(p => p.status === 'sequence-complete').length, 1);
});

test('pre-input target movement reruns IF and target checks, injecting input once', async () => {
  let dispatched = 0;
  const f = fixture({ request(command, payload, count) {
    if (command === 'act') { if (count === 1) throw movement('TARGET_MOVED'); dispatched++; return { dispatched: true }; }
    return hit(count * 10);
  } });
  assert.equal((await f.run(step())).outcome, 'complete');
  assert.equal(f.counts.recognize, 2); assert.equal(f.counts['locate-target'], 2); assert.equal(f.counts.act, 2);
  assert.equal(dispatched, 1); assert.equal(f.calls.filter(c => c.command === 'act')[1].payload.match.x, 20);
});

test('movement during consecutive target confirmation discards hits and repeats IF', async () => {
  const f = fixture({ request(command, payload, count) {
    if (command === 'locate-target' && count === 1) f.region(movedRegion);
    return command === 'act' ? { dispatched: true } : hit(count * 10);
  } });
  assert.equal((await f.run(step({ confirmations: 2, maxAttempts: 2 }))).outcome, 'complete');
  assert.equal(f.counts.recognize, 4, 'IF requires two fresh confirmations after alignment');
  assert.equal(f.counts['locate-target'], 3, 'partial target confirmation is discarded');
  assert.equal(f.counts.act, 1);
  assert.deepEqual(f.calls.at(-1).payload.region, movedRegion);
});

test('anchor mode uses newly recognized anchor after realignment', async () => {
  const f = fixture({ request(command, payload, count) {
    if (command === 'recognize') { if (count === 1) f.region(movedRegion); return hit(count === 1 ? 15 : 240); }
    return { dispatched: true };
  } });
  assert.equal((await f.run(step({ targetMode: 'anchor' }))).outcome, 'complete');
  assert.equal(f.counts['locate-target'], undefined); assert.equal(f.counts.act, 1);
  assert.equal(f.calls.at(-1).payload.match.x, 240);
});

test('changed IF condition after alignment chooses the new branch without stale click', async () => {
  const f = fixture({ request(command, payload, count) {
    if (command === 'recognize') { if (count === 1) { f.region(movedRegion); return hit(); } return { matched: false, reason: '条件已消失' }; }
    throw new Error('No target lookup or click should occur after skip branch');
  } });
  assert.equal((await f.run(step({ maxAttempts: 1, onNotFound: { action: 'skip' } }))).outcome, 'skip');
  assert.equal(f.counts.recognize, 2); assert.equal(f.counts.act, undefined);
});

test('confirmation resets count on geometry changes and still obtains requested consecutive hits', async () => {
  const responses = [{ ...hit(), _region: baseRegion }, { ...hit(), _region: movedRegion }, { ...hit(), _region: movedRegion }];
  let calls = 0;
  const result = await macro.recognizeConfirmed(step({ confirmations: 2, maxAttempts: 2 }), {
    recognize: async () => { calls++; return responses.shift(); }, delay: async () => {}
  });
  assert.equal(calls, 3); assert.equal(result.matched, true); assert.equal(result.hits, 2); assert.equal(result.attempts, 2);
});

test('worker internal alignment reset clears earlier confirmation hits even at same final bounds', async () => {
  const responses = [{ ...hit(), _region: baseRegion }, { ...hit(), _region: baseRegion, _alignmentReset: true }, { ...hit(), _region: baseRegion }];
  let calls = 0;
  const result = await macro.recognizeConfirmed(step({ confirmations: 2, maxAttempts: 2 }), {
    recognize: async () => { calls++; return responses.shift(); }, delay: async () => {}
  });
  assert.equal(calls, 3); assert.equal(result.hits, 2); assert.equal(result.attempts, 2);
});

test('terminal errors and uncertain dispatched input never trigger automatic retry', async () => {
  for (const error of [new Error('微信窗口已关闭'), movement('WINDOW_MOVED', true), Object.assign(new Error('输入状态不明'), { code: 'TARGET_MOVED' })]) {
    const f = fixture({ request() { throw error; } });
    await assert.rejects(f.controller.recognize(step()), e => e === error);
    assert.equal(f.calls.length, 1); assert.deepEqual(f.alignments, []);
    const actionFixture = fixture({ request() { throw error; } });
    await assert.rejects(actionFixture.controller.performAction(step({ targetMode: 'region' }), { ...hit(), _region: baseRegion }, { action: 'left' }), e => e === error);
    assert.equal(actionFixture.calls.length, 1); assert.deepEqual(actionFixture.alignments, []);
  }
});

test('action errors preserve dispatch state and mark uncertain input unsafe for outer retries', async () => {
  for (const dispatched of [true, undefined, false]) {
    const error = Object.assign(new Error('action failed'), { code: 'ACTION_FAILED', dispatched });
    const f = fixture({ request(command) { assert.equal(command, 'act'); throw error; } });
    await assert.rejects(f.controller.performAction(step({ targetMode: 'region' }), { ...hit(), _region: baseRegion }, { action: 'left' }), actual => actual === error);
    assert.equal(error.dispatched, dispatched);
    assert.equal(error.automaticRetryUnsafe, dispatched === false ? undefined : true);
    assert.equal(f.calls.length, 1);
  }
});

test('pre-action recognition and region failures do not acquire the unsafe input marker', async () => {
  const targetError = new Error('target unavailable');
  const target = fixture({ request(command) { assert.equal(command, 'locate-target'); throw targetError; } });
  await assert.rejects(target.controller.performAction(step(), { ...hit(), _region: baseRegion }, { action: 'left' }), actual => actual === targetError);
  assert.equal(targetError.automaticRetryUnsafe, undefined);
  assert.equal(target.counts.act, undefined);

  const regionError = new Error('region unavailable');
  const region = fixture({ region() { throw regionError; } });
  await assert.rejects(region.controller.performAction(step(), { ...hit(), _region: baseRegion }, { action: 'left' }), actual => actual === regionError);
  assert.equal(regionError.automaticRetryUnsafe, undefined);
  assert.equal(region.calls.length, 0);

  const recognitionError = new Error('recognition unavailable');
  const recognition = fixture({ request(command) { assert.equal(command, 'recognize'); throw recognitionError; } });
  await assert.rejects(recognition.controller.recognize(step()), actual => actual === recognitionError);
  assert.equal(recognitionError.automaticRetryUnsafe, undefined);
});

test('replacing embedded handle before action is terminal and sends no input', async () => {
  const f = fixture(); f.region({ ...movedRegion, handle: '999' });
  await assert.rejects(f.controller.performAction(step(), { ...hit(), _region: baseRegion }, { action: 'left' }), error => error.code === 'WINDOW_REPLACED' && /更换/.test(error.message));
  assert.equal(f.calls.length, 0); assert.deepEqual(f.alignments, []);
});

test('replacing embedded handle during worker alignment is terminal before replay', async () => {
  const f = fixture({ request(command, payload, count) { if (count === 1) { f.region({ ...movedRegion, handle: '999' }); throw movement(); } return hit(); } });
  await assert.rejects(f.controller.recognize(step()), error => error.code === 'WINDOW_REPLACED' && /更换/.test(error.message));
  assert.equal(f.calls.length, 1);
});

test('replacing embedded handle between confirmations is terminal instead of resetting success', async () => {
  let count = 0;
  await assert.rejects(macro.recognizeConfirmed(step({ confirmations: 2, maxAttempts: 2 }), {
    recognize: async () => ({ ...hit(), _region: ++count === 1 ? baseRegion : { ...baseRegion, handle: '999' } }), delay: async () => {}
  }), error => error.code === 'WINDOW_REPLACED' && /更换/.test(error.message));
  assert.equal(count, 2);
});

test('VisionService transports code/dispatched without coercing uncertain values', async () => {
  const child = new EventEmitter(), commands = [];
  child.exitCode = null; child.killed = false;
  child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
  child.stdin = new EventEmitter(); child.stdin.write = line => { commands.push(JSON.parse(line)); return true; };
  child.kill = () => { child.killed = true; };
  const sandbox = { module: { exports: {} }, process: { env: {} }, setTimeout, clearTimeout,
    require(name) { if (name === 'node:child_process') return { spawn: () => child }; if (name === 'node:fs') return { existsSync: () => true }; return require(name); }
  };
  vm.runInNewContext(serviceSource, sandbox, { filename: 'vision-service.js' });
  const service = new sandbox.module.exports.VisionService(root);
  for (const fields of [{ code: 'WINDOW_MOVED', dispatched: false }, { code: 'TARGET_MOVED', dispatched: false }, { code: 'WINDOW_MOVED', dispatched: true }, { code: 'WINDOW_MOVED' }, {}]) {
    const pending = service.request('act', {});
    const rejection = assert.rejects(pending, error => error.message === '窗口状态变化' && error.code === fields.code && error.dispatched === fields.dispatched);
    const packet = JSON.stringify({ id: commands.at(-1).id, ok: false, error: '窗口状态变化', ...fields }) + '\n';
    child.stdout.emit('data', packet.slice(0, 12)); child.stdout.emit('data', packet.slice(12));
    await rejection;
    assert.equal(service.pending.size, 0);
  }
  service.cancel();
});
