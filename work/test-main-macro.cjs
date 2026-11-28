const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
const simple = id => ({ id, type: 'click', x: .5, y: .5, delayMs: 0 });
const visionStep = (branch = 'continue') => ({ id: 'v', type: 'vision', template: { path: 'data/vision-assets/t.png' }, targetImage: { path: 'data/vision-assets/p.png' }, target: { x: .5, y: .5 }, targetMode: 'region', matchMode: 'image', maxAttempts: 1, confirmations: 1, intervalMs: 100, delayMs: 0, onFound: { action: branch }, onNotFound: { action: branch } });
const rows = [{ 商户名称: 'TEST ONLY', 平台展示电话: '00000000' }, { 商户名称: 'TEST ONLY 2', 平台展示电话: '00000001' }];
function setup(options = {}) {
  const handlers = new Map(), events = [], clicks = [], inputs = [], commands = [];
  const fakeVision = { isEditing: () => false, cancel: () => {}, close: () => {}, prepare: options.prepare || (async () => {}), recognize: options.recognize || (async () => ({ matched: true })), performAction: options.performAction || (async () => {}) };
  const fakeWindow = { isDestroyed: () => false, isMinimized: () => false, focus() {}, flashFrame() {}, webContents: { send(channel, payload) { if (channel === 'task:state') { events.push(structuredClone(payload)); options.onTask?.(payload, handlers); } } } };
  const electron = { app: { requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), on() {}, quit() {} }, ipcMain: { handle: (key, handler) => handlers.set(key, handler) }, dialog: {}, shell: {}, clipboard: { writeText: text => inputs.push(text) } };
  const sandbox = { __dirname: path.join(root, 'src'), process: { env: {}, pid: process.pid }, Buffer, URL, AbortController, setTimeout, clearTimeout, structuredClone, fetch, console,
    fakeWindow, fakeVision, clicks, commands, fakeClick: options.click,
    require(name) {
      if (name === 'electron') return electron;
      if (name === './vision-controller') return { createVisionController: () => fakeVision };
      if (name === './macro-runner') return require('../src/macro-runner');
      if (name === './native-host-client') return require('../src/native-host-client');
      if (name === 'node:fs/promises') return { readFile: options.readState || (async () => JSON.stringify({ recording: [], skipRecording: [] })) };
      if (['./classification','./resource-service','./library-sync','./position-editor','./recognition-heartbeat'].includes(name)) return require(require('node:path').join(root,'src',name)); return require(name);
    }
  };
  vm.createContext(sandbox); vm.runInContext(source, sandbox);
  vm.runInContext("mainWindow=fakeWindow;dockState={docked:true};hostClick=async step=>{clicks.push(step.id);return fakeClick ? fakeClick(step) : {ok:true,dispatched:true,changed:true}};sendHost=command=>{commands.push(command);return true}", sandbox);
  return { handlers, events, clicks, inputs, commands, fakeVision, run: payload => handlers.get('tasks:run')(null, { rows: rows.slice(0, 1), steps: [simple('a')], skipSteps: [], manualLast: false, autoCount: 1, ...payload }) };
}
test('post-step classification retry never repeats the completed click', async () => {
  let attempts=0;
  const h=setup({recognize:async()=>{if(++attempts===1)throw new Error('temporary classification failure');return {matched:true};},onTask:(event,handlers)=>{if(event.status==='paused'){assert.equal(event.pauseReason,'classification');handlers.get('tasks:continue')();}}});
  await h.run({steps:[simple('a'),simple('b')],classificationRules:[{enabled:true,field:'无账号',afterStepId:'a',matchMode:'text',expectedText:'不存在',maxAttempts:1}]});
  assert.deepEqual(h.clicks,['a','b']);assert.equal(attempts,2);assert.equal(h.events.filter(e=>e.status==='paused').length,1);assert.equal(h.events.filter(e=>e.status==='classified'&&e.classification.field==='无账号').length,1);assert.equal(h.events.at(-1).status,'complete');
});

test('skipping a failed classification runs cleanup without replay or false classification', async () => {
  const h=setup({recognize:async()=>{throw new Error('classification failure');},onTask:(event,handlers)=>{if(event.status==='paused')handlers.get('tasks:skip')();}});
  await h.run({steps:[simple('a'),simple('must-not-run')],skipSteps:[simple('cleanup')],classificationRules:[{enabled:true,field:'无账号',afterStepId:'a',matchMode:'text',expectedText:'不存在',maxAttempts:1}]});
  assert.deepEqual(h.clicks,['a','cleanup']);assert.equal(h.events.some(e=>e.status==='classified'),false);assert.equal(h.events.find(e=>e.status==='done').sent,false);
});

