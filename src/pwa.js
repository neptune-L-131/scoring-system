import { CORRUPT_KEY, KEY, PREV_KEY } from './constants.js';
import { defaults } from './defaults.js';
import { openModal } from './modal-host.js';
import { loadIssue, parseState, resolveLoadVerdict, setLoadIssue, setLoadVerdict, setPersistBlocked } from './normalize.js';
import { idbGet, idbPut, markInstalled, save, wasInstalled, withTimeout } from './persist.js';
import { esc } from './pure.js';
import { render } from './render.js';
import { runStartupProcessors } from './startup.js';
import { setState, state } from './state.js';
import { toast } from './toast.js';
// pwa.js —— PWA 安装提示
// 由 app.js 按功能拆分（第五轮可维护性重构），行为不变。

// ===== PWA Install =====
let deferredPrompt=null;

// Inject manifest via Blob (works for single-file HTML)
function injectManifest(){
  const manifest={
    name:'计分系统',
    short_name:'计分',
    description:'活力点、进度值、成果点自动计分系统',
    start_url:'.',
    display:'standalone',
    background_color:'#e8e8e8',
    theme_color:'#e8e8e8',
    icons:[]
  };
  const blob=new Blob([JSON.stringify(manifest)],{type:'application/json'});
  const url=URL.createObjectURL(blob);
  let link=document.querySelector('link[rel="manifest"]');
  if(!link){link=document.createElement('link');link.rel='manifest';document.head.appendChild(link);}
  link.href=url;
}

// 注册独立的 Service Worker 文件（整版缓存 + 温和更新，见仓库根目录 sw.js）
function registerSW(){
  if(!('serviceWorker' in navigator))return;
  // updateViaCache:'none'：sw.js 本身不走 HTTP 缓存，push 后能第一时间发现新版本
  navigator.serviceWorker.register('./sw.js',{scope:'./',updateViaCache:'none'}).then(function(reg){
    // 新版本下载完成时让它立即激活：当前页面仍在跑已经加载好的旧代码，不会被打断；
    // 下一次打开就整版切到新版本。首次安装（还没有 controller）时什么都不做。
    function promote(worker){
      if(worker&&navigator.serviceWorker.controller)worker.postMessage({type:'SKIP_WAITING'});
    }
    promote(reg.waiting);
    reg.addEventListener('updatefound',function(){
      const w=reg.installing;
      if(!w)return;
      w.addEventListener('statechange',function(){if(w.state==='installed')promote(w);});
    });
  }).catch(function(){});
}

function initPWA(){
  injectManifest();
  registerSW();

  // Detect if already running as installed app
  function isStandalone(){
    return window.matchMedia('(display-mode: standalone)').matches
      ||window.navigator.standalone===true;
  }

  const btn=document.getElementById('installBtn');

  // If already standalone, hide install button
  if(isStandalone()){
    if(btn)btn.style.display='none';
  }

  // Listen for install prompt (capture deferredPrompt, button already visible)
  window.addEventListener('beforeinstallprompt',e=>{
    e.preventDefault();
    deferredPrompt=e;
  });

  // Listen for app installed event
  window.addEventListener('appinstalled',()=>{
    if(btn)btn.style.display='none';
    deferredPrompt=null;
    toast('已安装至桌面');
  });

  // Also check display-mode change (uninstall scenario)
  window.matchMedia('(display-mode: standalone)').addEventListener('change',e=>{
    if(!btn)return;
    if(e.matches){
      btn.style.display='none';
    }else{
      // Running in browser after uninstall — show button
      btn.style.display='';
    }
  });
}

function installApp(){
  if(!deferredPrompt){
    // Browser doesn't support install prompt — show manual instructions
    openModal('installModal');
    return;
  }
  deferredPrompt.prompt();
  deferredPrompt.userChoice.then(()=>{
    deferredPrompt=null;
    const btn=document.getElementById('installBtn');
    if(btn)btn.style.display='none';
  });
}

// 数据损坏/被截断：先备份原始内容，避免被下一次保存覆盖而彻底丢失
// 固定两个键轮换（latest/prev），不再每次生成时间戳键导致 localStorage 无限膨胀
const CORRUPT_BACKUP_KEY='score_sys_corrupt_backup';
function backupCorrupt(raw){
  try{
    const cur=localStorage.getItem(CORRUPT_BACKUP_KEY);
    if(cur)localStorage.setItem(CORRUPT_BACKUP_KEY+'_prev',cur);
    localStorage.setItem(CORRUPT_BACKUP_KEY,raw);
    // 清理历史版本留下的时间戳键
    const stale=[];
    for(let i=0;i<localStorage.length;i++){
      const k=localStorage.key(i);
      if(k&&k.indexOf(CORRUPT_BACKUP_KEY+'_')===0&&k!==CORRUPT_BACKUP_KEY+'_prev')stale.push(k);
    }
    stale.forEach(function(k){localStorage.removeItem(k);});
  }catch(e){}
}

