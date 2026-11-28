'use strict';
// Main-process recording tests with fake windows, clock, storage and click bridge only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
const point = id => ({ id, type:'click',x:.2,y:.3,label:id,delayMs:0 });
const deferred = () => { let resolve, reject;const promise=new Promise((r,j)=>{resolve=r;reject=j;});return{promise,resolve,reject}; };

function fixture(options={}) {
  const handlers=new Map(),windows=[],log=[],events=[],writes=[],timers=new Map();
  let timerId=0,readCount=0,savedState='{}';const pendingStateWrites=new Map();
  const fakeMain={
    isDestroyed:()=>false,isMinimized:()=>false,restore(){log.push('main:restore');},focus(){log.push('main:focus');},show(){log.push('main:show');},
    getContentBounds:()=>({x:50,y:50,width:1200,height:900}),
    webContents:{send(channel,payload){events.push({channel,payload:structuredClone(payload)});}}
  };
  class FakeWindow {
    constructor(config){this.config=config;this.id=windows.length+1;this.destroyed=false;this.shows=0;this.inactiveShows=0;this.webContents={id:100+this.id,send:(...args)=>log.push(`overlay${this.id}:send:${args[0]}`),isDestroyed:()=>this.destroyed};windows.push(this);}
    setAlwaysOnTop(){} setIgnoreMouseEvents(){} setBounds(){} on(){} once(){}
    isDestroyed(){return this.destroyed;}
    loadFile(){log.push(`overlay${this.id}:load`);return options.load?.(this)||Promise.resolve();}
    show(){this.shows++;log.push(`overlay${this.id}:show`);}
    showInactive(){this.inactiveShows++;log.push(`overlay${this.id}:inactive`);}
    hide(){log.push(`overlay${this.id}:hide`);}
    destroy(){this.destroyed=true;log.push(`overlay${this.id}:destroy`);}
  }
  FakeWindow.fromWebContents=contents=>windows.find(w=>w.webContents===contents);
  const fakeVision={isEditing:()=>false,cancel(){},close(){}};
  const fakeClient={clickGeneration:0,cancelClicks(){this.clickGeneration++;log.push('host:cancel');}};
  const sandbox={__dirname:path.join(root,'src'),process:{env:{},pid:process.pid},Buffer,URL,AbortController,structuredClone,fetch,console,
    fakeMain,fakeClient,
    fakeClick:async(step,config)=>{log.push('host:click');return options.click?options.click(step,config):{ok:true,dispatched:true};},
    fakeSend:command=>{log.push('host:'+command.action);return true;},
    setTimeout(fn,ms){const handle={id:++timerId,unref(){}};timers.set(handle,{fn,ms});return handle;},clearTimeout(handle){timers.delete(handle);},
    require(name){
      if(name==='electron')return{BrowserWindow:FakeWindow,app:{requestSingleInstanceLock:()=>true,whenReady:()=>({then(){}}),on(){},quit(){}},ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},clipboard:{writeText(){}},dialog:{},shell:{}};
      if(name==='./vision-controller')return{createVisionController:()=>fakeVision};
      if(name==='./macro-runner')return require('../src/macro-runner');
      if(name==='./native-host-client')return require('../src/native-host-client');
      if(name==='node:fs/promises')return{mkdir:async()=>{},readdir:async()=>[],unlink:async file=>pendingStateWrites.delete(file),readFile:async()=>{readCount++;if(options.read)return options.read(readCount);return savedState;},writeFile:async(file,body)=>{pendingStateWrites.set(file,body);},rename:async file=>{savedState=pendingStateWrites.get(file);writes.push(JSON.parse(savedState));if(options.write)await options.write();}};
      if (['./classification','./resource-service','./library-sync','./position-editor','./recognition-heartbeat'].includes(name)) return require(require('node:path').join(root,'src',name)); return require(name);
    }
  };
  vm.createContext(sandbox);vm.runInContext(source,sandbox);
  const evaluate=script=>vm.runInContext(script,sandbox);
  evaluate('mainWindow=fakeMain;hostClient=fakeClient;dockState={docked:true};dockBounds={x:600,y:150,width:400,height:450};hostClick=fakeClick;sendHost=fakeSend;');
  const flush=async()=>{for(let i=0;i<16;i++)await Promise.resolve();};
  const tick=async()=>{const entries=[...timers.values()];timers.clear();for(const entry of entries)entry.fn();await flush();};
  const drive=async(promise)=>{
    let outcome;Promise.resolve(promise).then(value=>{outcome={value};},error=>{outcome={error};});
    for(let i=0;i<50&&!outcome;i++){await flush();if(timers.size)await tick();}
    if(!outcome)throw new Error('Mock operation remained pending without a released gate');
    if(outcome.error)throw outcome.error;return outcome.value;
  };
  const start=payload=>drive(handlers.get('record:start')(null,payload));
  const stop=()=>handlers.get('record:stop')();
  const record=(payload={x:.6,y:.7},sender=windows.at(-1)?.webContents)=>handlers.get('automation:record-point')({sender},payload);
  return{handlers,windows,log,events,writes,flush,tick,drive,start,stop,record,evaluate,
    points:()=>structuredClone(evaluate('recordingPoints')),target:()=>evaluate('recordingTarget')};
}

