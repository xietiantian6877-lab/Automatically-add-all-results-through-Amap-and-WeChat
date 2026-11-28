'use strict';
// Exercise the real app, native client, and bundled host against our own fixture only.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { _electron } = require('C:/Users/o/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const ROOT = path.resolve(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function poll(get, label, timeout = 10000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { const value = await get(); if (value) return value; await delay(25); }
  throw new Error('Timed out: ' + label);
}

async function focusOwnedWindow(handle) {
  const script = [
    'import ctypes,sys,time',
    'from ctypes import wintypes',
    'u=ctypes.WinDLL("user32"); h=int(sys.argv[1])',
    'u.GetForegroundWindow.restype=wintypes.HWND',
    'u.GetWindowThreadProcessId.argtypes=[wintypes.HWND,ctypes.c_void_p]',
    'u.ShowWindow.argtypes=[wintypes.HWND,ctypes.c_int]',
    'u.BringWindowToTop.argtypes=[wintypes.HWND]',
    'u.SetForegroundWindow.argtypes=[wintypes.HWND]',
    'current=ctypes.windll.kernel32.GetCurrentThreadId(); foreground=u.GetWindowThreadProcessId(u.GetForegroundWindow(),None)',
    'u.AttachThreadInput(current,foreground,True)',
    'u.ShowWindow(h,9); u.BringWindowToTop(h); u.SetForegroundWindow(h)',
    'u.AttachThreadInput(current,foreground,False)',
    'assert u.GetForegroundWindow()==h, "Own app could not be activated"',
  ].join('\n');
  await new Promise((resolve, reject) => {
    const helper = spawn(path.join(ROOT, 'runtime/vision-python/python.exe'), ['-c', script, String(handle)], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let error = ''; helper.stderr.on('data', chunk => error += chunk);
    helper.on('error', reject); helper.on('exit', code => code === 0 ? resolve() : reject(new Error(error)));
  });
}

(async () => {
  const temp = await fs.mkdtemp(path.join(ROOT, 'work', 'isolated-click-e2e-'));
  const report = { isolatedRoot: temp, checks: [] };
  await fs.cp(path.join(ROOT, 'src'), path.join(temp, 'src'), { recursive: true });
  const pkg = JSON.parse((await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''));
  pkg.name = 'ccr-click-e2e-' + Date.now(); pkg.productName = pkg.name;
  await fs.writeFile(path.join(temp, 'package.json'), JSON.stringify(pkg, null, 2));
  await fs.symlink(path.join(ROOT, 'runtime'), path.join(temp, 'runtime'), 'junction');
  await fs.mkdir(path.join(temp, 'work', 'window-host', 'bin'), { recursive: true });
  const hostBuild = (await fs.readFile(path.join(temp, 'src/main.js'), 'utf8')).match(/const HOST_DIR = path\.join\(ROOT, 'work', 'window-host', 'bin', '([^']+)'/)[1];
  await fs.symlink(path.join(ROOT, 'work', 'window-host', 'bin', hostBuild), path.join(temp, 'work', 'window-host', 'bin', hostBuild), 'junction');
  const input = [], fixtureEvents = [], fixtureErrors = [];
  const fixture = spawn('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'work/vision-fixture.ps1'), 'target'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  fixture.stdout.setEncoding('utf8');
  fixture.stdout.on('data', chunk => {
    buffer += chunk; let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try { const event = JSON.parse(line); fixtureEvents.push(event); if (event.event === 'input') input.push({ at: Date.now(), ...event }); } catch {}
    }
  });
  fixture.stderr.on('data', chunk => fixtureErrors.push(String(chunk)));
  let app;
  try {
    const ready = await poll(() => fixtureEvents.find(e => e.event === 'ready'), 'fixture ready');
    // Node's windowsHide suppresses WinForms' first ShowWindow call as well as its console.
    // Show only the handle returned by our own fixture, after that startup call has finished.
    await new Promise((resolve, reject) => {
      const show = spawn(path.join(ROOT, 'runtime/vision-python/python.exe'), ['-c', 'import ctypes,sys; u=ctypes.WinDLL("user32"); u.ShowWindow.argtypes=[ctypes.c_void_p,ctypes.c_int]; u.ShowWindow(int(sys.argv[1]),9)', ready.handle], { windowsHide: true, stdio: 'ignore' });
      show.on('error', reject); show.on('exit', code => code === 0 ? resolve() : reject(new Error('Fixture restore failed')));
    });
    const environment = { ...process.env }; delete environment.ELECTRON_RUN_AS_NODE;
    app = await _electron.launch({ executablePath: path.join(ROOT, 'node_modules/electron/dist/electron.exe'), args: [temp, '--user-data-dir=' + path.join(temp, 'profile')], cwd: temp, env: environment });
    const page = await app.firstWindow();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.waitForFunction(() => typeof window.ccr?.runTasks === 'function' && typeof smartMacro === 'object');
    await app.evaluate(({ BrowserWindow, screen }) => {
      const w = BrowserWindow.getAllWindows()[0], area = screen.getPrimaryDisplay().workArea;
      w.setBounds({ x: area.x + 10, y: area.y + 10, width: Math.min(1400, area.width - 20), height: Math.min(900, area.height - 20) });
      w.show(); w.focus();
    });
    await page.evaluate(() => { window.__dockEvents = []; window.__taskEvents = []; window.__recordEvents = []; window.ccr.onDock(e => window.__dockEvents.push(e)); window.ccr.onTask(e => window.__taskEvents.push(e)); window.ccr.onRecord(e => window.__recordEvents.push(e)); });
    await page.evaluate(() => syncDock());
    report.hostBeforeDock = await app.evaluate(() => process._getActiveHandles().filter(x => x.constructor.name === 'ChildProcess').map(x => ({ pid: x.pid, args: x.spawnargs, exitCode: x.exitCode, killed: x.killed })));
    await page.evaluate(handle => window.ccr.dockWindow({ handle, autoReplace: false }), ready.handle);
    await page.waitForFunction(() => window.__dockEvents.some(e => e.docked), null, { timeout: 10000 });
    const mainHandle = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readBigUInt64LE(0).toString());
    await focusOwnedWindow(mainHandle);
    await delay(250);
    const start = Date.now();
    const result = await page.evaluate(() => window.ccr.runTasks({ rows: [{ 商户名称: 'Disposable click fixture', 平台展示电话: '00000000000' }], steps: [{ type: 'click', id: 'c', x: .67, y: .65, delayMs: 0 }], skipSteps: [], autoCount: 1, manualLast: false, background: false }));
    await poll(() => input.length >= 1, 'task fixture click');
    await page.waitForFunction(() => window.__taskEvents.some(e => e.status === 'complete'));
    const progress = await page.evaluate(() => ({ events: window.__taskEvents, percent: document.querySelector('#macroProgressPercent').textContent, remaining: document.querySelector('#remaining').textContent, width: document.querySelector('#macroProgressFill').style.width }));
    assert.deepEqual(result, { cancelled: false, remaining: 0 });
    assert.equal(input.length, 1); assert.equal(input[0].left, 1);
    assert.equal(progress.events.at(-1).status, 'complete'); assert.equal(progress.events.at(-1).percent, 100);
    assert.equal(progress.events.at(-1).remaining, 0); assert.equal(progress.percent, '100%'); assert.equal(progress.width, '100%');
    assert.ok(!progress.events.some(e => e.status === 'error'));
    report.checks.push({ name: 'real main task click and completion', elapsedMs: Date.now() - start, result, input: input[0], progress: { percent: progress.percent, remaining: progress.remaining, width: progress.width } });

    await page.evaluate(() => window.ccr.startRecording({ target: 'main' }));
    const overlay = await poll(() => app.windows().find(w => w.url().endsWith('calibration.html')), 'record overlay');
    await overlay.waitForFunction(() => typeof window.calibration?.recordPoint === 'function');
    const recordStart = Date.now();
    const recorded = await overlay.evaluate(() => window.calibration.recordPoint({ x: .67, y: .65 }));
    assert.equal(recorded, true);
    await poll(() => input.length >= 2, 'record forwarding fixture click');
    assert.equal(input.length, 2); assert.equal(input[1].left, 2);
    const overlayState = await app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('calibration.html'));
      return { visible: w?.isVisible(), destroyed: w?.isDestroyed() };
    });
    assert.equal(overlayState.visible, true);
    const steps = await page.evaluate(() => window.ccr.stopRecording());
    assert.equal(steps.length, 1); assert.equal(steps[0].type, 'click'); assert.equal(steps[0].x, .67); assert.equal(steps[0].y, .65);
    report.checks.push({ name: 'record overlay forwarding and saving', elapsedMs: Date.now() - recordStart, input: input[1], overlayRestored: overlayState.visible, steps });
    assert.deepEqual(pageErrors, []);
    assert.equal((await page.evaluate(() => window.ccr.getState())).batches.length, 0);
    report.result = 'PASS'; report.fixtureErrors = fixtureErrors;
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    report.result = 'FAIL'; report.error = error.stack; report.input = input; report.fixtureErrors = fixtureErrors;
    if (app) {
      report.hostAtError = await app.evaluate(() => process._getActiveHandles().filter(x => x.constructor.name === 'ChildProcess').map(x => ({ pid: x.pid, args: x.spawnargs, exitCode: x.exitCode, killed: x.killed }))).catch(() => null);
      report.pageAtError = await app.windows()[0]?.evaluate(async () => ({ docks: window.__dockEvents, tasks: window.__taskEvents, slot: document.querySelector('#dockSlot')?.getBoundingClientRect().toJSON(), windows: await window.ccr.listWindows() })).catch(() => null);
      report.fixtureEvents = fixtureEvents;
    }
    console.error(JSON.stringify(report, null, 2)); throw error;
  } finally {
    await fs.writeFile(path.join(temp, 'test-report.json'), JSON.stringify(report, null, 2));
    if (app) await app.close();
    fixture.kill();
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