// 启动装载：只读 IndexedDB；显式区分「有存档 / 真没存档 / 读超时 / 存档丢失」四种结果。
// 超时、读取失败、解析不干净、主键为空但站点用过 —— 一律落下写盘门闩（见 persist-state.js），
// 返回空白默认库仅供渲染，避免用空库覆盖仍然完好的真实存档。
async function loadStateFromStorage(){
  setLoadIssue(null);
  setPersistBlocked(false);
  setLoadVerdict(null);
  const installed=wasInstalled();
  const r=await withTimeout(idbGet(KEY),3000);
  if(r.status==='timeout'){
    setLoadIssue({type:'timeout'});
    setPersistBlocked(true);
    setLoadVerdict({type:'timeout'});
    return defaults();
  }
  if(r.status==='error'){
    // 完全没有 IndexedDB 能力（如某些 file:// 环境）：这是真正的“无存档”
    if(!window.indexedDB){markInstalled();return defaults();}
    setLoadIssue({type:'read-error'});
    setPersistBlocked(true);
    setLoadVerdict({type:'read-error'});
    return defaults();
  }
  const raw=r.value;
  const hasIDB=(raw!==undefined&&raw!==null&&raw!=='');
  if(hasIDB){
    // 非 probe：解析不干净（corrupt / salvaged / future）会自己落下写盘门闩
    const s=parseState(raw);
    markInstalled();
    if(loadIssue){
      backupCorrupt(raw);
      if(loadIssue.type==='corrupt'||loadIssue.type==='salvaged'){
        try{await idbPut(CORRUPT_KEY,raw);}catch(e){}
      }
    }
    return s;
  }
  // 主键为空：标记存在 = 存档丢失（浏览器清理），标记不存在 = 首次安装
  if(installed){
    setLoadIssue({type:'lost'});
    setPersistBlocked(true);
    setLoadVerdict({type:'lost'});
    return defaults();
  }
  return defaults();
}
function hideRecoverBar(){
  const rb=document.getElementById('recoverBar');
  if(rb)rb.style.display='none';
}
// 读档不干净时顶部横幅：说明发生了什么 + 让用户自己选「恢复 / 导入 / 新建空库」。
// 绝不自动替用户决定（自动用空白库继续 = 用空状态覆盖原存档）。
function showLoadBanner(issue){
  const rb=document.getElementById('recoverBar');
  if(!rb)return;
  const info=(typeof issue==='string')?{type:issue}:(issue||{type:'corrupt'});
  const type=info.type||'corrupt';
  const texts={
    timeout:'读取本地存档超时，已暂停写入以免覆盖原有数据。',
    'read-error':'无法读取本地存档，已暂停写入以免覆盖原有数据。',
    lost:'本地存档不见了（浏览器可能清理了站点存储），已暂停写入。可从备份恢复，或导入之前导出的 JSON。',
    corrupt:'本地存档已损坏，已暂停写入以免覆盖。原始内容已备份，可尝试恢复或新建空库。',
    salvaged:'本地存档不完整，只显示了可读部分且尚未写入。可尝试恢复原始内容，或新建空库。',
    future:'本地存档由更高版本（v'+esc(String(info.from||'?'))+'）写入，已暂停写入以保护原数据。请升级应用后再打开。'
  };
  let actions='';
  if(type==='timeout'||type==='read-error'){
    actions='<button class="btn btn-sm" onclick="retryLoadStorage()">重试读取</button>';
  }else if(type!=='future'){
    actions='<button class="btn btn-sm" onclick="attemptRecovery()">尝试恢复</button>'
      +'<button class="btn btn-sm" onclick="importDataFromPicker()">导入备份</button>'
      +'<button class="btn btn-sm" onclick="startFreshArchive()">新建空库</button>';
  }
  rb.style.display='flex';
  rb.innerHTML='<span>'+(texts[type]||'本地存档读取异常，已暂停写入以免覆盖原有数据。')+'</span>'+actions;
}
// 横幅里的「导入备份」：交给顶栏隐藏的 file input，走同一套导入流程
function importDataFromPicker(){
  const el=document.getElementById('importFile');
  if(el)el.click();
}
async function retryLoadStorage(){
  const rb=document.getElementById('recoverBar');
  const btn=rb?rb.querySelector('button'):null;
  if(btn){btn.disabled=true;btn.textContent='重试中…';}
  let r;
  try{r=await withTimeout(idbGet(KEY),5000);}catch(e){r={status:'error',error:e};}
  if(r.status==='ok'){
    const raw=r.value;
    if(raw===undefined||raw===null||raw===''){
      if(wasInstalled()){
        // 重试也确认主键为空，但站点确实用过：仍是“存档丢失”，不能自动开张
        setLoadIssue({type:'lost'});
        setPersistBlocked(true);
        setLoadVerdict({type:'lost'});
        showLoadBanner({type:'lost'});
        toast('本地存档仍然不存在：已保持暂停写入，请从备份恢复或导入','err');
        return;
      }
      // 已确认确实没有存档：解除暂停，按当前内存状态继续（首次安装）
      resolveLoadVerdict();setLoadIssue(null);
      hideRecoverBar();
      save();render();
      toast('已确认本地暂无存档，可以正常使用');
      return;
    }
    // 读到存档：重新走完整启动流程（迁移、结算、渲染口径与正常启动一致）
    if(typeof location.reload==='function'){location.reload();return;}
    const s=parseState(raw);
    if(!loadIssue){
      setState(s);resolveLoadVerdict();
      if(!state.domains.find(d=>d.id==='d_default'))state.domains.unshift({id:'d_default',name:'默认'});
      if(!state.collections.find(c=>c.id==='c_default'))state.collections.unshift({id:'c_default',name:'默认'});
      // 与正常启动保持同一套处理器：活动、债务、贷款、预算结算、跨天基准都要重跑
      runStartupProcessors();
      hideRecoverBar();
      save();render();
      toast('已重新读取本地存档');
      return;
    }
    toast('读取到的存档无法解析，未覆盖原数据','err');
  }else{
    toast(r.status==='timeout'?'读取仍然超时，已继续暂停写入':'读取失败，已继续暂停写入','err');
  }
  if(btn){btn.disabled=false;btn.textContent='重试读取';}
}

