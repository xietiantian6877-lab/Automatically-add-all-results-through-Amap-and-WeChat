const { app, BrowserWindow, ipcMain, shell, clipboard, desktopCapturer } = require('electron');
const fs = require('node:fs/promises');
const fssync = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { dialog } = require('electron');
const { nativeImage } = require('electron');
const { validateSequence, runSequence, cancellableDelay } = require('./macro-runner');
const { createVisionController } = require('./vision-controller');
const { NativeHostClient } = require('./native-host-client');
const { validateClassification, classifyAfterStep } = require('./classification');
const { validateHeartbeat, heartbeatVisionSteps, createHeartbeat } = require('./recognition-heartbeat');
const { registerResourceService } = require('./resource-service');
const { registerLibrarySync, identifyRows } = require('./library-sync');
const { registerPositionEditor } = require('./position-editor');

const ROOT = path.resolve(__dirname, '..');
const STATE_FILE = path.join(ROOT, 'data', 'state.json');
const EXPORT_DIR = path.join(ROOT, '导出');
const SHOT_DIR = path.join(ROOT, '截图');
const HOST_DIR = path.join(ROOT, 'work', 'window-host', 'bin', 'alignment-fix', 'net8.0');
const HOST_EXE = path.join(HOST_DIR, 'GlxtWindowHost.exe');
const HOST_DLL = path.join(HOST_DIR, 'GlxtWindowHost.dll');
const BUNDLED_DOTNET = path.join(ROOT, 'runtime', 'dotnet.exe');
const DEFAULT_COLUMNS = ['查询城市','查询关键词','商户名称','详细地址','平台展示电话','省份','城市','区县','高德分类','高德POI ID','微信已添加','微信已发送','无账号','_CCR记录ID'];
let mainWindow, hostProcess, hostClient, dockState = { docked:false, title:'', processId:0 };
let recordingWindow = null, recordingPoints = [], activeRecording = [], recordingTarget = 'main', taskCancelled = false, recordingPaused = false;
let recordingSession = 0;
let manualContinue = null;
let taskRunning = false;
let recordClickInFlight = false;
let taskHostFailure = null;
let dockBounds = null;
const pendingGeometry = new Map(), pendingModals = new Map();
let latestTaskProgress = {};
let alignmentProgress = null;
const vision = createVisionController({ root: ROOT, ipcMain, dialog, nativeImage, getWindow: () => mainWindow,
  getRegion: () => hostRequest('vision-region', pendingGeometry),
  setModal: active => hostRequest('modal', pendingModals, { active }, !hostProcess),
  isBusy: () => taskRunning || !!recordingWindow,
  onAlignment: active => setAlignmentStatus(active)
});
let amapQueue = Promise.resolve(), amapLastRequestAt = 0;
const amapSecurityCooldowns = new Map();

const AMAP_REQUEST_INTERVAL_MS = 1150;
const AMAP_REQUEST_TIMEOUT_MS = 18000;
const AMAP_RETRY_DELAYS_MS = [2200, 5000, 10000, 20000];
const AMAP_RETRY_CODES = new Set(['10004','10014','10015','10016','10019','10020','10021','10022','10023']);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
const xml = (s) => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
let stateQueue=Promise.resolve(),stateWasRead=false,lastStateBackup=0,stateSaveSequence=0;
function validateStoredState(s){
  if(!s||typeof s!=='object'||Array.isArray(s))throw new Error('数据格式无效');
  for(const key of ['batches','recording','skipRecording','recordGroups','screenshots'])if(s[key]!=null&&!Array.isArray(s[key]))throw new Error('数据字段无效：'+key);
  return s;
}
async function readStateFile(){
  let s;
  try{s=validateStoredState(JSON.parse(await fs.readFile(STATE_FILE,'utf8')));stateWasRead=true;}
  catch(error){
    if(error.code!=='ENOENT'||stateWasRead)throw new Error('无法读取已保存的数据，已停止保存以保护录制和筛选库。请保留 data 文件夹并恢复备份。',{cause:error});
    const backups=await fs.readdir(path.join(ROOT,'data','state-backups')).catch(e=>{if(e.code==='ENOENT')return[];throw e});
    if(backups.length)throw new Error('主数据文件缺失，但备份仍在。已停止保存，请先恢复备份。');
    s={apiKey:'',batches:[],columns:DEFAULT_COLUMNS,recording:[],skipRecording:[],recordGroups:[],activeRecordGroupId:'',remark:{prefixProvince:true,prefixCity:true,extra:'',parts:[]},screenshots:[]};
  }
  if(!s.resourceSettings?.jsKey){try{s.resourceSettings=JSON.parse(fssync.readFileSync(path.join(ROOT,'data','resource-map-config.json'),'utf8'))}catch{}}
  return s;
}
async function readState(){await stateQueue;return readStateFile()}
function queueStateWrite(operation){const run=stateQueue.then(operation);stateQueue=run.catch(()=>{});return run}
async function backupStateBody(body){
  const backups=path.join(path.dirname(STATE_FILE),'state-backups');await fs.mkdir(backups,{recursive:true});
  await fs.writeFile(path.join(backups,`state-${Date.now()}-${process.pid}-${++stateSaveSequence}.json`),body,{encoding:'utf8',flag:'wx'});
  const names=(await fs.readdir(backups)).filter(n=>/^state-\d+-(?:\d+-)?\d+\.json$/.test(n)).sort((a,b)=>Number(a.split('-')[1])-Number(b.split('-')[1])||Number(a.match(/-(\d+)\.json$/)[1])-Number(b.match(/-(\d+)\.json$/)[1]));
  for(const name of names.slice(0,-100))await fs.unlink(path.join(backups,name));
}
async function commitState(state){
  validateStoredState(state);const body=JSON.stringify(state,null,2),dir=path.dirname(STATE_FILE);
  await fs.mkdir(dir,{recursive:true});
  let previous=null;
  try{previous=await fs.readFile(STATE_FILE,'utf8');validateStoredState(JSON.parse(previous));}catch(e){if(e.code!=='ENOENT'||stateWasRead)throw e;}
  if(previous===body)return state;
  const prior=previous?JSON.parse(previous):null,now=Date.now();
  const shrinking=prior&&['batches','recording','skipRecording','recordGroups'].some(k=>(prior[k]?.length||0)>(state[k]?.length||0));
  const recordingChanged=['recording','skipRecording','recordGroups'].some(k=>JSON.stringify(prior?.[k]||[])!==JSON.stringify(state[k]||[]));
  const libraryShape=s=>(s?.batches||[]).map(b=>[b.id,b.rows?.length||0]);
  const libraryChanged=JSON.stringify(libraryShape(prior))!==JSON.stringify(libraryShape(state));
  if(previous&&(!lastStateBackup||now-lastStateBackup>=300000||shrinking)){
    await backupStateBody(previous);lastStateBackup=now;
  }
  // Keep the newest recording and newly collected search results as recoverable snapshots.
  if(recordingChanged||libraryChanged)await backupStateBody(body);
  const temporary=path.join(dir,`.state-${process.pid}-${++stateSaveSequence}.tmp`);
  try{
    await fs.writeFile(temporary,body,{encoding:'utf8',flag:'wx'});
    for(let attempt=0;;attempt++){
      try{await fs.rename(temporary,STATE_FILE);break;}
      catch(e){if(!['EPERM','EACCES','EBUSY'].includes(e.code)||attempt>=7)throw e;await sleep(Math.min(20*2**attempt,160));}
    }
    stateWasRead=true;
  }
  finally{await fs.unlink(temporary).catch(()=>{});}
  return state;
}
async function patchState(patch){const incoming=typeof patch==='function'?patch:structuredClone(patch);return queueStateWrite(async()=>{const state=await readStateFile();if(typeof incoming==='function')incoming(state);else Object.assign(state,incoming);return commitState(state)})}

