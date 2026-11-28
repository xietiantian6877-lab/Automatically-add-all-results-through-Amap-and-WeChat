/* Both map views share one AMap SDK and the saved JavaScript credentials. */
window.loadCcrAMap=(()=>{
  let pending=null;
  return async function(config={}){
    if(window.AMap)return window.AMap;
    if(!config.jsKey||!config.securityJsCode)throw new Error('请在资源地图的“地图配置”填写 JavaScript API Key 和安全密钥');
    if(!pending)pending=new Promise((resolve,reject)=>{
      window._AMapSecurityConfig={securityJsCode:config.securityJsCode};
      const script=document.createElement('script');let finished=false;
      const finish=(error)=>{if(finished)return;finished=true;clearTimeout(timer);if(error){script.remove();pending=null;reject(error)}else resolve(window.AMap)};
      const timer=setTimeout(()=>finish(new Error('高德地图加载超时，请检查网络和地图配置')),25000);
      script.src='https://webapi.amap.com/maps?v=2.0&key='+encodeURIComponent(config.jsKey);
      script.onload=()=>finish(window.AMap?null:new Error('高德地图未初始化，请检查地图配置'));
      script.onerror=()=>finish(new Error('无法载入高德地图，请检查网络'));document.head.append(script);
    });
    return pending;
  };
})();
