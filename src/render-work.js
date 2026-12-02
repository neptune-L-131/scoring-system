import { registerRenderer } from './render.js';
import { affairDelegatedSteps, claimedChoreIds, choreClaimOf, ensureAffairStepIds } from './affair-steps.js';
import { affairAutoCompleteDelegatedChores, deleteAffairCore, restoreAffairDeletion } from './affair-delegate.js';
import { choreCfg, choreFreshDays, choreDailyDecay, choreMarkSettled, choreSettlePool, choreProgressParts } from './utils.js';
import { choreCycleDueAfter, choreCycleOf, choreMarkCompletion, choreUndoCompletion } from './chore-cycle.js';
import { choreOrderInsert, normalizeChoreTags, sortChoresByOrder, choreTagMatches, choreTagIncludes, choreTagKey, collectChoreTags } from './chore-list.js';
import { checkAchievements, checkIn } from './business.js';
import { BudgetEngine } from './budget.js';
import { budgetBadgeHTML } from './budget-binding.js';
import { computeChoreDecay, processChoreDecay } from './chore-core.js';
import { CHORE_CFG_FIELDS, choreDoneOpen, choreArchivedOpen, settleChoreBatches, addChoreFromInput, toggleChoreDone, toggleChoreDoneZone, fmtChoreDate, choreTagsHTML, archivedDelegatedClaim, choreCardHTML, choreTagFilterLabel, choreTagFilterHTML, setChoreTagFilter, renderChores, toggleChoreArchivedZone, restoreChore, toDateInputValue, openChoreModal, choreCycleToggle, renderChoreTags, choreTagSuggestList, renderChoreTagSuggest, pickChoreTag, addChoreTagValue, addChoreTag, removeChoreTag, readChoreCycleForm, saveChore, affairConvertToChore, choreConvertFromModal, choreUndoConversionFromModal, delChore, choreDeleteUndoBarHTML, undoChoreDelete, dismissChoreDeleteUndo, readChoreCfgForm, writeChoreCfgForm, choreCfgInputPreview, openChoreConfigModal, resetChoreConfig, saveChoreConfig, resetChoreUiState, closeChoreDoneZone } from './chore-render.js';
import { STAGE_NAMES, CHORE_TAG_MAX_COUNT, CHORE_TAG_MAX_LEN } from './constants.js';
import { defaultChoreConfig, normalizeChoreConfig } from './defaults.js';
import { todayAgenda } from './entity-kit.js';
// 事件源：手工勾选完成时构造 chore.completed 事件，由事务提交后的 post-commit 派发
import { makeChoreCompletedEvent } from './events.js';
import { affairToChore, choreToAffair, conversionUndoState, lastConversion, undoConversion } from './entity-convert.js';
import { addDomain, delCollection, delDomain, renameCollection, renameDomain, unlockTask, deleteChoreCore, restoreChoreDeletion } from './library.js';
import { confirmDelAch, confirmDelTask, openAchModal, openTaskModal } from './modals.js';
import { calcCheckIn, dayKey, stageCellLabel, stageNetAt, stageSel, taskIsStaged, esc, fmt, fmtTime, getTaskDomainIds, now, taskHasType, affairTargetAt, frSameDay, fmtClock, fmtPlan, fmtDateCal, toLocalInput, fromLocalInput } from './pure.js';
import { render } from './render.js';
import { fillDomainChecklist } from './shell.js';
import { applyStageBar, initStageBars, setStageFromX, stageBarHTML, updateStageBar } from './stage-bars.js';
import { state } from './state.js';
import { toast } from './toast.js';
import { dayDiff } from './time.js';
import { drag, filterByDomain, syncMajorCollapse, toggleCollapse, toggleInline } from './ui-events.js';
import { domainName, domainProgress, totalProgress } from './utils.js';
import { taskCardView } from './view-models.js';
import { actionsRowHTML, collBodyHTML, collGroupHTML, collHeaderHTML, dragHandleHTML, tagHTML } from './view-primitives.js';
import { registerPanelTarget } from './render-targets.js';
import { registerWorkUiState } from './work-ui-state.js';
// 项目状态写入与账务已抽到 affair-core（第一步只搬不改）。
// 这里 import 是为了继续再导出同一批名字：main.js 的 __HANDLERS__ 与测试名单都按名取，不需要改。
import { applyAffairValue, reverseAffairValue, affairApplyProgress, AFFAIR_UNDO_LIMIT, affairCanUndo, affairPushUndo, undoStepDoneAt, affairDelegatedChoresBrief, undoAutoChores, affairUndoAction, _completeAffairStep, advanceAffairStep, completeAffair, completeAffairStep, restoreAffair, undoAffairDelete, dismissAffairDeleteUndo } from './affair-core.js';
// 项目面板（卡片/日程/日历/删除撤销条）已抽到 affair-panel（第二步只搬不改）。
// 同样只为继续再导出同一批名字；注册动作仍留在本文件底部。
import { affairTags, renderAffairPresetsHTML, renderAffairs, affairStatusLine, affairAxisHTML, affairZoneStart, AFFAIR_ZONE_END, doneZoneHTML, toggleAffairZone, affairMoreBtn, affairUndoBtnHTML, affairMenuTarget, toggleAffairMenu, closeAffairMenu, initAffairMenuDismiss, affairInProgressCardHTML, affairScheduleCardHTML, affairDraftCardHTML, affairDoneCardHTML, affairUnits, affairStepUnitCardHTML, renderAffairSchedule, renderAffairCalendar, affairDeleteUndoBarHTML, affairView, affairCalCursor, affairCalSelected, affairDoneOpen, toggleAffairView, toggleAffairDone, affairSelectDay, affairCalShift, resetAffairPanelUiState } from './affair-panel.js';
// 项目弹窗层（编辑/步骤/曲线/预设/金额框适配）已抽到 affair-modal（第三步只搬不改）。
// 同样只为继续再导出同一批名字；两个可重新赋值的 let 及其全部读写点都在该文件内。
import { editAffairSteps, editAffairCurve, editPresetCurve, applyAffairPreset, openPresetModal, presetCurvePreview, presetCurveRefresh, setPresetCurve, renderPresetCurveCustom, presetCurveInput, getPresetCurve, togglePresetAch, savePreset, delPreset, addAffairFromInput, openAffairPlanModal, saveAffairPlan, openAffairModal, toggleAffairAcc, affairAccSummaryRefresh, affairIsDirty, closeAffairModal, requestAffairModalClose, handleAffairSave, delAffair, openAffairDeleteModal, cancelAffairDelete, confirmAffairDelete, renderAffairSteps, affairStepDelegateHTML, affairStepDelegateExisting, affairStepDelegateNew, affairStepUndelegate, affairStepInput, affairStepTime, affairAddStep, affairMoveStep, affairRemoveStep, readAffairSteps, affairCurvePreview, affairCurveRefresh, setAffairCurve, renderAffairCurveCustom, affairCurveInput, getAffairCurve, toggleAffairAch } from './affair-modal.js';
// 项目进度轴的指针手势已抽到 affair-axes（第四步只搬不改）。
// 只 import 用于注册与再导出；跨文件调用方向是 axes → core（affairApplyProgress / affairPushUndo /
// affairUndoAction / affairPlanBudget），core 不反向依赖 axes，因此不形成环。
import { initAffairAxes } from './affair-axes.js';
// render-work.js —— 渲染：打工页（任务/项目/杂事/阶段奖励）
// 由 app.js 按功能拆分（第五轮可维护性重构），行为不变。

