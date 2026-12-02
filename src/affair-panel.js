// affair-panel.js —— 项目面板的渲染层（从 render-work.js 原样抽出，第二步只搬不改）
//
// 职责一句话：把项目数据渲染成卡片/日程/日历，只读 state，只写 innerHTML；
// 绝不写账、绝不改项目字段、不开事务、不落盘（唯一的 save() 是折叠区开合状态）。
// 依赖方向：panel → core（只取 affairCanUndo），panel 不得 import affair-modal。
//
// 迁移说明（本批约束：行为零变化）：
// 1) 本文件自带面板私有的展示状态（affairView / affairCalCursor / affairCalSelected /
//    affairDoneOpen / affairMenuTarget）；reset 由 render-work.js 注册时调 resetAffairPanelUiState()。
// 2) 6 个日期格式化函数已下沉到 pure.js（panel 与 modal 都要用），这里只 import。
// 3) 注册动作（registerPanelTarget('work.affairs') / initAffairMenuDismiss）仍留在 render-work.js，
//    与 chore-render.js 的做法一致，避免模块顶层副作用。
import { affairCanUndo } from './affair-core.js';
import { stepChoreRef } from './affair-steps.js';
import { budgetBadgeHTML } from './budget-binding.js';
import { conversionUndoState, lastConversion } from './entity-convert.js';
import { save } from './persist.js';
import { affairDoneSteps, affairIsDone, affairLastAdvance, affairSteps, affairTotalSteps, daysSince, esc, escAttr, fmt, fmtClock, fmtDateCal, fmtPlan, fmtTime, frSameDay, now } from './pure.js';
import { renderPanel } from './render-targets.js';
import { state } from './state.js';
import { addDays, dayStart, weekStart } from './time.js';
import { choreDoneNow } from './utils.js';
import { affairCardView } from './view-models.js';
import { ZONE_END, actionsRowHTML, emptyHTML, tagHTML, zoneHTML, zoneStartHTML } from './view-primitives.js';

let affairView='list';
let affairCalCursor=null;
let affairCalSelected=null;
let affairDoneOpen=false;

function affairTags(a){
  const v=affairCardView(a);
  return tagHTML(v.tagKind,esc(v.tagText));
}
// ===== 项目预设 =====
function renderAffairPresetsHTML(){
  const presets=state.affairPresets||[];
  let h='<div class="affair-presets">'
    +'<div class="affair-presets-head"><span class="affair-presets-title">预设</span>'
    +'<button class="btn btn-sm" onclick="openPresetModal()">＋ 新建预设</button></div>';
  if(presets.length){
    h+='<div class="affair-preset-chips">'+presets.map(function(p){
      return '<span class="affair-preset-chip" onclick="openPresetModal(\''+p.id+'\')">'+esc(p.name)+'<b>+'+fmt(p.totalReward)+'</b></span>';
    }).join('')+'</div>';
  }else{
    h+='<div class="affair-presets-empty">没有预设。新建后，可在新建项目时一键套用总奖励与曲线。</div>';
  }
  h+='</div>';
  return h;
}

