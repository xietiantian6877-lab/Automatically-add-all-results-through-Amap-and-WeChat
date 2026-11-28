const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
const nativeSource = fs.readFileSync(path.join(root, 'src/native-host-client.js'), 'utf8');

// No native process, window, mouse, or clipboard is used by this suite.
function setup({ backpressure = false } = {}) {
  const handlers = new Map(), children = [], events = [], timers = new Map();
  let timerId = 0;
  const fakeVision = { close() {}, cancelCalls: 0, cancel() { this.cancelCalls++; }, isEditing: () => false };
  const fakeWindow = {
    isDestroyed: () => false, isMinimized: () => false, focus() {}, flashFrame() {},
    getNativeWindowHandle() { const b = Buffer.alloc(8); b.writeBigUInt64LE(123n); return b; },
    webContents: { send(channel, payload) { events.push({ channel, payload }); } }
  };
  function spawn() {
    const child = new EventEmitter();
    child.exitCode = null; child.killed = false; child.commands = [];
    child.stdin = new EventEmitter(); child.stdin.writable = true;
    child.stdin.write = (line, encoding, callback) => {
      child.commands.push(JSON.parse(line));
      if (typeof callback === 'function') callback();
      return !backpressure;
    };
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
    child.kill = () => { child.killed = true; return true; };
    child.emitPacket = packet => child.stdout.emit('data', JSON.stringify(packet) + '\n');
    child.finish = (code = 1) => { child.exitCode = code; child.emit('exit', code); child.emit('close', code); };
    children.push(child);
    return child;
  }
  const electron = {
    app: { requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), on() {}, quit() {} },
    ipcMain: { handle: (key, handler) => handlers.set(key, handler) },
    dialog: {}, shell: {}, clipboard: { writeText() {} }
  };
  const sandbox = {
    __dirname: path.join(root, 'src'), process: { env: {}, pid: process.pid, platform: 'win32' },
    Buffer, URL, AbortController, structuredClone, fetch, console,
    setTimeout(fn, delay) { const id = { value: ++timerId, unref() {} }; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); }, fakeWindow,
    require(name) {
      if (name === 'electron') return electron;
      if (name === 'node:child_process') return { spawn };
      if (name === './vision-controller') return { createVisionController: () => fakeVision };
      if (name === './macro-runner') return require('../src/macro-runner');
      if (name === './native-host-client') return nativeScope.module.exports;
      if (name === 'node:fs/promises') return { readFile: async () => '{}', mkdir: async () => {} };
      if (['./classification','./resource-service','./library-sync','./position-editor','./recognition-heartbeat'].includes(name)) return require(require('node:path').join(root,'src',name)); return require(name);
    }
  };
  const nativeScope = { module: { exports: {} }, setTimeout: sandbox.setTimeout, clearTimeout: sandbox.clearTimeout };
  vm.createContext(nativeScope);
  vm.runInContext(nativeSource, nativeScope);
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  vm.runInContext('mainWindow = fakeWindow;', sandbox);
  const evaluate = code => vm.runInContext(code, sandbox);
  const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  const start = async () => {
    const result = evaluate('ensureHost()');
    const child = children.at(-1);
    child.emitPacket({ event: 'ready', docked: false });
    await Promise.resolve(result);
    await flush();
    return child;
  };
  const settle = promise => Promise.resolve(promise).then(value => ({ value }), error => ({ error }));
  return { evaluate, flush, start, settle, children, handlers, events, timers, fakeVision,
    tick(delay) { for (const [id, entry] of [...timers]) if (entry.delay === delay && timers.delete(id)) entry.fn(); },
    expire() { for (const [id, { fn }] of [...timers]) { if (timers.delete(id)) fn(); } } };
}

test('native pipe backpressure is accepted and never mistaken for disconnect', async () => {
  const h = setup({ backpressure: true }), child = await h.start();
  assert.equal(h.evaluate("sendHost({ action: 'bounds-refresh' })"), true);
  assert.equal(child.commands.at(-1).action, 'bounds-refresh');
});

test('native click rejection is returned to the caller with its exact reason', async () => {
  const h = setup(), child = await h.start();
  const result = h.settle(h.evaluate('hostClick({x: 0.2, y: 0.4})'));
  await h.flush();
  const command = child.commands.find(c => c.action === 'click');
  assert.ok(command, 'click was dispatched');
  assert.ok(command.deadlineUtcMs > Date.now(), 'request carries its expiry time');
  child.emitPacket({ event: 'click-complete', requestId: command.requestId, ok: false, error: '测试窗口已被遮挡' });
  assert.match((await result).error?.message || '', /测试窗口已被遮挡/);
  assert.equal(h.evaluate('hostClient.pending.size'), 0);
});