// 任务卡展开状态：只存 id（不存 DOM 引用），供整块重渲染后按 id 还原
let revealedTaskId=null;
// ===== Render: Work =====
// 领域筛选只认当前仍存在的领域：删除领域后残留、或坏存档里的失效 id 一律回落「全部」
function activeFilterDomain(){
  const id=state.filterDomain;
  if(!id)return null;
  return (state.domains||[]).some(d=>d&&d.id===id)?id:null;
}
// 三处分数栏（打工/银行/商店）共用的刷新逻辑
function setScoreCell(id,val){
  const el=document.getElementById(id);
  if(!el)return;
  el.textContent=fmt(val);
  el.classList.toggle('neg',val<0);
}
function renderWork(){
  setScoreCell('wVitality',state.scores.vitality);
  setScoreCell('wProgress',totalProgress());
  setScoreCell('wAchievement',state.scores.achievement);

  // 主入口：今天该做什么（只读聚合，点击仅定位高亮）
  renderTodayAgenda();

  const domCount=state.domains.length;
  document.getElementById('wProgressSub').textContent=domCount>1?domCount+'个领域':'';

  // Domain pills (clickable to filter tasks)
  const dp=document.getElementById('domainPills');
  const filterDomainId=activeFilterDomain();
  let dpHtml=state.domains.map(d=>{
    const val=domainProgress(d.id);
    const isActive=filterDomainId===d.id;
    let pill='<div class="domain-pill'+(isActive?' active':'')+'" onclick="filterByDomain(\''+d.id+'\')" style="cursor:pointer"><span class="dp-dot"></span>'+esc(d.name)+' <span class="dp-val">'+fmt(val)+'</span>';
    if(d.id!=='d_default'){
      pill+='<span class="dp-mgmt" onclick="event.stopPropagation()"><button onclick="renameDomain(\''+d.id+'\')" title="重命名">✎</button><button class="dp-del" onclick="delDomain(\''+d.id+'\')" title="删除">×</button></span>';
    }
    pill+='</div>';
    return pill;
  }).join('');
  dpHtml+='<div class="domain-pill add" onclick="toggleInline(\'domAddInline\')">+ 领域</div>';
  // inline add for domain
  dpHtml+='<div class="inline-add" id="domAddInline" style="display:none;margin-top:6px;width:100%">'
    +'<input type="text" id="domAddName" placeholder="输入领域名称" maxlength="20" autocomplete="off">'
    +'<button class="btn btn-sm" onclick="addDomain()">添加</button></div>';
  dp.innerHTML=dpHtml;

  renderChores();
  renderAffairs();
  syncMajorCollapse();

  renderWorkTasks();
}