function renderAffairs(){
  const panel=document.getElementById('affairPanel');
  if(!panel)return;
  const affairs=state.affairs||[];
  const active=affairs.filter(function(a){return !a.archived;});
  const archived=affairs.filter(function(a){return a.archived;});
  const meta=document.getElementById('affairMeta');
  if(meta){
    const open=active.filter(function(a){return !a.doneAt;}).length;
    meta.textContent=affairs.length?('共'+affairs.length+' · 未完成'+open+(archived.length?' · 已归档'+archived.length:'')):'';
  }
  let html=renderAffairPresetsHTML();
  html+=affairDeleteUndoBarHTML();
  // 1. 进行中区（有步骤未全完成，或已开始推进的无步骤事务）
  const inProg=active.filter(function(a){return !a.doneAt&&(affairTotalSteps(a)>0||(a.currentCell||0)>0);})
    .sort(function(a,b){return (b.totalReward||0)-(a.totalReward||0)||affairLastAdvance(a)-affairLastAdvance(b);});
  html+=affairZoneStart('inprog','进行中',inProg.length,'');
  html+=inProg.length?inProg.map(affairInProgressCardHTML).join(''):'<div class="affair-empty">暂无进行中的项目</div>';
  html+=AFFAIR_ZONE_END;
  // 2. 日程区（列表/日历视图切换只影响本区呈现）
  const schedCount=affairUnits().length;
  html+=affairZoneStart('schedule','日程',schedCount,'<button class="affair-view-toggle" onclick="event.stopPropagation();toggleAffairView()">'+(affairView==='cal'?'列表':'日历')+'</button>');
  html+=(affairView==='cal')?renderAffairCalendar():renderAffairSchedule();
  html+=AFFAIR_ZONE_END;
  // 3. 草稿区（无步骤、未安排、尚未推进）
  const drafts=active.filter(function(a){return !a.doneAt&&!a.plannedAt&&affairTotalSteps(a)===0&&(a.currentCell||0)===0;})
    .sort(function(a,b){return (b.createdAt||0)-(a.createdAt||0);});
  html+=affairZoneStart('draft','草稿',drafts.length,'');
  html+=drafts.length?drafts.map(affairDraftCardHTML).join(''):'<div class="affair-empty">没有草稿</div>';
  html+=AFFAIR_ZONE_END;
  // 4. 已完成（折叠组，默认收起，置于最底部）
  const done=active.filter(function(a){return affairIsDone(a);});
  html+=doneZoneHTML(done);
  // 5. 已归档（规则归档的项目集中在此，可单独恢复）
  if(archived.length){
    html+=zoneHTML({id:'affair-zone-archived',collapsed:true,onclick:"toggleAffairZone('archived')",title:'已归档',count:archived.length,
      body:archived.map(function(a){
        return '<div class="card affair-card" style="opacity:.7">'
          +'<div class="affair-row"><div class="affair-name-wrap"><span class="affair-name">'+esc(a.name)+'</span></div>'
          +actionsRowHTML('affair-actions','<span class="affair-time">归档于 '+(a.archivedAt?fmtTime(a.archivedAt):'—')+'</span>'
          +'<button class="btn btn-sm" onclick="restoreAffair(\''+a.id+'\')">恢复</button>')
          +'</div></div>';
      }).join('')});
  }
  panel.innerHTML=html;
}

