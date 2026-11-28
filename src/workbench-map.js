window.createWorkbenchMap=function(options){
  const host=document.getElementById('map'),canvas=document.getElementById('workbenchMapCanvas'),status=document.getElementById('workbenchMapStatus');
  let map=null,overlays=[],request=0,lastGeo=null,current=null,starting=null,info=null;
  const message=text=>{status.textContent=text;status.hidden=!text};
  async function ensure(){
    if(map)return map;if(starting)return starting;
    starting=(async()=>{try{await window.loadCcrAMap(options.getConfig());map=new AMap.Map(canvas,{viewMode:'2D',zoom:4,center:[104.5,35.5],mapStyle:'amap://styles/dark',resizeEnable:true});message('');return map}catch(e){message(e.message);throw e}finally{starting=null}})();return starting;
  }
  function point(value){const p=Array.isArray(value)?value.map(Number):String(value||'').split(',').map(Number);return p.length===2&&p.every(Number.isFinite)&&Math.abs(p[0])<=180&&Math.abs(p[1])<=90?p:null;}
  function showRow(row,location){
    info?.close();if(!AMap.InfoWindow)return;
    const content=document.createElement('div');content.className='workbench-poi-info';
    for(const value of [row.商户名称,row.详细地址,row.平台展示电话,location.join(', ')]){const p=document.createElement('p');p.textContent=value||'';content.append(p)}
    info=new AMap.InfoWindow({content,offset:new AMap.Pixel(0,-10)});info.open(map,location);
  }
  async function render(geo,level){
    const ticket=++request;current={geo,level};try{await ensure();if(ticket!==request)return;
      if(overlays.length)map.remove(overlays);overlays=[];const fit=[],selected=new Set(options.getSelected()),nationwide=options.getNationwide();
      for(const feature of geo?.features||[]){const properties=feature.properties||{},adcode=String(properties.adcode||''),active=nationwide||selected.has(adcode),geometry=feature.geometry||{};
        const polygons=geometry.type==='Polygon'?[geometry.coordinates]:geometry.type==='MultiPolygon'?geometry.coordinates:[];
        for(const polygon of polygons){if(!polygon?.length)continue;const shape=new AMap.Polygon({path:polygon,strokeColor:active?'#b995ff':'#8a8199',strokeWeight:active?1.8:.8,fillColor:'#8953db',fillOpacity:active?.26:.035,bubble:false,zIndex:15});shape.on('click',()=>options.onRegion(adcode,properties.name));map.add(shape);overlays.push(shape);fit.push(shape);}
      }
      for(const row of options.getRows().slice(-1500)){const location=point(row.location);if(!location)continue;const dot=new AMap.CircleMarker({center:location,radius:4,strokeColor:'#f1e5ff',strokeWeight:1,fillColor:'#ad79f1',fillOpacity:.95,zIndex:100,bubble:false});dot.on('click',()=>showRow(row,location));map.add(dot);overlays.push(dot);}
      if(geo!==lastGeo){if(fit.length)map.setFitView(fit,true,[35,35,45,35],13);else map.setZoomAndCenter(4,[104.5,35.5]);lastGeo=geo;}message('');
    }catch(e){if(ticket===request)message(e.message)}
  }
  new ResizeObserver(()=>map?.resize()).observe(host);
  return {ensure,message,render,zoom:delta=>map?.setZoom(map.getZoom()+delta),home:()=>{lastGeo=null;map?.setZoomAndCenter(4,[104.5,35.5])},refresh:()=>current?render(current.geo,current.level):ensure().catch(()=>{}),isReady:()=>!!map};
};
