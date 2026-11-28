'use strict';
// Isolated real-app tests. Every synthetic mouse event targets our own WinForms fixture.
// Run only after the desktop test slot is explicitly released by the coordinating agent.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { _electron } = require('C:/Users/o/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const ROOT = path.resolve(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function poll(get, label, timeout = 10000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { const value = await get(); if (value) return value; await delay(20); }
  throw new Error('Timed out: ' + label);
}
async function focusFixtureWindow(handle) {
  const script = [
    'import ctypes,sys', 'from ctypes import wintypes',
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
    'assert u.GetForegroundWindow()==h, "Own fixture window was not activated"',
  ].join('\n');
  await new Promise((resolve, reject) => {
    const helper = spawn(path.join(ROOT, 'runtime/vision-python/python.exe'), ['-c', script, String(handle)], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let error = ''; helper.stderr.on('data', chunk => error += chunk);
    helper.on('error', reject); helper.on('exit', code => code === 0 ? resolve() : reject(new Error(error)));
  });
}
function assertLocation(input) {
  const expectedX = input.rectX + Math.round((input.rectWidth - 1) * .67);
  const expectedY = input.rectY + Math.round((input.rectHeight - 1) * .65);
  assert.ok(Math.abs(input.screenX - expectedX) <= 2 && Math.abs(input.screenY - expectedY) <= 2,
    'Click must use current physical window geometry: ' + JSON.stringify({ input, expectedX, expectedY }));
}

(async () => {
  const temp = await fs.mkdtemp(path.join(ROOT, 'work', 'isolated-alignment-e2e-'));
  const report = { isolatedRoot: temp, checks: [] };
  await fs.cp(path.join(ROOT, 'src'), path.join(temp, 'src'), { recursive: true });
  const pkg = JSON.parse((await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''));
  pkg.name = 'ccr-alignment-e2e-' + Date.now(); pkg.productName = pkg.name;
  await fs.writeFile(path.join(temp, 'package.json'), JSON.stringify(pkg, null, 2));
  await fs.symlink(path.join(ROOT, 'runtime'), path.join(temp, 'runtime'), 'junction');
  await fs.mkdir(path.join(temp, 'work', 'window-host', 'bin'), { recursive: true });
  await fs.symlink(path.join(ROOT, 'work', 'window-host', 'bin', 'alignment-fix'), path.join(temp, 'work', 'window-host', 'bin', 'alignment-fix'), 'junction');
  const fixtureOriginal = await fs.readFile(path.join(ROOT, 'work/vision-fixture.ps1'), 'utf8');
  const fixtureSource = fixtureOriginal.replaceAll("event='input';left=", "event='input';screenX=[System.Windows.Forms.Cursor]::Position.X;screenY=[System.Windows.Forms.Cursor]::Position.Y;rectX=$form.DesktopBounds.X;rectY=$form.DesktopBounds.Y;rectWidth=$form.DesktopBounds.Width;rectHeight=$form.DesktopBounds.Height;left=");
  assert.notEqual(fixtureSource, fixtureOriginal, 'Fixture input instrumentation anchor must exist');
  const fixturePath = path.join(temp, 'alignment-fixture.ps1'); await fs.writeFile(fixturePath, fixtureSource);
  const fixture = spawn('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', fixturePath, 'target'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const fixtureEvents = [], input = [], fixtureErrors = []; let buffer = '';
  fixture.stdout.setEncoding('utf8');
  fixture.stdout.on('data', chunk => {
    buffer += chunk; let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try { const event = { at: Date.now(), ...JSON.parse(line) }; fixtureEvents.push(event); if (event.event === 'input') input.push(event); } catch {}
    }
  });
  fixture.stderr.on('data', chunk => fixtureErrors.push(String(chunk)));
  let app, page;
  try {
    const ready = await poll(() => fixtureEvents.find(e => e.event === 'ready'), 'fixture ready');
    await focusFixtureWindow(ready.handle);
    const environment = { ...process.env }; delete environment.ELECTRON_RUN_AS_NODE;
    app = await _electron.launch({ executablePath: path.join(ROOT, 'node_modules/electron/dist/electron.exe'), args: [temp, '--user-data-dir=' + path.join(temp, 'profile')], cwd: temp, env: environment });
    page = await app.firstWindow(); const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.waitForFunction(() => typeof window.ccr?.runTasks === 'function' && typeof smartMacro === 'object');
    const baseBounds = await app.evaluate(({ BrowserWindow, screen }) => {
      const w = BrowserWindow.getAllWindows()[0], area = screen.getPrimaryDisplay().workArea;
      const bounds = { x: area.x + 25, y: area.y + 25, width: Math.min(1300, area.width - 170), height: Math.min(830, area.height - 130) };
      w.setBounds(bounds); w.show(); w.focus(); return bounds;
    });
    await page.evaluate(() => { window.__dockEvents = []; window.__taskEvents = []; window.ccr.onDock(e => window.__dockEvents.push(e)); window.ccr.onTask(e => window.__taskEvents.push(e)); });
    await page.evaluate(() => syncDock());
    await app.evaluate(() => {
      global.__alignmentMessages = []; global.__alignmentBuffer = '';
      const child = process._getActiveHandles().find(x => x.constructor.name === 'ChildProcess' && x.spawnargs?.some(a => /GlxtWindowHost/.test(a)));
      if (!child) throw new Error('Native host process not found');
      if (!child.spawnargs.some(a => /alignment-fix/.test(a))) throw new Error('App is not configured for alignment-fix');
      child.stdout.on('data', chunk => {
        global.__alignmentBuffer += chunk; let end;
        while ((end = global.__alignmentBuffer.indexOf('\n')) >= 0) {
          const line = global.__alignmentBuffer.slice(0, end); global.__alignmentBuffer = global.__alignmentBuffer.slice(end + 1);
          try { global.__alignmentMessages.push({ at: Date.now(), ...JSON.parse(line) }); } catch {}
        }
      });
    });
    await page.evaluate(handle => window.ccr.dockWindow({ handle, autoReplace: false }), ready.handle);
    await page.waitForFunction(() => window.__dockEvents.some(e => e.docked));
    const mainHandle = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readBigUInt64LE(0).toString());
    await focusFixtureWindow(mainHandle); await delay(200);
    async function startRun() {
      await page.evaluate(() => {
        window.__taskEvents = []; window.__runResult = null; window.__runError = null;
        window.ccr.runTasks({ rows: [{ 商户名称: 'Alignment fixture', 平台展示电话: '00000000000' }], steps: [{ type: 'click', id: 'c', x: .67, y: .65, delayMs: 0 }], skipSteps: [], autoCount: 1, manualLast: false, background: false })
          .then(result => { window.__runResult = result; }, error => { window.__runError = error.message; });
      });
    }
    async function finishRun(name, initialInputs) {
      await page.waitForFunction(() => window.__runResult || window.__runError, null, { timeout: 15000 });
      const state = await page.evaluate(() => ({ result: window.__runResult, error: window.__runError, events: window.__taskEvents, percent: document.querySelector('#macroProgressPercent').textContent }));
      assert.equal(state.error, null, JSON.stringify(state)); assert.deepEqual(state.result, { cancelled: false, remaining: 0 });
      await poll(() => input.length > initialInputs, name + ' fixture input'); await delay(80);
      assert.equal(input.length, initialInputs + 1, 'Exactly one click per completed action'); assertLocation(input.at(-1));
      assert.equal(state.events.at(-1).status, 'complete'); assert.equal(state.percent, '100%');
      report.checks.push({ name, click: input.at(-1), taskStatuses: state.events.map(e => e.status), result: state.result });
      return input.at(-1);
    }
    await startRun(); const baseline = await finishRun('initial aligned click', 0);
    await app.evaluate(({ BrowserWindow }, base) => BrowserWindow.getAllWindows()[0].setBounds({ ...base, x: base.x + 65, y: base.y + 45 }), baseBounds);
    await startRun(); const moved = await finishRun('parent moved immediately before click', 1);
    assert.ok(moved.screenX !== baseline.screenX || moved.screenY !== baseline.screenY, 'Moved click must use new screen coordinates');
    await app.evaluate(({ BrowserWindow }, base) => BrowserWindow.getAllWindows()[0].setBounds({ ...base, x: base.x + 65, y: base.y + 45, width: base.width - 90, height: base.height - 60 }), baseBounds);
    await page.evaluate(() => syncDock()); await startRun();
    const resized = await finishRun('parent resized immediately before click', 2);
    assert.ok(resized.rectWidth !== moved.rectWidth || resized.rectHeight !== moved.rectHeight, 'Resize must change target dimensions');
    async function setTemporaryGeometryConstraint(active) {
      await page.evaluate(async active => {
        const slot = document.querySelector('#dockSlot');
        if (active) {
          const r = slot.getBoundingClientRect();
          slot.style.flex = '0 0 ' + r.height + 'px'; slot.style.height = r.height + 'px';
          await new Promise(resolve => setTimeout(resolve, 100));
          const stable = slot.getBoundingClientRect();
          window.__alignmentActualBounds = { x: stable.x, y: stable.y, width: stable.width, height: stable.height, scale: devicePixelRatio };
          // Native top-level window dimensions are bounded by Windows. This creates a real,
          // temporary mismatch in the disposable fixture without mocking host responses.
          await window.ccr.syncDock({ ...window.__alignmentActualBounds, width: 100000 });
        } else await window.ccr.syncDock(window.__alignmentActualBounds);
      }, active);
    }
    await setTemporaryGeometryConstraint(true); await startRun();
    await page.waitForFunction(() => window.__taskEvents.some(e => e.status === 'aligning'), null, { timeout: 4000 });
    assert.equal(input.length, 3, 'Waiting for geometry must not dispatch an early click');
    await setTemporaryGeometryConstraint(false);
    await finishRun('temporary geometry drift waits then clicks once', 3);
    await setTemporaryGeometryConstraint(true); await startRun();
    await page.waitForFunction(() => window.__taskEvents.some(e => e.status === 'aligning'), null, { timeout: 4000 });
    const inputsBeforeCancel = input.length;
    await page.evaluate(() => window.ccr.cancelTasks());
    await page.waitForFunction(() => window.__runResult || window.__runError, null, { timeout: 3000 });
    await delay(250);
    const cancelled = await page.evaluate(() => ({ result: window.__runResult, error: window.__runError, events: window.__taskEvents }));
    assert.equal(cancelled.error, null); assert.equal(cancelled.result.cancelled, true);
    assert.equal(input.length, inputsBeforeCancel, 'Cancellation while aligning must not inject a mouse event');
    assert.equal(input.length, 4, 'Waiting for alignment must not inject an early mouse event');
    report.checks.push({ name: 'cancel during alignment sends no input', result: cancelled.result, taskStatuses: cancelled.events.map(e => e.status) });
    await setTemporaryGeometryConstraint(false);
    await startRun(); await finishRun('new action still works after alignment cancellation', 4);
    report.nativeAlignmentEvents = await app.evaluate(() => global.__alignmentMessages.filter(e => e.code === 'WINDOW_MOVED'));
    assert.deepEqual(pageErrors, []); report.result = 'PASS';
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    report.result = 'FAIL'; report.error = error.stack; report.input = input; report.fixtureErrors = fixtureErrors;
    if (app) report.nativeMessages = await app.evaluate(() => global.__alignmentMessages).catch(() => null);
    if (page) report.taskState = await page.evaluate(() => ({ result: window.__runResult, error: window.__runError, events: window.__taskEvents })).catch(() => null);
    console.error(JSON.stringify(report, null, 2)); throw error;
  } finally {
    await fs.writeFile(path.join(temp, 'test-report.json'), JSON.stringify(report, null, 2));
    if (app) { await app.evaluate(() => clearInterval(global.__alignmentTimer)).catch(() => {}); await app.close(); }
    fixture.kill();
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