test('native exit rejects active clicks immediately and clears pending entries', async () => {
  const h = setup(), child = await h.start();
  const result = h.settle(h.evaluate('hostClick({x: 0.2, y: 0.4})'));
  const client = h.evaluate('hostClient');
  await h.flush();
  child.finish();
  const response = await result;
  assert.ok(response.error, 'closed host cannot leave a click waiting for the timeout');
  assert.equal(client.pending.size, 0);
});

test('timeout cancels queued clicks and rejects late successful acknowledgments', async () => {
  const h = setup(), child = await h.start();
  const result = h.settle(h.evaluate('hostClick({x: 0.2, y: 0.4})'));
  await h.flush();
  const command = child.commands.find(c => c.action === 'click');
  h.expire();
  await h.flush();
  const response = await result;
  assert.ok(response.error, 'timeout must reject rather than pretending click success');
  const cancel = child.commands.find(c => c.action === 'cancel-click');
  assert.ok(cancel, 'native click cancelled on timeout');
  assert.equal(response.error.code, 'HOST_TIMEOUT');
  child.emitPacket({ event: 'click-complete', requestId: command.requestId, ok: true });
  assert.equal(h.evaluate('hostClient.pending.size'), 0);
});

test('stale process output and exit cannot disconnect a replacement host', async () => {
  const h = setup(), oldChild = await h.start();
  h.evaluate('stopHost()');
  const newChild = await h.start();
  newChild.emitPacket({ event: 'docked', docked: true, title: 'new host', processId: 42 });
  oldChild.emitPacket({ event: 'undocked', docked: false, title: '' });
  oldChild.finish();
  assert.equal(h.evaluate('dockState.docked'), true);
  assert.equal(h.evaluate('dockState.title'), 'new host');
  assert.equal(h.evaluate("sendHost({ action: 'bounds-refresh' })"), true);
  assert.equal(newChild.commands.at(-1).action, 'bounds-refresh');
});

test('streamed acknowledgments survive fragmented stdout and clear timeout timers', async () => {
  const h = setup(), child = await h.start();
  const baselineTimers = h.timers.size;
  const result = h.settle(h.evaluate('hostClick({x: 0.2, y: 0.4})'));
  await h.flush();
  const command = child.commands.find(c => c.action === 'click');
  const packet = JSON.stringify({ event: 'click-complete', requestId: command.requestId, ok: true, changed: true }) + '\n';
  child.stdout.emit('data', packet.slice(0, 17));
  child.stdout.emit('data', packet.slice(17));
  assert.equal((await result).value?.changed, true);
  assert.equal(h.evaluate('hostClient.pending.size'), 0);
  assert.equal(h.timers.size, baselineTimers);
});

test('click waits for ready handshake and uses the physical input route', async () => {
  const h = setup();
  const result = h.settle(h.evaluate('hostClick({x: 0.2, y: 0.4}, {virtual: true})'));
  const child = h.children.at(-1);
  await h.flush();
  assert.ok(!child.commands.some(c => c.action === 'click'));
  child.emitPacket({ event: 'ready' });
  await h.flush();
  const command = child.commands.find(c => c.action === 'click');
  assert.equal(command.virtual, false);
  child.emitPacket({ event: 'click-complete', requestId: command.requestId, ok: true });
  assert.ok((await result).value);
});

test('cancellation during startup prevents later click dispatch after ready', async () => {
  const h = setup();
  const result = h.settle(h.evaluate('hostClick({x: 0.2, y: 0.4})'));
  const child = h.children.at(-1);
  h.evaluate('hostClient.cancelClicks()');
  child.emitPacket({ event: 'ready' });
  await h.flush();
  const response = await result;
  assert.equal(response.error.code, 'HOST_CANCELLED');
  assert.ok(!child.commands.some(c => c.action === 'click'));
});

test('startup deadline fails awaiting requests and terminates an unready host', async () => {
  const h = setup();
  const result = h.settle(h.evaluate('hostClick({x: 0.2, y: 0.4})'));
  const child = h.children.at(-1);
  h.expire();
  const response = await result;
  assert.equal(response.error.code, 'HOST_START_TIMEOUT');
  assert.equal(child.killed, true);
  assert.ok(!child.commands.some(c => c.action === 'click'));
});