// 任务面板：按集合分组的任务卡 + 归档区（work.tasks 的独立入口）
function renderWorkTasks(){
  const filterDomainId=activeFilterDomain();
  // Task groups by collection
  const tg=document.getElementById('taskGroups');
  if(!state.tasks.length){
    tg.innerHTML='<div class="empty"><p>还没有任务，创建一个开始积累分数</p><button class="btn btn-sm" onclick="openTaskModal()">新建任务</button></div>';
  }else{
    let html='';
    state.collections.forEach(c=>{
      const tasks=state.tasks.filter(t=>!t.archived&&t.collectionId===c.id&&(!filterDomainId||!taskHasType(t,'progress')||getTaskDomainIds(t).includes(filterDomainId)));
      const isCollapsed=(state.collapsedColls||[]).includes(c.id);
      let actions=dragHandleHTML('拖拽集合');
      actions+='<button onclick="openTaskModal(null,\''+c.id+'\')">+ 任务</button>';
      if(c.id!=='c_default'){
        actions+='<button onclick="renameCollection(\''+c.id+'\')">重命名</button><button onclick="delCollection(\''+c.id+'\')">删除</button>';
      }
      let body='';
      if(tasks.length===0){
        body+='<div class="empty" style="padding:16px"><p style="margin:0;color:var(--text-3)">暂无任务 · 拖拽 ⋮⋮ 按钮可排序</p></div>';
      }else{
        body+=tasks.map(t=>taskCardHTML(t,c.id)).join('');
      }
      html+=collGroupHTML('coll-group','data-coll-id="'+c.id+'"',isCollapsed,
        collHeaderHTML({onclick:"toggleCollapse('collection','"+c.id+"')",name:esc(c.name),count:tasks.length,countLabel:'个任务',actions:actions})
        +collBodyHTML(body));
    });
    // Tasks without valid collection
    const noColl=state.tasks.filter(t=>!t.archived&&!state.collections.find(c=>c.id===t.collectionId)&&(!filterDomainId||!taskHasType(t,'progress')||getTaskDomainIds(t).includes(filterDomainId)));
    if(noColl.length){
      html+=collGroupHTML('coll-group','data-coll-id="_none"',false,
        collHeaderHTML({onclick:"toggleCollapse('collection','_none')",name:'未分类',count:noColl.length,countLabel:'个任务',actions:dragHandleHTML('拖拽集合')})
        +collBodyHTML(noColl.map(t=>taskCardHTML(t,'_none')).join('')));
    }
    tg.innerHTML=html;
  }

  // Archive section
  const archived=state.tasks.filter(t=>t.archived);
  const am=document.getElementById('archiveMeta');
  if(am)am.textContent=archived.length?'（'+archived.length+'个任务）':'';
  const ab=document.getElementById('archiveGroups');
  if(ab){
    if(archived.length===0){
      ab.innerHTML='<div class="empty" style="padding:12px"><p style="margin:0;color:var(--text-3)">连续两周未打卡的任务将自动归档至此</p></div>';
    }else{
      const isCollapsed=(state.collapsedColls||[]).includes('_archive');
      ab.innerHTML=collGroupHTML('coll-group','data-coll-id="_archive"',isCollapsed,
        collHeaderHTML({onclick:"toggleCollapse('collection','_archive')",name:'已归档',count:archived.length,countLabel:'个任务'})
        +collBodyHTML(archived.map(t=>{
          const cost=3;
          const canUnlock=(state.scores.vitality||0)>=cost;
          return '<div class="card" style="opacity:.7">'
            +'<div class="card-top"><div>'+(taskHasType(t,'progress')?tagHTML('p','进度值'):'')+(taskHasType(t,'vitality')?tagHTML('v','活力点'):'')+'<span class="card-title">'+esc(t.name)+'</span></div>'
            +actionsRowHTML('card-actions','<button onclick="openTaskModal(\''+t.id+'\')">编辑</button><button class="del" onclick="confirmDelTask(\''+t.id+'\')">删除</button>')
            +'</div>'
            +'<div class="card-meta"><span>打卡 '+(t.checkInCount||0)+' 次</span><span>归档于 '+(t.archivedAt?fmtTime(t.archivedAt):'—')+'</span></div>'
            +'<div class="card-bottom"><div class="preview"><span style="color:var(--text-3)">需 '+cost+' 活力点解锁</span></div><button class="btn btn-sm btn-exempt" onclick="unlockTask(\''+t.id+'\')" '+(canUnlock?'':'disabled')+'>解锁</button></div>'
            +'</div>';
        }).join('')));
    }
  }
}