function createWindow(){
  mainWindow = new BrowserWindow({width:1680,height:980,minWidth:1100,minHeight:720,backgroundColor:'#09090d',show:false,title:'CCR 地图获客工作台',webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false}});
  mainWindow.setMenuBarVisibility(false); mainWindow.loadFile(path.join(__dirname,'index.html')); mainWindow.once('ready-to-show',()=>mainWindow.show());
  mainWindow.on('move',()=>{sendHost({action:'bounds-refresh'});positionRecordingWindow()});mainWindow.on('resize',positionRecordingWindow);mainWindow.on('minimize',()=>{if(taskRunning)sendHost({action:'background',active:true})});mainWindow.on('restore',()=>{sendHost({action:'background',active:false});sendHost({action:'bounds-refresh'})});mainWindow.on('closed',()=>{if(recordingWindow&&!recordingWindow.isDestroyed())recordingWindow.destroy();recordingWindow=null;stopHost();mainWindow=null});
}
const ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) app.quit();
app.on('second-instance', () => { if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });
app.whenReady().then(async()=>{if(!ownsInstance)return;await fs.mkdir(EXPORT_DIR,{recursive:true});await fs.mkdir(SHOT_DIR,{recursive:true});if(process.env.CCR_SELF_TEST==='1'){const target=path.join(EXPORT_DIR,'CCR_导出自检.xlsx');await writeXlsx(target,[Object.fromEntries(DEFAULT_COLUMNS.map((c,i)=>[c,`测试${i+1}`]))],DEFAULT_COLUMNS,{scope:'自检',keyword:'测试',createdAt:new Date().toLocaleString()});app.quit();return}createWindow();});
app.on('window-all-closed',()=>{stopHost();app.quit();});

function enqueueAmapRequest(task){const run=amapQueue.then(task,task);amapQueue=run.catch(()=>{});return run}
function amapError(data){const code=String(data?.infocode||''),info=String(data?.info||data?.message||'高德接口返回失败');const error=new Error(info);error.amapCode=code;error.retryable=AMAP_RETRY_CODES.has(code);return error}
function amapResponseError(security=false){
  const error=new Error(security?'高德返回安全验证页面，已暂停搜索。请稍后重试；如持续出现，请在高德控制台检查 Web 服务 Key 的权限及调用限制。':'高德暂未返回有效数据，自动重试后仍未恢复，请稍后重试。');
  error.amapCode=security?'AMAP_SECURITY_CHECK':'AMAP_INVALID_RESPONSE';error.retryable=!security;return error;
}
function parseAmapResponse(body){
  let data;
  try{data=JSON.parse(body.replace(/^\uFEFF/,''));}
  catch{throw amapResponseError(/captcha|punish|x5sec|_____tmd_____|安全验证|人机验证|访问验证|验证码/i.test(body));}
  if(!data||typeof data!=='object'||Array.isArray(data)||!['0','1'].includes(String(data.status)))throw amapResponseError();
  return data;
}
function friendlyAmapError(error){const code=String(error?.amapCode||'');if(code==='10001')return'高德 API Key 无效或已过期，请检查后重试（错误码 10001）';if(code==='10002'||code==='10012')return`当前 Key 没有该接口权限，请使用 Web 服务类型 Key（错误码 ${code}）`;if(code==='10003')return'高德接口今日调用额度已用完，请明天再试或调整高德配额（错误码 10003）';if(code==='10005')return'当前网络出口 IP 不在 Key 白名单（错误码 10005）';if(code==='10009')return'Key 类型不匹配，请使用 Web 服务类型 Key（错误码 10009）';if(code==='20000'||code==='20001')return`高德请求参数不正确（错误码 ${code}）`;if(AMAP_RETRY_CODES.has(code))return`高德接口当前访问较多，已自动重试仍未恢复，请稍后再试（错误码 ${code}）`;if(error?.name==='AbortError')return'连接高德接口超时，请检查网络后重试';if(error instanceof TypeError)return'连接高德接口失败，请检查网络后重试';return error?.message||'高德接口请求失败'}
async function amap(endpoint, params){
  return enqueueAmapRequest(async()=>{
    for(let attempt=0;;attempt++){
      if((amapSecurityCooldowns.get(params.key)||0)>Date.now())throw amapResponseError(true);
      amapSecurityCooldowns.delete(params.key);
      const wait=Math.max(0,AMAP_REQUEST_INTERVAL_MS-(Date.now()-amapLastRequestAt));if(wait)await sleep(wait);
      const url=new URL(`https://restapi.amap.com${endpoint}`);Object.entries(params).forEach(([k,v])=>{if(v!==''&&v!=null)url.searchParams.set(k,v)});url.searchParams.set('output','JSON');
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),AMAP_REQUEST_TIMEOUT_MS);let error;
      try{
        amapLastRequestAt=Date.now();const res=await fetch(url,{headers:{'User-Agent':'CCR-Desktop/1.0',Accept:'application/json'},signal:controller.signal});
        if(!res.ok){error=new Error(`高德网络请求失败（${res.status}）`);error.retryable=res.status===429||res.status>=500;}
        else{const data=parseAmapResponse(await res.text());if(String(data.status)==='1')return data;error=amapError(data);}
      }catch(e){error=e;error.retryable=error.retryable||error.name==='AbortError'||e instanceof TypeError;if(error.amapCode==='AMAP_SECURITY_CHECK')amapSecurityCooldowns.set(params.key,Date.now()+60000);}
      finally{clearTimeout(timer)}
      if(!error.retryable||attempt>=AMAP_RETRY_DELAYS_MS.length){error.message=friendlyAmapError(error);throw error}
      const retryDelay=AMAP_RETRY_DELAYS_MS[attempt];mainWindow?.webContents.send('amap:retry',{attempt:attempt+1,max:AMAP_RETRY_DELAYS_MS.length,waitMs:retryDelay,code:error.amapCode||'',message:'高德访问较多，正在自动等待后重试'});await sleep(retryDelay);
    }
  });
}
registerResourceService({ipcMain,amap,readState,fs,path,root:ROOT,dialog,getWindow:()=>mainWindow});
registerLibrarySync({ipcMain,childProcess,path,root:ROOT,fs});
const positionEditor=registerPositionEditor({ipcMain,BrowserWindow,path,getWindow:()=>mainWindow,getBounds:()=>dockState.docked?dockBounds:null,isBusy:()=>taskRunning||recordClickInFlight||vision.isEditing(),getRecording:()=>recordingWindow,
  savePosition:async(steps,target)=>{if(recordingWindow){if(target!==recordingTarget)throw new Error('当前录制组已改变');recordingPoints=steps;activeRecording=steps;}await patchState(s=>{if(target==='skip')s.skipRecording=steps;else{s.recording=steps;const group=s.recordGroups?.find(g=>g.id===s.activeRecordGroupId);if(group)group.steps=steps;}});mainWindow.webContents.send('record:state',{recording:!!recordingWindow,target,steps});return steps;}});