test('movement before dispatch waits, preserves progress, and retries the click once aligned', async () => {
  const h = setup(), child = await h.start();
  h.evaluate("taskRunning=true;latestTaskProgress={status:'step',percent:50,completedSteps:1,totalSteps:2}");
  const result = h.settle(h.evaluate('hostClick({x:0.3,y:0.6})'));
  await h.flush();
  const first = child.commands.find(c => c.action === 'click');
  child.emitPacket({event:'click-complete',requestId:first.requestId,ok:false,code:'WINDOW_MOVED',dispatched:false,error:'移动中'});
  await h.flush();
  assert.equal(child.commands.filter(c => c.action === 'click').length,1);
  const waiting=h.events.at(-1).payload;
  assert.equal(waiting.status,'aligning'); assert.equal(waiting.percent,50);
  h.tick(120); await h.flush();
  const second=child.commands.filter(c => c.action === 'click').at(-1);
  assert.notEqual(second.requestId,first.requestId);
  assert.equal(second.x,0.3); assert.equal(second.y,0.6);
  child.emitPacket({event:'click-complete',requestId:second.requestId,ok:true,dispatched:true});
  assert.equal((await result).value.dispatched,true);
  assert.equal(child.commands.filter(c => c.action === 'click').length,2);
  assert.equal(h.events.at(-1).payload.status,'step'); assert.equal(h.events.at(-1).payload.percent,50);
});

test('cancel during alignment wait does not send another click or restart the host', async () => {
  const h=setup(),child=await h.start();
  const result=h.settle(h.evaluate('hostClick({x:0.3,y:0.6})'));
  await h.flush(); const first=child.commands.find(c=>c.action==='click');
  child.emitPacket({event:'click-complete',requestId:first.requestId,ok:false,code:'WINDOW_MOVED',dispatched:false});
  await h.flush(); h.evaluate('hostClient.cancelClicks()'); h.tick(120); await h.flush();
  assert.equal((await result).error.code,'HOST_CANCELLED');
  assert.equal(child.commands.filter(c=>c.action==='click').length,1); assert.equal(h.children.length,1);
});

test('a possibly dispatched input cannot be retried even if it carries a movement code', async () => {
  for (const dispatched of [true, undefined]) {
    const h=setup(),child=await h.start();
    const result=h.settle(h.evaluate('hostClick({x:0.3,y:0.6})'));
    await h.flush(); const first=child.commands.find(c=>c.action==='click');
    child.emitPacket({event:'click-complete',requestId:first.requestId,ok:false,code:'WINDOW_MOVED',dispatched,error:'拒绝重试'});
    const response=await result;
    assert.equal(response.error.code,'WINDOW_MOVED'); assert.equal(response.error.dispatched,dispatched);
    assert.equal(child.commands.filter(c=>c.action==='click').length,1);
    assert.ok(![...h.timers.values()].some(t=>t.delay===120));
  }
});

test('host region requests preserve structured movement errors for the vision controller', async () => {
  const h=setup(),child=await h.start();
  const result=h.settle(h.evaluate("hostRequest('vision-region',pendingGeometry)"));
  await h.flush();const command=child.commands.find(c=>c.action==='vision-region');
  child.emitPacket({event:'vision-region',requestId:command.requestId,ok:false,code:'WINDOW_MOVED',dispatched:false,error:'等待对齐'});
  const response=await result;
  assert.equal(response.error.code,'WINDOW_MOVED'); assert.equal(response.error.dispatched,false);
});

test('temporary foreground refresh waits then clicks once without manual pause', async () => {
  const h=setup(),child=await h.start();h.evaluate("taskRunning=true;latestTaskProgress={status:'step',percent:50}");
  const result=h.settle(h.evaluate('hostClick({x:0.3,y:0.6})'));await h.flush();
  for(let i=0;i<3;i++){
    const command=child.commands.filter(c=>c.action==='click').at(-1);
    child.emitPacket({event:'click-complete',requestId:command.requestId,ok:false,dispatched:false,error:'请将微信操作台切换到前台，再执行操作。'});
    await h.flush();assert.equal(h.events.at(-1).payload.status,'aligning');h.tick(120);await h.flush();
  }
  const command=child.commands.filter(c=>c.action==='click').at(-1);child.emitPacket({event:'click-complete',requestId:command.requestId,ok:true,dispatched:true});
  assert.equal((await result).value.dispatched,true);assert.equal(child.commands.filter(c=>c.action==='click').length,4);assert.ok(!h.events.some(e=>e.payload.status==='paused'));assert.equal(h.events.at(-1).payload.percent,50);
});
test('foreground wait can be cancelled before input resumes',async()=>{
  const h=setup(),child=await h.start(),result=h.settle(h.evaluate('hostClick({x:.3,y:.6})'));await h.flush();const command=child.commands.find(c=>c.action==='click');
  child.emitPacket({event:'click-complete',requestId:command.requestId,ok:false,dispatched:false,error:'请将微信操作台切换到前台，再执行操作。'});await h.flush();h.evaluate('hostClient.cancelClicks()');h.tick(120);await h.flush();assert.equal((await result).error.code,'HOST_CANCELLED');assert.equal(child.commands.filter(c=>c.action==='click').length,1);
});
test('foreground message never permits replay of possibly dispatched input',async()=>{
  for(const dispatched of [true,undefined]){const h=setup(),child=await h.start(),result=h.settle(h.evaluate('hostClick({x:.3,y:.6})'));await h.flush();const command=child.commands.find(c=>c.action==='click');child.emitPacket({event:'click-complete',requestId:command.requestId,ok:false,dispatched,error:'请将微信操作台切换到前台，再执行操作。'});assert.equal((await result).error.code,'HOST_REJECTED');assert.equal(child.commands.filter(c=>c.action==='click').length,1);}
});