test('main runner executes rows and iterations, progresses each sequence, reports completion', async () => {
  const h = setup();
  await h.run({ rows, steps: [simple('a'), simple('b')], autoCount: 2 });
  assert.deepEqual(h.clicks, ['a','b','a','b','a','b','a','b']);
  assert.equal(h.events.at(-1).status, 'complete'); assert.equal(h.events.at(-1).remaining, 0);
  assert.equal(h.events.filter(e => e.status === 'done').length, 2);
  assert.ok(h.events.some(e => e.percent === 50));
});
test('run is locked before first await and cancellation during loading avoids preparation/actions', async () => {
  let release, prepared = false;
  const h = setup({ readState: () => new Promise(resolve => release = resolve), prepare: async () => { prepared = true; } });
  const first = h.run();
  await assert.rejects(() => h.run(), /已经有|已有/);
  h.handlers.get('tasks:cancel')(); release('{}');
  await first;
  assert.equal(prepared, false); assert.equal(h.clicks.length, 0); assert.equal(h.events.at(-1).status, 'cancelled');
});
test('manual confirm waits before final step and confirm executes it exactly once', async () => {
  const h = setup({ onTask: (event, handlers) => { if (event.status === 'waiting') queueMicrotask(() => handlers.get('tasks:continue')()); } });
  await h.run({ steps: [simple('a'), simple('last')], manualLast: true });
  assert.deepEqual(h.clicks, ['a','last']); assert.ok(h.events.some(e => e.status === 'waiting' && e.percent === 50));
});
test('manual skip runs configured skip steps, not final step, and does not mark sent', async () => {
  const h = setup({ onTask: (event, handlers) => { if (event.status === 'waiting') queueMicrotask(() => handlers.get('tasks:skip')()); } });
  await h.run({ steps: [simple('a'), simple('last')], skipSteps: [simple('skip-a')], manualLast: true });
  assert.deepEqual(h.clicks, ['a','skip-a']); assert.equal(h.events.find(e => e.status === 'done').sent, false);
});
test('not-found skip advances to next row without subsequent actions and without sent marker', async () => {
  const h = setup({ recognize: async () => ({ matched: false }) });
  await h.run({ rows, steps: [visionStep('skip'), simple('must-not-run')] });
  assert.equal(h.clicks.length, 0); assert.equal(h.events.filter(e => e.status === 'done').length, 2);
  assert.ok(h.events.filter(e => e.status === 'done').every(e => !e.sent && e.skipped));
});
test('stop branch aborts entire row batch without false sent state', async () => {
  const h = setup();
  await h.run({ rows, steps: [visionStep('stop'), simple('must-not-run')] });
  assert.equal(h.clicks.length, 0); assert.equal(h.events.at(-1).status, 'cancelled'); assert.equal(h.events.at(-1).remaining, 2);
  assert.ok(!h.events.some(e => e.status === 'done'));
});
test('worker failure is terminal error, while cancel-induced rejection is cancellation', async () => {
  let h = setup({ recognize: async () => { throw new Error('区域遮挡'); } });
  await assert.rejects(() => h.run({ steps: [visionStep()], runSettings: { pauseOnError: false } }), /区域遮挡/); assert.equal(h.events.at(-1).status, 'error');
  let reject;
  h = setup({ recognize: () => new Promise((_, r) => { reject = r; }) });
  const run = h.run({ steps: [visionStep()] });
  while (!reject) await new Promise(resolve => setImmediate(resolve));
  h.handlers.get('tasks:cancel')(); reject(new Error('执行已取消'));
  await run; assert.equal(h.events.at(-1).status, 'cancelled');
});
test('legacy recording still runs and missing goto rejected before any real actions', async () => {
  const h = setup();
  await h.run({ steps: [{ type: 'click', x: .3, y: .4, delayMs: 0 }, { type: 'input', kind: 'phone', delayMs: 0 }] });
  assert.equal(h.clicks.length, 1); assert.equal(h.inputs[0], '00000000');
  const v = visionStep('goto'); v.onFound.gotoStepId = 'missing';
  await assert.rejects(() => h.run({ steps: [v] }), /跳转目标/);
  assert.equal(h.clicks.length, 1);
});

test('temporary failure retries the failed step without replaying completed steps', async () => {
  let attempts = 0;
  const h = setup({ recognize: async () => { if (++attempts < 3) throw new Error('temporary'); return { matched: true }; } });
  await h.run({ steps: [simple('before'), visionStep(), simple('after')], runSettings: { retryCount: 2 } });
  assert.deepEqual(h.clicks, ['before', 'after']);
  assert.equal(attempts, 3);
  assert.equal(h.events.filter(e => e.status === 'retrying').length, 2);
  assert.equal(h.events.some(e => e.status === 'paused'), false);
  assert.equal(h.events.at(-1).status, 'complete');
});

