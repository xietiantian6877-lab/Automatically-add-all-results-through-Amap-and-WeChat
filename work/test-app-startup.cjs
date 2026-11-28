// Startup smoke check: opens and closes the editor, performs no WeChat actions.
const path = require('node:path');
const assert = require('node:assert/strict');
const { _electron } = require('C:/Users/o/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const root = path.resolve(__dirname, '..');
(async () => {
  const environment = { ...process.env }; delete environment.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ executablePath: path.join(root, 'node_modules/electron/dist/electron.exe'), args: [root], cwd: root, env: environment });
  try {
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.waitForFunction(() => typeof window.ccr?.importVisionImage === 'function' && typeof smartMacro?.open === 'function');
    const before = await page.evaluate(async () => { const s = await window.ccr.getState(); return { rows: s.batches.reduce((n,b) => n + b.rows.length, 0), batches: s.batches.length, steps: s.recording.length, groups: s.recordGroups.length }; });
    await page.locator('#insertVision').click();
    await page.waitForFunction(() => !document.querySelector('#visionDialog').hidden);
    assert.equal(await page.locator('#visionTitle').isVisible(), true);
    await page.locator('#visionClose').click();
    await page.waitForFunction(() => document.querySelector('#visionDialog').hidden);
    await page.waitForFunction(() => !document.querySelector('#insertVision').disabled);
    assert.equal(await page.locator('#insertVision').isEnabled(), true);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1100, 720));
    await page.waitForTimeout(150);
    const bounds = await page.evaluate(() => {
      const r = document.querySelector('#cancelRun').getBoundingClientRect();
      return { right: r.right, bottom: r.bottom, width: innerWidth, height: innerHeight };
    });
    assert.ok(bounds.right <= bounds.width && bounds.bottom <= bounds.height, '最小窗口的取消执行按钮必须完整可见：' + JSON.stringify(bounds));
    const after = await page.evaluate(async () => { const s = await window.ccr.getState(); return { rows: s.batches.reduce((n,b) => n + b.rows.length, 0), batches: s.batches.length, steps: s.recording.length, groups: s.recordGroups.length }; });
    assert.deepEqual(after, before);
    assert.deepEqual(errors, []);
    console.log('实际应用启动、preload 接口、原生编辑器开关和已有数据数量检查通过。');
  } finally { await app.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
