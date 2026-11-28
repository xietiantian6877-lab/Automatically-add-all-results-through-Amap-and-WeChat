document.addEventListener('pointermove',e=>{const c=document.querySelector('#cross');c.style.left=e.clientX+'px';c.style.top=e.clientY+'px'});
let picked=false;document.addEventListener('click',async e=>{if(e.target.closest('button')||picked)return;picked=true;await window.positionPicker.choose({x:e.clientX/innerWidth,y:e.clientY/innerHeight})});
document.querySelector('#cancel').onclick=()=>window.positionPicker.choose(null);
document.addEventListener('keydown',e=>{if(e.key==='Escape')window.positionPicker.choose(null)});