// 恢复候选来源，按可靠性排序：损坏快照 → 上一版快照 → localStorage 损坏备份
async function readRecoveryCandidate(){
  const sources=[CORRUPT_KEY,PREV_KEY];
  for(let i=0;i<sources.length;i++){
    let raw=null;
    try{raw=await idbGet(sources[i]);}catch(e){}
    if(raw!==undefined&&raw!==null&&raw!=='')return raw;
  }
  try{
    const raw=localStorage.getItem(CORRUPT_BACKUP_KEY);
    if(raw)return raw;
  }catch(e){}
  return null;
}

async function attemptRecovery(){
  const bar=document.getElementById('recoverBar');
  const btns=bar?[].slice.call(bar.querySelectorAll('button')):[];
  btns.forEach(function(b){b.disabled=true;});
  try{
    const raw=await readRecoveryCandidate();
    if(raw===null){toast('未找到可恢复的原始数据','err');return;}
    // probe：候选内容解析失败不能锁死当前写盘状态，只有真正采纳时才解除门闩
    const s=parseState(raw,{probe:true});
    // 备份本身也解析失败：不能当成恢复成功写入，否则会用空白默认库覆盖现场。
    // 部分可修复（salvaged）属于成功路径，与正常读档口径保持一致。
    if((loadIssue&&loadIssue.type!=='salvaged')||!s||typeof s!=='object'||!s.scores){toast('恢复失败：备份内容无法解析','err');return;}
    setState(s);
    // 用户已显式执行恢复：解除读档失败造成的写盘暂停
    resolveLoadVerdict();
    setLoadIssue(null);
    save();
    render();
    hideRecoverBar();
    toast('已尝试恢复上次数据','ok');
  }finally{
    btns.forEach(function(b){b.disabled=false;});
  }
}

// 用户显式选择「新建空库」：放弃原存档（上一版会留在 _prev 备份里），解除门闩后正常写盘
function startFreshArchive(){
  if(typeof confirm==='function'&&!confirm('新建空库会覆盖当前无法读取的本地存档（上一版仍留在备份里）。确定继续？'))return;
  setState(defaults());
  setLoadIssue(null);
  resolveLoadVerdict();
  hideRecoverBar();
  save();
  render();
  toast('已新建空库；原存档不再被使用','ok');
}

// ===== 存储持久化状态 =====
// 申请持久化存储，降低浏览器自动清理 IndexedDB 的风险。
// 返回值必须检查：未获授权时顶部常驻一条可关闭提示（长期不打开可能被清理）。
async function ensureStoragePersisted(){
  try{
    if(!navigator.storage||typeof navigator.storage.persist!=='function')return;
    let granted=false;
    if(typeof navigator.storage.persisted==='function'){
      try{granted=await navigator.storage.persisted();}catch(e){granted=false;}
    }
    if(!granted){
      try{granted=await navigator.storage.persist();}catch(e){granted=false;}
    }
    if(!granted)showPersistNotice();
  }catch(e){}
}
function showPersistNotice(){
  const el=document.getElementById('persistNotice');
  if(el)el.style.display='flex';
}
function dismissPersistNotice(){
  const el=document.getElementById('persistNotice');
  if(el)el.style.display='none';
}

export { deferredPrompt, injectManifest, registerSW, initPWA, installApp, CORRUPT_BACKUP_KEY, backupCorrupt, loadStateFromStorage, showLoadBanner, retryLoadStorage, attemptRecovery, readRecoveryCandidate, startFreshArchive, importDataFromPicker, ensureStoragePersisted, showPersistNotice, dismissPersistNotice };