function affairStatusLine(a){
  const total=a.totalReward||0;
  if(affairIsDone(a)){
    let s='已完成 · +'+fmt(total);
    if(a.ach&&a.ach.enabled&&a.ach.amount)s+=' · +'+fmt(a.ach.amount)+' 成果';
    return s;
  }
  let s='当前格 +'+fmt(a.alreadyGiven||0);
  const t=affairTotalSteps(a);
  if(t>0)s+=' · 已完成 '+affairDoneSteps(a)+'/'+t+' 步';
  if(a.ach&&a.ach.enabled&&a.ach.amount)s+=' · (+'+fmt(a.ach.amount)+' 成果)';
  return s;
}
function affairAxisHTML(a){
  const cell=a.currentCell||0;
  const draggable=(affairTotalSteps(a)===0&&!a.doneAt);
  let ticks='';
  for(let i=0;i<10;i++){ticks+='<i class="stage-tick'+(i%2===0?' major':'')+'" style="left:'+(i*10)+'%"></i>';}
  return '<div class="affair-axis'+(draggable?' draggable':'')+'" data-affair-id="'+a.id+'"'+(draggable?'':' style="pointer-events:none"')+'>'
    +'<div class="stage-track">'+ticks+'<div class="stage-thumb" style="left:'+(cell*10+5)+'%"></div></div>'
    +'</div>';
}
function affairZoneStart(key,title,count,extra){
  const collapsed=(state.affairCollapsed||[]).indexOf(key)>=0;
  return zoneStartHTML({id:'affair-zone-'+key,collapsed:collapsed,onclick:"toggleAffairZone('"+key+"')",title:title,count:count,extra:extra});
}
const AFFAIR_ZONE_END=ZONE_END;
function doneZoneHTML(done){
  const collapsed=!affairDoneOpen;
  return zoneHTML({id:'affair-zone-done',collapsed:collapsed,onclick:'toggleAffairDone()',title:'已完成',count:done.length,body:done.length?done.map(affairDoneCardHTML).join(''):emptyHTML('affair-empty','无')});
}
function toggleAffairZone(key){
  const arr=state.affairCollapsed||[];
  const i=arr.indexOf(key);
  if(i>=0)arr.splice(i,1);else arr.push(key);
  state.affairCollapsed=arr;
  save();
  const el=document.getElementById('affair-zone-'+key);
  if(el)el.classList.toggle('collapsed',arr.indexOf(key)>=0);
}
function affairMoreBtn(a){
  return '<button class="btn btn-sm affair-more" onclick="toggleAffairMenu(event,\''+a.id+'\')">⋯</button>';
}
// 只在确实可撤销时出现；不可撤销时整颗按钮不渲染，避免每张卡挂一个灰按钮。
function affairUndoBtnHTML(a){
  if(!affairCanUndo(a))return '';
  return '<button class="btn btn-sm affair-undo" title="撤销最近一次推进（最多保留最近 5 步）" onclick="event.stopPropagation();affairUndoAction(\''+a.id+'\')">↺ 撤销</button>';
}
let affairMenuTarget=null;
function toggleAffairMenu(e,id){
  e.stopPropagation();
  if(affairMenuTarget===id){closeAffairMenu();return;}
  affairMenuTarget=id;
  const a=state.affairs.find(function(x){return x.id===id;});
  if(!a)return;
  let menu=document.getElementById('affairMenu');
  if(!menu){menu=document.createElement('div');menu.id='affairMenu';menu.className='affair-menu';document.body.appendChild(menu);}
  const canUndo=affairCanUndo(a);
  const lastConv=lastConversion();
  const convState=(lastConv&&lastConv.entityId===id)?conversionUndoState():null;
  let convItem='';
  if(convState){
    convItem=convState.ok
      ?'<button onclick="undoConversion();closeAffairMenu()">撤销转换</button>'
      :'<button disabled title="'+escAttr(convState.reason)+'">撤销转换（不可用）</button>';
  }
  menu.innerHTML=
    '<button onclick="openAffairModal(\''+id+'\');closeAffairMenu()">编辑</button>'
    +'<button onclick="affairConvertToChore(\''+id+'\');closeAffairMenu()">转为杂事</button>'
    +convItem
    +(canUndo
      ?'<button onclick="affairUndoAction(\''+id+'\');closeAffairMenu()">撤销上一步</button>'
      :'<button disabled title="没有可撤销的推进记录（最多保留最近 5 步）">撤销上一步</button>')
    +'<button class="danger" onclick="delAffair(\''+id+'\');closeAffairMenu()">删除</button>';
  const r=e.currentTarget.getBoundingClientRect();
  menu.style.display='block';
  menu.style.left=Math.max(8,Math.min(r.right-110,window.innerWidth-118))+'px';
  menu.style.top=(r.bottom+4)+'px';
}
function closeAffairMenu(){
  affairMenuTarget=null;
  const m=document.getElementById('affairMenu');
  if(m)m.style.display='none';
}
function initAffairMenuDismiss(){
  document.addEventListener('click',function(e){
    if(!affairMenuTarget)return;
    const menu=document.getElementById('affairMenu');
    const path=(e.composedPath&&e.composedPath())||[];
    if(path.indexOf(menu)>=0)return;
    closeAffairMenu();
  });
  // 菜单位置按打开时的 rect 写死，滚动后会与按钮脱位：滚动/缩放时直接收起。
  // capture:true 也能收到内层滚动容器的 scroll 事件（scroll 不冒泡）。
  window.addEventListener('scroll',function(){if(affairMenuTarget)closeAffairMenu();},{capture:true,passive:true});
  window.addEventListener('resize',function(){if(affairMenuTarget)closeAffairMenu();});
}

function affairInProgressCardHTML(a){
  const stall=a.startedAt&&daysSince(a.startedAt)>3;
  return '<div class="card affair-card'+(stall?' stalled':'')+'" data-affair-id="'+a.id+'" onclick="openAffairModal(\''+a.id+'\')">'
    +'<div class="affair-row">'
    +'<div class="affair-name-wrap"><span class="affair-name">'+esc(a.name)+'</span>'+affairTags(a)+budgetBadgeHTML(a)+'</div>'
    +actionsRowHTML('affair-actions',affairMoreBtn(a)
    +affairUndoBtnHTML(a)
    +'<button class="btn btn-sm btn-checkin" onclick="advanceAffairStep(\''+a.id+'\')">完成下一步</button>',true)
    +'</div>'
    +affairAxisHTML(a)
    +'<div class="affair-meta">'+affairStatusLine(a)+'</div>'
    +'</div>';
}

