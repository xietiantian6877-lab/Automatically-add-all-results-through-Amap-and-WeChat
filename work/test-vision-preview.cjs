'use strict';

// These regressions exercise the real controller/confirmation loop using mocked
// windows, filesystem and worker. No desktop input or real child process is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const controllerSource = fs.readFileSync(path.join(root, 'src', 'vision-controller.js'), 'utf8');
const macro = require(path.join(root, 'src', 'macro-runner.js'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const region = { x: 100, y: 100, width: 600, height: 400, handle: '123', parentHandle: '456' };
const baseStep = {
  type: 'vision', template: { path: 'data/vision-assets/mock-template.png' },
  targetImage: { path: 'data/vision-assets/mock-target.png' }, target: { x: .5, y: .5 },
  targetMode: 'region', matchMode: 'image', threshold: .85,
  maxAttempts: 3, confirmations: 1, intervalMs: 1000, delayMs: 0,
  onFound: { action: 'continue' }, onNotFound: { action: 'continue' }
};

function fixture(options = {}) {
  const handlers = new Map(), modalCalls = [], workerCalls = [], cancellationCalls = [];
  const entered = { modal: deferred(), stabilization: deferred(), region: deferred(), recognize: deferred() };
  let recognized = false;
  class FakeService {
    request(command) {
      workerCalls.push(command);
      if (command === 'recognize') {
        entered.recognize.resolve();
        return Promise.resolve({ matched: recognized, score: recognized ? 1 : 0, match: null });
      }
      if (command === 'capture') return Promise.resolve({ path: 'mock.png' });
      throw new Error(`Unexpected worker command ${command}`);
    }
    cancel(reason) { cancellationCalls.push(reason); }
  }
  const fakeImage = { isEmpty: () => false, getSize: () => ({ width: 600, height: 400 }), toDataURL: () => 'data:image/png;base64,mock' };
  const sandbox = {
    module: { exports: {} }, structuredClone,
    setTimeout(callback, ms) {
      if (ms === 350) {
        entered.stabilization.resolve();
        if (options.stabilizationGate) return options.stabilizationGate.promise.then(callback);
        return setTimeout(callback, 0);
      }
      return setTimeout(callback, ms);
    },
    require(name) {
      if (name === 'node:fs/promises') return { access: async () => {}, mkdir: async () => {} };
      if (name === './vision-service') return { VisionService: FakeService };
      if (name === './macro-runner') return macro;
      return require(name);
    }
  };
  vm.runInNewContext(controllerSource, sandbox, { filename: 'vision-controller.js' });
  const controller = sandbox.module.exports.createVisionController({
    root, ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    nativeImage: { createFromPath: () => fakeImage },
    getWindow: () => ({ isMinimized: () => false, focus: () => {} }),
    getRegion: async () => { entered.region.resolve(); if (options.regionGate) await options.regionGate.promise; return region; },
    setModal: async active => { modalCalls.push(active); if (!active) { entered.modal.resolve(); if (options.modalGate) await options.modalGate.promise; } },
    isBusy: () => false
  });
  return {
    controller, entered, modalCalls, workerCalls, cancellationCalls,
    invoke: (name, argument) => handlers.get(name)(null, argument),
    matchNext: () => { recognized = true; }
  };
}

async function verifyRecovered(testFixture) {
  assert.equal(testFixture.modalCalls.at(-1), true, 'Cancelled preview must restore the editor modal');
  await testFixture.invoke('vision:editor-open', false);
  assert.equal(testFixture.controller.isEditing(), false, 'Cancellation must clear previewBusy');
  testFixture.matchNext();
  const nextResult = await testFixture.invoke('vision:test-step', { ...baseStep, maxAttempts: 1 });
  assert.equal(nextResult.matched, true, 'A new preview must be able to start after cancellation');
  assert.equal(testFixture.controller.isEditing(), false, 'A completed follow-up preview must release previewBusy');
}

async function cancelledWhileRestoringModal() {
  const gate = deferred(), f = fixture({ modalGate: gate });
  await f.invoke('vision:editor-open', true);
  const outcome = f.invoke('vision:test-step', baseStep);
  const rejected = assert.rejects(outcome, /执行已取消/);
  await f.entered.modal.promise;
  await f.invoke('vision:cancel-test');
  gate.resolve();
  await rejected;
  assert.deepEqual(f.workerCalls, [], 'Early cancellation must not start recognition');
  assert.equal(f.cancellationCalls.length, 1);
  await verifyRecovered(f);
}

async function cancelledDuringStabilization() {
  const gate = deferred(), f = fixture({ stabilizationGate: gate });
  await f.invoke('vision:editor-open', true);
  const outcome = f.invoke('vision:test-step', baseStep);
  const rejected = assert.rejects(outcome, /执行已取消/);
  await f.entered.stabilization.promise;
  await f.invoke('vision:cancel-test');
  gate.resolve();
  await rejected;
  assert.deepEqual(f.workerCalls, [], 'Cancellation during stabilization must not start recognition');
  await verifyRecovered(f);
}

async function cancelledBetweenRetries() {
  const f = fixture();
  await f.invoke('vision:editor-open', true);
  const outcome = f.invoke('vision:test-step', baseStep);
  await f.entered.recognize.promise;
  // The actual confirmation loop has completed its first async recognize call
  // and is sleeping in its 1000 ms retry interval by the next timer tick.
  await delay(15);
  assert.deepEqual(f.workerCalls, ['recognize']);
  await f.invoke('vision:cancel-test');
  const result = await outcome;
  assert.equal(result.cancelled, true);
  assert.equal(result.matched, false);
  assert.equal(result.attempts, 1);
  assert.deepEqual(f.workerCalls, ['recognize'], 'A cancelled retry loop must not restart recognition');
  await verifyRecovered(f);
}

async function cancelledWhileCaptureWaitsForRegion() {
  const gate = deferred(), f = fixture({ regionGate: gate });
  await f.invoke('vision:editor-open', true);
  const outcome = f.invoke('vision:capture-image');
  const rejected = assert.rejects(outcome, /执行已取消/);
  await f.entered.region.promise;
  await f.invoke('vision:cancel-test');
  gate.resolve();
  await rejected;
  assert.deepEqual(f.workerCalls, [], 'Cancelled capture must not send a capture command after region resolution');
  await verifyRecovered(f);
}

(async () => {
  const cases = [cancelledWhileRestoringModal, cancelledDuringStabilization, cancelledBetweenRetries, cancelledWhileCaptureWaitsForRegion];
  const passed = [];
  for (const testCase of cases) { await testCase(); passed.push(testCase.name); }
  console.log(JSON.stringify({ result: 'PASS', cases: passed, checks: 'No worker restart, modal restored, previewBusy released, next preview succeeds', mockedOnly: true }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