test('exhausted retries pause without marking done; synchronous continue retries current step', async () => {
  let attempts = 0, paused = 0;
  const h = setup({ recognize: async () => { if (++attempts < 3) throw new Error('temporary'); return { matched: true }; }, onTask: (event, handlers) => {
    if (event.status === 'paused') { paused++; assert.equal(event.remaining, 1); assert.equal(event.completedRows, 0); handlers.get('tasks:continue')(); }
  } });
  await h.run({ steps: [simple('before'), visionStep()], runSettings: { retryCount: 1 } });
  assert.equal(paused, 1); assert.equal(attempts, 3); assert.deepEqual(h.clicks, ['before']);
  assert.equal(h.events.filter(e => e.status === 'done').length, 1);
});

test('default settings pause on error, and cancelling pause preserves unfinished row', async () => {
  const h = setup({ recognize: async () => { throw new Error('blocked'); }, onTask: (event, handlers) => {
    if (event.status === 'paused') handlers.get('tasks:cancel')();
  } });
  await h.run({ steps: [visionStep(), simple('after')] });
  assert.equal(h.events.at(-1).status, 'cancelled'); assert.equal(h.events.at(-1).remaining, 1);
  assert.equal(h.events.some(e => e.status === 'done'), false); assert.deepEqual(h.clicks, []);
});

test('cancel during automatic retry prevents another attempt and any completion event', async () => {
  let attempts = 0;
  const h = setup({ recognize: async () => { attempts++; throw new Error('blocked'); }, onTask: (event, handlers) => {
    if (event.status === 'retrying') handlers.get('tasks:cancel')();
  } });
  await h.run({ steps: [visionStep()], runSettings: { retryCount: 2 } });
  assert.equal(attempts, 1); assert.equal(h.events.at(-1).remaining, 1);
  assert.equal(h.events.at(-1).status, 'cancelled'); assert.equal(h.events.some(e => e.status === 'done'), false);
});

test('skip from error pause runs skip actions once and advances to next phone', async () => {
  const h = setup({ recognize: async () => { throw new Error('blocked'); }, onTask: (event, handlers) => {
    if (event.status === 'paused') handlers.get('tasks:skip')();
  } });
  await h.run({ rows, steps: [visionStep(), simple('after')], skipSteps: [simple('cleanup')] });
  assert.deepEqual(h.clicks, ['cleanup', 'cleanup']);
  assert.equal(h.events.filter(e => e.status === 'done' && e.skipped && !e.sent).length, 2);
});

test('consecutive recognition misses accumulate across rows and pause before miss branch', async () => {
  let attempts = 0;
  const h = setup({ recognize: async () => ({ matched: ++attempts === 3 }), onTask: (event, handlers) => {
    if (event.status === 'paused') { assert.equal(event.pauseReason, 'recognition-miss'); assert.equal(event.consecutiveMisses, 2); handlers.get('tasks:continue')(); }
  } });
  await h.run({ rows, steps: [visionStep(), simple('after')], runSettings: { missPauseEnabled: true, missPauseStepId: 'v', missPauseCount: 2 } });
  assert.equal(attempts, 3); assert.equal(h.events.filter(e => e.status === 'paused').length, 1);
  assert.deepEqual(h.clicks, ['after', 'after']);
});

test('successful recognition resets miss counter; other vision steps do not count', async () => {
  let attempts = 0;
  const first = visionStep(), other = { ...visionStep(), id: 'other' };
  const h = setup({ recognize: async step => ({ matched: step.id === 'v' && ++attempts === 2 }) });
  await h.run({ rows: [rows[0], rows[1], rows[0]], steps: [first, other], runSettings: { missPauseEnabled: true, missPauseStepId: 'v', missPauseCount: 2 } });
  assert.equal(attempts, 3); assert.equal(h.events.some(e => e.status === 'paused'), false);
});

test('miss threshold counts every sample and pause skip avoids the remaining samples and branch', async () => {
  let attempts = 0, acted = 0;
  const v = { ...visionStep('left'), maxAttempts: 5 };
  const h = setup({ recognize: async () => { attempts++; return { matched: false }; }, performAction: async () => { acted++; }, onTask: (event, handlers) => {
    if (event.status === 'paused') handlers.get('tasks:skip')();
  } });
  await h.run({ steps: [v], runSettings: { pauseOnError: false, missPauseEnabled: true, missPauseStepId: 'v', missPauseCount: 2 } });
  assert.equal(attempts, 2); assert.equal(acted, 0); assert.equal(h.events.find(e => e.status === 'done').skipped, true);
});