function affairScheduleCardHTML(a,opts){
  const late=opts&&opts.late;
  return '<div class="card affair-card'+(late?' late':'')+'" data-affair-id="'+a.id+'" onclick="openAffairModal(\''+a.id+'\')">'
    +'<div class="affair-row">'
    +'<div class="affair-name-wrap"><span class="affair-name">'+esc(a.name)+'</span>'+affairTags(a)+budgetBadgeHTML(a)+'</div>'
    +actionsRowHTML('affair-actions',affairMoreBtn(a)
    +'<span class="affair-time">'+(opts&&opts.time?opts.time:fmtPlan(a.plannedAt))+'</span>'
    +affairUndoBtnHTML(a)
    +'<button class="btn btn-sm btn-checkin" onclick="completeAffair(\''+a.id+'\')">完成</button>',true)
    +'</div>'
    +'</div>';
}

function affairDraftCardHTML(a){
  return '<div class="card affair-card" data-affair-id="'+a.id+'" onclick="openAffairModal(\''+a.id+'\')">'
    +'<div class="affair-row">'
    +'<div class="affair-name-wrap"><span class="affair-name">'+esc(a.name)+'</span>'+affairTags(a)+budgetBadgeHTML(a)+'</div>'
    +actionsRowHTML('affair-actions','<button class="btn btn-sm" onclick="openAffairPlanModal(\''+a.id+'\')">计划</button>'
    +affairUndoBtnHTML(a)
    +affairMoreBtn(a),true)
    +'</div>'
    +affairAxisHTML(a)
    +'<div class="affair-meta">'+affairStatusLine(a)+'</div>'
    +'</div>';
}

function affairDoneCardHTML(a){
  return '<div class="card affair-card done" data-affair-id="'+a.id+'" onclick="openAffairModal(\''+a.id+'\')">'
    +'<div class="affair-row">'
    +'<div class="affair-name-wrap"><span class="affair-name">'+esc(a.name)+'</span>'+affairTags(a)+budgetBadgeHTML(a)+'</div>'
    +actionsRowHTML('affair-actions',affairMoreBtn(a)
    +affairUndoBtnHTML(a)
    +'<span class="affair-time">✓ '+fmtTime(a.doneAt)+'</span>',true)
    +'</div>'
    +affairAxisHTML(a)
    +'<div class="affair-meta">'+affairStatusLine(a)+'</div>'
    +'</div>';
}

// 执行单元：有时间且未完成的条目（有时间的步骤各自成条；否则事务整体成条）
function affairUnits(){
  const out=[];
  (state.affairs||[]).forEach(function(a){
    if(a.doneAt||a.archived)return;
    const steps=affairSteps(a);
    const timed=[];
    steps.forEach(function(s,i){if(!s.doneAt&&s.plannedAt)timed.push({kind:'step',affair:a,step:s,index:i,ts:s.plannedAt});});
    if(timed.length>0){for(let k=0;k<timed.length;k++)out.push(timed[k]);}
    else if(a.plannedAt){out.push({kind:'affair',affair:a,step:null,index:-1,ts:a.plannedAt});}
  });
  return out;
}
function affairStepUnitCardHTML(u,opts){
  const a=u.affair,s=u.step,i=u.index;
  const late=opts&&opts.late;
  // 委派步骤：引用的杂事已完成时给一条可见提示，但绝不自动写 step.doneAt。
  // 项目进度由用户判断，杂事只是从属信号（与 B4 方向相反，见 affair-delegate.js 注释）。
  const ref=stepChoreRef(s);
  const chore=ref?(state.chores||[]).find(function(c){return c&&c.id===ref.id;}):null;
  const hint=(ref&&chore&&!s.doneAt&&choreDoneNow(chore))
    ?'<span class="affair-step-delegate-hint">委派的杂事已完成</span>':'';
  return '<div class="card affair-card'+(late?' late':'')+'" data-affair-id="'+a.id+'" onclick="openAffairModal(\''+a.id+'\')">'
    +'<div class="affair-row">'
    +'<div class="affair-name-wrap"><span class="affair-name">'+esc(s.text)+'</span></div>'
    +actionsRowHTML('affair-actions','<span class="affair-time">'+(opts&&opts.time?opts.time:fmtClock(u.ts))+'</span>'
    +'<button class="btn btn-sm btn-checkin" onclick="completeAffairStep(\''+a.id+'\','+i+')">完成</button>',true)
    +'</div>'
    +'<div class="affair-meta"><span class="affair-sub">'+esc(a.name)+' · 第 '+(i+1)+'/'+affairTotalSteps(a)+' 步</span>'+hint+'</div>'
    +'</div>';
}

