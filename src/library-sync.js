'use strict';
const {randomUUID}=require('node:crypto');
const FIELDS=['微信已添加','微信已发送','无账号'];
const natural=row=>[String(row.商户名称||'').trim(),String(row.平台展示电话||'').replace(/[\s;；,，|]+/g,';')].join('|');
function identifyRows(rows){const found=new Map(),result=[];for(const input of rows){const row={...input,_CCR记录ID:input._CCR记录ID||randomUUID()},key=natural(row),old=found.get(key);if(old){for(const [k,v] of Object.entries(row))if(k!=='_CCR记录ID'&&!old[k]&&v)old[k]=v;}else{found.set(key,row);result.push(row);}}return result;}
function mergeRows(local, external, baseline=[]) {
  const rows=identifyRows(local), byId=new Map(rows.map(r=>[r._CCR记录ID,r])), byNatural=new Map(rows.map(r=>[natural(r),r]));
  const bases=new Map(baseline.map(r=>[r._CCR记录ID||natural(r),r]));let conflicts=0;
  for(const remote of external){let row=byId.get(remote._CCR记录ID)||byNatural.get(natural(remote));if(!row){row={...remote,_CCR记录ID:remote._CCR记录ID||randomUUID()};rows.push(row);byId.set(row._CCR记录ID,row);byNatural.set(natural(row),row);continue;}
    const base=bases.get(row._CCR记录ID)||bases.get(natural(remote));
    for(const [field,value] of Object.entries(remote)){if(field==='_CCR记录ID')continue;if(!base){if(!row[field]&&value)row[field]=value;continue;}const old=String(base[field]??''),mine=String(row[field]??''),theirs=String(value??'');if(mine===old)row[field]=value;else if(theirs!==old&&mine!==theirs)conflicts++;}
  }
  return {rows:identifyRows(rows),conflicts};
}
function registerLibrarySync({ipcMain,childProcess,path,root,fs}) {
  let queue=Promise.resolve();
  function bridge(p){return new Promise((resolve,reject)=>{const exe=path.join(root,'runtime','vision-python','python.exe'),proc=childProcess.spawn(exe,[path.join(__dirname,'xlsx-bridge.py')],{windowsHide:true,stdio:['pipe','pipe','pipe']});let out='',err='';proc.stdout.setEncoding('utf8');proc.stderr.setEncoding('utf8');proc.stdout.on('data',d=>out+=d);proc.stderr.on('data',d=>err+=d);proc.on('error',reject);proc.on('close',code=>{if(code)return reject(new Error(err.trim()||'Excel 同步失败，若表格正在打开请先保存并关闭后重试'));try{resolve(JSON.parse(out))}catch(e){reject(e)}});proc.stdin.on('error',reject);proc.stdin.end(JSON.stringify(p));});}
  ipcMain.handle('library:sync',(_,batch)=>{const run=queue.then(async()=>{let rows=identifyRows(batch.rows),links=structuredClone(batch.excelLinks||[]),conflicts=0;const errors=[];
    for(const link of links){try{if(!path.isAbsolute(link.path)||!link.path.toLowerCase().endsWith('.xlsx'))throw new Error('关联表格路径无效');const remote=await bridge({path:link.path,mode:'read'}),merged=mergeRows(rows,remote.rows,link.baseline||remote.rows);rows=merged.rows;conflicts+=merged.conflicts;const columns=[...new Set([...remote.columns,...(batch.columns||[]),...FIELDS,'_CCR记录ID'])];const remoteById=new Map(remote.rows.map(r=>[r._CCR记录ID,r]));const same=rows.length===remote.rows.length&&columns.every(c=>remote.columns.includes(c))&&rows.every(row=>{const other=remoteById.get(row._CCR记录ID);return other&&columns.every(c=>String(other[c]??'')===String(row[c]??''))});const result=same?{signature:remote.signature}:await bridge({path:link.path,mode:'write',rows,columns,expectedSignature:remote.signature});link.baseline=structuredClone(rows);link.signature=result.signature;link.lastSyncAt=new Date().toISOString();}catch(error){errors.push({path:link.path,message:error.message})}}
    return {rows,excelLinks:links,conflicts,errors};});queue=run.catch(()=>{});return run;});
}
module.exports={FIELDS,natural,identifyRows,mergeRows,registerLibrarySync};
