'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const macro = require('../src/macro-runner');
const source = fs.readFileSync(path.join(root, 'src/vision-controller.js'), 'utf8');
const region = {x:100,y:100,width:600,height:500,handle:'1',parentHandle:'2'};
const step = {id:'v',type:'vision',template:{path:'data/vision-assets/condition.png'},targetImage:{path:'data/vision-assets/target.png'},targetMode:'image',target:{x:.5,y:.5},matchMode:'image',threshold:.85,maxAttempts:3,confirmations:2,intervalMs:100,delayMs:0,onFound:{action:'left'},onNotFound:{action:'skip'}};
function fixture(options={}) {
  const calls=[],writes=[],handlers=new Map(); let attempt=0; let controller;
  class FakeService {
    async request(command,payload) {
      calls.push({command,payload});
      if(command==='recognize') return {matched:true,score:.96,match:{x:0,y:0,width:30,height:30,scale:1}};
      if(command==='locate-target') {
        if(options.onLocate) await options.onLocate(controller);
        return {matched:(options.hits || [false,true,true])[attempt++]??false,score:.94,match:{x:350,y:270,width:80,height:40,scale:1},reason:'目标暂未出现'};
      }
      if(command==='act') return {x:489,y:389,action:'left'};
      throw new Error(command);
    }
    cancel() { calls.push({command:'cancel'}); }
  }
  const fakeImage={isEmpty:()=>false,getSize:()=>({width:600,height:500}),crop:r=>{writes.push({rect:r});return {toPNG:()=>Buffer.from('crop')}},toDataURL:()=> 'data:image/png;base64,AA=='};
  const context={module:{exports:{}},structuredClone,setTimeout:fn=>setTimeout(fn,0),require(name){
    if(name==='./vision-service')return {VisionService:FakeService};
    if(name==='./macro-runner')return {...macro,recognizeConfirmed:(s,o)=>macro.recognizeConfirmed(s,{...o,delay:async()=>{}})};
    if(name==='node:fs/promises')return {access:async()=>{},mkdir:async()=>{},writeFile:async(...args)=>writes.push({write:args[0]})};
    return require(name);
  }};
  vm.runInNewContext(source,context);
  controller=context.module.exports.createVisionController({root,ipcMain:{handle:(k,v)=>handlers.set(k,v)},nativeImage:{createFromPath:()=>fakeImage},getWindow:()=>({isMinimized:()=>false,focus(){}}),getRegion:async()=>options.region||region,setModal:async()=>{},isBusy:()=>false});
  return {controller,calls,writes,invoke:(k,p)=>handlers.get(k)(null,p)};
}
test('new image target mode accepts independent target even for text-only conditions',()=>{
  const s=macro.validateSequence([{...step,matchMode:'text',expectedText:'已添加'}]);
  assert.equal(s[0].targetMode,'image');
});
test('second target is retried and confirmed separately before exactly one action',async()=>{
  const f=fixture(),progress=[];
  await f.controller.performAction(step,{matched:true,_region:region,match:{x:4,y:5}},{action:'left'},p=>progress.push(p));
  assert.deepEqual(f.calls.map(c=>c.command),['locate-target','locate-target','locate-target','act']);
  assert.ok(progress.some(p=>p.hits===2));
  assert.equal(f.calls.at(-1).payload.step.targetImage.path,path.join(root,'data/vision-assets/target.png'));
});
test('missing action target exhausts retry count and never clicks old coordinate',async()=>{
  const f=fixture({hits:[false,false,false]});
  await assert.rejects(()=>f.controller.performAction(step,{_region:region},{action:'left'}),/未能确认鼠标操作目标/);
  assert.equal(f.calls.filter(c=>c.command==='locate-target').length,3); assert.equal(f.calls.some(c=>c.command==='act'),false);
});
test('cancel while locating target cannot issue a subsequent click',async()=>{
  const f=fixture({onLocate:async controller=>controller.cancel()});
  await assert.rejects(()=>f.controller.performAction(step,{_region:region},{action:'left'}),/取消/);
  assert.equal(f.calls.some(c=>c.command==='act'),false);
});
test('test-only reports condition and live target independently without mouse actions',async()=>{
  const f=fixture({hits:[false,false,false]});
  const result=await f.invoke('vision:test-step',step);
  assert.equal(result.matched,true);assert.equal(result.targetResult.matched,false);assert.equal(result.targetResult.attempts,3);
  assert.equal(f.calls.some(c=>c.command==='act'),false);
});
test('crop saves a new project asset and rejects out-of-image selection',async()=>{
  const f=fixture();
  const asset=await f.invoke('vision:save-crop',{asset:step.targetImage,rect:{x:20,y:30,width:90,height:40}});
  assert.match(asset.path,/^data\/vision-assets\/.*\.png$/); assert.notEqual(asset.path,step.targetImage.path); assert.equal(f.writes.length,2);
  await assert.rejects(()=>f.invoke('vision:save-crop',{asset:step.targetImage,rect:{x:590,y:0,width:90,height:40}}),/框选/);
  assert.equal(f.writes.length,2);
});
test('legacy region mode directly uses selected point with no new target dependency',async()=>{
  const f=fixture();
  await f.controller.performAction({...step,targetMode:'region'},{_region:region},{action:'right'});
  assert.deepEqual(f.calls.map(c=>c.command),['act']);
});