function renderAffairSchedule(){
  const units=affairUnits();
  const nowTs=now();
  const todayStart=dayStart(nowTs);
  const tomorrowStart=addDays(todayStart,1);
  const dayAfter=addDays(todayStart,2);
  const weekEnd=addDays(weekStart(nowTs,1),7);
  function bucket(ts){
    if(ts<todayStart)return 'overdue';   // 逾期项单列，不再混进“今天”
    if(ts<tomorrowStart)return 'today';
    if(ts<dayAfter)return 'tomorrow';
    if(ts<weekEnd)return 'week';
    return 'later';
  }
  const defs=[{key:'overdue',title:'逾期'},{key:'today',title:'今天'},{key:'tomorrow',title:'明天'},{key:'week',title:'本周'},{key:'later',title:'之后'}];
  let html='';
  defs.forEach(function(d){
    const items=units.filter(function(u){return bucket(u.ts)===d.key;}).sort(function(a,b){return a.ts-b.ts;});
    if(items.length===0)return; // 空分组不占位，避免把有内容的卡片挤出首屏
    html+='<div class="affair-day-group'+(d.key==='overdue'?' overdue':'')+'">'
      +'<div class="affair-day-title">'+d.title+' <span class="affair-zone-count">'+items.length+'</span></div>'
      +items.map(function(u){
        const late=u.ts<todayStart;
        const timeOnly=(d.key==='today'||d.key==='tomorrow')?fmtClock(u.ts):fmtPlan(u.ts);
        if(u.kind==='step')return affairStepUnitCardHTML(u,{late:late,time:timeOnly});
        return affairScheduleCardHTML(u.affair,{late:late,time:timeOnly});
      }).join('')
      +'</div>';
  });
  // 整个日程为空时合并成一行提示
  return html||'<div class="affair-empty">日程暂无安排</div>';
}

function renderAffairCalendar(){
  const units=affairUnits();
  if(!affairCalCursor){const n=new Date();affairCalCursor={y:n.getFullYear(),m:n.getMonth()};}
  const y=affairCalCursor.y,m=affairCalCursor.m;
  const todayTs=dayStart(now());
  const first=new Date(y,m,1);
  const firstDow=(first.getDay()+6)%7; // 周一=0
  const startTs=addDays(first.getTime(),-firstDow);
  let html='<div class="cal-head">'
    +'<button class="cal-nav" onclick="affairCalShift(-1)">◀</button>'
    +'<div class="cal-title">'+y+'年'+(m+1)+'月</div>'
    +'<button class="cal-nav" onclick="affairCalShift(1)">▶</button>'
    +'</div>';
  html+='<div class="cal-grid">';
  ['一','二','三','四','五','六','日'].forEach(function(w){html+='<div class="cal-dow">'+w+'</div>';});
  for(let i=0;i<42;i++){
    const ts=addDays(startTs,i);
    const d=new Date(ts);
    const inMonth=d.getMonth()===m;
    const isToday=ts===todayTs;
    const count=units.filter(function(u){return frSameDay(u.ts,ts);}).length;
    const sel=affairCalSelected&&frSameDay(ts,affairCalSelected);
    let dots='';
    for(let k=0;k<Math.min(count,3);k++)dots+='<i class="cal-dot"></i>';
    html+='<div class="cal-cell'+(inMonth?'':' out')+(isToday?' today':'')+(sel?' sel':'')+'" onclick="affairSelectDay('+ts+')">'
      +'<span class="cal-num">'+d.getDate()+'</span>'
      +(count?'<span class="cal-dots">'+dots+'</span>':'')
      +'</div>';
  }
  html+='</div>';
  // 选中日详情
  html+='<div class="cal-day-detail">';
  if(affairCalSelected){
    const selTs=affairCalSelected;
    const items=units.filter(function(u){return frSameDay(u.ts,selTs);}).sort(function(a,b){return a.ts-b.ts;});
    html+='<div class="cal-day-head">'+fmtDateCal(selTs)+'</div>';
    if(items.length===0){
      html+='<div class="affair-empty">这一天没有安排</div>';
    }else{
      html+=items.map(function(u){
        const late=u.ts<todayTs;
        if(u.kind==='step')return affairStepUnitCardHTML(u,{late:late,time:fmtClock(u.ts)});
        return affairScheduleCardHTML(u.affair,{late:late,time:fmtClock(u.ts)});
      }).join('');
    }
  }
  html+='</div>';
  return html;
}

