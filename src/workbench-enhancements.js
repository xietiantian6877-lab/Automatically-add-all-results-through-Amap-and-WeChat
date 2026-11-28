/* Recording editing, classification rules and linked workbook synchronization. */
let extraEditorOpen=false,extraEditorId=null,extraEditorPending=false,positionEditing=false,librarySyncBusy=false,librarySyncTimer=null;
const CLASS_FIELDS=['微信已添加','微信已发送','无账号'];
function ensureLibraryIds(){for(const batch of state.batches)for(const row of batch.rows||[])row._CCR记录ID ||= crypto.randomUUID();}
function importedBusinessKey(row){return String(row.商户名称||'').trim()+'|'+String(row.平台展示电话||'').replace(/[\s;；,，|]+/g,';')}
async function importAndMergeLibrary(){
  try{const imported=await window.ccr.importLibrary();if(!imported)return;ensureLibraryIds();
    let batch=state.batches.find(b=>b.excelLinks?.some(l=>l.path.toLowerCase()===imported.source.toLowerCase()));
    if(batch){selectedBatch=batch;currentBatch=batch;await syncLinkedWorkbooks(true);renderBatches();return;}
    const keys=new Set(imported.rows.map(importedBusinessKey));let best=0;
    for(const candidate of state.batches){const overlap=candidate.rows.filter(row=>keys.has(importedBusinessKey(row))).length;if(overlap>best){best=overlap;batch=candidate;}}
    let merged=0,added=0;
    if(batch){const rows=new Map(batch.rows.map(row=>[importedBusinessKey(row),row]));for(const incoming of imported.rows){const existing=rows.get(importedBusinessKey(incoming));if(existing){const id=existing._CCR记录ID;for(const [field,value] of Object.entries(incoming))if(!CLASS_FIELDS.includes(field)||value)existing[field]=value;existing._CCR记录ID=id;merged++;}else{const row={...incoming,_CCR记录ID:incoming._CCR记录ID||crypto.randomUUID()};batch.rows.push(row);rows.set(importedBusinessKey(row),row);added++;}}}
    else{batch={id:'import-'+Date.now(),name:'自定义 · '+imported.name,scope:'自定义导入',keyword:'',createdAt:imported.createdAt||new Date().toISOString(),rows:imported.rows,columns:[...new Set([...COLS,...Object.keys(imported.rows[0]||{}),...STATUS_COLS])],status:'导入'};state.batches.unshift(batch);added=batch.rows.length;}
    batch.excelLinks ||= [];batch.excelLinks.push({path:imported.source,baseline:structuredClone(imported.rows)});ensureLibraryIds();selectedBatch=batch;currentBatch=batch;await saveNow();renderBatches();requestLibrarySync();toast(`导入完成：合并 ${merged} 条，新增 ${added} 条，已关联 Excel 双向同步`);
  }catch(e){toast(e)}
}
function classificationDefaults(){return CLASS_FIELDS.map((field,i)=>({id:'classification-'+i,field,enabled:false,visible:true,afterStepId:'',maxAttempts:3,intervalMs:600,threshold:.85,matchMode:'text',expectedText:['已是你的好友','已发送','用户不存在'][i]}));}
async function editClickPosition(index){
  if(positionEditing||taskRunning||recordingPending||clearPending||smartMacro?.isOpen()||runSettingsOpen||extraEditorOpen)return;
  positionEditing=true;setRecordingUi(recording,recordingTarget);
  const panel=$('.automation-tools');if(panel)panel.open=false;
  try{await new Promise(requestAnimationFrame);await syncDock();await saveNow();const steps=await window.ccr.editPosition({index,steps:state.recording,target:'main'});if(steps){renderSteps(steps);const group=state.recordGroups.find(g=>g.id===state.activeRecordGroupId);if(group)group.steps=structuredClone(steps);await saveNow();toast('点击位置已更新')}}catch(e){toast(e)}finally{positionEditing=false;setRecordingUi(recording,recordingTarget)}
}
async function setExtraModal(open,id){
  if(extraEditorPending||(open&&automationLocked())||(!open&&extraEditorId!==id))return false;
  extraEditorPending=true;
  try{
    if(open){extraEditorOpen=true;setRecordingUi(recording,recordingTarget);try{await window.ccr.setVisionEditorOpen(true)}catch(e){extraEditorOpen=false;setRecordingUi(recording,recordingTarget);throw e;}extraEditorId=id;}
    else{await window.ccr.setVisionEditorOpen(false);extraEditorOpen=false;extraEditorId=null;setRecordingUi(recording,recordingTarget)}
    $('#'+id).hidden=!open;return true;
  }finally{extraEditorPending=false}
}
function renderClassification(){
  $('#classificationRules').innerHTML=state.classificationRules.map((r,i)=>`<section class="classification-rule" data-rule="${i}"><div class="classification-heading"><label><input type="checkbox" data-field="enabled" ${r.enabled?'checked':''}>识别 ${esc(r.field.replace(/^微信/,''))}</label><label><input type="checkbox" data-field="visible" ${r.visible!==false?'checked':''}>显示标签</label></div><div class="classification-grid"><label>在哪一步之后<select data-field="afterStepId"><option value="">请选择步骤</option>${state.recording.map((s,n)=>`<option value="${esc(s.id)}" ${s.id===r.afterStepId?'selected':''}>第 ${n+1} 步 · ${esc(s.label||s.type)}</option>`).join('')}</select></label><label>识别次数<input data-field="maxAttempts" type="number" min="1" max="50" value="${r.maxAttempts}"></label><label>识别方式<select data-field="matchMode">${[['text','文字'],['image','图片'],['image_text','图片 + 文字']].map(([v,t])=>`<option value="${v}" ${v===r.matchMode?'selected':''}>${t}</option>`).join('')}</select></label><label>识别文字<input data-field="expectedText" value="${esc(r.expectedText)}"></label><label>间隔（毫秒）<input data-field="intervalMs" type="number" min="100" max="10000" value="${r.intervalMs}"></label><label>图片相似度<input data-field="threshold" type="number" min="0.5" max="1" step="0.01" value="${r.threshold}"></label></div><div class="classification-assets"><button type="button" class="ghost small" data-class-image="${i}">上传识别图片</button><span>${esc(r.template?.name||'未上传图片')}</span><button type="button" class="purple-soft small" data-class-test="${i}">测试识别</button></div><div data-class-result="${i}" class="class-result"></div></section>`).join('');
}
async function syncLinkedWorkbooks(manual=false){
  if(librarySyncBusy)return;ensureLibraryIds();const batches=state.batches.filter(b=>b.excelLinks?.length);if(!batches.length){if(manual)toast('先导出当前筛选库，或导入一个 Excel 文件以建立关联');return;}
  librarySyncBusy=true;$('#excelSyncState').textContent='Excel 同步中…';let failures=[],conflicts=0;
  try{for(const batch of batches){const snapshot=structuredClone(batch),result=await window.ccr.syncLibrary(snapshot);const byId=new Map(batch.rows.map(r=>[r._CCR记录ID,r])),before=new Map(snapshot.rows.map(r=>[r._CCR记录ID,r]));
      // Keep any edits made while disk IO was in flight, including recognition events.
      for(const incoming of result.rows){const local=byId.get(incoming._CCR记录ID),base=before.get(incoming._CCR记录ID);if(!local){batch.rows.push(incoming);continue;}for(const [k,v] of Object.entries(incoming))if(String(local[k]??'')===String(base?.[k]??''))local[k]=v;}
      batch.excelLinks=result.excelLinks;failures.push(...result.errors);conflicts+=result.conflicts||0;}
    await saveNow();renderPhones();$('#excelSyncState').textContent=failures.length?'Excel 待同步 · 点击重试':conflicts?`已同步 · ${conflicts} 处冲突保留软件编辑`:'Excel 已同步';$('#excelSyncState').title=failures.map(x=>x.path+'：'+x.message).join('\n');if(manual)toast(failures.length?failures.map(x=>x.message).join('；'):conflicts?`已同步，${conflicts} 处双方同时编辑的内容保留软件版本`:'关联 Excel 已双向同步');
  }catch(e){$('#excelSyncState').textContent='Excel 待同步';$('#excelSyncState').title=humanMessage(e);if(manual)toast(e)}finally{librarySyncBusy=false;}
}
function requestLibrarySync(){clearTimeout(librarySyncTimer);librarySyncTimer=setTimeout(()=>syncLinkedWorkbooks(),1200)}
function initWorkbenchEnhancements(){
  state.classificationRules=Array.isArray(state.classificationRules)?state.classificationRules:classificationDefaults();ensureLibraryIds();
  $('#classificationButton').onclick=async()=>{try{if(await setExtraModal(true,'classificationDialog'))renderClassification()}catch(e){toast(e)}};
  $('#classificationClose').onclick=()=>setExtraModal(false,'classificationDialog').catch(toast);
  $('#classificationRules').onchange=e=>{const section=e.target.closest('[data-rule]'),field=e.target.dataset.field;if(!section||!field)return;const r=state.classificationRules[Number(section.dataset.rule)];r[field]=e.target.type==='checkbox'?e.target.checked:e.target.type==='number'?Number(e.target.value):e.target.value;save();renderPhones();};
  $('#classificationRules').onclick=async e=>{const image=e.target.closest('[data-class-image]'),test=e.target.closest('[data-class-test]');try{if(image){const i=Number(image.dataset.classImage),asset=await window.ccr.importVisionImage();if(asset){state.classificationRules[i].template={path:asset.path,name:asset.name,width:asset.width,height:asset.height};save();renderClassification();}}if(test){const i=Number(test.dataset.classTest),r=state.classificationRules[i];test.disabled=true;try{const result=await window.ccr.testClassification(r);$(`[data-class-result="${i}"]`).textContent=result.matched?'已匹配，将标记为：'+r.field:'未匹配：'+(result.reason||'未出现条件');}finally{test.disabled=false;}}}catch(err){toast(err)}};
  $('#syncExcel').onclick=()=>syncLinkedWorkbooks(true);$('#excelSyncState').onclick=()=>syncLinkedWorkbooks(true);$('#exportLibrary').onclick=async()=>{try{await exportBatch(selectedBatch);requestLibrarySync()}catch(e){toast(e)}};
  $('#importLibrary').onclick=importAndMergeLibrary;
  $('#steps').addEventListener('click',e=>{const b=e.target.closest('[data-edit-position]');if(b){e.preventDefault();e.stopImmediatePropagation();editClickPosition(Number(b.dataset.editPosition))}},true);
  $('#phoneList').addEventListener('click',async e=>{const button=e.target.closest('[data-edit-status]');if(!button)return;e.preventDefault();e.stopPropagation();const row=selectedBatch.rows[Number(button.dataset.editStatus)];if(automationLocked())return toast('请先结束当前执行');try{if(!await setExtraModal(true,'rowStatusDialog'))return;$('#rowStatusName').textContent=row.商户名称;$('#rowStatusFields').innerHTML=CLASS_FIELDS.map((f,i)=>`<label><input type="checkbox" data-status-field="${i}" ${row[f]?'checked':''}>${f.replace(/^微信/,'')}</label>`).join('');$('#rowStatusFields').onchange=event=>{const f=CLASS_FIELDS[Number(event.target.dataset.statusField)];if(f){row[f]=event.target.checked?f.replace(/^微信/,''):'';save();renderPhones();requestLibrarySync()}}}catch(err){toast(err)}});
  $('#rowStatusClose').onclick=()=>setExtraModal(false,'rowStatusDialog').catch(toast);
  $('#expandDock').onclick=()=>{document.body.classList.toggle('dock-expanded');$('#expandDock').textContent=document.body.classList.contains('dock-expanded')?'恢复布局':'放大操作区';setTimeout(syncDock,50)};
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&extraEditorId){setExtraModal(false,extraEditorId).catch(toast)}});
  setInterval(()=>syncLinkedWorkbooks(),15000);window.addEventListener('focus',()=>syncLinkedWorkbooks());
}