test('continued recording preserves prefix and creates non-activating overlay',async()=>{
  const f=fixture(),source=[point('one'),point('two'),point('discard')];
  await f.start({steps:source,fromIndex:1});
  assert.deepEqual(f.points(),source.slice(0,2));assert.equal(source.length,3);
  assert.equal(f.windows[0].config.focusable,false);
  assert.equal(f.windows[0].shows,0);assert.equal(f.windows[0].inactiveShows,1);
});

test('each forwarded point hides overlay then focuses main before click and restores inactive overlay',async()=>{
  const f=fixture();await f.start({steps:[point('prefix')],fromIndex:0});f.log.length=0;
  assert.equal(await f.drive(f.record()),true);
  const hide=f.log.indexOf('overlay1:hide'),focus=f.log.indexOf('main:focus'),click=f.log.indexOf('host:click');
  assert.ok(hide>=0&&focus>hide&&click>focus,JSON.stringify(f.log));
  assert.equal(f.points().length,2);assert.equal(f.points()[0].id,'prefix');
  assert.equal(f.windows[0].shows,0);assert.equal(f.windows[0].inactiveShows,2);
});

test('failed click never appends a step and keeps recording with an inactive overlay',async()=>{
  const f=fixture({click:async()=>{throw new Error('前台检查失败');}});await f.start({steps:[point('prefix')],fromIndex:0});
  await assert.rejects(f.drive(f.record()),/前台检查失败/);
  assert.deepEqual(f.points().map(s=>s.id),['prefix']);
  assert.equal(f.events.at(-1).payload.error,'前台检查失败');
  assert.equal(f.windows[0].inactiveShows,2);assert.equal(f.windows[0].shows,0);
});

test('non-dispatched acknowledgement never records an unexecuted step',async()=>{
  const f=fixture({click:async()=>({dispatched:false})});await f.start({});
  await assert.rejects(f.drive(f.record()),/未发出/);
  assert.equal(f.points().length,0);
});

test('stop and restart during hidden-overlay delay prevents the old point from dispatching',async()=>{
  const f=fixture();await f.start({});const pending=f.record();const settled=pending.then(value=>({value}),error=>({error}));
  await f.flush();await f.drive(f.stop());await f.start({target:'skip',steps:[point('new-prefix')],fromIndex:0});
  await f.tick();await settled;
  assert.equal(f.log.filter(x=>x==='host:click').length,0);
  assert.deepEqual(f.points().map(s=>s.id),['new-prefix']);assert.equal(f.target(),'skip');
  assert.equal(f.windows[0].inactiveShows,1);assert.equal(f.windows[1].inactiveShows,1);
});

test('old renderer IPC after restart cannot click or append to new recording',async()=>{
  const f=fixture();await f.start({});const oldSender=f.windows[0].webContents;await f.drive(f.stop());await f.start({});
  await assert.rejects(f.drive(f.record({x:.4,y:.4},oldSender)),/取消|结束|窗口|无效|不属于/);
  assert.equal(f.log.filter(x=>x==='host:click').length,0);assert.equal(f.points().length,0);
});

test('late click acknowledgement after restart cannot append or reshow stale overlay',async()=>{
  const ack=deferred(),f=fixture({click:()=>ack.promise});await f.start({});
  const pending=f.record();const settled=pending.then(value=>({value}),error=>({error}));await f.tick();await f.flush();
  assert.equal(f.log.filter(x=>x==='host:click').length,1);
  await f.drive(f.stop());await f.start({steps:[point('new-prefix')],fromIndex:0});
  ack.resolve({dispatched:true});await settled;
  assert.deepEqual(f.points().map(s=>s.id),['new-prefix']);
  assert.equal(f.windows[0].inactiveShows,1);assert.equal(f.windows[1].inactiveShows,1);
});

test('stopping during overlay load prevents old startup from showing the new session overlay',async()=>{
  const loaded=deferred(),f=fixture({load:overlay=>overlay.id===1?loaded.promise:Promise.resolve()});
  const oldStart=f.handlers.get('record:start')(null,{});const settled=oldStart.then(value=>({value}),error=>({error}));
  await f.flush();await f.drive(f.stop());await f.start({target:'skip',steps:[point('new-prefix')],fromIndex:0});
  const eventsBefore=f.events.length,showsBefore=f.windows[1].inactiveShows;
  loaded.resolve();await settled;
  assert.equal(f.windows[0].inactiveShows,0);assert.equal(f.windows[0].shows,0);
  assert.equal(f.windows[1].inactiveShows,showsBefore);assert.equal(f.windows[1].shows,0);
  assert.equal(f.events.length,eventsBefore);assert.equal(f.target(),'skip');
  assert.deepEqual(f.points().map(s=>s.id),['new-prefix']);
});

test('old stop persistence completion cannot reset new skip session or emit stale stopped state',async()=>{
  const read=deferred(),f=fixture({read:count=>count===1?read.promise:'{}'});await f.start({steps:[point('old-prefix')],fromIndex:0});
  const oldStop=f.stop();await f.flush();await f.start({target:'skip',steps:[point('new-prefix')],fromIndex:0});
  const eventsBefore=f.events.length;read.resolve('{}');const stopped=await f.drive(oldStop);
  assert.deepEqual(Array.from(stopped,s=>s.id),['old-prefix']);
  assert.deepEqual(f.points().map(s=>s.id),['new-prefix']);assert.equal(f.target(),'skip');
  assert.ok(!f.events.slice(eventsBefore).some(e=>e.channel==='record:state'&&e.payload.recording===false));
  assert.deepEqual(f.writes[0].recording.map(s=>s.id),['old-prefix']);
});
