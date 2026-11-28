'use strict';
function registerPositionEditor({ipcMain,BrowserWindow,path,getWindow,getBounds,isBusy,getRecording,savePosition}) {
  let picker=null,finish=null;
  const place=()=>{const w=getWindow(),b=getBounds();if(!picker||picker.isDestroyed()||!b)return;const c=w.getContentBounds();picker.setBounds({x:Math.round(c.x+b.x),y:Math.round(c.y+b.y),width:Math.max(1,Math.round(b.width)),height:Math.max(1,Math.round(b.height))},false);};
  ipcMain.handle('record:edit-position',async(_,payload)=>{
    if(picker||isBusy())throw new Error('请先结束执行或关闭编辑窗口');
    if(!getBounds())throw new Error('请先嵌入要重新设置点击位置的程序');
    const index=Number(payload.index),steps=payload.steps;
    if(!Array.isArray(steps)||!Number.isInteger(index)||steps[index]?.type!=='click')throw new Error('只能编辑点击步骤');
    const window=getWindow(),recording=getRecording();recording?.hide();
    picker=new BrowserWindow({parent:window,transparent:true,frame:false,alwaysOnTop:true,skipTaskbar:true,show:false,webPreferences:{preload:path.join(__dirname,'position-preload.js'),contextIsolation:true}});
    const own=picker;
    const answer=new Promise(resolve=>finish=resolve);
    own.on('closed',()=>finish?.(null));window.on('move',place);window.on('resize',place);
    try{
      await own.loadFile(path.join(__dirname,'position-picker.html'));place();own.setAlwaysOnTop(true,'screen-saver');own.show();own.focus();
      const position=await answer;if(!position)return null;
      const updated=structuredClone(steps);updated[index]={...updated[index],...position};
      return await savePosition(updated,payload.target||'main');
    }finally{window.removeListener('move',place);window.removeListener('resize',place);finish=null;picker=null;if(!own.isDestroyed())own.destroy();if(recording&&!recording.isDestroyed())recording.showInactive();}
  });
  ipcMain.handle('position:choose',(event,p)=>{if(!picker||event.sender!==picker.webContents)return false;if(p===null){finish?.(null);return true;}const x=Number(p.x),y=Number(p.y);if(![x,y].every(n=>Number.isFinite(n)&&n>=0&&n<=1))throw new Error('点击位置无效');finish?.({x,y});return true;});
  return {isOpen:()=>!!picker};
}
module.exports={registerPositionEditor};