test('cancel from recognition miss pause retains current phone and emits no actions', async () => {
  const h = setup({ recognize: async () => ({ matched: false }), onTask: (event, handlers) => {
    if (event.status === 'paused') handlers.get('tasks:cancel')();
  } });
  await h.run({ steps: [visionStep('left')], runSettings: { missPauseEnabled: true, missPauseStepId: 'v', missPauseCount: 1 } });
  assert.equal(h.events.at(-1).status, 'cancelled'); assert.equal(h.events.at(-1).remaining, 1);
  assert.equal(h.events.some(e => e.status === 'done'), false);
});

test('saved execution settings apply and invalid step/counter fail before preparation', async () => {
  let prepared = 0;
  let h = setup({ prepare: async () => { prepared++; } });
  for (const settings of [{ retryCount: -1 }, { retryCount: 1.2 }, { missPauseCount: 0 }, { missPauseEnabled: true, missPauseStepId: 'deleted' }]) {
    await assert.rejects(() => h.run({ runSettings: settings }), /次数|步骤/);
  }
  assert.equal(prepared, 0);
  h = setup({ readState: async () => JSON.stringify({ runSettings: { pauseOnError: false } }), recognize: async () => { throw new Error('stored-off'); } });
  await assert.rejects(() => h.run({ steps: [visionStep()] }), /stored-off/);
  assert.equal(h.events.at(-1).status, 'error');
});

test('manual confirmation occurs once when its final step is retried after error', async () => {
  let attempts = 0;
  const h = setup({ recognize: async () => { if (++attempts === 1) throw new Error('temporary'); return { matched: true }; }, onTask: (event, handlers) => {
    if (event.status === 'waiting' || event.status === 'paused') handlers.get('tasks:continue')();
  } });
  await h.run({ steps: [visionStep()], manualLast: true });
  assert.equal(h.events.filter(e => e.status === 'waiting').length, 1); assert.equal(attempts, 2);
});

test('task origin is retained and done fires only after all rounds for each split phone', async () => {
  const tasks = [1, 2].map(n => ({ ...rows[0], __ccrSourceBatchId: 'batch-a', __ccrSourceRowIndex: 3, __ccrSourceRowKey: 'source-a', __ccrTaskId: 'phone-' + n, 当前电话序号: n, 当前电话总数: 2 }));
  const h = setup(); await h.run({ rows: tasks, autoCount: 2 });
  const done = h.events.filter(e => e.status === 'done');
  assert.equal(done.length, 2); assert.equal(h.clicks.length, 4);
  assert.equal(done[0].row.__ccrTaskId, 'phone-1'); assert.equal(done[1].row.__ccrSourceRowKey, 'source-a');
});

test('possibly dispatched clicks pause for inspection without any automatic duplicate', async () => {
  for (const error of [new Error('timeout'), Object.assign(new Error('partial input'), { dispatched: true })]) {
    const h = setup({ click: async () => { throw error; }, onTask: (event, handlers) => {
      if (event.status === 'paused') handlers.get('tasks:cancel')();
    } });
    await h.run({ runSettings: { retryCount: 3 } });
    assert.deepEqual(h.clicks, ['a']); assert.equal(h.events.some(e => e.status === 'retrying'), false);
    assert.match(h.events.find(e => e.status === 'paused').message, /检查画面/);
  }
});

test('definitely undispatched clicks can use automatic retries', async () => {
  let attempts = 0;
  const h = setup({ click: async () => { if (++attempts === 1) throw Object.assign(new Error('blocked before input'), { dispatched: false }); return { dispatched: true }; } });
  await h.run({ runSettings: { retryCount: 1 } });
  assert.equal(attempts, 2); assert.equal(h.events.at(-1).status, 'complete');
});

test('window replacement and uncertain vision actions pause instead of replaying', async () => {
  const failures = [Object.assign(new Error('changed window'), { code: 'WINDOW_REPLACED' }), Object.assign(new Error('uncertain action'), { automaticRetryUnsafe: true }), Object.assign(new Error('partial action'), { dispatched: true })];
  for (const error of failures) {
    let attempts = 0;
    const h = setup({ performAction: async () => { attempts++; throw error; }, onTask: (event, handlers) => {
      if (event.status === 'paused') handlers.get('tasks:cancel')();
    } });
    await h.run({ steps: [visionStep('left')], runSettings: { retryCount: 3 } });
    assert.equal(attempts, 1); assert.equal(h.events.some(e => e.status === 'retrying'), false);
    assert.equal(h.events.at(-1).status, 'cancelled');
  }
});