ipcMain.handle('workspace:modal',(_,active)=>{if(active&&(taskRunning||recordingWindow||positionEditor.isOpen()))throw new Error('请先完成录制或执行');return hostRequest('modal',pendingModals,{active:!!active},!hostProcess);});
ipcMain.handle('state:get',readState);
ipcMain.handle('state:save',(_,patch)=>patchState(patch||{}));
ipcMain.handle('amap:district',async(_,p)=>amap('/v3/config/district',{key:p.key,keywords:p.keywords||'中国',subdistrict:p.subdistrict??1,extensions:p.extensions||'all'}));
ipcMain.handle('map:boundary',async(_,raw)=>{const adcode=String(raw||'100000').replace(/\D/g,'').slice(0,6)||'100000';const cache=path.join(ROOT,'data','map-cache',`${adcode}_full.json`);try{return JSON.parse(await fs.readFile(cache,'utf8'));}catch{}const res=await fetch(`https://geo.datav.aliyun.com/areas_v3/bound/${adcode}_full.json`);if(!res.ok)throw new Error('行政区边界暂时无法载入');const data=await res.json();await fs.mkdir(path.dirname(cache),{recursive:true});await fs.writeFile(cache,JSON.stringify(data),'utf8');return data;});
ipcMain.handle('amap:search',async(_,p)=>{
  const all=[]; const seen=new Set(); let page=1; const pageSize=25;
  const requestedPages=Number(p.maxPages); const maxPages=Math.max(1,Math.min(40,Number.isFinite(requestedPages)?Math.trunc(requestedPages):20));
  try{
    while(page<=maxPages){
      const d=await amap('/v3/place/text',{key:p.key,keywords:p.keyword,city:p.adcode||p.city,citylimit:true,offset:pageSize,page,extensions:'all'});
      const pois=Array.isArray(d.pois)?d.pois:[]; let added=0;
      for(const poi of pois){const signature=String(poi.id||`${poi.name||''}|${poi.location||''}|${poi.address||''}`);if(seen.has(signature))continue;seen.add(signature);all.push(poi);added++;}
      const total=Number(d.count); if(pois.length<pageSize||added===0||(Number.isFinite(total)&&total>0&&all.length>=total))break; page++;
    }
    return{ok:true,pois:all};
  }catch(error){const code=String(error.amapCode||'');const fatal=!code||code.startsWith('AMAP_')||AMAP_RETRY_CODES.has(code)||['10001','10002','10003','10005','10009','10012','20000','20001'].includes(code);return{ok:false,error:{code,message:`${p.cityName||p.city||p.adcode||'当前城市'}第 ${page} 页：${friendlyAmapError(error)}`,fatal}}}
});