// ===== B5 二：删除撤销条 =====
// 删除后项目卡片消失，撤销入口只能放在面板顶部；没有删除记录时不渲染（不影响对照基线）。
// 数据层本就保留最近 5 条，这里把 5 条全部露出，不扩大上限。
function affairDeleteUndoBarHTML(){
  const list=Array.isArray(state.affairDeleteUndo)?state.affairDeleteUndo:[];
  const recs=list.filter(function(rec){return rec&&rec.affair;}).slice().reverse();
  if(!recs.length)return '';
  return '<div class="affair-empty affair-delete-undo"><div class="affair-delete-undo-head">最近删除 · 最多保留 5 条</div>'
    +recs.map(function(rec){
      const n=Array.isArray(rec.chores)?rec.chores.length:0;
      return '<div class="affair-delete-undo-row">'
        +'<span class="affair-delete-undo-name">已删除「'+esc(rec.affair.name)+'」'+(n?'（含 '+n+' 条杂事）':'')+'</span>'
        +'<button class="btn btn-sm" onclick="undoAffairDelete(\''+rec.id+'\')">撤销删除</button>'
        +'<button class="btn btn-sm" onclick="dismissAffairDeleteUndo(\''+rec.id+'\')">忽略</button>'
        +'</div>';
    }).join('')
    +'</div>';
}

// 以下四个动作只改项目面板的展示状态（affairView / affairDoneOpen / affairCalCursor / affairCalSelected
// 仅在 renderAffairs 内被读取），不写账、不改分数，局部重绘即可。
function toggleAffairView(){affairView=(affairView==='cal'?'list':'cal');affairCalSelected=null;renderPanel('work.affairs');}
function toggleAffairDone(){affairDoneOpen=!affairDoneOpen;renderPanel('work.affairs');}
function affairSelectDay(ts){affairCalSelected=ts;renderPanel('work.affairs');}
function affairCalShift(d){
  if(!affairCalCursor){const n=new Date();affairCalCursor={y:n.getFullYear(),m:n.getMonth()};}
  let y=affairCalCursor.y,m=affairCalCursor.m+d;
  if(m<0){m=11;y--;}else if(m>11){m=0;y++;}
  affairCalCursor={y:y,m:m};
  affairCalSelected=null;
  renderPanel('work.affairs');
}

// 面板私有的展示状态只能在本文件里重置（let 绑定跨文件不可赋值）。
function resetAffairPanelUiState(){
  affairView='list';affairCalCursor=null;affairCalSelected=null;affairDoneOpen=false;
}

export {
  affairTags, renderAffairPresetsHTML, renderAffairs,
  affairStatusLine, affairAxisHTML, affairZoneStart, AFFAIR_ZONE_END, doneZoneHTML, toggleAffairZone,
  affairMoreBtn, affairUndoBtnHTML, affairMenuTarget, toggleAffairMenu, closeAffairMenu, initAffairMenuDismiss,
  affairInProgressCardHTML, affairScheduleCardHTML, affairDraftCardHTML, affairDoneCardHTML,
  affairUnits, affairStepUnitCardHTML, renderAffairSchedule, renderAffairCalendar, affairDeleteUndoBarHTML,
  affairView, affairCalCursor, affairCalSelected, affairDoneOpen,
  toggleAffairView, toggleAffairDone, affairSelectDay, affairCalShift, resetAffairPanelUiState
};
