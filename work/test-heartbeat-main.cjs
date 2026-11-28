'use strict';

// Execute the real main-process task handler with synthetic rows, mocked
// recognition and mocked window control. No saved user state or WeChat is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
const step = id => ({ id, type: 'click', x: .5, y: .5, delayMs: 0 });
const rows = [
  { 商户名称: 'HEARTBEAT TEST ONE', 平台展示电话: '00000000' },
  { 商户名称: 'HEARTBEAT TEST TWO', 平台展示电话: '00000001' }
];
const heartbeat = overrides => ({
  enabled: true, afterStepId: '', expectedTexts: '添加频繁\n稍后再试',
  maxAttempts: 2, confirmations: 1, intervalMs: 100,
  initialWaitMinutes: 5, minWaitMinutes: 1, ...overrides
});

function fixture(options = {}) {
  const handlers = new Map(), events = [], clicks = [], checks = [], controllers = [], prepared = [];
  const plans = options.plans || [['continue']];
  const realHeartbeat = require('../src/recognition-heartbeat');
  const heartbeatModule = {
    ...realHeartbeat,
    createHeartbeat(settings, callbacks) {
      const number = controllers.length, plan = [...(plans[number] || ['continue'])];
      const controller = { number, settings, checks: 0 };
      controllers.push(controller);
      return {
        async check() {
          controller.checks++;
          const entry = { controller: number, count: controller.checks, progress: structuredClone(events.at(-1)) };
          checks.push(entry);
          await options.onCheck?.(entry, handlers);
          if (callbacks.isCancelled?.()) return 'cancelled';
          const outcome = plan.length ? plan.shift() : 'continue';
          if (outcome instanceof Error) throw outcome;
          if (outcome === 'retry-row') callbacks.onProgress?.({ status: 'heartbeat-waiting', waitMs: 300000, message: '合成测试等待，不进行真实休眠' });
          return outcome;
        }
      };
    }
  };
  const fakeVision = {
    isEditing: () => false, cancel() {}, close() {},
    prepare: async steps => prepared.push(...steps),
    recognize: options.recognize || (async () => ({ matched: true })),
    performAction: async () => {}
  };
  const fakeWindow = {
    isDestroyed: () => false, isMinimized: () => false, focus() {}, flashFrame() {},
    webContents: { send(channel, payload) {
      if (channel === 'task:state') {
        events.push(structuredClone(payload));
        options.onTask?.(payload, handlers);
      }
    } }
  };
  const electron = {
    app: { requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), on() {}, quit() {} },
    ipcMain: { handle: (key, handler) => handlers.set(key, handler) },
    dialog: {}, shell: {}, clipboard: { writeText() {} }
  };
  const sandbox = {
    __dirname: path.join(root, 'src'), process: { env: {}, pid: process.pid },
    Buffer, URL, AbortController, setTimeout, clearTimeout, structuredClone, fetch, console,
    fakeWindow, fakeVision, clicks,
    require(name) {
      if (name === 'electron') return electron;
      if (name === './vision-controller') return { createVisionController: () => fakeVision };
      if (name === './recognition-heartbeat') return heartbeatModule;
      if (name === 'node:fs/promises') return { readFile: async () => '{}' };
      if (name.startsWith('./')) return require(path.join(root, 'src', name));
      return require(name);
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  vm.runInContext("mainWindow=fakeWindow;dockState={docked:true};hostClick=async step=>{clicks.push(step.id);return {ok:true,dispatched:true,changed:true}};sendHost=()=>true", sandbox);
  return {
    handlers, events, clicks, checks, controllers, prepared,
    run(payload = {}) {
      return handlers.get('tasks:run')(null, {
        rows: rows.slice(0, 1), steps: [step('a')], skipSteps: [],
        manualLast: false, autoCount: 1, runSettings: { heartbeat: heartbeat() }, ...payload
      });
    }
  };
}

test('heartbeat checks every account and retries the same account without advancing its counters', async () => {
  const app = fixture({ plans: [['retry-row', 'continue'], ['continue']] });
  await app.run({ rows, steps: [step('a'), step('b')] });
  assert.deepEqual(app.clicks, ['a', 'b', 'a', 'b', 'a', 'b']);
  assert.equal(app.controllers.length, 2, 'each account needs fresh wait state');
  assert.deepEqual(app.controllers.map(item => item.checks), [2, 1]);
  assert.equal(app.checks[0].progress.index, 0);
  assert.equal(app.checks[1].progress.index, 0);
  assert.equal(app.checks[0].progress.remaining, 2);
  assert.equal(app.checks[1].progress.remaining, 2);
  assert.equal(app.checks[1].progress.completedRows, 0);
  const done = app.events.filter(event => event.status === 'done');
  assert.equal(done.length, 2);
  assert.ok(done.every(event => event.sent));
  assert.equal(app.events.at(-1).status, 'complete');
  assert.equal(app.events.at(-1).remaining, 0);
  assert.ok(app.prepared.some(item => item.expectedText === '添加频繁'));
});

test('heartbeat retry stays inside the current automatic iteration', async () => {
  const app = fixture({ plans: [['retry-row', 'continue', 'continue']] });
  await app.run({ autoCount: 2 });
  assert.deepEqual(app.clicks, ['a', 'a', 'a']);
  assert.deepEqual(app.checks.map(item => item.progress.iteration), [1, 1, 2]);
  assert.equal(app.events.filter(event => event.status === 'done').length, 1);
});

test('configured step checks before later actions and before post-step classification', async () => {
  let classificationCalls = 0;
  const app = fixture({ plans: [['retry-row', 'continue']], recognize: async () => { classificationCalls++; return { matched: true }; } });
  await app.run({
    steps: [step('a'), step('b')], runSettings: { heartbeat: heartbeat({ afterStepId: 'a' }) },
    classificationRules: [{ enabled: true, field: '无账号', afterStepId: 'a', matchMode: 'text', expectedText: '不存在', maxAttempts: 1 }]
  });
  assert.deepEqual(app.clicks, ['a', 'a', 'b']);
  assert.equal(classificationCalls, 1, 'blocked account must not be classified as completed');
  assert.equal(app.events.filter(event => event.status === 'classified').length, 1);
});

test('recognition error pauses and retry only repeats heartbeat recognition', async () => {
  const app = fixture({
    plans: [[new Error('OCR unavailable'), 'continue']],
    onTask(event, handlers) { if (event.status === 'paused') { assert.equal(event.pauseReason, 'heartbeat'); handlers.get('tasks:continue')(); } }
  });
  await app.run();
  assert.deepEqual(app.clicks, ['a']);
  assert.equal(app.checks.length, 2);
  assert.equal(app.events.filter(event => event.status === 'paused').length, 1);
  assert.equal(app.events.filter(event => event.status === 'done').length, 1);
});

test('classification from an earlier step is published only after the heartbeat clears', async () => {
  let classificationCalls = 0, app;
  app = fixture({
    plans: [['retry-row', 'continue']],
    recognize: async () => { classificationCalls++; return { matched: true }; },
    onCheck() { assert.equal(app.events.some(event => event.status === 'classified'), false, 'classification must stay buffered until a successful account attempt'); }
  });
  await app.run({
    steps: [step('classify'), step('check')],
    classificationRules: [{ enabled: true, field: '微信已发送', afterStepId: 'classify', matchMode: 'text', expectedText: '已发送', maxAttempts: 1 }]
  });
  assert.deepEqual(app.clicks, ['classify', 'check', 'classify', 'check']);
  assert.equal(classificationCalls, 2);
  assert.equal(app.events.filter(event => event.status === 'classified').length, 1);
  assert.equal(app.events.find(event => event.status === 'classified').classification.field, '微信已发送');
});

test('skip from a heartbeat error runs cleanup without false sent status', async () => {
  const app = fixture({
    plans: [[new Error('OCR unavailable')]],
    onTask(event, handlers) { if (event.status === 'paused') handlers.get('tasks:skip')(); }
  });
  await app.run({ steps: [step('a'), step('later')], skipSteps: [step('cleanup')], runSettings: { heartbeat: heartbeat({ afterStepId: 'a' }) } });
  assert.deepEqual(app.clicks, ['a', 'cleanup']);
  const done = app.events.find(event => event.status === 'done');
  assert.equal(done.sent, false);
  assert.equal(done.skipped, true);
});

test('cancellation during heartbeat leaves current account pending and does not mark it sent', async () => {
  const app = fixture({ onCheck(entry, handlers) { handlers.get('tasks:cancel')(); } });
  await app.run({ rows });
  assert.deepEqual(app.clicks, ['a']);
  assert.equal(app.events.some(event => event.status === 'done'), false);
  assert.equal(app.events.at(-1).status, 'cancelled');
  assert.equal(app.events.at(-1).remaining, 2);
});

test('cancel from the waiting notification stops before any account replay', async () => {
  const app = fixture({
    plans: [['retry-row', 'continue']],
    onTask(event, handlers) { if (event.status === 'heartbeat-waiting') handlers.get('tasks:cancel')(); }
  });
  await app.run({ rows });
  assert.deepEqual(app.clicks, ['a']);
  assert.equal(app.checks.length, 1);
  assert.equal(app.events.some(event => event.status === 'done'), false);
  assert.equal(app.events.at(-1).status, 'cancelled');
  assert.equal(app.events.at(-1).remaining, 2);
});

test('a branch bypassing the configured step still performs the account heartbeat before completion', async () => {
  const branch = {
    id: 'jump', type: 'vision', template: { path: 'condition.png' }, targetImage: { path: 'target.png' },
    target: { x: .5, y: .5 }, targetMode: 'region', matchMode: 'image', threshold: .85,
    maxAttempts: 1, confirmations: 1, intervalMs: 100, delayMs: 0,
    onFound: { action: 'goto', gotoStepId: 'last' }, onNotFound: { action: 'goto', gotoStepId: 'last' }
  };
  const app = fixture();
  await app.run({ steps: [branch, step('bypassed'), step('last')], runSettings: { heartbeat: heartbeat({ afterStepId: 'bypassed' }) } });
  assert.deepEqual(app.clicks, ['last']);
  assert.equal(app.checks.length, 1);
  assert.equal(app.events.at(-1).status, 'complete');
});

test('disabled heartbeat preserves the existing runner without recognition preparation', async () => {
  const app = fixture();
  await app.run({ rows, runSettings: { heartbeat: { enabled: false } } });
  assert.deepEqual(app.clicks, ['a', 'a']);
  assert.equal(app.checks.length, 0);
  assert.equal(app.prepared.some(item => item.id?.startsWith('heartbeat')), false);
  assert.equal(app.events.filter(event => event.status === 'done').length, 2);
});