// ===== 打工页主入口：今天该做什么 =====
// 只读聚合视图：分组口径全部来自 todayAgenda() 的 bucket 字段（overdue / today / active），
// 渲染层只负责分组与文字；点击某条仅“定位到对应卡片 + 短暂高亮”，不写任何状态。
const AGENDA_GROUPS=[
  {key:'overdue',title:'已逾期',cls:'is-overdue'},
  {key:'today',title:'今天到期',cls:'is-today'},
  {key:'active',title:'进行中',cls:'is-active'}
];
const AGENDA_KIND_LABEL={task:'任务',affair:'项目',chore:'杂事'};

function agendaWhenText(it){
  if(it.overdue&&it.dueAt){
    const n=-dayDiff(it.dueAt,now());
    return n>1?'逾期 '+n+' 天':'逾期';
  }
  if(it.dueAt)return fmtClock(it.dueAt);
  return it.kind==='task'?'待打卡':'';
}

function agendaRowHTML(it){
  const args="'"+it.kind+"','"+String(it.id).replace(/['\\]/g,'')+"'";
  const sub=it.subtitle?'<span class="agenda-row-sub">'+esc(it.subtitle)+'</span>':'';
  const when=agendaWhenText(it);
  return '<div class="agenda-row" onclick="jumpToAgendaItem('+args+')" title="定位到这张卡片">'
    +'<span class="agenda-row-tag">'+AGENDA_KIND_LABEL[it.kind]+'</span>'
    +'<span class="agenda-row-name">'+esc(it.title)+'</span>'
    +sub
    +(when?'<span class="agenda-row-when">'+when+'</span>':'')
    +'</div>';
}

function agendaBlockHTML(){
  const items=todayAgenda();
  const doneN=items.filter(function(x){return x.status==='done';}).length;
  const todo=items.filter(function(x){return x.status!=='done';});
  let groups='';
  AGENDA_GROUPS.forEach(function(g){
    const list=todo.filter(function(it){return it.bucket===g.key;});
    if(!list.length)return; // 空分组直接省略，不留空白区块
    groups+='<div class="agenda-group '+g.cls+'">'
      +'<div class="agenda-group-head"><span class="agenda-group-name">'+g.title+'</span><span class="agenda-group-count">'+list.length+'</span></div>'
      +list.map(agendaRowHTML).join('')
      +'</div>';
  });
  let body;
  if(groups){
    body='<div class="agenda-scroll">'+groups+'</div>';
  }else{
    body='<div class="agenda-empty">'+(doneN?'今天的待办都已完成':'今天没有到期或待推进的事项')+'</div>';
  }
  return '<div class="agenda-panel">'
    +'<div class="agenda-panel-head"><span class="agenda-title">今天该做什么</span>'
    +'<span class="agenda-summary">'+todo.length+' 项待办'+(doneN?' · 已完成 '+doneN:'')+'</span></div>'
    +body
    +'</div>';
}

function renderTodayAgenda(){
  const box=document.getElementById('todayAgenda');
  if(!box)return;
  // 整块重写 innerHTML 会让内部滚动容器回到顶部：先记住位置，写回后再恢复。
  // 只处理「同样的内容重渲染」这一种情况，不做局部 diff。
  const prev=box.querySelector('.agenda-scroll');
  const scrollTop=prev?prev.scrollTop:0;
  box.innerHTML=agendaBlockHTML();
  if(scrollTop>0){
    const next=box.querySelector('.agenda-scroll');
    if(next)next.scrollTop=scrollTop;
  }
}

function agendaSelector(kind,id){
  const safe=String(id).replace(/["\\]/g,'');
  if(kind==='task')return '.task-card[data-task-id="'+safe+'"]';
  if(kind==='chore')return '.chore-card[data-chore-id="'+safe+'"]';
  return '.affair-card[data-affair-id="'+safe+'"]';
}

// 目标可能被折叠容器（大区 / 集合 / 项目分区）隐藏：逐层展开。
// 只改本次 DOM 视图，不写入 state，下一次正常渲染会回到用户原来的折叠状态。
function revealAgendaTarget(kind,id){
  const find=function(){
    if(kind==='affair'){
      const sched=document.querySelector('#affair-zone-schedule '+agendaSelector(kind,id));
      if(sched)return sched;
    }
    return document.querySelector(agendaSelector(kind,id));
  };
  let el=find();
  if(el)return el;
  const majorId=kind==='task'?'major_task':(kind==='chore'?'major_chore':'major_affair');
  const major=document.getElementById(majorId);
  if(major&&major.classList.contains('collapsed'))major.classList.remove('collapsed');
  el=find();
  if(el)return el;
  const scopeId=kind==='task'?'taskGroups':(kind==='chore'?'chorePanel':'affairPanel');
  const scope=document.getElementById(scopeId);
  if(scope&&scope.querySelectorAll){
    scope.querySelectorAll('.collapsed').forEach(function(n){n.classList.remove('collapsed');});
  }
  return find();
}

let agendaHitTimer=null;
function jumpToAgendaItem(kind,id){
  if(!id)return;
  const el=revealAgendaTarget(kind,id);
  if(!el){toast('这条事项的卡片当前没有显示（可能被折叠或在日历视图）','err');return;}
  if(typeof el.scrollIntoView==='function')el.scrollIntoView({behavior:'smooth',block:'center'});
  el.classList.add('agenda-hit');
  if(agendaHitTimer)clearTimeout(agendaHitTimer);
  agendaHitTimer=setTimeout(function(){el.classList.remove('agenda-hit');agendaHitTimer=null;},1800);
}

// ===== 无步骤事务：进度轴拖拽推进（已抽到 affair-axes.js，这里只保留注册）=====

function taskCardHTML(t,collId){
  const v=taskCardView(t);
  const c=v.checkIn;
  const s=v.skip;
  const staged=v.staged;
  const hasV=v.hasV;
  const hasP=v.hasP;
  const posClass=hasP?'pos p':'pos';
  const typeTag=v.typeTags.map(function(x){return tagHTML(x.kind,x.text);}).join('');
  const sign=v.sign;
  const cost=v.cost;
  // Use effective streak for display consistency with calcCheckIn
  const curStreak=v.streak;

  // Preview: show check-in result and skip penalty
  let prev='';
  prev+='<span style="color:var(--text-2)">打卡</span> <span class="'+posClass+'">'+sign+fmt(c.net)+'</span>';
  if(c.bonus>0)prev+=' <span class="'+posClass+'">(连胜'+c.newStreak+'天 +'+fmt(c.bonus)+')</span>';
  if(c.debt>0)prev+=' <span class="neg">(抵扣待扣债-'+fmt(c.debt)+')</span>';
  if(cost>0)prev+=' <span class="neg">(活力-'+fmt(cost)+')</span>';

  if(s.debt>0){
    prev+='　<span style="color:var(--text-2)">不打卡</span> <span class="neg">待扣债+'+fmt(s.debt)+'</span>';
  }else if(c.isFirst){
    prev+='　<span style="color:var(--text-3)">不打卡：无惩罚</span>';
  }else if(c.gapDays<=0){
    prev+='　<span style="color:var(--text-3)">已打卡</span>';
  }else if(c.gapDays===1){
    prev+='　<span style="color:var(--text-3)">今日未打卡，明日累积待扣债</span>';
  }else{
    prev+='　<span style="color:var(--text-3)">已断更'+(c.gapDays-1)+'天</span>';
  }

  const domTags=!v.isV?v.domainNames.map(function(n){return tagHTML('d',esc(n));}).join(''):'';
  const streakTag=curStreak>0?tagHTML('d','连胜'+curStreak+'天'):'';

  // Exemption asset eligibility
  const canExempt=v.exemption.canExempt;
  const exemptLabel=v.exemption.label;
  const exemptBtn=canExempt
    ?'<button class="btn btn-sm btn-exempt" title="消耗 1 个配置了「任务豁免」的资产" onclick="useTaskExemption(\''+t.id+'\')">豁免·'+exemptLabel+'</button>'
    :'';

  const checkinBtn=v.checkedToday
    ?'<button class="btn btn-sm btn-checkin" disabled title="今日已打卡，明天再来">今日已打卡</button>'
    :'<button class="btn btn-sm btn-checkin" onclick="checkIn(\''+t.id+'\')" '+(cost>0&&state.scores.vitality<cost?'title="活力点不足，将进入负值（贷款）"':'')+'>打卡</button>';
  return '<div class="card task-card'+(revealedTaskId===t.id?' revealed':'')+'" data-task-id="'+t.id+'" data-coll-id="'+(collId||'')+'">'
    +'<div class="task-row">'
    +'<div class="task-title-wrap">'
    +(hasV?'<span class="tdot v" title="活力点"></span>':'')+(hasP?'<span class="tdot p" title="进度值"></span>':'')
    +'<span class="card-title">'+esc(t.name)+'</span>'+budgetBadgeHTML(t)
    +'</div>'
    +actionsRowHTML('task-row-actions',dragHandleHTML('拖拽排序')+checkinBtn)
    +'</div>'
    +(staged?'<div class="task-stage-row">'+stageBarHTML(t)+'</div>':'')
    +'<div class="task-extra">'
    +'<div class="card-top">'
    +'<div>'+typeTag+domTags+streakTag+'</div>'
    +actionsRowHTML('card-actions',dragHandleHTML('拖拽排序')+'<button onclick="openTaskModal(\''+t.id+'\')">编辑</button><button class="del" onclick="confirmDelTask(\''+t.id+'\')">删除</button>')
    +'</div>'
    +'<div class="card-meta">'
    +'<span>初始 <b>'+fmt(t.initialValue)+'</b></span>'
    +'<span>利率 <b>'+fmt(t.interestRate)+'%</b>/连胜天</span>'
    +'<span>债率 <b>'+fmt(t.debtRate)+'%</b>/断更天</span>'
    +(cost>0?'<span style="color:var(--vitality)">活力消耗 <b>'+fmt(cost)+'</b></span>':'')
    +'<span>打卡 <b>'+(t.checkInCount||0)+'</b>次</span>'
    +'<span>上次 <b>'+fmtTime(t.lastCheckIn)+'</b></span>'
    +'</div>'
    +'<div class="card-bottom">'
    +(staged?stageBarHTML(t):'<div class="preview">'+prev+'</div>')
    +checkinBtn
    +exemptBtn
    +'</div>'
    +'</div>'
    +'</div>';
}

// ===== 任务卡片：点击标题展开详情，再点标题收起；点页面空白处也收起 =====
// 展开状态只记 id（revealedTaskId）：整块重渲染后 taskCardHTML 会按 id 补回 revealed 类，
// 不再依赖会被 innerHTML 重写丢弃的 DOM 引用。
function initTaskReveal(){
  document.addEventListener('click',function(e){
    const title=e.target.closest?e.target.closest('.task-title-wrap'):null;
    if(title){
      const card=title.closest('.task-card');
      if(!card)return;
      const id=card.dataset?String(card.dataset.taskId||''):'';
      const wasOpen=!!id&&id===revealedTaskId;
      closeTaskReveal();
      if(!wasOpen){card.classList.add('revealed');revealedTaskId=id||null;}
      return;
    }
    // 点卡片内的操作按钮/详情区不收起；点卡片外空白处、或切换到另一张卡片时收起
    const card=e.target.closest?e.target.closest('.task-card'):null;
    const id=card&&card.dataset?String(card.dataset.taskId||''):'';
    if(!card||!revealedTaskId||id!==revealedTaskId)closeTaskReveal();
  });
  // 长按卡片不弹系统右键/文本选择菜单（卡片已 user-select:none，这里兜底）
  document.addEventListener('contextmenu',function(e){
    if(e.target.closest&&e.target.closest('.task-card'))e.preventDefault();
  });
}
function closeTaskReveal(){
  revealedTaskId=null;
  document.querySelectorAll('.task-card.revealed').forEach(function(c){c.classList.remove('revealed');});
}

function achCardHTML(a,domId){
  const prog=domainProgress(a.domainId);
  // 门槛为 0 时避免 0/0 产生 NaN 宽度
  const pct=a.threshold>0?Math.min(100,(prog/a.threshold)*100):(prog>0?100:0);
  return '<div class="card" data-ach-id="'+a.id+'" data-dom-id="'+(domId||a.domainId)+'">'
    +'<div class="card-top">'
    +'<div>'+tagHTML('a','成果')+'<span class="card-title">'+(a.unlocked?'✓ ':'')+esc(a.name)+'</span></div>'
    +actionsRowHTML('card-actions',dragHandleHTML('拖拽排序')+'<button onclick="openAchModal(\''+a.id+'\')">编辑</button><button class="del" onclick="confirmDelAch(\''+a.id+'\')">删除</button>')
    +'</div>'
    +'<div class="card-meta">'
    +'<span>领域 <b>'+esc(domainName(a.domainId))+'</b></span>'
    +'<span>门槛 <b>'+fmt(a.threshold)+'</b></span>'
    +'<span>奖励 <b>'+fmt(a.points)+'</b>成果点</span>'
    +(a.unlocked?'<span style="color:var(--achievement)">已解锁 · '+fmtTime(a.unlockedAt)+'</span>':'<span>当前 '+fmt(prog)+'/'+fmt(a.threshold)+'</span>')
    +'</div>'
    +(a.unlocked?'':'<div class="prog-bar"><div class="prog-fill" style="width:'+pct+'%"></div></div>')
    +'</div>';
}

registerWorkUiState({
  reset:function(){resetAffairPanelUiState();revealedTaskId=null;resetChoreUiState();},
  closeChoreDoneZone:closeChoreDoneZone
});

export { affairView, affairCalCursor, affairCalSelected, affairDoneOpen, choreDoneOpen, choreArchivedOpen, editAffairSteps, setScoreCell, renderWork, frSameDay, fmtClock, fmtPlan, fmtDateCal, toLocalInput, fromLocalInput, editAffairCurve, affairTags, editPresetCurve, renderAffairPresetsHTML, applyAffairPreset, openPresetModal, presetCurvePreview, presetCurveRefresh, setPresetCurve, renderPresetCurveCustom, presetCurveInput, getPresetCurve, togglePresetAch, savePreset, delPreset, renderAffairs, affairStatusLine, affairAxisHTML, affairZoneStart, AFFAIR_ZONE_END, doneZoneHTML, toggleAffairZone, affairMoreBtn, affairMenuTarget, toggleAffairMenu, closeAffairMenu, affairInProgressCardHTML, affairScheduleCardHTML, affairDraftCardHTML, affairDoneCardHTML, affairUnits, affairStepUnitCardHTML, renderTodayAgenda, jumpToAgendaItem, renderAffairSchedule, renderAffairCalendar, addAffairFromInput, applyAffairValue, reverseAffairValue, affairApplyProgress, AFFAIR_UNDO_LIMIT, affairCanUndo, affairPushUndo, affairUndoAction, _completeAffairStep, advanceAffairStep, completeAffair, completeAffairStep, initAffairAxes, openAffairPlanModal, saveAffairPlan, openAffairModal, toggleAffairAcc, affairAccSummaryRefresh, affairIsDirty, closeAffairModal, requestAffairModalClose, handleAffairSave, delAffair, undoAffairDelete, dismissAffairDeleteUndo, affairDeleteUndoBarHTML, undoChoreDelete, dismissChoreDeleteUndo, choreDeleteUndoBarHTML, openAffairDeleteModal, cancelAffairDelete, confirmAffairDelete, restoreAffair, renderAffairSteps, affairStepDelegateHTML, affairStepDelegateExisting, affairStepDelegateNew, affairStepUndelegate, affairStepInput, affairStepTime, affairAddStep, affairMoveStep, affairRemoveStep, readAffairSteps, affairCurvePreview, affairCurveRefresh, setAffairCurve, renderAffairCurveCustom, affairCurveInput, getAffairCurve, toggleAffairAch, toggleAffairView, toggleAffairDone, affairSelectDay, affairCalShift, settleChoreBatches, computeChoreDecay, processChoreDecay, addChoreFromInput, toggleChoreDone, toggleChoreDoneZone, fmtChoreDate, choreCardHTML, renderChores, setChoreTagFilter, toggleChoreArchivedZone, restoreChore, toDateInputValue, openChoreModal, saveChore, choreCycleToggle, renderChoreTags, renderChoreTagSuggest, pickChoreTag, addChoreTag, removeChoreTag, readChoreCycleForm, affairConvertToChore, choreConvertFromModal, choreUndoConversionFromModal, delChore, CHORE_CFG_FIELDS, readChoreCfgForm, writeChoreCfgForm, choreCfgInputPreview, openChoreConfigModal, resetChoreConfig, saveChoreConfig, stageBarHTML, taskCardHTML, applyStageBar, updateStageBar, setStageFromX, initStageBars, initTaskReveal, achCardHTML };

// initAffairMenuDismiss 原来是 export function，搬到 affair-panel 后在这里保持同名导出（main.js 按名取）
export { initAffairMenuDismiss };

registerRenderer('work', renderWork);
registerRenderer('stageBars', initStageBars);
registerRenderer('affairAxes', initAffairAxes);

// 面板级重绘入口（S3-B：能力已可用，现有调用点仍只走全量 render()）
registerPanelTarget('work', renderWork);
registerPanelTarget('work.tasks', renderWorkTasks);
registerPanelTarget('work.chores', renderChores);
registerPanelTarget('work.affairs', renderAffairs);
