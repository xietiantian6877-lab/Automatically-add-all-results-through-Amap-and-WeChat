'use strict';
// Real capture/recognition UI on an isolated copy and a disposable, bottom-marked fixture.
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
async function focusFixture(handle) {
  const code = ['import ctypes,sys', 'from ctypes import wintypes',
    'u=ctypes.WinDLL("user32"); h=int(sys.argv[1])', 'u.GetForegroundWindow.restype=wintypes.HWND',
    'u.GetWindowThreadProcessId.argtypes=[wintypes.HWND,ctypes.c_void_p]',
    'u.ShowWindow.argtypes=[wintypes.HWND,ctypes.c_int]', 'u.BringWindowToTop.argtypes=[wintypes.HWND]', 'u.SetForegroundWindow.argtypes=[wintypes.HWND]',
    'current=ctypes.windll.kernel32.GetCurrentThreadId(); foreground=u.GetWindowThreadProcessId(u.GetForegroundWindow(),None)',
    'u.AttachThreadInput(current,foreground,True)', 'u.ShowWindow(h,9); u.BringWindowToTop(h); u.SetForegroundWindow(h)',
    'u.AttachThreadInput(current,foreground,False)', 'assert u.GetForegroundWindow()==h'].join('\n');
  await new Promise((resolve, reject) => {
    const helper = spawn(path.join(ROOT, 'runtime/vision-python/python.exe'), ['-c', code, String(handle)], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let error=''; helper.stderr.on('data', c => error+=c); helper.on('error', reject); helper.on('exit', c => c===0?resolve():reject(new Error(error)));
  });
}

(async () => {
  const temp = await fs.mkdtemp(path.join(ROOT, 'work', 'isolated-capture-e2e-'));
  const report = { isolatedRoot: temp, checks: [] };
  await fs.cp(path.join(ROOT, 'src'), path.join(temp, 'src'), { recursive: true });
  const pkg = JSON.parse((await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''));
  pkg.name='ccr-capture-e2e-'+Date.now(); pkg.productName=pkg.name;
  await fs.writeFile(path.join(temp, 'package.json'), JSON.stringify(pkg));
  await fs.symlink(path.join(ROOT, 'runtime'), path.join(temp, 'runtime'), 'junction');
  const hostBuild=(await fs.readFile(path.join(temp,'src/main.js'),'utf8')).match(/const HOST_DIR = path\.join\(ROOT, 'work', 'window-host', 'bin', '([^']+)'/)[1];
  await fs.mkdir(path.join(temp,'work/window-host/bin'),{recursive:true});
  await fs.symlink(path.join(ROOT,'work/window-host/bin',hostBuild),path.join(temp,'work/window-host/bin',hostBuild),'junction');
  let source=await fs.readFile(path.join(ROOT,'work/vision-fixture.ps1'),'utf8');
  source=source.replace('$form.Controls.Add($canvas)',`$form.Controls.Add($canvas)
    $bottom = [System.Windows.Forms.Panel]::new()
    $bottom.Dock = [System.Windows.Forms.DockStyle]::Bottom
    $bottom.Height = 38
    $bottom.BackColor = [System.Drawing.Color]::Lime
    $label = [System.Windows.Forms.Label]::new()
    $label.Dock = [System.Windows.Forms.DockStyle]::Fill
    $label.Text = 'BOTTOM EDGE - FULL CAPTURE'
    $label.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
    $label.ForeColor = [System.Drawing.Color]::Black
    $bottom.Controls.Add($label)
    $form.Controls.Add($bottom)
    $bottom.BringToFront()
    $form.add_SizeChanged({ [Console]::WriteLine((@{event='size';width=$form.Width;height=$form.Height} | ConvertTo-Json -Compress)) })`);
  const fixturePath=path.join(temp,'capture-fixture.ps1'); await fs.writeFile(fixturePath,source);
  const fixture=spawn('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',['-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',fixturePath,'target'],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  const fixtureEvents=[],fixtureErrors=[]; let buffer='';
  fixture.stdout.setEncoding('utf8'); fixture.stdout.on('data',chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);try{fixtureEvents.push({at:Date.now(),...JSON.parse(line)})}catch{}}});
  fixture.stderr.on('data',chunk=>fixtureErrors.push(String(chunk)));
  let app,page;
  try {
    const ready=await poll(()=>fixtureEvents.find(e=>e.event==='ready'),'fixture ready');await focusFixture(ready.handle);
    const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
    app=await _electron.launch({executablePath:path.join(ROOT,'node_modules/electron/dist/electron.exe'),args:[temp,'--user-data-dir='+path.join(temp,'profile')],cwd:temp,env});
    page=await app.firstWindow();const pageErrors=[];page.on('pageerror',e=>pageErrors.push(e.message));
    await page.waitForFunction(()=>typeof smartMacro==='object'&&typeof window.ccr?.captureVisionImage==='function');
    await page.evaluate(()=>{window.__dockEvents=[];window.ccr.onDock(e=>window.__dockEvents.push(e));});
    await page.evaluate(()=>syncDock());await page.evaluate(handle=>window.ccr.dockWindow({handle,autoReplace:false}),ready.handle);
    await page.waitForFunction(()=>window.__dockEvents.some(e=>e.docked));
    const mainHandle=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readBigUInt64LE(0).toString());
    async function geometry(){return page.evaluate(()=>{const r=document.querySelector('#dockSlot').getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,scale:devicePixelRatio}})}
    async function imageInfo(dataUrl){return page.evaluate(async dataUrl=>{const img=new Image();img.src=dataUrl;await img.decode();const c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;const ctx=c.getContext('2d');ctx.drawImage(img,0,0);return {width:c.width,height:c.height,bottomPixels:[...ctx.getImageData(24,c.height-15,1,1).data],bottomUpperPixels:[...ctx.getImageData(24,c.height-35,1,1).data]};},dataUrl)}
    async function observe(){await page.evaluate(()=>{window.__previewSamples=[];clearInterval(window.__previewTimer);window.__previewTimer=setInterval(()=>{const r=document.querySelector('#dockSlot').getBoundingClientRect();window.__previewSamples.push({active:!document.querySelector('#visionPreviewStatus').hidden,notice:document.querySelector('#visionTestNotice').textContent,x:r.x,y:r.y,width:r.width,height:r.height});},10);});}
    async function samples(){return page.evaluate(()=>{clearInterval(window.__previewTimer);return window.__previewSamples.filter(s=>s.active)});}
    function assertStable(list,before,label){assert.ok(list.length,label+' must show live status');for(const s of list)for(const k of ['x','y','width','height'])assert.equal(s[k],before[k],label+' changed dock '+k);}
    function assertBottom(info){assert.deepEqual(info.bottomPixels,[0,255,0,255]);assert.deepEqual(info.bottomUpperPixels,[0,255,0,255]);}
    for(const size of [{width:1400,height:900}]){
      await app.evaluate(({BrowserWindow},size)=>{const w=BrowserWindow.getAllWindows()[0];w.setBounds({x:20,y:20,...size});w.show();},size);
      await focusFixture(mainHandle);await delay(200);await page.evaluate(()=>syncDock());await delay(120);
      const before=await geometry();const baseline=await page.evaluate(()=>window.ccr.captureVisionImage());const baselineInfo=await imageInfo(baseline.dataUrl);
      report.baseline={viewport:size,dockBefore:before,image:baselineInfo,path:path.join(temp,baseline.path)};
      await fs.writeFile(path.join(temp,'baseline-metadata.json'),JSON.stringify(report.baseline,null,2));assertBottom(baselineInfo);
      assert.equal(baselineInfo.width,Math.round(before.width*before.scale));assert.equal(baselineInfo.height,Math.round(before.height*before.scale));
      await page.locator('#insertVision').click();await page.waitForFunction(()=>!document.querySelector('#visionDialog').hidden);
      await page.locator('[name=targetMode]').selectOption('region');
      await observe();await page.locator('#visionTargetCapture').click();
      await page.waitForFunction(()=>!document.querySelector('#visionPreviewStatus').hidden);await page.waitForFunction(()=>!document.querySelector('#visionClose').disabled,null,{timeout:15000});
      const captureError=await page.evaluate(()=>document.querySelector('#visionTargetImage').hidden?document.querySelector('#visionResult').textContent:null);
      assert.equal(captureError,null,captureError||'Capture returned without an image');
      const captureSamples=await samples();assertStable(captureSamples,before,'capture notice');
      const captureUrl=await page.locator('#visionTargetImage').getAttribute('src');const capturedInfo=await imageInfo(captureUrl);
      await fs.writeFile(path.join(temp,`captured-${size.width}x${size.height}.png`),Buffer.from(captureUrl.split(',')[1],'base64'));
      await fs.writeFile(path.join(temp,'capture-metadata.json'),JSON.stringify(capturedInfo,null,2));assertBottom(capturedInfo);assert.deepEqual(capturedInfo,baselineInfo);
      await page.locator('#visionClose').click();await page.waitForFunction(()=>document.querySelector('#visionDialog').hidden);await delay(120);
      const after=await geometry();assert.deepEqual(after,before);assert.equal(fixtureEvents.filter(e=>e.event==='input').length,0);
      report.checks.push({viewport:size,dockBefore:before,baseline:baselineInfo,captured:capturedInfo,captureActiveSamples:captureSamples.length,dockAfter:after,bottomIncluded:true});
    }
    assert.deepEqual(pageErrors,[]);assert.equal((await page.evaluate(()=>window.ccr.getState())).batches.length,0);
    report.result='PASS';console.log(JSON.stringify(report,null,2));
  }catch(error){report.result='FAIL';report.error=error.stack;report.fixtureErrors=fixtureErrors;report.fixtureEvents=fixtureEvents;if(page)report.ui=await page.evaluate(()=>{const samples=window.__previewSamples||[];clearInterval(window.__previewTimer);return {result:document.querySelector('#visionResult')?.textContent,sampleCount:samples.length,activeSamples:samples.filter(s=>s.active).length,distinctBounds:[...new Set(samples.map(s=>JSON.stringify({x:s.x,y:s.y,width:s.width,height:s.height})))],notice:document.querySelector('#visionTestNotice')?.textContent}}).catch(()=>null);console.error(JSON.stringify(report,null,2));throw error;}
  finally{await fs.writeFile(path.join(temp,'test-report.json'),JSON.stringify(report,null,2));if(app)await app.close();fixture.kill();}
})().catch(error=>{console.error(error.message);process.exitCode=1;});
