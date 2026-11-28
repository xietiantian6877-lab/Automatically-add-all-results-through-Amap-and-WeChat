'use strict';
// Physical clicks target only the overlay and WinForms fixture owned by this isolated test.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),{spawn}=require('node:child_process');
const {_electron}=require('C:/Users/o/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const ROOT=path.resolve(__dirname,'..'),delay=ms=>new Promise(r=>setTimeout(r,ms));
const fixed=process.argv.includes('--verify-fixed');
const SOURCE=fixed?ROOT:path.join(ROOT,'work/record-focus-baseline-20260929');
async function poll(get,label,timeout=10000){const until=Date.now()+timeout;while(Date.now()<until){const value=await get();if(value)return value;await delay(25)}throw new Error('Timed out: '+label)}
async function python(code,args=[]){return new Promise((resolve,reject)=>{const p=spawn(path.join(ROOT,'runtime/vision-python/python.exe'),['-c',code,...args.map(String)],{windowsHide:true,stdio:['ignore','pipe','pipe']});let out='',err='';p.stdout.on('data',c=>out+=c);p.stderr.on('data',c=>err+=c);p.on('error',reject);p.on('exit',c=>c===0?resolve(out):reject(new Error(err||out)));})}
async function focusOwned(handle){await python(['import ctypes,sys','from ctypes import wintypes','u=ctypes.WinDLL("user32"); h=int(sys.argv[1])','u.GetForegroundWindow.restype=wintypes.HWND','u.GetWindowThreadProcessId.argtypes=[wintypes.HWND,ctypes.c_void_p]','u.ShowWindow.argtypes=[wintypes.HWND,ctypes.c_int]','u.BringWindowToTop.argtypes=[wintypes.HWND]','u.SetForegroundWindow.argtypes=[wintypes.HWND]','current=ctypes.windll.kernel32.GetCurrentThreadId(); fg=u.GetWindowThreadProcessId(u.GetForegroundWindow(),None)','u.AttachThreadInput(current,fg,True)','u.ShowWindow(h,9); u.BringWindowToTop(h); u.SetForegroundWindow(h)','u.AttachThreadInput(current,fg,False)','assert u.GetForegroundWindow()==h'].join('\n'),[handle]);}
async function physicalOverlayClick(handles){
  const code=`import ctypes,sys,time,json,threading
from ctypes import wintypes
u=ctypes.WinDLL('user32',use_last_error=True)
main,fixture,overlay=map(int,sys.argv[1:4]); known={main:'main',fixture:'fixture',overlay:'overlay'}
u.GetForegroundWindow.restype=wintypes.HWND
u.GetAncestor.argtypes=[wintypes.HWND,wintypes.UINT]; u.GetAncestor.restype=wintypes.HWND
u.GetWindowRect.argtypes=[wintypes.HWND,ctypes.POINTER(wintypes.RECT)]
u.IsWindowVisible.argtypes=[wintypes.HWND]
u.WindowFromPoint.argtypes=[wintypes.POINT];u.WindowFromPoint.restype=wintypes.HWND
u.SetCursorPos.argtypes=[ctypes.c_int,ctypes.c_int]
u.mouse_event.argtypes=[wintypes.DWORD,wintypes.DWORD,wintypes.DWORD,wintypes.DWORD,ctypes.c_size_t]
r=wintypes.RECT();assert u.GetWindowRect(overlay,ctypes.byref(r)) and u.IsWindowVisible(overlay)
x=r.left+round((r.right-r.left)*.67);y=r.top+round((r.bottom-r.top)*.65)
hit=u.WindowFromPoint(wintypes.POINT(x,y));root=u.GetAncestor(hit,2)
assert root==overlay, 'Physical click aborted: own overlay is not under its test point'
start=time.monotonic();samples=[];stop=threading.Event()
def state():
    h=int(u.GetForegroundWindow() or 0)
    return {'handle':h,'kind':known.get(h,'other'),'overlayVisible':bool(u.IsWindowVisible(overlay))}
def observe():
    last=None
    while not stop.is_set():
        s=state()
        if s!=last:samples.append({'ms':round((time.monotonic()-start)*1000),**s});last=s
        time.sleep(.002)
t=threading.Thread(target=observe);t.start();time.sleep(.06)
assert u.SetCursorPos(x,y)
hit=u.WindowFromPoint(wintypes.POINT(x,y));assert u.GetAncestor(hit,2)==overlay
u.mouse_event(2,0,0,0,0);time.sleep(.04);u.mouse_event(4,0,0,0,0)
time.sleep(.65);stop.set();t.join()
print(json.dumps({'point':[x,y],'focusTransitions':samples,'final':state()}))
`;
  return JSON.parse(await python(code,[handles.main,handles.fixture,handles.overlay]));
}

(async()=>{
  const temp=await fs.mkdtemp(path.join(ROOT,'work','isolated-record-focus-e2e-')),report={source:SOURCE,isolatedRoot:temp,fixed,checks:[]};
  await fs.cp(path.join(SOURCE,'src'),path.join(temp,'src'),{recursive:true});
  const pkg=JSON.parse((await fs.readFile(path.join(SOURCE,'package.json'),'utf8')).replace(/^\uFEFF/,''));pkg.name='ccr-record-focus-'+Date.now();pkg.productName=pkg.name;await fs.writeFile(path.join(temp,'package.json'),JSON.stringify(pkg));
  await fs.symlink(path.join(ROOT,'runtime'),path.join(temp,'runtime'),'junction');await fs.mkdir(path.join(temp,'work/window-host/bin'),{recursive:true});
  const hostBuild=(await fs.readFile(path.join(temp,'src/main.js'),'utf8')).match(/const HOST_DIR = path\.join\(ROOT, 'work', 'window-host', 'bin', '([^']+)'/)[1];
  await fs.symlink(path.join(ROOT,'work/window-host/bin',hostBuild),path.join(temp,'work/window-host/bin',hostBuild),'junction');
  const input=[],events=[],fixtureErrors=[];
  const fixture=spawn('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',['-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',path.join(ROOT,'work/vision-fixture.ps1'),'target'],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  let buf='';fixture.stdout.setEncoding('utf8');fixture.stdout.on('data',c=>{buf+=c;let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);try{const e={at:Date.now(),...JSON.parse(line)};events.push(e);if(e.event==='input')input.push(e)}catch{}}});fixture.stderr.on('data',c=>fixtureErrors.push(String(c)));
  let app,page,other;
  try{
    const ready=await poll(()=>events.find(e=>e.event==='ready'),'fixture ready');await focusOwned(ready.handle);
    const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
    app=await _electron.launch({executablePath:path.join(ROOT,'node_modules/electron/dist/electron.exe'),args:[temp,'--user-data-dir='+path.join(temp,'profile')],cwd:temp,env});page=await app.firstWindow();
    await page.waitForFunction(()=>typeof smartMacro==='object'&&typeof window.ccr?.startRecording==='function');
    await app.evaluate(({BrowserWindow})=>{const w=BrowserWindow.getAllWindows()[0];w.setBounds({x:20,y:20,width:1400,height:900});w.show();});
    await page.evaluate(()=>{window.__dock=[];window.__records=[];window.ccr.onDock(e=>window.__dock.push(e));window.ccr.onRecord(e=>window.__records.push(e));renderSteps([{id:'kept',type:'click',x:.2,y:.3,delayMs:0,label:'Preserved seed'},{id:'discarded-tail',type:'click',x:.4,y:.5,delayMs:0,label:'Discarded tail'}]);});
    await page.evaluate(()=>syncDock());await page.evaluate(handle=>window.ccr.dockWindow({handle,autoReplace:false}),ready.handle);await page.waitForFunction(()=>window.__dock.some(e=>e.docked));
    const main=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readBigUInt64LE(0).toString());await focusOwned(main);await delay(200);
    await page.locator('[data-step-index="0"] summary').click();await page.locator('[data-continue-record="0"]').click();
    assert.match(await page.locator('#recordBtn').textContent(),/继续录制/);assert.equal(await page.locator('#recordBtn').getAttribute('data-continue-from'),'0');
    await page.locator('#recordBtn').click();const overlay=await poll(()=>app.windows().find(w=>w.url().endsWith('calibration.html')),'overlay');await overlay.waitForFunction(()=>typeof window.calibration?.recordPoint==='function');
    await page.waitForFunction(()=>window.__records.some(e=>e.recording&&e.steps?.length===1));await delay(150);
    const overlayHandle=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('calibration.html')).getNativeWindowHandle().readBigUInt64LE(0).toString());
    const handles={main,fixture:ready.handle,overlay:overlayHandle};report.handles=handles;
    await app.evaluate(({BrowserWindow})=>{global.__overlayEvents=[];const w=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('calibration.html'));for(const type of ['hide','show','focus','blur'])w.on(type,()=>global.__overlayEvents.push({type,at:Date.now(),visible:w.isVisible(),focused:w.isFocused()}));});
    if(process.argv.includes('--prior-other')){
      other=spawn('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',['-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',path.join(ROOT,'work/vision-fixture.ps1'),'parent'],{windowsHide:true,stdio:['pipe','pipe','pipe']});
      let readyOther,otherBuffer='';other.stdout.setEncoding('utf8');other.stdout.on('data',c=>{otherBuffer+=c;let i;while((i=otherBuffer.indexOf('\n'))>=0){const line=otherBuffer.slice(0,i);otherBuffer=otherBuffer.slice(i+1);try{const e=JSON.parse(line);if(e.event==='ready')readyOther=e}catch{}}});
      const e=await poll(()=>readyOther,'own prior foreground fixture');handles.other=e.handle;await focusOwned(e.handle);
    }
    for(let n=0;n<(fixed?2:1);n++){
      const observed=await physicalOverlayClick(handles);await overlay.waitForFunction(()=>!document.body.classList.contains('waiting'),null,{timeout:8000});
      const records=await page.evaluate(()=>window.__records),overlayState=await overlay.evaluate(()=>({error:document.body.title,markers:document.querySelectorAll('.marker').length}));
      report.checks.push({name:'physical overlay click '+(n+1),observed,records,overlayState,inputCount:input.length});
      if(fixed){assert.equal(observed.focusTransitions.some(s=>s.kind==='overlay'),false,'Recording overlay must never become foreground');assert.equal(records.filter(e=>e.error).length,0,JSON.stringify(records));assert.equal(input.length,n+1);assert.equal(records.at(-1).steps.length,n+2);assert.equal(overlayState.markers,n+1);}
    }
    await page.locator('#recordBtn').click();await page.waitForFunction(()=>!recording&&!recordingPending);
    report.saved=await page.evaluate(async()=>{const s=await window.ccr.getState();return s.recording});report.input=input;
    report.overlayEvents=await app.evaluate(()=>global.__overlayEvents);
    assert.equal(report.saved[0].id,'kept');assert.ok(!report.saved.some(s=>s.id==='discarded-tail'));
    if(fixed){assert.equal(report.saved.length,3);assert.equal(report.overlayEvents.some(e=>e.focused),false);report.result='PASS';}
    else{report.result=report.checks.some(c=>c.records.some(e=>/切换到前台/.test(e.error||'')))?'REPRODUCED':'BASELINE_OBSERVED';}
    console.log(JSON.stringify(report,null,2));
  }catch(error){report.result='FAIL';report.error=error.stack;report.input=input;report.fixtureErrors=fixtureErrors;console.error(JSON.stringify(report,null,2));throw error}
  finally{await fs.writeFile(path.join(temp,'test-report.json'),JSON.stringify(report,null,2));if(app)await app.close();fixture.kill();other?.kill();}
})().catch(e=>{console.error(e.message);process.exitCode=1});
