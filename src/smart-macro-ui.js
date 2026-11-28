/* Editor for image/OCR conditions and per-sequence execution progress. */
window.createSmartMacroUi = function createSmartMacroUi(context) {
  const q = selector => document.querySelector(selector);
  const dialog = q('#visionDialog');
  const form = q('#visionForm');
  const actions = {left:'鼠标左键单击',right:'鼠标右键单击',scroll:'鼠标滚动',continue:'继续下一步',skip:'跳过当前号码',stop:'停止整套任务',goto:'跳转到指定步骤'};
  let draft = null, editingId = '', insertionIndex = 0, busy = false, priorFocus = null, session = 0;
  let completed = 0, total = 0, insertionInitialized = false;
  let crop = null, targetNeedsCrop = false;
  const field = name => form.elements.namedItem(name);
  const copy = value => JSON.parse(JSON.stringify(value));
  const assetOnly = asset => asset ? {path:asset.path,width:asset.width,height:asset.height,name:asset.name} : null;
  function newStep() {
    return {type:'vision',id:context.newId(),label:'智能识别操作',delayMs:350,template:null,targetImage:null,target:null,targetMode:'image',matchMode:'image',expectedText:'',threshold:.85,maxAttempts:3,confirmations:1,intervalMs:600,onFound:{action:'left',scrollClicks:-3,gotoStepId:''},onNotFound:{action:'skip',scrollClicks:-3,gotoStepId:''}};
  }
  function report(message, error=false) {
    const box=q('#visionResult');box.textContent=message;box.classList.toggle('error',error);box.hidden=!message;
  }
  function syncLock() {
    const locked=context.isLocked()||!!draft;q('#insertVision').disabled=locked;q('#visionInsertPosition').disabled=locked;
  }
  function syncSteps() {
    const select=q('#visionInsertPosition'),old=select.value,steps=context.getSteps();
    select.innerHTML='<option value="0">第 1 步之前</option>'+steps.map((s,i)=>`<option value="${i+1}">第 ${i+1} 步之后 · ${context.esc(s.label||s.type)}</option>`).join('');
    select.value=insertionInitialized&&old!==''&&Number(old)<=steps.length?old:String(steps.length);insertionInitialized=true;
    syncLock();
  }
  function branchFields(prefix) {
    const action=field(`${prefix}Action`).value;
    q(`#${prefix}Scroll`).hidden=action!=='scroll';q(`#${prefix}Goto`).hidden=action!=='goto';
  }
  function modeFields() {
    const mode=field('matchMode').value;
    field('expectedText').required=mode!=='image';
    q('#visionTextHint').textContent=mode==='image'?'仅比较图片；填写文字后可切换为“图片 + 文字”。':'图片 + 文字需要两项都匹配；仅文字会在整个微信嵌入区域查找。';
    const targetMode=field('targetMode').value;
    q('#visionTargetHint').textContent=targetMode==='image'?'上传要操作的按钮或局部图片，再在图片内点选鼠标落点。执行时重新查找这个目标，目标位置改变也会跟随；请裁去整屏和无关背景。':targetMode==='anchor'?'上传包含识别图的参考画面，点选操作位置；运行时跟随识别图的位置移动。未识别到时不能执行鼠标操作。':'上传完整的微信嵌入区域截图，再点选鼠标最终位置；运行时按区域比例定位。';
    q('#visionTargetUpload').textContent=targetMode==='image'?'上传操作目标图片':'上传位置图片';
    q('#visionTargetCapture').textContent=targetMode==='image'?'从当前画面截取目标':'使用当前微信画面';
    q('#visionTargetCrop').hidden=targetMode!=='image'||!draft?.targetImage;
    if(targetMode!=='image')crop=null;
    drawCrop();
    const anchor=field('targetMode').value==='anchor';
    for(const option of field('missAction').options)option.disabled=anchor&&['left','right','scroll'].includes(option.value);
  }
  function setBusy(value) {
    busy=value;
    for(const element of form.querySelectorAll('button,input,select'))element.disabled=value;
    q('#visionClose').disabled=value;
    if(!value){modeFields();branchFields('found');branchFields('miss')}
  }
  async function showAsset(kind,asset,dataUrl) {
    const prefix=kind==='template'?'visionTemplate':'visionTarget';
    const img=q(`#${prefix}Image`),placeholder=q(`#${prefix}Empty`),name=q(`#${prefix}Name`);
    const activeSession=session;
    if(!asset){img.removeAttribute('src');img.hidden=true;placeholder.hidden=false;name.textContent='尚未选择图片';q(`#${prefix}Refresh`).disabled=true;if(kind==='targetImage')drawPoint();return}
    name.textContent=`${asset.name||'图片'} · ${asset.width} × ${asset.height}`;q(`#${prefix}Refresh`).disabled=false;
    try {
      const result=dataUrl?{dataUrl}:await window.ccr.previewVisionImage(asset);
      if(activeSession!==session||!draft||draft[kind]?.path!==asset.path)return;
      img.src=result.dataUrl;img.hidden=false;placeholder.hidden=true;
      if(kind==='targetImage')drawPoint();
    } catch(error) {if(activeSession===session){img.hidden=true;placeholder.hidden=false;placeholder.textContent='图片暂时无法预览，请重新上传';report(context.humanMessage(error),true)}}
  }
  function drawPoint() {
    const point=q('#visionPoint'),target=draft?.target;
    point.hidden=!target||!!crop;
    if(target){point.style.left=`${target.x*100}%`;point.style.top=`${target.y*100}%`}
    q('#visionPointText').textContent=crop?'在图片上按住鼠标拖出矩形，框选要操作的按钮或局部区域。':target?`鼠标位置：横向 ${(target.x*100).toFixed(1)}% · 纵向 ${(target.y*100).toFixed(1)}%`:'请在右侧图片上单击，标记鼠标最终位置';
  }
  function cropRect() {
    if(!crop?.start||!crop?.end||!draft?.targetImage)return null;
    const width=Number(draft.targetImage.width),height=Number(draft.targetImage.height);
    const x=Math.round(Math.min(crop.start.x,crop.end.x)*width),y=Math.round(Math.min(crop.start.y,crop.end.y)*height);
    const right=Math.min(width,Math.round(Math.max(crop.start.x,crop.end.x)*width)),bottom=Math.min(height,Math.round(Math.max(crop.start.y,crop.end.y)*height));
    return {x,y,width:right-x,height:bottom-y};
  }
  function drawCrop() {
    const box=q('#visionCropBox'),rect=cropRect();
    q('#visionCropTools').hidden=!crop;q('#visionTargetCrop').disabled=busy||!!crop;
    q('#visionTargetImage').classList.toggle('is-cropping',!!crop);
    box.hidden=!rect;
    if(rect){box.style.left=`${rect.x/draft.targetImage.width*100}%`;box.style.top=`${rect.y/draft.targetImage.height*100}%`;box.style.width=`${rect.width/draft.targetImage.width*100}%`;box.style.height=`${rect.height/draft.targetImage.height*100}%`}
    q('#visionCropApply').disabled=busy||!rect||rect.width<8||rect.height<8;
    q('#visionCropStatus').textContent=rect?`已框选 ${rect.width} × ${rect.height} 像素`:'按住鼠标拖动框选；完成后点击“裁剪为目标图片”。';
    drawPoint();
  }
  function startCrop() {
    if(busy||!draft?.targetImage)return;
    crop={start:null,end:null,pointerId:null};report('');drawCrop();
  }
  function pointFromEvent(event) {
    const rect=q('#visionTargetImage').getBoundingClientRect();
    if(!rect.width||!rect.height)return null;
    return {x:Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width)),y:Math.max(0,Math.min(1,(event.clientY-rect.top)/rect.height))};
  }
  async function applyCrop() {
    if(busy||!draft?.targetImage||!crop)return;
    const rect=cropRect();
    if(!rect||rect.width<8||rect.height<8)return report('请框选至少 8 × 8 像素的操作目标。',true);
    if(targetNeedsCrop&&rect.width>=draft.targetImage.width*.96&&rect.height>=draft.targetImage.height*.96)return report('请只框选要操作的按钮或局部特征，避免将整张微信画面作为操作目标。',true);
    setBusy(true);
    try{
      const asset=await window.ccr.saveVisionCrop({asset:assetOnly(draft.targetImage),rect});
      draft.targetImage=assetOnly(asset);draft.target=null;crop=null;targetNeedsCrop=false;
      await showAsset('targetImage',draft.targetImage,asset.dataUrl);
      report('目标图片已裁剪。请在图片上单击，选择鼠标最终落点。');
    }catch(error){report(context.humanMessage(error),true)}finally{setBusy(false);drawCrop()}
  }
  function loadFields() {
    const values={label:draft.label,delayMs:draft.delayMs??350,targetMode:draft.targetMode||'region',matchMode:draft.matchMode||(draft.expectedText?'image_text':'image'),expectedText:draft.expectedText||'',threshold:draft.threshold??.85,maxAttempts:draft.maxAttempts??3,confirmations:draft.confirmations??1,intervalMs:draft.intervalMs??600};
    for(const [name,value] of Object.entries(values))field(name).value=String(value);
    for(const [prefix,key] of [['found','onFound'],['miss','onNotFound']]){
      const branch=draft[key]||{action:prefix==='found'?'left':'skip'};
      field(`${prefix}Action`).innerHTML=Object.entries(actions).map(([value,label])=>`<option value="${value}">${label}</option>`).join('');
      field(`${prefix}Action`).value=branch.action;
      field(`${prefix}ScrollClicks`).value=String(branch.scrollClicks??-3);
      field(`${prefix}GotoStepId`).innerHTML='<option value="">选择目标步骤</option>'+context.getSteps().filter(s=>s.id!==draft.id).map(s=>`<option value="${context.esc(s.id)}">第 ${context.getSteps().indexOf(s)+1} 步 · ${context.esc(s.label||s.type)}</option>`).join('');
      field(`${prefix}GotoStepId`).value=branch.gotoStepId||'';
      branchFields(prefix);
    }
    modeFields();drawPoint();
  }
  async function open(index,edit=false) {
    if(draft||busy)return;
    if(context.isLocked())return context.toast('请先完成录制或停止执行，再编辑步骤');
    const steps=context.getSteps();
    if(edit&&steps[index]?.type!=='vision')return;
    insertionIndex=Math.max(0,Math.min(steps.length,index));
    draft=edit?copy(steps[index]):newStep();editingId=edit?draft.id:'';crop=null;targetNeedsCrop=false;session++;context.refreshLocks();
    priorFocus=document.activeElement;
    q('#visionTitle').textContent=edit?`编辑第 ${index+1} 步 · 智能识别操作`:`插入智能识别操作 · 第 ${insertionIndex+1} 步`;
    q('#visionSave').textContent=edit?'保存修改':'插入步骤';report('');loadFields();
    try{await window.ccr.setVisionEditorOpen(true)}catch(error){draft=null;context.refreshLocks();return context.toast(error)}
    dialog.hidden=false;
    await Promise.all([showAsset('template',draft.template),showAsset('targetImage',draft.targetImage)]);
    field('label').focus();
  }
  async function close() {
    if(busy)return;
    dialog.hidden=true;busy=true;
    try{await window.ccr.setVisionEditorOpen(false)}catch(error){context.toast(error)}
    finally{draft=null;crop=null;targetNeedsCrop=false;session++;busy=false;context.refreshLocks();priorFocus?.focus()}
  }
  async function withVisibleDock(fn) {
    const panel=q('.automation-tools'),wasOpen=panel?.open;
    if(panel)panel.open=false;
    dialog.hidden=true;
    try{await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));await context.syncDock?.();return await fn()}
    finally{if(panel)panel.open=wasOpen;if(draft)dialog.hidden=false;await context.syncDock?.()}
  }
  function previewActive(value,message='识别测试中，不执行鼠标操作；可随时取消。') {
    q('#macroProgress').classList.toggle('is-previewing',value);
    q('#visionPreviewStatus').hidden=!value;
    q('#cancelVisionTest').hidden=!value;q('#cancelVisionTest').disabled=false;
    q('#visionTestNotice').hidden=!value;q('#visionTestNotice').textContent=message;
  }
  async function selectAsset(kind,capture=false) {
    if(busy||!draft)return;
    setBusy(true);report('');if(capture)previewActive(true,'正在获取微信画面…');
    try{
      const asset=capture?await withVisibleDock(()=>window.ccr.captureVisionImage()):await window.ccr.importVisionImage();
      if(!asset)return;
      draft[kind]=assetOnly(asset);if(kind==='targetImage'){draft.target=null;crop=null;targetNeedsCrop=capture}
      await showAsset(kind,draft[kind],asset.dataUrl);
      if(kind==='targetImage'&&capture&&field('targetMode').value==='image'){crop={start:null,end:null,pointerId:null};report('已取得当前画面。请拖动框选操作目标，裁剪后再点选鼠标落点。')}
    }catch(error){report(context.humanMessage(error),true)}finally{setBusy(false);if(capture)previewActive(false)}
  }
  function number(name,min,max,integer=false) {
    const value=Number(field(name).value);
    if(!Number.isFinite(value)||value<min||value>max||(integer&&!Number.isInteger(value)))throw new Error(`${field(name).dataset.title||name}须在 ${min}–${max} 之间${integer?'，并填写整数':''}`);
    return value;
  }
  function collect() {
    if(!draft?.template?.path)throw new Error('请上传识别图片');
    if(!draft?.targetImage?.path)throw new Error('请上传鼠标位置图片，或使用当前微信画面');
    if(crop)throw new Error('请先完成或取消框选裁剪，再选择鼠标落点');
    if(field('targetMode').value==='image'&&targetNeedsCrop)throw new Error('请先将当前微信画面裁剪为要操作的按钮或局部图片');
    if(!draft.target)throw new Error('请在鼠标位置图片上单击，标记最终操作位置');
    const step={...draft,label:field('label').value.trim()||'智能识别操作',delayMs:number('delayMs',0,60000,true),targetMode:field('targetMode').value,matchMode:field('matchMode').value,expectedText:field('expectedText').value.trim(),threshold:number('threshold',.5,1),maxAttempts:number('maxAttempts',1,50,true),confirmations:number('confirmations',1,50,true),intervalMs:number('intervalMs',100,10000,true)};
    if(step.matchMode!=='image'&&!step.expectedText)throw new Error('请填写要识别的文字，或选择“仅图片”');
    if(step.confirmations>step.maxAttempts)throw new Error('确认命中次数不能大于最多识别次数');
    if(step.targetMode==='anchor'&&step.matchMode==='text')throw new Error('跟随识别图定位需要比较图片，请选择“仅图片”或“图片 + 文字”');
    for(const [prefix,key] of [['found','onFound'],['miss','onNotFound']]){
      const action=field(`${prefix}Action`).value;
      const branch={action,scrollClicks:action==='scroll'?number(`${prefix}ScrollClicks`,-100,100,true):-3,gotoStepId:field(`${prefix}GotoStepId`).value};
      if(action==='scroll'&&branch.scrollClicks===0)throw new Error('滚动格数不能为 0；正数向上，负数向下');
      if(action==='goto'&&!context.getSteps().some(s=>s.id===branch.gotoStepId&&s.id!==step.id))throw new Error(`${prefix==='found'?'识别到':'未识别到'}分支请选择有效的跳转步骤`);
      if(prefix==='miss'&&step.targetMode==='anchor'&&['left','right','scroll'].includes(action))throw new Error('未识别到时没有定位基准，请将该分支设为继续、跳过、停止或跳转');
      step[key]=branch;
    }
    return step;
  }
  async function test() {
    if(busy)return;let step;
    try{step=collect()}catch(error){return report(error.message,true)}
    setBusy(true);previewActive(true);report('识别测试中，只判断图片和文字，不执行鼠标操作…');context.toast('正在测试识别，不执行鼠标操作');
    try{
      const result=await withVisibleDock(()=>window.ccr.testVisionStep(step));
      if(result.cancelled){report('已取消识别测试，当前设置已保留。');return}
      const score=Number.isFinite(Number(result.score))?` · 图片相似度 ${(Number(result.score)*100).toFixed(1)}%`:'';
      const targetResult=result.targetResult||result.target;
      const targetDetail=targetResult&&typeof targetResult==='object'?`\n目标查找：${targetResult.matched?'已找到操作目标':'未找到操作目标'}${Number.isFinite(Number(targetResult.score))?' · 相似度 '+(Number(targetResult.score)*100).toFixed(1)+'%':''}${targetResult.reason?' · '+targetResult.reason:''}`:'';
      report(`${result.matched?'条件识别成功':'条件未确认匹配'}${score} · 检查 ${result.attempts??'—'} 次 · 确认命中 ${result.hits??0}/${step.confirmations}${result.reason?'\n'+result.reason:''}${result.text?'\n识别文字：'+result.text:''}${targetDetail}`,!result.matched||targetResult?.matched===false);
    }catch(error){report(context.humanMessage(error),true)}finally{setBusy(false);previewActive(false)}
  }
  async function commit(event) {
    event.preventDefault();if(busy||context.isLocked())return;
    try{
      const step=collect(),steps=[...context.getSteps()],wasEditing=!!editingId;
      if(editingId){const index=steps.findIndex(s=>s.id===editingId);if(index<0)throw new Error('原步骤已不存在，请关闭后重新插入');steps[index]=step}else steps.splice(insertionIndex,0,step);
      setBusy(true);context.setSteps(steps);editingId=step.id;await context.saveNow();setBusy(false);await close();context.toast(wasEditing?'智能识别步骤已更新':'智能识别步骤已插入');
    }catch(error){setBusy(false);report(context.humanMessage(error),true)}
  }
  let heartbeatCountdownTimer=null;
  function progress(event) {
    clearTimeout(heartbeatCountdownTimer);heartbeatCountdownTimer=null;
    const p=event||{},status=p.status;
    if(Number.isFinite(Number(p.totalSteps)))total=Math.max(0,Number(p.totalSteps));
    if(status==='running'){completed=Number(p.completedSteps)||0;if(p.totalSteps==null)total=context.getSteps().length}
    if(Number.isFinite(Number(p.completedSteps)))completed=Math.max(0,Math.min(total,Number(p.completedSteps)));
    let percent=total?completed/total*100:0;
    if(Number.isFinite(Number(p.percent)))percent=Math.max(0,Math.min(100,Number(p.percent)));
    if(status==='complete')percent=100;
    const bar=q('#macroProgressFill'),track=q('#macroProgressTrack');bar.style.width=`${percent}%`;track.setAttribute('aria-valuenow',String(Math.round(percent)));
    q('#macroProgressPercent').textContent=`${Math.round(percent)}%`;
    const current=Number.isInteger(p.stepIndex)?p.stepIndex+1:null;
    let label=status==='classifying'?'正在识别分类':status==='classified'?'分类已更新':status==='paused'?`已暂停${current?' · 第 '+current+' 步':''}`:status==='retrying'?`正在自动重试 ${p.retryAttempt??0}/${p.retryCount??0} 次${current?' · 第 '+current+' 步':''}`:status==='aligning'?'正在等待微信窗口自动对齐':status==='waiting'?'等待手动确认':status==='recognizing'?`第 ${current||'—'} 步 · ${p.phase==='target'?'正在查找操作目标':'正在识别条件'}`:status==='done'?'本条执行结束':status==='complete'?'全部执行完成':status==='cancelled'?'已取消执行':status==='error'?'执行中断':status==='running'?'开始执行':`正在执行${current?' · 第 '+current+' 步':''}`;
    if(status==='heartbeat-checking')label='正在检查当前账号心跳';
    if(status==='heartbeat-retrying')label='等待结束 · 正在重试当前账号';
    if(status==='heartbeat-clear')label='心跳正常 · 继续执行';
    if(status==='heartbeat-waiting'){
      const remainingMs=Number.isFinite(Number(p.waitUntil))?Math.max(0,Number(p.waitUntil)-Date.now()):Math.max(0,Number(p.waitMs)||0),seconds=Math.ceil(remainingMs/1000),clock=Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
      label='心跳命中 · 等待 '+clock+' 后重试当前账号';
      if(remainingMs>0&&Number.isFinite(Number(p.waitUntil)))heartbeatCountdownTimer=setTimeout(()=>progress(p),Math.min(1000,remainingMs));
    }
    q('#macroProgressLabel').textContent=label;
    const details=[`本套已完成 ${completed} / ${total} 步`];
    if(status==='aligning')details.push('对齐后自动继续，可随时取消');
    if(status==='heartbeat-checking')details.push('文字检查 '+(p.attempt??0)+'/'+(p.maxAttempts??'—')+' 次','连续命中 '+(p.hits??0)+'/'+(p.confirmations??'—')+' 次');
    if(status==='recognizing')details.push(`${p.phase==='target'?'目标查找':'条件检查'} ${p.attempt??0}/${p.maxAttempts??'—'} 次`,`确认命中 ${p.hits??0}/${p.confirmations??'—'}`);
    if(p.iteration!=null&&p.totalIterations!=null)details.push(`第 ${p.iteration}/${p.totalIterations} 轮`);
    if(p.completedRows!=null&&p.totalRows!=null)details.push(`号码 ${p.completedRows}/${p.totalRows}`);
    if(p.branch)details.push(p.branch==='found'?'条件成立':p.branch==='notFound'?'条件未成立':String(p.branch));
    if(status==='paused'&&p.pauseReason==='recognition-miss')details.push(`连续未识别到 ${p.consecutiveMisses??0}/${p.missPauseCount??'—'} 次`);
    if(p.message)details.push(context.humanMessage(p.message));
    if(p.error&&p.error!==p.message)details.push(context.humanMessage(p.error));
    q('#macroProgressDetail').textContent=details.join(' · ');q('#macroProgressDetail').title=details.join(' · ');
    q('#macroProgress').dataset.status=status||'idle';
    for(const element of q('#steps').children)element.classList.toggle('step-current',Number(element.dataset.stepIndex)===p.stepIndex&&!['done','complete','cancelled','error'].includes(status));
  }
  function describe(step) {
    const mode=step.matchMode==='text'?'文字':step.matchMode==='image_text'?'图片 + 文字':'图片';
    return `${mode}识别${step.expectedText?'“'+step.expectedText+'”':''} · ${step.targetMode==='image'?'实时查找操作目标 · ':''}最多 ${step.maxAttempts||3} 次 / 连续确认 ${step.confirmations||1} 次 · 识别到：${actions[step.onFound?.action]||'继续下一步'} · 未识别到：${actions[step.onNotFound?.action]||'跳过当前号码'}`;
  }
  q('#insertVision').onclick=()=>open(Number(q('#visionInsertPosition').value));
  q('#cancelVisionTest').onclick=async()=>{q('#cancelVisionTest').disabled=true;q('#visionTestNotice').textContent='正在取消，请稍候…';try{await window.ccr.cancelVisionTest()}catch(error){q('#cancelVisionTest').disabled=false;context.toast(error)}};
  q('#visionClose').onclick=close;q('#visionCancel').onclick=close;
  q('#visionTemplateUpload').onclick=()=>selectAsset('template');q('#visionTargetUpload').onclick=()=>selectAsset('targetImage');q('#visionTargetCapture').onclick=()=>selectAsset('targetImage',true);
  q('#visionTemplateRefresh').onclick=()=>showAsset('template',draft?.template);q('#visionTargetRefresh').onclick=()=>showAsset('targetImage',draft?.targetImage);
  q('#visionTargetCrop').onclick=startCrop;q('#visionCropApply').onclick=applyCrop;q('#visionCropCancel').onclick=()=>{if(!busy){crop=null;drawCrop()}};
  const targetImage=q('#visionTargetImage');
  targetImage.onclick=event=>{if(busy||crop||!draft?.targetImage)return;const point=pointFromEvent(event);if(point){draft.target=point;drawPoint()}};
  targetImage.onpointerdown=event=>{if(busy||!crop||event.button!==0)return;const point=pointFromEvent(event);if(!point)return;event.preventDefault();crop.start=point;crop.end=point;crop.pointerId=event.pointerId;targetImage.setPointerCapture(event.pointerId);drawCrop()};
  targetImage.onpointermove=event=>{if(busy||!crop||crop.pointerId!==event.pointerId)return;crop.end=pointFromEvent(event)||crop.end;drawCrop()};
  targetImage.onpointerup=event=>{if(!crop||crop.pointerId!==event.pointerId)return;crop.end=pointFromEvent(event)||crop.end;crop.pointerId=null;if(targetImage.hasPointerCapture(event.pointerId))targetImage.releasePointerCapture(event.pointerId);drawCrop()};
  targetImage.onpointercancel=()=>{if(crop){crop.pointerId=null;drawCrop()}};
  targetImage.onkeydown=event=>{if(!draft?.targetImage||busy||crop)return;if(event.key==='Enter'||event.key===' '){event.preventDefault();draft.target=draft.target||{x:.5,y:.5};drawPoint()}else if(['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(event.key)){event.preventDefault();const point=draft.target||{x:.5,y:.5},delta=event.shiftKey?.01:.001;draft.target={x:Math.max(0,Math.min(1,point.x+(event.key==='ArrowRight'?delta:event.key==='ArrowLeft'?-delta:0))),y:Math.max(0,Math.min(1,point.y+(event.key==='ArrowDown'?delta:event.key==='ArrowUp'?-delta:0)))};drawPoint()}};
  field('matchMode').onchange=modeFields;field('targetMode').onchange=modeFields;
  field('expectedText').oninput=()=>{if(field('expectedText').value.trim()&&field('matchMode').value==='image')field('matchMode').value='image_text';modeFields()};
  field('foundAction').onchange=()=>branchFields('found');field('missAction').onchange=()=>branchFields('miss');q('#visionTest').onclick=test;form.onsubmit=commit;
  dialog.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();close()}if(event.key==='Tab'){const nodes=[...dialog.querySelectorAll('button,input,select,img[tabindex]')].filter(el=>!el.disabled&&el.getClientRects().length);const first=nodes[0],last=nodes.at(-1);if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus()}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus()}}});
  syncSteps();
  return {open,close,syncSteps,syncLock,progress,describe,isOpen:()=>!!draft};
};