test('window changes during heartbeat waiting abort the account and cancel pending input', async () => {
  for (const event of ['replaced', 'undocked']) {
    const h = setup(), child = await h.start();
    child.emitPacket({ event: 'docked', docked: true, title: 'original account window', processId: 41 });
    h.evaluate("taskRunning=true;taskCancelled=false;taskHostFailure=null;latestTaskProgress={status:'heartbeat-waiting',remaining:2,completedRows:0,waitMs:300000};manualReplies=[];manualContinue=value=>manualReplies.push(value)");
    const result = h.settle(h.evaluate('hostClick({x:.3,y:.6})'));
    await h.flush();
    const click = child.commands.find(command => command.action === 'click');
    assert.ok(click, 'a previously queued input is awaiting its native acknowledgement');
    const generation = h.evaluate('hostClient.clickGeneration');
    child.emitPacket({ event, docked: event === 'replaced', title: event === 'replaced' ? 'replacement window' : '', processId: event === 'replaced' ? 42 : 0 });
    await h.flush();
    assert.equal(h.evaluate('taskCancelled'), true, event);
    assert.equal(h.evaluate('taskHostFailure.code'), 'WINDOW_REPLACED', event);
    assert.equal(h.fakeVision.cancelCalls, 1, 'OCR must be cancelled while its account is invalidated');
    assert.ok(h.evaluate('hostClient.clickGeneration') > generation);
    assert.ok(child.commands.some(command => command.action === 'cancel-click'));
    assert.deepEqual(Array.from(h.evaluate('manualReplies')), ['cancel']);
    assert.equal(h.evaluate('manualContinue'), null);
    assert.ok((await result).error, 'the old pending input must not report success');
    child.emitPacket({ event: 'click-complete', requestId: click.requestId, ok: true, dispatched: true });
    await h.evaluate("executeRegularStep({type:'click',x:.3,y:.6},{},'')");
    assert.equal(child.commands.filter(command => command.action === 'click').length, 1, 'task cancellation prevents dispatch to the changed window');
    assert.equal(h.evaluate('hostClient.pending.size'), 0);
    const failure = h.events.findLast(item => item.channel === 'task:state' && item.payload.status === 'error');
    assert.ok(failure, 'the user must see a terminal task error');
    assert.equal(failure.payload.remaining, 2);
    assert.equal(failure.payload.completedRows, 0);
  }
});

test('idle window changes do not cancel the next account task', async () => {
  for (const event of ['replaced', 'undocked']) {
    const h = setup(), child = await h.start();
    h.evaluate("taskRunning=false;taskCancelled=false;taskHostFailure=null;latestTaskProgress={status:'heartbeat-waiting'}");
    const generation = h.evaluate('hostClient.clickGeneration');
    child.emitPacket({ event, docked: event === 'replaced', title: 'idle change', processId: 42 });
    assert.equal(h.evaluate('taskCancelled'), false);
    assert.equal(h.evaluate('taskHostFailure'), null);
    assert.equal(h.fakeVision.cancelCalls, 0);
    assert.equal(h.evaluate('hostClient.clickGeneration'), generation);
    assert.ok(!h.events.some(item => item.channel === 'task:state' && item.payload.status === 'error'));
  }
});

test('ordinary popup replacement during a step preserves the existing automatic docking flow', async () => {
  const h = setup(), child = await h.start();
  h.evaluate("taskRunning=true;taskCancelled=false;taskHostFailure=null;latestTaskProgress={status:'step',remaining:1};manualReplies=[];manualContinue=value=>manualReplies.push(value)");
  const generation = h.evaluate('hostClient.clickGeneration');
  child.emitPacket({ event: 'replaced', docked: true, title: 'normal add-friend popup', processId: 42 });
  assert.equal(h.evaluate('taskCancelled'), false);
  assert.equal(h.evaluate('taskHostFailure'), null);
  assert.equal(h.fakeVision.cancelCalls, 0);
  assert.equal(h.evaluate('hostClient.clickGeneration'), generation);
  assert.deepEqual(Array.from(h.evaluate('manualReplies')), []);
  assert.equal(h.evaluate('dockState.title'), 'normal add-friend popup');
});
