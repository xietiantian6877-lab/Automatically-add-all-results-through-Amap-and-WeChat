'use strict';
function coordinate(value) {
  const p = Array.isArray(value) ? value.map(Number) : String(value || '').split(',').map(Number);
  if (p.length !== 2 || !p.every(Number.isFinite) || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90) throw new Error('请输入有效的经度、纬度');
  return p;
}
function distance(a, b) {
  const r = Math.PI / 180, dlat = (b[1] - a[1]) * r, dlng = (b[0] - a[0]) * r;
  return 6371.0088 * 2 * Math.asin(Math.min(1, Math.sqrt(Math.sin(dlat/2)**2 + Math.cos(a[1]*r)*Math.cos(b[1]*r)*Math.sin(dlng/2)**2)));
}
function registerResourceService({ ipcMain, amap, readState, fs, path, root, dialog, getWindow }) {
  const jobs = new Map();
  const key = async () => { const s = await readState(); if (!s.apiKey) throw new Error('请先在工作台填写高德 Web 服务 Key'); return s.apiKey; };
  const normalizePoi = poi => ({...poi,location:coordinate(poi.location)});
  async function roadRoute(k, origin, poi, requestedMode) {
    const mode=requestedMode==='walking'?'walking':'driving';
    const data=await amap(`/v3/direction/${mode}`,{key:k,origin:coordinate(origin).map(n=>n.toFixed(6)).join(','),destination:coordinate(poi.location).map(n=>n.toFixed(6)).join(','),strategy:mode==='driving'?11:'',extensions:'all'});
    const best=(data.route?.paths||[]).sort((a,b)=>Number(a.distance)-Number(b.distance))[0];
    if(!best)throw new Error('高德未返回可行路线');
    const points=(best.steps||[]).flatMap(step=>String(step.polyline||'').split(';').filter(Boolean).map(coordinate));
    if(points.length<2)throw new Error('高德未返回道路坐标');
    return {poiId:poi.id,path:points,distance:Number(best.distance),duration:Number(best.duration),steps:best.steps};
  }
  ipcMain.handle('resource:place-detail',async(_,id)=>{
    if(!/^[a-zA-Z0-9]+$/.test(String(id)))throw new Error('地点编号无效');
    const data=await amap('/v3/place/detail',{key:await key(),id,extensions:'all'});
    if(!data.pois?.length)throw new Error('高德暂未返回该地点的详细信息');
    return normalizePoi(data.pois[0]);
  });
  ipcMain.handle('resource:destination-search',async(_,p)=>{
    const keyword=String(p.keyword||'').trim();if(!keyword)throw new Error('请输入目的地名称或地址');
    const data=await amap('/v3/place/text',{key:await key(),keywords:keyword,city:p.city||'',citylimit:false,offset:20,page:1,extensions:'all'});
    const pois=[];for(const poi of data.pois||[]){try{pois.push(normalizePoi(poi))}catch{}}
    if(p.origin)pois.sort((a,b)=>distance(p.origin,a.location)-distance(p.origin,b.location));
    return pois;
  });
  ipcMain.handle('resource:destination-add',async(_,p)=>{
    const id=String(p.id),job={cancelled:false};if(jobs.has(id))throw new Error('目的地正在添加');
    const origin=coordinate(p.origin?.location),point=coordinate(p.poi?.location);jobs.set(id,job);
    try{
      const k=await key();let poi={...p.poi,location:point};
      if(!poi.id){const data=await amap('/v3/geocode/regeo',{key:k,location:point.join(','),extensions:'all'});poi={...poi,id:'manual:'+point.join(','),name:poi.name||data.regeocode?.formatted_address||'手动目的地',address:data.regeocode?.formatted_address||'',attributes:data.regeocode};}
      poi={...poi,manual:true,straightKm:distance(origin,point)};
      if(job.cancelled)return {cancelled:true};
      const route=await roadRoute(k,origin,poi,p.mode);
      return job.cancelled?{cancelled:true}:{poi,route};
    }finally{jobs.delete(id)}
  });
  ipcMain.handle('resource:locate', async (_, p) => {
    const k = await key(); let location;
    if (/^\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*$/.test(p.address || '')) location = coordinate(p.address);
    else { const d = await amap('/v3/geocode/geo', { key:k, address:String(p.address || '').trim(), city:p.city || '' }); if (!d.geocodes?.length) throw new Error('未找到这个地址，请填写更完整的省市和地址'); location = coordinate(d.geocodes[0].location); }
    return describe(location, k);
  });
  async function describe(location, k) {
    const data = await amap('/v3/geocode/regeo', { key:k, location:location.join(','), extensions:'all' });
    const address = data.regeocode?.addressComponent || {}, provinceCode = String(address.adcode || '').slice(0,2) + '0000';
    const district = await amap('/v3/config/district', { key:k, keywords:provinceCode, subdistrict:2, extensions:'all' });
    const province = district.districts?.[0];
    if (!province?.polyline) throw new Error('无法确认当前位置所属省份边界，请换一个省内位置');
    const boundary = province.polyline.split('|').map(ring => ring.split(';').map(coordinate));
    const maxKm = Math.ceil(boundary.reduce((maximum,ring)=>ring.reduce((maximum,point)=>Math.max(maximum,distance(location,point)),maximum),0));
    return { location, name:data.regeocode.formatted_address, provinceCode, provinceName:province.name, maxKm, boundary, district:province, attributes:data.regeocode };
  }
  ipcMain.handle('resource:point', async (_, p) => describe(coordinate(p.location), await key()));
  ipcMain.handle('resource:cancel', (_, id) => { const job=jobs.get(String(id)); if(job)job.cancelled=true; return true; });
  ipcMain.handle('resource:search', async (event, p) => {
    const id=String(p.id),job={cancelled:false}; if(jobs.has(id))throw new Error('搜索已在进行');
    const origin=coordinate(p.origin?.location), radius=Number(p.radiusKm), keyword=String(p.keyword||'').trim();
    if (!keyword || !Number.isFinite(radius) || radius <= 0 || radius > Number(p.origin.maxKm)) {jobs.delete(id);throw new Error('请设置关键词和省内搜索半径');}
    jobs.set(id,job);
    const progress = payload => { if(!event.sender.isDestroyed())event.sender.send('resource:progress',{id,...payload}); };
    const pois=[],seen=new Set(),routes=[],issues=[]; let truncated=false;
    try {
      const k=await key(),areas=radius<=50?[null]:(p.origin.district?.districts || []).flatMap(city=>city.districts?.length?city.districts:[city]);
      if(!areas.length)areas.push({adcode:p.origin.provinceCode});
      for(let unit=0;unit<areas.length&&!job.cancelled;unit++) {
        for(let page=1;page<=40&&!job.cancelled;page++) {
          progress({phase:'search',message:`正在搜索 ${areas[unit]?.name||'周边'} · 第 ${page} 页`,pois:pois.length});
          const d=await amap(radius<=50?'/v3/place/around':'/v3/place/text',{key:k,keywords:keyword,location:radius<=50?origin.join(','):'',radius:radius<=50?Math.round(radius*1000):'',city:areas[unit]?.adcode||p.origin.provinceCode,citylimit:true,sortrule:'distance',offset:25,page,extensions:'all'});
          if(job.cancelled)break;
          const list=Array.isArray(d.pois)?d.pois:[]; let added=0;
          for(const poi of list){let loc;try{loc=coordinate(poi.location)}catch{continue} const identity=poi.id||`${poi.name}:${poi.location}`;if(seen.has(identity))continue;seen.add(identity);added++;if(String(poi.adcode||'').slice(0,2)!==p.origin.provinceCode.slice(0,2))continue;const straightKm=distance(origin,loc);if(straightKm<=radius)pois.push({...poi,location:loc,straightKm});}
          if(list.length<25||!added||page*25>=Number(d.count))break;
          if(page===40)truncated=true;
        }
      }
      pois.sort((a,b)=>a.straightKm-b.straightKm);
      progress({phase:'pois',pois, message:`找到 ${pois.length} 个地点，正在规划道路路线`});
      for(let i=0;i<pois.length&&!job.cancelled;i++){
        const poi=pois[i];progress({phase:'route',completed:i,total:pois.length,message:`规划路线 ${i+1}/${pois.length} · ${poi.name}`});
        try{
          const route=await roadRoute(k,origin,poi,p.mode);
          if(job.cancelled)break;
          routes.push(route);progress({phase:'route-result',route,poi});
        }catch(error){issues.push({name:poi.name,message:error.message});if(String(error.amapCode||'').startsWith('AMAP_')||['10001','10002','10003','10009','10012'].includes(error.amapCode))throw error;}
      }
      return {origin:p.origin,keyword,radiusKm:radius,mode:p.mode||'driving',pois,routes,issues,truncated,cancelled:job.cancelled,createdAt:new Date().toISOString()};
    }finally{jobs.delete(id)}
  });
  const library=path.join(root,'data','resource-library');
  ipcMain.handle('resource:save',async(_,p)=>{if(!Array.isArray(p.levels)||!p.levels.length)throw new Error('请先完成一次搜索');await fs.mkdir(library,{recursive:true});const id=`resource-${Date.now()}`;await fs.writeFile(path.join(library,id+'.json'),JSON.stringify({id,name:String(p.name||'资源搜索'),...p},null,2),'utf8');return id;});
  ipcMain.handle('resource:list',async()=>{await fs.mkdir(library,{recursive:true});const list=[];for(const name of await fs.readdir(library)){if(!/^resource-\d+\.json$/.test(name))continue;try{const d=JSON.parse(await fs.readFile(path.join(library,name),'utf8'));list.push({id:d.id,name:d.name,levels:d.levels.length,createdAt:d.levels[0]?.createdAt});}catch{}}return list.reverse();});
  ipcMain.handle('resource:load',async(_,id)=>{if(!/^resource-\d+$/.test(id))throw new Error('搜索记录编号无效');return JSON.parse(await fs.readFile(path.join(library,id+'.json'),'utf8'));});
  ipcMain.handle('resource:image',async()=>{const w=getWindow(),choice=await dialog.showSaveDialog(w,{title:'保存资源地图图片',defaultPath:path.join(root,'导出',`资源地图-${Date.now()}.png`),filters:[{name:'PNG 图片',extensions:['png']}]});if(choice.canceled)return null;const image=await w.webContents.capturePage();await fs.writeFile(choice.filePath,image.toPNG());return choice.filePath;});
}
module.exports={coordinate,distance,registerResourceService};
