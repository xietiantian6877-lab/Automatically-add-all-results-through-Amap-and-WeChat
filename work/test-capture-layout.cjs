'use strict';
// Hidden isolated renderer layout probe; no native window embedding, desktop capture, or input.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const fixtureRoot = process.argv.includes('--before') ? path.join(root, 'work/backup-capture-layout-20260929-183542') : path.join(root, 'src');
if (!process.versions.electron) {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const child = require('node:child_process').spawn(require('../node_modules/electron'), [__filename, ...process.argv.slice(2)], { env, windowsHide: true, stdio: 'inherit' });
  child.on('exit', code => process.exit(code ?? 1));
} else {
  const { app, BrowserWindow } = require('electron');
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'ccr-layout-probe-')));
  app.disableHardwareAcceleration();
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, width: 1200, height: 1000, webPreferences: { backgroundThrottling: false } });
    try {
      let html = fs.readFileSync(path.join(fixtureRoot, 'index.html'), 'utf8');
      html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
      html = html.replace(/<link rel="stylesheet" href="([^"]+)">/g, (_, name) => `<style>${fs.readFileSync(fs.existsSync(path.join(fixtureRoot, name))?path.join(fixtureRoot, name):path.join(root, 'src', name), 'utf8')}</style>`);
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
      await win.webContents.executeJavaScript('window.requestAnimationFrame=callback=>setTimeout(callback,0);\n'+fs.readFileSync(path.join(fixtureRoot, 'smart-macro-ui.js'), 'utf8') + '\n;void 0;');
      const results = [];
      for (const [width, height] of [[1200, 1000], [1680, 980], [1366, 768], [1100, 720]]) {
        win.setContentSize(width, height);
        await win.webContents.executeJavaScript(`(async()=>{const started=Date.now();while(innerWidth!==${width}||innerHeight!==${height}){if(Date.now()-started>4000)throw new Error('Renderer did not reach requested viewport '+innerWidth+'x'+innerHeight);await new Promise(resolve=>setTimeout(resolve,25));}})()`);
        results.push(await win.webContents.executeJavaScript(`(${async function () {
          const q = selector => document.querySelector(selector);
          const sample = () => {
            const rect = selector => { const r = q(selector).getBoundingClientRect(); return { x:r.x, y:r.y, width:r.width, height:r.height }; };
            return { viewport:{width:innerWidth,height:innerHeight}, dock:rect('#dockSlot'), toolbar:rect('.vision-toolbar'), notice:rect('#visionTestNotice'), cancel:rect('#cancelVisionTest'), noticeHidden:q('#visionTestNotice').hidden, cancelHidden:q('#cancelVisionTest').hidden };
          };
          const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const canvas = document.createElement('canvas'); canvas.width=600;canvas.height=400;
          const asset = {path:'data/vision-assets/fake.png',name:'mock',width:600,height:400,dataUrl:canvas.toDataURL()};
          let captureAt, testAt;
          window.ccr = {
            setVisionEditorOpen:async()=>{}, previewVisionImage:async()=>asset, importVisionImage:async()=>asset,
            captureVisionImage:async()=>{captureAt=sample();return asset;},
            testVisionStep:async()=>{testAt=sample();return {matched:true,score:1,attempts:1,hits:1,targetResult:{matched:true,score:1}};},
            cancelVisionTest:async()=>{}
          };
          const existing = {id:'probe',type:'vision',template:asset,targetImage:asset,target:{x:.5,y:.5},targetMode:'region',matchMode:'image',threshold:.85,maxAttempts:1,confirmations:1,intervalMs:100,delayMs:0,onFound:{action:'left'},onNotFound:{action:'skip'}};
          const ui=window.createSmartMacroUi({getSteps:()=>[existing],setSteps(){},isLocked:()=>false,refreshLocks(){},newId:()=> 'new',esc:String,toast(){},humanMessage:error=>error?.message||String(error),saveNow:async()=>{}});
          await ui.open(0,true);await paint();
          const before=sample();
          await q('#visionTargetCapture').onclick();await paint();
          const afterCapture=sample();
          await ui.close();await ui.open(0,true);await paint();
          await q('#visionTest').onclick();await paint();
          const afterTest=sample();
          await ui.close();
          return {before,captureAt,afterCapture,testAt,afterTest,captureHeightDelta:captureAt.dock.height-before.dock.height,testHeightDelta:testAt.dock.height-before.dock.height,restoredAfterCapture:afterCapture.dock.height===before.dock.height,restoredAfterTest:afterTest.dock.height===before.dock.height};
        }.toString()})()`));
      }
      const before = process.argv.includes('--before');
      for (const result of results) {
        for (const key of ['afterCapture','afterTest']) assert.deepEqual(result[key].dock,result.before.dock,`${key}: dock must return to the exact same rectangle`);
        if (!before) for (const key of ['captureAt','testAt']) {
          assert.deepEqual(result[key].dock,result.before.dock,`${key}: preview must not change dock geometry`);
          assert.equal(result[key].noticeHidden,false); assert.equal(result[key].cancelHidden,false);
          assert.ok(result[key].notice.height>0&&result[key].cancel.height>0);
          assert.ok(result[key].notice.y+result[key].notice.height<=result[key].dock.y,'notice must remain above dock');
          assert.ok(result[key].cancel.y+result[key].cancel.height<=result[key].dock.y,'cancel must remain above dock');
        }
      }
      fs.writeFileSync(path.join(__dirname,before?'capture-layout-before.json':'capture-layout-after.json'),JSON.stringify({fixture:fixtureRoot,results},null,2));
      process.stdout.write(JSON.stringify({mockedOnly:true,fixture:fixtureRoot,passed:true,results:results.map(r=>({viewport:r.before.viewport,before:r.before.dock,capture:r.captureAt.dock,test:r.testAt.dock,captureHeightDelta:r.captureHeightDelta,testHeightDelta:r.testHeightDelta,restoredAfterCapture:r.restoredAfterCapture,restoredAfterTest:r.restoredAfterTest}))},null,2)+'\n');
      app.exit(0);
    } catch(error) { process.stderr.write(error.stack+'\n');app.exit(1); }
  });
}