function colLetter(n){let s='';for(;n;n=Math.floor((n-1)/26))s=String.fromCharCode(65+(n-1)%26)+s;return s;}
async function writeXlsx(filePath, rows, columns, meta){
  const tmp=path.join(ROOT,'work',`xlsx-${Date.now()}-${Math.random().toString(16).slice(2)}`); const dirs=['_rels','docProps','xl','xl/_rels','xl/worksheets']; await Promise.all(dirs.map(d=>fs.mkdir(path.join(tmp,d),{recursive:true})));
  const cell=(value,c,r)=>`<c r="${colLetter(c)}${r}" t="inlineStr"><is><t>${xml(value)}</t></is></c>`;
  const sheetRows=[columns,...rows.map(o=>columns.map(c=>o[c]??''))];
  const dataXml=sheetRows.map((row,ri)=>`<row r="${ri+1}">${row.map((v,ci)=>cell(v,ci+1,ri+1)).join('')}</row>`).join('');
  const widths=columns.map((c,i)=>({min:i+1,max:i+1,hidden:c==='_CCR记录ID',width:({'查询城市':12,'查询关键词':14,'商户名称':28,'详细地址':48,'平台展示电话':28,'省份':12,'城市':12,'区县':12,'高德分类':38,'高德POI ID':16,'微信已添加':12,'微信已发送':12}[c]||18),customWidth:1})).map(w=>`<col min="${w.min}" max="${w.max}" width="${w.width}" customWidth="1"${w.hidden?' hidden="1"':''}/>`).join('');
  const info=[['查询范围',meta.scope],['查询关键词',meta.keyword],['采集时间',meta.createdAt],['完成状态',meta.status||'完整'],['搜索区域',meta.requestedUnits?`${meta.completedUnits||0} / ${meta.requestedUnits}`:'-'],['失败区域',Array.isArray(meta.failedRegions)&&meta.failedRegions.length?meta.failedRegions.join('；'):'无'],['数据来源','高德地图 Web 服务 POI 搜索接口'],['电话说明','内容来自高德平台接口展示的 tel 字段；空白表示平台未展示']];
  const infoXml=info.map((row,ri)=>`<row r="${ri+1}">${row.map((v,ci)=>cell(v,ci+1,ri+1)).join('')}</row>`).join('');
  const worksheet=(body,cols,dim,filter='')=>`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="${dim}"/><sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${body}</sheetData>${filter}</worksheet>`;
  const files={
    '[Content_Types].xml':`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    '_rels/.rels':`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml':`<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="采集结果" sheetId="1" r:id="rId1"/><sheet name="采集说明" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml':`<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Microsoft YaHei"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    'xl/worksheets/sheet1.xml':worksheet(dataXml,widths,`A1:${colLetter(columns.length)}${sheetRows.length}`,`<autoFilter ref="A1:${colLetter(columns.length)}${sheetRows.length}"/>`),
    'xl/worksheets/sheet2.xml':worksheet(infoXml,'<col min="1" max="1" width="18" customWidth="1"/><col min="2" max="2" width="90" customWidth="1"/>',`A1:B${info.length}`)
  };
  for(const [rel,content] of Object.entries(files)){const p=path.join(tmp,...rel.split('/'));await fs.mkdir(path.dirname(p),{recursive:true});await fs.writeFile(p,content,'utf8');}
  const zip=`${filePath}.zip`; await new Promise((resolve,reject)=>{const ps=childProcess.spawn('powershell.exe',['-NoProfile','-Command',`Compress-Archive -Path '${tmp.replace(/'/g,"''")}\\*' -DestinationPath '${zip.replace(/'/g,"''")}' -Force`],{windowsHide:true});ps.on('exit',c=>c===0?resolve():reject(new Error('生成 XLSX 失败')));});
  await fs.rename(zip,filePath); await fs.rm(tmp,{recursive:true,force:true}); return filePath;
}
ipcMain.handle('batch:export',async(_,p)=>{const stamp=new Date().toISOString().replace(/[-:T]/g,'').slice(0,14);const name=`高德地图_${safeName(p.scope)}_${safeName(p.keyword)}_${stamp}.xlsx`;const target=path.join(EXPORT_DIR,name);await writeXlsx(target,p.rows,p.columns,p);return target;});
ipcMain.handle('batch:export-test',async()=>{const target=path.join(EXPORT_DIR,'CCR_导出自检.xlsx');await writeXlsx(target,[Object.fromEntries(DEFAULT_COLUMNS.map((c,i)=>[c,`测试${i+1}`]))],DEFAULT_COLUMNS,{scope:'自检',keyword:'测试',createdAt:new Date().toLocaleString()});return target;});
ipcMain.handle('library:template',async()=>{
  const choice=await dialog.showSaveDialog(mainWindow,{title:'保存筛选库导入模板',defaultPath:path.join(app.getPath('downloads'),'CCR_筛选库导入模板.xlsx'),filters:[{name:'Excel 工作簿',extensions:['xlsx']}]});
  if(choice.canceled||!choice.filePath)return null;
  const target=choice.filePath.toLowerCase().endsWith('.xlsx')?choice.filePath:`${choice.filePath}.xlsx`;
  await writeXlsx(target,[],DEFAULT_COLUMNS,{scope:'自定义导入模板',keyword:'请填写数据',createdAt:new Date().toLocaleString(),status:'请在“采集结果”工作表填写；商户名称和平台展示电话为必填列'});
  return target;
});
ipcMain.handle('library:import',async()=>{
  const choice=await dialog.showOpenDialog(mainWindow,{title:'导入筛选库 Excel',properties:['openFile'],filters:[{name:'Excel 工作簿',extensions:['xlsx']}]});
  if(choice.canceled||!choice.filePaths[0])return null;
  const source=choice.filePaths[0],tmp=path.join(ROOT,'work',`import-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await fs.mkdir(tmp,{recursive:true});
  try{
    const script=path.join(__dirname,'read-xlsx.ps1');
    const raw=await new Promise((resolve,reject)=>{const ps=childProcess.spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',script,'-InputFile',source,'-WorkingDirectory',tmp],{windowsHide:true});let out='',err='';ps.stdout.setEncoding('utf8');ps.stderr.setEncoding('utf8');ps.stdout.on('data',x=>out+=x);ps.stderr.on('data',x=>err+=x);ps.on('error',reject);ps.on('close',code=>code===0?resolve(out):reject(new Error(err.trim()||'无法读取 Excel 文件')))});
    const table=JSON.parse(String(raw).replace(/^\uFEFF/,''));
    if(!Array.isArray(table)||!table.length)throw new Error('Excel 文件中没有表头');
    const headers=(Array.isArray(table[0])?table[0]:[table[0]]).map(x=>String(x||'').replace(/[\uFEFF\u200B\u00A0]/g,'').trim());
    for(const required of ['商户名称','平台展示电话'])if(!headers.includes(required))throw new Error(`缺少必填列“${required}”，请先下载标准模板`);
    const rawRows=table.slice(1).map(values=>Object.fromEntries(headers.map((header,index)=>[header,String(values?.[index]??'').trim()]))).filter(row=>Object.values(row).some(Boolean));
    const rows=identifyRows(rawRows);if(!rows.length)throw new Error('Excel 中没有可导入的数据，请填写后再试');
    const stat=await fs.stat(source);return{source,name:path.basename(source,'.xlsx'),rows,createdAt:stat.mtime.toISOString()};
  }finally{await fs.rm(tmp,{recursive:true,force:true})}
});
ipcMain.handle('shell:open',(_,p)=>shell.openPath(p||EXPORT_DIR));

function sendHost(command) { return hostClient?.send(command) || false; }
function stopHost() {
  vision.close();
  const client = hostClient, child = hostProcess;
  hostClient = null; hostProcess = null;
  if (!child || child.killed) return;
  client?.cancelClicks(); client?.send({ action: 'stop' });
  client?.fail(new Error('微信窗口控制组件已关闭'));
  const timer = setTimeout(() => { if (child.exitCode === null && !child.killed) child.kill(); }, 900);
  timer.unref?.();
}
function ensureHost() {
  if (hostClient && !hostClient.closed && hostProcess && !hostProcess.killed && hostProcess.exitCode === null) return;
  const parent = mainWindow.getNativeWindowHandle().readBigUInt64LE(0).toString();
  const useBundledRuntime = fssync.existsSync(BUNDLED_DOTNET);
  const child = childProcess.spawn(useBundledRuntime ? BUNDLED_DOTNET : HOST_EXE, useBundledRuntime ? [HOST_DLL, parent] : [parent], { cwd: HOST_DIR, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  hostProcess = child;
  hostClient = new NativeHostClient(child, {
    onEvent(p) {
      if (hostProcess !== child) return;
      if (['docked', 'replaced', 'undocked'].includes(p.event)) {
        dockState = { docked: !!p.docked, title: p.title || '', processId: p.processId || 0 };
        mainWindow?.webContents.send('dock:state', p);
        // A delayed replay must keep its original target. Normal step actions
        // may intentionally open another embedded window, so guard the wait.
        if (taskRunning && latestTaskProgress.status === 'heartbeat-waiting' && ['replaced', 'undocked'].includes(p.event)) {
          taskHostFailure = Object.assign(new Error('心跳等待期间嵌入窗口已更换或关闭，请检查窗口后重新执行'), { code: 'WINDOW_REPLACED' });
          taskCancelled = true;
          vision.cancel();
          hostClient?.cancelClicks();
          emitTask({ status: 'error', error: taskHostFailure.message, message: taskHostFailure.message, waitUntil: null, waitMs: null });
          if (manualContinue) { manualContinue('cancel'); manualContinue = null; }
        }
      }
      if (p.event === 'alt-state') {
        recordingPaused = !!p.pressed;
        if (recordingWindow && !recordingWindow.isDestroyed()) {
          recordingWindow.setIgnoreMouseEvents(recordingPaused, { forward: true });
          recordingWindow.webContents.send('calibration:paused', recordingPaused);
        }
      }
    },
    onExit(error) {
      if (hostProcess !== child) return;
      hostClient = null; hostProcess = null; recordingPaused = false;
      dockState = { docked: false, title: '', processId: 0 };
      vision.cancel();
      if (taskRunning) {
        taskHostFailure = error;
        taskCancelled = true;
        emitTask({ status: 'error', error: error.message, message: error.message });
        if (manualContinue) { manualContinue('cancel'); manualContinue = null; }
      }
      if (recordingWindow && !recordingWindow.isDestroyed()) recordingWindow.destroy();
      recordingWindow = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('dock:state', { docked: false, title: '' });
        mainWindow.webContents.send('record:state', { recording: false, steps: recordingPoints });
      }
    }
  });
}
async function hostClick(step, options = {}) {
  ensureHost();
  const client = hostClient, generation = client.clickGeneration;
  let aligning = false;
  try {
    for (;;) {
      if (client !== hostClient || client.closed || client.clickGeneration !== generation) {
        const error = new Error('点击已取消'); error.code = 'HOST_CANCELLED'; throw error;
      }
      try {
        return await client.request('click', { x: step.x, y: step.y, virtual: false }, { timeoutMs: 6000 });
      } catch (error) {
        // A refresh may temporarily take focus away before input has been sent.
        if (!['WINDOW_MOVED','FOREGROUND_PENDING'].includes(error.code) || error.dispatched !== false) throw error;
        if (!aligning) { aligning = true; setAlignmentStatus(true); }
        await sleep(120);
      }
    }
  } finally { if (aligning) setAlignmentStatus(false); }
}
async function hostReadText() {
  ensureHost();
  const response = await hostClient.request('read-text', {}, { timeoutMs: 1800 });
  return String(response.text || '');
}

function hostInput(text){if(taskRunning&&taskCancelled)return;clipboard.writeText(String(text||''));if(!sendHost({action:'paste'}))throw new Error('嵌入程序未连接');}
function hostDelete(count=20){sendHost({action:'delete',count:Math.max(1,Math.min(200,Number(count)||20))});}
async function listWindows(){return listTopWindows();}
async function listTopWindows(){return new Promise((resolve,reject)=>{const rootForPs=ROOT.replace(/'/g,"''");const script=String.raw`$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$currentPid=${process.pid}
$root='${rootForPs}'
$type=@"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class CcrTopWindowList {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr extra);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
"@
Add-Type -TypeDefinition $type
$items=New-Object System.Collections.Generic.List[object]
[CcrTopWindowList]::EnumWindows({
  param([IntPtr]$h,[IntPtr]$l)
  if(-not [CcrTopWindowList]::IsWindowVisible($h)){ return $true }
  $len=[CcrTopWindowList]::GetWindowTextLength($h)
  if($len -le 0){ return $true }
  $procId=[uint32]0
  [void][CcrTopWindowList]::GetWindowThreadProcessId($h,[ref]$procId)
  if($procId -eq 0 -or $procId -eq $currentPid){ return $true }
  $proc=Get-Process -Id $procId -ErrorAction SilentlyContinue
  if(-not $proc -or ($proc.Path -and $proc.Path.StartsWith($root,[StringComparison]::OrdinalIgnoreCase))){ return $true }
  $title=New-Object System.Text.StringBuilder ($len+1)
  [void][CcrTopWindowList]::GetWindowText($h,$title,$title.Capacity)
  $items.Add([pscustomobject]@{
    Id=$procId
    Handle=$h.ToInt64().ToString([Globalization.CultureInfo]::InvariantCulture)
    MainWindowTitle=$title.ToString()
    ProcessName=$proc.ProcessName
  })
  return $true
},[IntPtr]::Zero) | Out-Null
$items | Sort-Object ProcessName,MainWindowTitle | ConvertTo-Json -Compress`;const ps=childProcess.spawn('powershell.exe',['-NoProfile','-Command',script],{windowsHide:true});let out='',err='';ps.stdout.setEncoding('utf8');ps.stderr.setEncoding('utf8');ps.stdout.on('data',c=>out+=c);ps.stderr.on('data',c=>err+=c);ps.on('error',reject);ps.on('close',code=>{if(code!==0){reject(new Error(err.trim()||'无法读取可嵌入程序列表'));return}try{const x=JSON.parse(out||'[]');resolve((Array.isArray(x)?x:[x]).filter(Boolean).map(w=>({id:w.Id,handle:String(w.Handle),title:String(w.MainWindowTitle||''),process:String(w.ProcessName||'')})));}catch{reject(new Error('程序列表读取失败，请重试'))}});});}
ipcMain.handle('window:list',listTopWindows);
ipcMain.handle('window:dock',(_,p)=>{ensureHost();sendHost({action:'dock',handle:String(p.handle),autoReplace:!!p.autoReplace,replaceMode:String(p.replaceMode||'')});return true;});
ipcMain.handle('window:undock',()=>sendHost({action:'undock'}));
ipcMain.handle('window:bounds',(_,b)=>{dockBounds={...b};ensureHost();sendHost({action:'bounds',...b});positionRecordingWindow();return true});
ipcMain.handle('window:input-text',async(_,text)=>{await hostInput(text);return true});
ipcMain.handle('window:read-text',()=>hostReadText());

function positionRecordingWindow(){if(!mainWindow||!dockBounds||!recordingWindow||recordingWindow.isDestroyed())return;const c=mainWindow.getContentBounds();recordingWindow.setBounds({x:Math.round(c.x+dockBounds.x),y:Math.round(c.y+dockBounds.y),width:Math.max(1,Math.round(dockBounds.width)),height:Math.max(1,Math.round(dockBounds.height))},false)}
function focusRecordingWorkbench() {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('工作台已关闭，录制已取消');
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}
async function startRecording(payload = {}) {
  if(positionEditor.isOpen())throw new Error('请先完成点击位置编辑');
  if (taskRunning || vision.isEditing()) throw new Error('请先停止执行或关闭智能识别编辑器');
  if (recordingWindow && !recordingWindow.isDestroyed()) return { recording: true, target: recordingTarget };
  if (!dockState.docked) throw new Error('请先选择程序嵌入');
  if (!dockBounds) throw new Error('嵌入区域尚未准备好');
  focusRecordingWorkbench();
  const session = ++recordingSession;
  recordingTarget = payload.target === 'skip' ? 'skip' : 'main';
  const source = Array.isArray(payload.steps) ? payload.steps : [], fromIndex = Number.isInteger(payload.fromIndex) ? payload.fromIndex : null;
  recordingPoints = fromIndex == null ? [] : source.slice(0, Math.max(0, fromIndex + 1));
  // The transparent mouse surface must never become the foreground window.
  const overlay = new BrowserWindow({ parent: mainWindow, transparent: true, frame: false, alwaysOnTop: true, skipTaskbar: true, focusable: false, show: false, webPreferences: { preload: path.join(__dirname, 'calibration-preload.js'), contextIsolation: true } });
  recordingWindow = overlay;
  try {
    overlay.setAlwaysOnTop(true, 'screen-saver');
    await overlay.loadFile(path.join(__dirname, 'calibration.html'));
    if (recordingWindow !== overlay || session !== recordingSession || overlay.isDestroyed()) throw new Error('录制已结束，启动已取消');
    positionRecordingWindow();
    overlay.setIgnoreMouseEvents(recordingPaused, { forward: true });
    overlay.webContents.send('calibration:paused', recordingPaused);
    overlay.showInactive();
    sendHost({ action: 'recording' });
    mainWindow.webContents.send('record:state', { recording: true, target: recordingTarget, steps: recordingPoints });
    return { recording: true, target: recordingTarget };
  } catch (error) {
    if (!overlay.isDestroyed()) overlay.destroy();
    if (recordingWindow === overlay && session === recordingSession) {
      recordingWindow = null;
      mainWindow?.webContents.send('record:state', { recording: false, target: recordingTarget, steps: recordingPoints });
    }
    throw error;
  }
}
ipcMain.handle('record:start',(_,payload)=>startRecording(payload||{}));
ipcMain.handle('record:stop', async () => {
  if(positionEditor.isOpen())throw new Error('请先完成点击位置编辑');
  const session = ++recordingSession, steps = [...recordingPoints], target = recordingTarget;
  hostClient?.cancelClicks();
  if (recordingWindow && !recordingWindow.isDestroyed()) recordingWindow.destroy();
  recordingWindow = null; recordingTarget = 'main'; activeRecording = steps;
  await patchState({[target === 'skip' ? 'skipRecording' : 'recording']:steps});
  if (session === recordingSession && !recordingWindow && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('record:state', { recording: false, target, steps });
  return steps;
});
ipcMain.handle('automation:record-point', async (event, p) => {
  if (!recordingWindow || recordingWindow.isDestroyed()) throw new Error('未开始录制');
  const overlay = recordingWindow;
  if (event?.sender !== overlay.webContents) throw new Error('录制已结束，旧窗口的点击已取消');
  const x = Math.max(0, Math.min(1, Number(p.x) || 0)), y = Math.max(0, Math.min(1, Number(p.y) || 0));
  if(positionEditor.isOpen()||recordClickInFlight)throw new Error('当前点击位置操作尚未完成');
  recordClickInFlight=true;overlay.hide();
  try {
    focusRecordingWorkbench();
    await sleep(90);
    if (recordingWindow !== overlay || overlay.isDestroyed()) throw new Error('录制已结束，点击已取消');
    const result = await hostClick({ x, y }, { virtual: false });
    if (!result.dispatched) throw new Error('这次点击未发出，请确认微信操作台可见后重试');
    if (recordingWindow !== overlay || overlay.isDestroyed()) return false;
    recordingPoints.push({ type: 'click', x, y, delayMs: 500, label: `${recordingTarget === 'skip' ? '跳过动作' : '点击位置'} ${recordingPoints.length + 1}` });
    mainWindow.webContents.send('record:state', { recording: true, target: recordingTarget, steps: recordingPoints });
    return true;
  } catch (error) {
    if (recordingWindow === overlay && !overlay.isDestroyed()) mainWindow.webContents.send('record:state', { recording: true, target: recordingTarget, steps: recordingPoints, error: error.message });
    throw error;
  } finally {
    recordClickInFlight=false;if (recordingWindow === overlay && !overlay.isDestroyed()) { positionRecordingWindow(); overlay.showInactive(); }
  }
});
ipcMain.handle('record:input',async(_,payload={})=>{if(positionEditor.isOpen())throw new Error('请先完成点击位置编辑');if(!recordingWindow||recordingWindow.isDestroyed())throw new Error('请先开始录制');const kind=String(payload.kind||''),text=String(payload.text||'');if(!['phone','remark','text','delete'].includes(kind))throw new Error('不支持的输入步骤');if(kind==='text'&&!text.trim())throw new Error('固定文字不能为空');const labels={phone:'输入电话',remark:'输入备注',text:'输入固定文字',delete:'全部删除'};const step={type:'input',kind,text:kind==='text'?text:'',count:kind==='delete'?20:undefined,delayMs:kind==='delete'?120:350,label:labels[kind]};recordingPoints.push(step);activeRecording=[...recordingPoints];await patchState({[recordingTarget==='skip'?'skipRecording':'recording']:activeRecording});mainWindow.webContents.send('record:state',{recording:true,target:recordingTarget,steps:activeRecording});return step});
ipcMain.handle('record:clear',async()=>{recordingPoints=[];activeRecording=[];await patchState({recording:[]});const active=!!recordingWindow&&!recordingWindow.isDestroyed();mainWindow?.webContents.send('record:state',{recording:active,steps:[]});return[]});

function remarkFor(row,rule={}){const fallback=[rule.prefixProvince?row.省份:'',rule.prefixCity?row.城市:'',row.商户名称,rule.extra||''].filter(Boolean).join('');const parts=Array.isArray(rule.parts)?rule.parts.filter(p=>p&&p.enabled!==false):[];if(!parts.length)return fallback;return parts.map(part=>{if(part.type==='province')return row.省份||'';if(part.type==='city')return row.城市||'';if(part.type==='district')return row.区县||'';if(part.type==='merchant')return row.商户名称||'';if(part.type==='phone')return row.平台展示电话||'';if(part.type==='custom')return part.text||'';return''}).join('');}
async function hostRequest(action, pending, extra = {}, optional = false) {
  if (optional && !hostProcess) return true;
  ensureHost();
  const result = await hostClient.request(action, extra);
  return action === 'vision-region' ? result.region : result;
}
function emitTask(payload) {
  latestTaskProgress = { ...latestTaskProgress, ...payload };
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('task:state', latestTaskProgress);
}
function validateRunSettings(input = {}, steps) {
  const retryCount = Number(input.retryCount ?? 0), missPauseCount = Number(input.missPauseCount ?? 3);
  if (!Number.isInteger(retryCount) || retryCount < 0 || retryCount > 20) throw new Error('自动重试次数必须为 0–20 的整数');
  if (!Number.isInteger(missPauseCount) || missPauseCount < 1 || missPauseCount > 100) throw new Error('连续未识别次数必须为 1–100 的整数');
  const settings = { pauseOnError: input.pauseOnError !== false, retryCount, missPauseEnabled: !!input.missPauseEnabled, missPauseStepId: String(input.missPauseStepId || ''), missPauseCount, heartbeat: validateHeartbeat(input.heartbeat, steps) };
  if (settings.missPauseEnabled && !steps.some(step => step.type === 'vision' && step.id === settings.missPauseStepId)) throw new Error('请选择连续未识别时需要暂停的智能识别步骤；原步骤可能已被删除或切换');
  return settings;
}
async function waitForTaskDecision(payload) {
  if (taskCancelled) return 'cancelled';
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus(); mainWindow.flashFrame(true);
  try {
    // Install the resolver before notifying the renderer so an immediate reply is retained.
    return await new Promise(resolve => {
      manualContinue = resolve;
      emitTask(payload);
    });
  } finally {
    manualContinue = null;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.flashFrame(false);
  }
}
function setAlignmentStatus(active) {
  if (active) {
    if (!taskRunning || taskCancelled || alignmentProgress) return;
    alignmentProgress = { status: latestTaskProgress.status || 'step', message: latestTaskProgress.message || '' };
    emitTask({ status: 'aligning', message: '正在等待微信窗口恢复前台并完成对齐，恢复后自动继续' });
  } else {
    const previous = alignmentProgress; alignmentProgress = null;
    if (previous && taskRunning && !taskCancelled && latestTaskProgress.status === 'aligning') emitTask(previous);
  }
}
async function executeRegularStep(step, row, remark) {
  if (taskCancelled) return;
  if (!dockState.docked) throw new Error('微信已离开嵌入区域，执行已停止');
  if (step.type === 'click') {
    let result;
    try { result = await hostClick(step, { virtual: false }); }
    catch (error) {
      if (error.dispatched !== false) error.automaticRetryUnsafe = true;
      throw error;
    }
    if (result.cancelled) taskCancelled = true;
    else if (result.dispatched !== true) {
      const error = new Error('窗口控制组件未确认发出点击，请检查当前画面');
      error.automaticRetryUnsafe = result.dispatched !== false;
      throw error;
    }
  } else if (step.kind === 'phone') await hostInput(row.平台展示电话);
  else if (step.kind === 'remark') await hostInput(remark);
  else if (step.kind === 'delete') hostDelete(step.count || 20);
  else await hostInput(step.text);
}
ipcMain.handle('tasks:cancel', () => {
  taskCancelled = true;
  vision.cancel();
  if (manualContinue) { manualContinue('cancel'); manualContinue = null; }
  hostClient?.cancelClicks();
  return true;
});
ipcMain.handle('tasks:continue', () => { if (manualContinue) { manualContinue('continue'); manualContinue = null; return true; } return false; });
ipcMain.handle('tasks:skip', () => { if (manualContinue) { manualContinue('skip'); manualContinue = null; return true; } return false; });
ipcMain.handle('tasks:run', async (_, p = {}) => {
  if(positionEditor.isOpen())throw new Error('请先完成点击位置编辑');
  if (taskRunning) throw new Error('当前已有一套步骤正在执行');
  if (recordingWindow || vision.isEditing()) throw new Error('请先完成录制并关闭智能识别编辑器');
  if (!dockState.docked) throw new Error('请先嵌入微信');
  if (!Array.isArray(p.rows) || !p.rows.length) throw new Error('请先选择需要执行的号码');
  const autoCount = Number(p.autoCount ?? 1);
  if (!Number.isInteger(autoCount) || autoCount < 1 || autoCount > 100) throw new Error('自动次数必须为 1–100 的整数');
  // Set the lock before any await so repeated run clicks cannot start two runners.
  taskRunning = true;
  taskCancelled = false;
  taskHostFailure = null;
  let remaining = p.rows.length, completedRows = 0;
  latestTaskProgress = { index: 0, row: null, remark: '', remaining, totalRows: p.rows.length, completedRows: 0, iteration: 1, totalIterations: autoCount, percent: 0, completedSteps: 0, totalSteps: 0, stepIndex: 0 };
  emitTask({ status: 'running', message: '正在准备执行' });
  try {
    const state = await readState();
    if (taskCancelled) return { cancelled: true, remaining };
    const steps = validateSequence(p.steps?.length ? p.steps : state.recording || []);
    const skipSteps = validateSequence(Array.isArray(p.skipSteps) ? p.skipSteps : state.skipRecording || []);
    if (!steps.length) throw new Error('请先录制或选择一组步骤');
    const runSettings = validateRunSettings(p.runSettings ?? state.runSettings ?? {}, steps);
    const classificationRules=validateClassification(p.classificationRules ?? state.classificationRules,steps);
    let consecutiveMisses = 0;
    const manualLast = !!p.manualLast;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    if (taskCancelled) return { cancelled: true, remaining };
    await vision.prepare([...steps, ...skipSteps, ...classificationRules, ...heartbeatVisionSteps(runSettings.heartbeat)]);
    if (taskHostFailure) throw taskHostFailure;
    if (taskCancelled) return { cancelled: true, remaining };
    for (let i = 0; i < p.rows.length && !taskCancelled; i++) {
      const row = p.rows[i], remark = remarkFor(row, p.remark);
      let sent = false, skipped = false;
      const heartbeat = createHeartbeat(runSettings.heartbeat, {
        recognize: step => vision.recognize(step),
        isCancelled: () => taskCancelled || !!taskHostFailure,
        delay: cancellableDelay,
        onProgress: progress => emitTask(progress)
      });
      for (let n = 0; n < autoCount && !taskCancelled; n++) {
        emitTask({ status: 'running', index: i, row, remark, remaining, completedRows, iteration: n + 1, totalIterations: autoCount, percent: 0, completedSteps: 0, totalSteps: steps.length, stepIndex: 0, branch: null, action: null, attempt: null, hits: null, error: null, heartbeatWaitUntil: null, waitUntil: null, waitMs: null, message: '' });
        const retryCounts = new Map();
        const pendingClassifications = [];
        let requestedSkip = false, heartbeatChecked = false;
        const resumed = () => emitTask({ status: 'running', error: null, message: '', pauseReason: null, retryAttempt: null });
        const checkHeartbeat = async () => {
          while (!taskCancelled) {
            try {
              const decision = await heartbeat.check();
              heartbeatChecked = true;
              return decision;
            } catch (error) {
              if (taskHostFailure) throw taskHostFailure;
              if (taskCancelled) return 'cancelled';
              const action = await waitForTaskDecision({ status: 'paused', pauseReason: 'heartbeat', error: error.message, waitUntil: null, waitMs: null, message: '心跳识别失败，已暂停。重试只重新识别，不重复刚才的操作；也可跳过当前账号。' });
              if (taskCancelled || action === 'cancel') return 'cancelled';
              resumed();
              if (action === 'skip') { requestedSkip = true; return 'skip'; }
            }
          }
          return 'cancelled';
        };
        const callbacks = {
          isCancelled: () => taskCancelled,
          recognize: step => vision.recognize(step),
          performAction: (step, result, action, onAttempt) => { if (!taskCancelled) return vision.performAction(step, result, action, onAttempt); },
          executeRegular: step => executeRegularStep(step, row, remark),
          onProgress: progress => emitTask({ ...progress, status: progress.status === 'sequence-complete' ? 'step' : progress.status }),
          onStepComplete: step => retryCounts.delete(step.id),
          afterStep: async step => {
            if (runSettings.heartbeat.enabled && step.id === runSettings.heartbeat.afterStepId) {
              const decision = await checkHeartbeat();
              if (decision !== 'continue') return decision;
            }
            let done=false;
            while(!done&&!taskCancelled){
              try {await classifyAfterStep(classificationRules,step,{isCancelled:()=>taskCancelled,recognize:s=>vision.recognize(s),onProgress:progress=>emitTask({...progress,status:'classifying',message:'正在识别分类：'+progress.classificationField}),
                onMatch:async(field,value)=>{if(runSettings.heartbeat.enabled)pendingClassifications.push({field,value});else emitTask({status:'classified',classification:{field,value},message:'已识别：'+value})}});done=true;}
              catch(error){const action=await waitForTaskDecision({status:'paused',pauseReason:'classification',error:error.message,message:'分类识别失败，重试只重新识别，不重复刚才的操作。'});if(taskCancelled||action==='cancel')return 'cancelled';if(action==='skip'){requestedSkip=true;return 'skip';}}
            }
            return taskCancelled?'cancelled':'continue';
          },
          onStepError: async (error, step, index) => {
            if (taskHostFailure) throw taskHostFailure;
            if (taskCancelled) return 'cancelled';
            const used = retryCounts.get(step.id) || 0;
            const unsafeToRetry = error.automaticRetryUnsafe || (Object.hasOwn(error, 'dispatched') && error.dispatched !== false) || error.code === 'WINDOW_REPLACED';
            if (!unsafeToRetry && used < runSettings.retryCount) {
              retryCounts.set(step.id, used + 1);
              emitTask({ status: 'retrying', stepIndex: index, error: error.message, retryAttempt: used + 1, retryCount: runSettings.retryCount, message: `第 ${index + 1} 步遇到问题，正在自动重试 ${used + 1}/${runSettings.retryCount} 次` });
              await cancellableDelay(600, () => taskCancelled);
              if (taskCancelled) return 'cancelled';
              resumed();
              return 'retry';
            }
            if (!runSettings.pauseOnError) throw error;
            const reason = unsafeToRetry ? '，当前窗口已变化或操作可能已经发出，请先检查画面' : used ? `，自动重试 ${used} 次后仍未成功` : '';
            const action = await waitForTaskDecision({ status: 'paused', stepIndex: index, pauseReason: 'error', error: error.message, message: `第 ${index + 1} 步遇到问题${reason}，已暂停。处理后可重试当前步骤或跳过号码。` });
            if (taskCancelled || action === 'cancel') return 'cancelled';
            retryCounts.delete(step.id);
            resumed();
            if (action !== 'continue') requestedSkip = true;
            return action === 'continue' ? 'retry' : 'skip';
          },
          onRecognitionResult: async (step, result) => {
            if (!runSettings.missPauseEnabled || step.id !== runSettings.missPauseStepId) return;
            consecutiveMisses = result.matched ? 0 : consecutiveMisses + 1;
            if (consecutiveMisses < runSettings.missPauseCount) return;
            const index = steps.findIndex(item => item.id === step.id);
            const action = await waitForTaskDecision({ status: 'paused', stepIndex: index, pauseReason: 'recognition-miss', error: null, consecutiveMisses, missPauseCount: runSettings.missPauseCount, message: `第 ${index + 1} 步“${step.label || '智能识别'}”连续 ${consecutiveMisses} 次未识别到，已暂停。可重试当前步骤或跳过号码。` });
            if (taskCancelled || action === 'cancel') return 'cancelled';
            consecutiveMisses = 0;
            retryCounts.delete(step.id);
            resumed();
            if (action !== 'continue') requestedSkip = true;
            return action === 'continue' ? 'retry' : 'skip';
          },
          beforeStep: async (step, index) => {
            if (!manualLast || index !== steps.length - 1) return 'continue';
            const action = await waitForTaskDecision({ status: 'waiting', waitingStep: step, skipSteps: skipSteps.length });
            if (action === 'cancel' || taskCancelled) return 'cancelled';
            if (action === 'skip') { requestedSkip = true; return 'skip'; }
            emitTask({ status: 'running', message: '' });
            return 'continue';
          }
        };
        let result;
        // Heartbeat retries stay on this account and iteration, keeping progress
        // and the selection intact until recognition clears or the user skips.
        while (!taskCancelled) {
          heartbeatChecked = false;
          pendingClassifications.length = 0;
          result = await runSequence(steps, callbacks);
          if (taskHostFailure) throw taskHostFailure;
          // A conditional jump may bypass the configured checkpoint. Still
          // inspect the completed account before declaring it done.
          if (result.outcome === 'complete' && runSettings.heartbeat.enabled && !heartbeatChecked) {
            const decision = await checkHeartbeat();
            if (decision !== 'continue') result = { ...result, outcome: decision };
          }
          if (result.outcome !== 'retry-row') break;
          retryCounts.clear();
          emitTask({ status: 'running', percent: 0, completedSteps: 0, stepIndex: 0, branch: null, action: null, attempt: null, hits: null, error: null, pauseReason: null, waitUntil: null, waitMs: null, message: '等待结束，正在重试当前账号' });
        }
        result ||= { outcome: 'cancelled' };
        if (taskHostFailure) throw taskHostFailure;
        if (result.outcome === 'skip' && requestedSkip && skipSteps.length && !taskCancelled) {
          // The same cleanup applies to a manual skip from confirmation or either pause.
          const cleanup = await runSequence(skipSteps, { ...callbacks, beforeStep: undefined, afterStep: undefined, onRecognitionResult: undefined, onProgress: progress => emitTask({ ...progress, status: progress.status === 'sequence-complete' ? 'step' : progress.status, message: '正在执行跳过动作' }) });
          if (cleanup.outcome === 'stop' || cleanup.outcome === 'cancelled') result = cleanup;
        }
        if (taskHostFailure) throw taskHostFailure;
        if (result.outcome === 'stop') { taskCancelled = true; emitTask({ message: '已按识别分支停止整批执行' }); }
        if (result.outcome === 'skip') { skipped = true; break; }
        if (result.outcome === 'cancelled') { taskCancelled = true; break; }
        if (result.outcome === 'complete') for (const classification of pendingClassifications) emitTask({ status: 'classified', classification, message: '已识别：' + classification.value });
        sent = result.outcome === 'complete';
      }
      if (taskCancelled) break;
      remaining--; completedRows++;
      emitTask({ status: 'done', remaining, completedRows, sent: sent && !skipped, skipped, message: skipped ? '已按分支跳过当前号码' : '本套步骤已完成' });
    }
    emitTask({ status: taskCancelled ? 'cancelled' : 'complete', remaining, completedRows, ...(!taskCancelled ? { percent: 100 } : {}) });
    return { cancelled: taskCancelled, remaining };
  } catch (error) {
    if (taskHostFailure) { emitTask({ status: 'error', error: taskHostFailure.message, message: taskHostFailure.message }); throw taskHostFailure; }
    if (taskCancelled) { emitTask({ status: 'cancelled', remaining, completedRows }); return { cancelled: true, remaining }; }
    emitTask({ status: 'error', error: error.message, message: error.message });
    throw error;
  } finally {
    if (taskCancelled && !taskHostFailure && latestTaskProgress.status !== 'cancelled') emitTask({ status: 'cancelled', remaining, completedRows });
    taskRunning = false;
    sendHost({ action: 'background', active: false });
    manualContinue = null;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.flashFrame(false);
  }
});

ipcMain.handle('capture:dock',async(_,p)=>{const sources=await desktopCapturer.getSources({types:['window'],thumbnailSize:{width:900,height:1200}});let source=sources.find(x=>x.name===dockState.title)||sources.find(x=>x.name.includes('微信'));if(!source)throw new Error('找不到微信窗口截图');const buffer=source.thumbnail.toPNG();const file=path.join(SHOT_DIR,`${safeName(p.phone||'截图')}_${Date.now()}.png`);await fs.writeFile(file,buffer);await patchState(state=>{state.screenshots ||= [];state.screenshots.unshift({file,phone:p.phone||'',merchant:p.merchant||'',nickname:p.nickname||'',createdAt:new Date().toISOString()})});return {file};});

