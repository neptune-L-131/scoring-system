// affair-core.js —— 项目的状态写入与账务层（从 render-work.js 原样抽出，第一步只搬不改）
//
// 职责：项目进度的算账、改状态、压撤销快照、写入账本。全部写入经 runCommand，
// 不拼 HTML、不读表单，也不自己 save()/render()。
//
// 迁移说明：
// 1) 预算闸门已拆成两半（第二段）：
//    - affairPlanBudget：纯判定，返回 none / ok / skip / need-amount，不弹窗、不 toast、不开事务；
//    - affairAdvance：AI 推进入口，零 DOM；缺金额时原样返回 need-budget-amount，由调用方决定
//      是弹窗（UI）还是补 budgetAmount 重调（AI）。
//    四个 UI 调用点（_completeAffairStep / advanceAffairStep / completeAffair / initAffairAxes）
//    各自负责「收到 need-budget-amount → 弹框 → 带金额重调」，一个都不能漏。
// 2) restoreAffair / dismissAffairDeleteUndo 仍用 commit()，未改成 runCommand。
// 3) 公开表面不变：render-work.js 继续 import 并再导出这里的所有名字，
//    main.js 的 __HANDLERS__ 与 tests/shim.js 的名单都不需要改。
// 4) AI 接口（五个）：affairCreate / affairGet（第一段）+ affairAdvance（第二段）
//    + affairCompleteStep / affairAddStepCore / affairList（第三段）。
//    失败返回 {ok:false, reason, detail}；affairGet / affairList 返回深拷贝投影，绝不交出活对象。
//    affairAddStepCore 不对已落盘项目压撤销快照，返回值显式标 undoable:false（见该函数注释）。
import { AFFAIR_CURVES } from './constants.js';
import { normalizeChoreTags } from './chore-list.js';
import { runCommand } from './command.js';
import { Ledger } from './ledger.js';
import { BudgetEngine } from './budget.js';
import { checkAchievements } from './business.js';
import { budgetOf, budgetRefOf, commitActionBudget, openBudgetAmountDialog, rememberBudgetDraft, resolveActionBudget, reverseBoundBudget, unhandledOverspendNote } from './budget-binding.js';
import { affairDelegatedSteps, ensureAffairStepIds } from './affair-steps.js';
import { affairAutoCompleteDelegatedChores, deleteAffairCore, restoreAffairDeletion } from './affair-delegate.js';
import { commit } from './persist.js';
import { affairCurve, affairCurveType, affairSteps, affairTargetAt, clone, currencyOf, fmt, now, round2, uid } from './pure.js';
import { state } from './state.js';
import { toast } from './toast.js';

// ===== 事务结算（历史最高水位）=====
function applyAffairValue(a,amt,desc){
  if(!amt||amt<=0)return;
  if(a.domainId){
    Ledger.grant('progress:'+a.domainId,amt,{src:'affair',desc:desc,dom:a.domainId,affairId:a.id});
    checkAchievements(a.domainId);
  }else{
    Ledger.grant('vitality',amt,{src:'affair',desc:desc,affairId:a.id});
  }
  return amt;
}
function reverseAffairValue(a,amt,desc){
  if(!amt||amt<=0)return;
  if(a.domainId){
    Ledger.spend('progress:'+a.domainId,amt,{src:'affair',desc:desc,dom:a.domainId,affairId:a.id});
  }else{
    Ledger.spend('vitality',amt,{src:'affair',desc:desc,affairId:a.id});
  }
}
// 推进 currentCell 并按水位结算；到达格 9 视为完成 + 发放成果点
function affairApplyProgress(a,cell,opts){
  opts=opts||{};
  cell=Math.max(0,Math.min(9,Math.round(cell)));
  let doneToast=null;
  runCommand({
    label:'affair-progress',save:false,render:false,silentFail:true,
    run:function(tx){
      a.currentCell=cell;
      if(cell>0&&!a.startedAt)a.startedAt=now();
      // 现实预算先于本笔收益入账（先扣后收）
      if(opts.plan){
        const got=commitActionBudget(tx,opts.plan,{affairId:a.id,affairAdvanceId:opts.advanceId||''});
        if(opts.snap)opts.snap.budgetRef=budgetRefOf(got.entry,opts.plan);
        if(a.budget&&a.budget.mode==='prompt')a.budget.lastAmount=opts.plan.amount;
      }
      const target=affairTargetAt(a,cell);
      const diff=round2(target-(a.alreadyGiven||0));
      if(diff>0){
        applyAffairValue(a,diff,'项目「'+a.name+'」进度结算');
        a.alreadyGiven=round2(target);
      }
      if(cell>=9&&!a.doneAt){
        a.doneAt=now();
        // B4：项目完成时把当前未完成的委派杂事一并判定完成。
        // 只写完成态、不做结算（不发活力点/进度/不走现实预算、不进结算池），
        // 口径与理由见 affair-delegate.js 的 affairAutoCompleteDelegatedChores。
        const autoDone=affairAutoCompleteDelegatedChores(a,a.doneAt);
        // 记在本次快照上：撤销这一步时只回退这批被自动判定的杂事完成态
        if(autoDone.length&&opts.snap){
          opts.snap.autoChores={ts:a.doneAt,ids:autoDone.map(function(x){return x.id;})};
        }
        const autoTip=autoDone.length?(' · 自动完成 '+autoDone.length+' 项委派杂事'):'';
        // 项目推进只有完成时才有 toast：未处置超支的后缀也只在这一次给出
        const ovTip=unhandledOverspendNote(opts.plan);
        if(a.ach&&a.ach.enabled&&a.ach.amount>0){
          Ledger.grant('achievement',a.ach.amount,{src:'affair',desc:'完成项目「'+a.name+'」',affairId:a.id});
          doneToast={msg:'项目「'+a.name+'」完成 · 成果点 +'+fmt(a.ach.amount)+autoTip+ovTip,type:'warn'};
        }else{
          doneToast={msg:'项目「'+a.name+'」已完成'+autoTip+ovTip};
        }
      }
      return {toast:doneToast};
    }
  });
}

// ===== 撤销（快照持久化到 state，限量保留）=====
const AFFAIR_UNDO_LIMIT=5;
function affairCanUndo(a){const s=(state.affairUndo&&state.affairUndo[a.id]);return !!(s&&s.length);}
function affairPushUndo(a){
  if(!state.affairUndo)state.affairUndo={};
  const stack=state.affairUndo[a.id]||(state.affairUndo[a.id]=[]);
  // 懒补齐 stepId：写进 state.steps，随外层事务的 save 一起落盘。
  // 不能只留在内存里——下一次 parseState 会用落盘内容重建，补出来的 id 就丢了。
  ensureAffairStepIds(a);
  // 步骤完成态也要进快照：只存 currentCell/alreadyGiven 无法回退 s.doneAt，
  // 撤销后步骤仍显示已完成，与项目进度不一致。
  // B5：步骤按 stepId 对齐（不再按下标）。窗口内增删/改名步骤时，下标会错位到别的步骤上。
  // 委派杂事同理：项目完成时自动判定的完成态（B4）也要能同批回退，
  // 否则撤销项目完成后杂事仍显示已完成。这里只存完成相关字段，且只存被委派的那几条；
  // 真正回退哪些由 affairApplyProgress 写回的 autoChores 决定（避免误伤用户手点的完成）。
  stack.push({
    cell:a.currentCell||0,given:a.alreadyGiven||0,doneAt:a.doneAt||null,startedAt:a.startedAt||null,
    steps:(a.steps||[]).map(function(s){return s?{id:s.stepId||'',doneAt:s.doneAt||null}:null;}),
    budgetRef:null,
    chorePre:affairDelegatedChoresBrief(a),
    autoChores:null
  });
  if(stack.length>AFFAIR_UNDO_LIMIT)stack.shift();
  return stack[stack.length-1];
}
// 回填步骤完成态：新快照按 stepId 找同一步骤；旧快照（无 id）只在步骤数未变时按下标，
// 结构已变则整段跳过——宁可少回退，也不把 doneAt 写到错误的步骤上。
function undoStepDoneAt(a,snapSteps){
  if(!Array.isArray(snapSteps)||!Array.isArray(a.steps))return;
  const byId=new Map();
  snapSteps.forEach(function(e){if(e&&typeof e.id==='string'&&e.id)byId.set(e.id,e);});
  if(byId.size){
    a.steps.forEach(function(s){
      if(!s||typeof s.stepId!=='string')return;
      const e=byId.get(s.stepId);
      if(e)s.doneAt=e.doneAt;
    });
    return;
  }
  if(snapSteps.length===a.steps.length){
    a.steps.forEach(function(s,i){if(s&&snapSteps[i])s.doneAt=snapSteps[i].doneAt;});
  }
}
// 委派杂事的完成态快照（只读）：{id,done,doneAt,settled,cycle}
function affairDelegatedChoresBrief(a){
  const byId=new Map();
  (state.chores||[]).forEach(function(c){if(c&&typeof c.id==='string'&&c.id)byId.set(c.id,c);});
  const seen=new Set();
  const out=[];
  affairDelegatedSteps(a).forEach(function(d){
    if(seen.has(d.choreId))return;
    seen.add(d.choreId);
    const c=byId.get(d.choreId);
    if(!c)return;
    out.push({id:c.id,done:!!c.done,doneAt:c.doneAt||null,settled:!!c.settled,cycle:c.cycle?clone(c.cycle):null});
  });
  return out;
}
// 撤销 B4 自动判定：只处理本批被自动完成的杂事（用户手点后的完成不会被误删）
function undoAutoChores(batch,pre){
  const byId=new Map();
  (state.chores||[]).forEach(function(c){if(c&&typeof c.id==='string'&&c.id)byId.set(c.id,c);});
  const preById=new Map((pre||[]).map(function(p){return [p.id,p];}));
  const ts=Number(batch.ts)||0;
  batch.ids.forEach(function(cid){
    const c=byId.get(cid);
    if(!c)return;
    if(ts>0&&Array.isArray(c.history)){
      c.history=c.history.filter(function(e){return !e||Number(e.ts)!==ts;});
    }
    const p=preById.get(cid);
    if(!p)return;
    c.done=!!p.done;
    c.doneAt=p.doneAt||null;
    c.settled=!!p.settled;
    if(p.cycle)c.cycle=clone(p.cycle);
  });
}
function affairUndoAction(id){
  const a=state.affairs.find(function(x){return x.id===id;});
  if(!a)return;
  const stack=(state.affairUndo&&state.affairUndo[a.id])||[];
  if(!stack.length){
    return runCommand({reject:{reason:'empty',toast:{msg:'没有可撤销的操作',type:'warn'}}});
  }
  runCommand({
    label:'affair-undo',silentFail:true,
    toast:{msg:'已撤销「'+a.name+'」'},
    run:function(){
      // 弹栈放进事务：失败回滚时快照会随 state 一起还原，不会被白白弹掉
      const st=(state.affairUndo&&state.affairUndo[a.id])||[];
      const snap=st.pop();
      if(!snap)return;
      const revoked=round2((a.alreadyGiven||0)-(snap.given||0));
      // 联动撤销现实账目：当期硬撤、跨期冲正；失败则整单回滚
      if(snap.budgetRef)reverseBoundBudget(snap.budgetRef);
      if(revoked>0)reverseAffairValue(a,revoked,'撤销项目「'+a.name+'」推进');
      if(!!a.doneAt&&!snap.doneAt&&a.ach&&a.ach.enabled&&a.ach.amount>0){
        Ledger.grant('achievement',-a.ach.amount,{src:'affair',desc:'撤销项目「'+a.name+'」成果点',affairId:a.id});
      }
      a.currentCell=snap.cell;a.alreadyGiven=snap.given;a.doneAt=snap.doneAt;a.startedAt=snap.startedAt;
      undoStepDoneAt(a,snap.steps);
      // B4：回退本次被自动判定完成的委派杂事——先删掉那条自动写入的完成历史
      // （ts 与本批一致；用户之后手点的完成不会被误删），再还原完成态与循环游标。
      if(snap.autoChores&&Array.isArray(snap.autoChores.ids)&&snap.autoChores.ids.length){
        undoAutoChores(snap.autoChores,snap.chorePre);
      }
    }
  });
}

// ===== 预算闸门（两阶段）：纯判定 + UI 适配 =====
// 第一阶段只看不写：判定本次推进要不要记账、记多少。绝不弹窗、不 toast、不开事务。
//   none        未绑定预算，不记账
//   ok          可以记账（plan 已算好，inside txn 直接 commitActionBudget）
//   skip        绑定失效/金额无效/校验未过：不记账，但推进照常（不是失败）
//   need-amount prompt 模式且调用方没给金额：把分类信息交出去，由调用方决定下一步
function affairPlanBudget(a,resolved){
  const bind=budgetOf(a);
  if(!bind)return{status:'none',plan:null,amount:0,bind:null};
  // 分类失效优先于 prompt 判定：否则 prompt 模式会要求一个永远记不进去的金额，
  // AI 侧会卡在 need-amount 上死循环。失效一律降级为 skip（推进照常，不记账）。
  const cat=BudgetEngine.category(bind.categoryId);
  if(!cat)return{status:'skip',plan:null,amount:0,bind:bind,reason:'预算分类已删除，本次未记现实账'};
  if(cat.enabled===false)return{status:'skip',plan:null,amount:0,bind:bind,reason:'预算分类已停用，本次未记现实账'};
  if(bind.mode==='prompt'&&(!resolved||resolved.amount===undefined||resolved.amount===null)){
    return{
      status:'need-amount',plan:null,amount:0,bind:bind,
      request:{
        kind:'affair',id:a.id,title:'项目推进：'+a.name,
        categoryId:bind.categoryId,
        categoryName:String(cat.name||''),
        direction:bind.direction,
        currency:currencyOf(cat),
        lastAmount:bind.lastAmount
      }
    };
  }
  const br=resolveActionBudget(a,{
    kind:'affair',id:a.id,source:'affair',
    amount:resolved?resolved.amount:undefined
  });
  if(br.status!=='ok')return{status:'skip',plan:null,amount:0,bind:bind,reason:br.reason||'预算校验未通过，本次未记现实账'};
  return{status:'ok',plan:br.plan,amount:br.amount,bind:br.bind||bind,direction:br.direction};
}
// UI 半：只在调用方明确要弹框时使用；core 的 AI 入口不经过这里。
function affairPromptBudget(a,request,retry,onCancel){
  openBudgetAmountDialog({
    kind:'affair',id:a.id,entity:a,
    title:(request&&request.title)?request.title:('项目推进：'+a.name),
    onConfirm:function(amount){retry(amount);},
    onCancel:onCancel||function(){toast('已取消项目推进','warn');}
  });
}
// 事务前给出 skip 提示：保持拆分前的提示顺序（先提示“本次未记现实账”，再执行推进）
function affairBudgetSkipNotice(a,amount){
  const p=affairPlanBudget(a,{amount:amount});
  if(p.status==='skip')toast(p.reason,'warn');
}
function affairResolvedAmount(resolved){
  if(!resolved)return undefined;
  return(resolved.amount===undefined||resolved.amount===null)?undefined:resolved.amount;
}

// 共享推进事务（core 内部）：只判定 + 写入。
// nextStep 非空 → 完成该步骤并推进一格；为空 → 直接收口到第 9 格（cell 可指定目标格数）。
// opts = { amount?:number, cell?:number }
function affairAdvanceRun(a,nextStep,opts){
  opts=opts||{};
  const plan=affairPlanBudget(a,{amount:opts.amount});
  if(plan.status==='need-amount'){
    return{ok:false,reason:'need-budget-amount',detail:'该项目每次推进需要填写现实预算金额',budget:plan.request};
  }
  const givenBefore=round2(Number(a.alreadyGiven)||0);
  const wasDone=!!a.doneAt;
  let snap=null;
  const r=runCommand({
    label:nextStep?'affair-step':'affair-complete',silentFail:true,
    onFail:function(){if(plan.plan)rememberBudgetDraft('affair',a.id,plan.plan.amount);},
    run:function(){
      const s=affairPushUndo(a);
      snap=s;
      if(nextStep){
        nextStep.doneAt=now();
        const steps=affairSteps(a);
        const allDone=steps.every(function(x){return x.doneAt;});
        affairApplyProgress(a,allDone?9:Math.min(8,(a.currentCell||0)+1),{plan:plan.plan,snap:s});
      }else{
        affairApplyProgress(a,(opts.cell===undefined||opts.cell===null)?9:opts.cell,{plan:plan.plan,snap:s});
      }
    }
  });
  if(!r.ok)return{ok:false,reason:'txn-failed',detail:r.reason||'推进失败'};
  return{
    ok:true,affairId:a.id,
    cell:Math.max(0,Math.min(9,Math.round(Number(a.currentCell)||0))),
    done:!!a.doneAt,
    stepId:(nextStep&&typeof nextStep.stepId==='string')?nextStep.stepId:'',
    granted:round2((Number(a.alreadyGiven)||0)-givenBefore),
    achievement:(!wasDone&&a.doneAt&&a.ach&&a.ach.enabled)?round2(Number(a.ach.amount)||0):0,
    autoChores:(snap&&snap.autoChores&&Array.isArray(snap.autoChores.ids))?snap.autoChores.ids.slice():[],
    budget:plan.status==='ok'
      ?{
        status:'ok',amount:plan.amount,
        categoryId:plan.bind?String(plan.bind.categoryId||''):'',
        entryId:(snap&&snap.budgetRef)?String(snap.budgetRef.entryId||''):'',periodKey:(snap&&snap.budgetRef)?String(snap.budgetRef.periodKey||''):''
      }
      :(plan.status==='skip'?{status:'skip',reason:plan.reason||''}:null)
  };
}

// ===== 四个 UI 调用点：need-budget-amount → 弹框 → 带金额重调 =====
// 漏掉任意一处都不会报错，只会让那个入口在 prompt 模式下静默不记账。
function _completeAffairStep(a,s,resolved){
  const amount=affairResolvedAmount(resolved);
  affairBudgetSkipNotice(a,amount);
  const r=affairAdvanceRun(a,s,{amount:amount});
  if(!r.ok&&r.reason==='need-budget-amount'){
    affairPromptBudget(a,r.budget,function(v){_completeAffairStep(a,s,{amount:v});});
  }
  return r;
}
function advanceAffairStep(id,resolved){
  const a=state.affairs.find(function(x){return x.id===id;});
  if(!a)return{ok:false,reason:'not-found',detail:'项目不存在'};
  if(a.doneAt)return{ok:false,reason:'done',detail:'项目已完成'};
  const next=affairSteps(a).find(function(s){return !s.doneAt;});
  if(next)return _completeAffairStep(a,next,resolved);
  const amount=affairResolvedAmount(resolved);
  affairBudgetSkipNotice(a,amount);
  const r=affairAdvanceRun(a,null,{amount:amount});
  if(!r.ok&&r.reason==='need-budget-amount'){
    affairPromptBudget(a,r.budget,function(v){advanceAffairStep(id,{amount:v});});
  }
  return r;
}
function completeAffair(id,resolved){
  const a=state.affairs.find(function(x){return x.id===id;});
  if(!a)return{ok:false,reason:'not-found',detail:'项目不存在'};
  if(a.doneAt)return runCommand({reject:{reason:'done',toast:{msg:'该项目已完成',type:'warn'}}});
  const amount=affairResolvedAmount(resolved);
  affairBudgetSkipNotice(a,amount);
  const r=affairAdvanceRun(a,null,{amount:amount});
  if(!r.ok&&r.reason==='need-budget-amount'){
    affairPromptBudget(a,r.budget,function(v){completeAffair(id,{amount:v});});
  }
  return r;
}
// UI 薄壳：内联 onclick 只带得出下标（affair-panel 的「完成」按钮），所以这里保留下标入参；
// AI 走 affairCompleteStep 的 stepId。
// 失败一律返回 {ok:false, reason, detail}，不再 toast：
// 面板只在「未完成项目 + 未完成步骤」上渲染按钮（affairUnits），这三个分支从界面上走不到，
// 保留 toast 只会让 AI 调用时冒出与返回值不一致的提示。
function completeAffairStep(id,idx,resolved){
  const a=state.affairs.find(function(x){return x.id===id;});
  if(!a)return{ok:false,reason:'not-found',detail:'项目不存在'};
  if(a.doneAt)return{ok:false,reason:'done',detail:'该项目已完成'};
  const steps=affairSteps(a);
  const s=steps[idx];
  if(!s)return{ok:false,reason:'step-not-found',detail:'步骤不存在'};
  if(s.doneAt)return{ok:false,reason:'step-already-done',detail:'该步骤已完成'};
  return _completeAffairStep(a,s,resolved);
}

// ===== 删除与恢复 =====
// 两个分支共用同一条命令入口：项目与委派杂事要么一起删除，要么都不动。
// 这里只做无 DOM 的事务体；删除弹窗的收起（closeAffairModal）留在 render-work.js 的薄壳里。
function affairDelete(id,purge){
  return runCommand({
    label:purge?'affair-del-with-chores':'affair-del',
    toast:purge?'项目与委派杂事已删除，可在面板顶部撤销':'项目已删除，可在面板顶部撤销',
    run:function(){return deleteAffairCore(id,purge?'purge':'pool');}
  });
}
// 恢复被规则归档的项目（归档是可逆状态，不消耗资产）
function restoreAffair(id){
  const a=state.affairs.find(function(x){return x.id===id;});
  if(!a||!a.archived)return;
  a.archived=false;delete a.archivedAt;
  Ledger.event('恢复项目「'+a.name+'」','affair-restore',{affairId:a.id});
  commit('已恢复项目「'+a.name+'」');
}

// ===== B5 二：删除撤销 =====
function undoAffairDelete(recId){
  runCommand({
    label:'affair-delete-undo',
    toast:'已恢复删除前的内容',
    run:function(){return restoreAffairDeletion(recId);}
  });
}
function dismissAffairDeleteUndo(recId){
  const list=Array.isArray(state.affairDeleteUndo)?state.affairDeleteUndo:[];
  const i=list.findIndex(function(x){return x&&x.id===recId;});
  if(i<0)return;
  list.splice(i,1);
  commit();
}

// ===== AI 接口（第一段：affairCreate / affairGet；第二段：affairAdvance）=====
// 约定：
// 1) 只走 runCommand / Ledger，不读 DOM、不弹窗、不调 toast；失败一律返回
//    {ok:false, reason, detail}。reason 是给程序/AI 判断的稳定机器码，detail 是中文原因。
// 2) 入参在开事务之前全部校验完：任何校验失败都必须零写入。
// 3) 返回值里的嵌套对象全部重新构造，绝不把 state 内的活对象交出去（见 affairGet 的红线注释）。
// 4) 其余 3 个接口（affairCompleteStep / affairAddStep / affairSetCell 的独立入口）
//    分别被 toast 与快照契约挡住，留到下一段；目标格数已并入 affairAdvance 的 opts.cell。

// 曲线入参归一：缺省 even；显式给出时必须是 10 档数字。
function affairCurveInput(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, curve: { type: 'even', values: AFFAIR_CURVES.even.slice() } };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, detail: '曲线需为对象' };
  if (!Array.isArray(raw.values) || raw.values.length !== 10) {
    return { ok: false, detail: '曲线需提供 10 个档位' };
  }
  const values = raw.values.map(function (v) { return Number(v); });
  if (values.some(function (v) { return !isFinite(v); })) {
    return { ok: false, detail: '曲线档位必须是数字' };
  }
  const type = (typeof raw.type === 'string' && raw.type) ? raw.type : 'custom';
  return { ok: true, curve: { type: type, values: values } };
}

// 步骤入参归一：本段只接受纯步骤 {text, plannedAt?}；stepId 在这里一次性生成。
function affairStepsInput(raw) {
  if (raw === undefined || raw === null) return { ok: true, steps: [] };
  if (!Array.isArray(raw)) return { ok: false, detail: '步骤需为数组' };
  const seen = new Set();
  const steps = [];
  for (let i = 0; i < raw.length; i += 1) {
    const s = raw[i];
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      return { ok: false, detail: '第 ' + (i + 1) + ' 步不是对象' };
    }
    const text = String(s.text === undefined || s.text === null ? '' : s.text).trim();
    if (!text) return { ok: false, detail: '第 ' + (i + 1) + ' 步缺少文本' };
    const plannedRaw = (s.plannedAt === undefined || s.plannedAt === null) ? null : Number(s.plannedAt);
    if (plannedRaw !== null && (!isFinite(plannedRaw) || plannedRaw <= 0)) {
      return { ok: false, detail: '第 ' + (i + 1) + ' 步的计划时间非法' };
    }
    let stepId = uid();
    while (seen.has(stepId)) stepId = uid();
    seen.add(stepId);
    steps.push({ text: text, doneAt: null, plannedAt: plannedRaw, stepId: stepId });
  }
  return { ok: true, steps: steps };
}

// 创建项目（AI 唯一创建入口）。失败一律零写入；成功返回新项目 id。
function affairCreate(input) {
  const raw = (input === undefined || input === null) ? {} : input;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'invalid-input', detail: '入参需为对象' };
  }
  const name = String(raw.name === undefined || raw.name === null ? '' : raw.name).trim();
  if (!name) return { ok: false, reason: 'name-required', detail: '项目名称必填' };
  const reward = (raw.totalReward === undefined || raw.totalReward === null) ? 0 : Number(raw.totalReward);
  if (!isFinite(reward) || reward < 0) {
    return { ok: false, reason: 'reward-invalid', detail: '总奖励需 ≥ 0' };
  }
  const cv = affairCurveInput(raw.curve);
  if (!cv.ok) return { ok: false, reason: 'curve-invalid', detail: cv.detail };
  const sp = affairStepsInput(raw.steps);
  if (!sp.ok) return { ok: false, reason: 'steps-invalid', detail: sp.detail };
  const domainId = (raw.domainId === undefined || raw.domainId === null || raw.domainId === '')
    ? null : String(raw.domainId);
  if (domainId && !(state.domains || []).some(function (d) { return d && d.id === domainId; })) {
    return { ok: false, reason: 'domain-not-found', detail: '领域不存在' };
  }
  const plannedAt = (raw.plannedAt === undefined || raw.plannedAt === null) ? null : Number(raw.plannedAt);
  if (plannedAt !== null && (!isFinite(plannedAt) || plannedAt <= 0)) {
    return { ok: false, reason: 'planned-at-invalid', detail: '计划时间需为毫秒时间戳' };
  }
  if (raw.tags !== undefined && raw.tags !== null && !Array.isArray(raw.tags)) {
    return { ok: false, reason: 'tags-invalid', detail: '标签需为字符串数组' };
  }
  const achRaw = (raw.ach && typeof raw.ach === 'object') ? raw.ach : {};
  const achAmount = (achRaw.amount === undefined || achRaw.amount === null) ? 0 : Number(achRaw.amount);
  if (!isFinite(achAmount) || achAmount < 0) {
    return { ok: false, reason: 'ach-invalid', detail: '成果点奖励需 ≥ 0' };
  }
  if (raw.budget !== undefined && raw.budget !== null
    && (typeof raw.budget !== 'object' || Array.isArray(raw.budget))) {
    return { ok: false, reason: 'budget-invalid', detail: '预算绑定需为对象或 null' };
  }

  const id = uid();
  // 事务体只有「写入项目 + 一条账本事件」：创建不发奖、不动余额，所以不会经 Ledger.post。
  const r = runCommand({
    label: 'affair-create', silentFail: true,
    run: function () {
      if (!Array.isArray(state.affairs)) state.affairs = [];
      state.affairs.push({
        id: id, name: name, totalReward: reward, curve: cv.curve,
        currentCell: 0, alreadyGiven: 0, domainId: domainId, plannedAt: plannedAt,
        tags: normalizeChoreTags(raw.tags), steps: sp.steps, ach: { enabled: !!achRaw.enabled, amount: achAmount },
        createdAt: now(), startedAt: null, doneAt: null, archived: false,
        budget: (raw.budget === undefined || raw.budget === null) ? null : clone(raw.budget),
      });
      Ledger.event('创建项目「' + name + '」', 'affair-create');
      return { ok: true, affairId: id };
    }
  });
  if (!r.ok) return { ok: false, reason: 'txn-failed', detail: r.reason || '创建失败' };
  return { ok: true, affairId: id, name: name, steps: sp.steps.length };
}

// 推进项目（AI 入口，零 DOM）。
//
// opts = { budgetAmount?:number, cell?:number }
//   - 不给 cell：完成第一个未完成步骤并推进一格；没有未完成步骤时直接完成整个项目（cell=9）。
//   - 给 cell：把进度推进到指定格数（只允许向前，0~9 的整数；到 9 走同一收口）。
//
// 返回 {ok:true, affairId, cell, done, stepId, granted, achievement, autoChores, budget}
//    | {ok:false, reason, detail}
// reason: not-found / done / cell-out-of-range / not-forward / budget-amount-invalid /
//         need-budget-amount / txn-failed
//
// 预算绑定为 prompt 模式且没给 budgetAmount 时返回 need-budget-amount（附 budget 分类信息），
// 此时不推进、不写账、不压快照。UI 层拿到该 reason 后弹金额框，再带 budgetAmount 重调；
// banner 只需要把 reason 原样转述，由用户去界面填金额。
function affairAdvance(id, opts) {
  const o = (opts && typeof opts === 'object' && !Array.isArray(opts)) ? opts : {};
  const key = String(id === undefined || id === null ? '' : id);
  const a = (state.affairs || []).find(function (x) { return x && x.id === key; });
  if (!a) return { ok: false, reason: 'not-found', detail: '项目不存在' };
  if (a.doneAt) return { ok: false, reason: 'done', detail: '项目已完成' };

  const hasAmount = o.budgetAmount !== undefined && o.budgetAmount !== null;
  if (hasAmount) {
    const amt = Number(o.budgetAmount);
    if (!isFinite(amt) || amt <= 0) {
      return { ok: false, reason: 'budget-amount-invalid', detail: '预算金额需大于 0' };
    }
  }
  const amount = hasAmount ? Number(o.budgetAmount) : undefined;

  if (o.cell !== undefined && o.cell !== null) {
    const cell = Number(o.cell);
    if (!isFinite(cell) || Math.floor(cell) !== cell || cell < 0 || cell > 9) {
      return { ok: false, reason: 'cell-out-of-range', detail: '目标格数需为 0~9 的整数' };
    }
    if (cell <= (Number(a.currentCell) || 0)) {
      return { ok: false, reason: 'not-forward', detail: '只允许向前推进，目标格数需大于当前格数' };
    }
    return affairAdvanceRun(a, null, { amount: amount, cell: cell });
  }

  const next = affairSteps(a).find(function (s) { return !s.doneAt; }) || null;
  return affairAdvanceRun(a, next, { amount: amount });
}

// 步骤定位只认 stepId。
//
// 为什么不用下标：AI 先 affairGet 读到「第 2 步」，用户在界面上删掉第 1 步之后，
// 再按下标 2 操作就打到别的步骤上了——错位不会报错，只会静默完成错的那一步。
// 为什么不用文本：步骤文本可重复、可随时改名。
// 因此下标 / 文本一律拒绝，并把 reason 统一成 use-step-id，提示改用 affairGet 返回的 stepId。
function affairStepRefInput(ref, a) {
  if (typeof ref === 'number') {
    return { ok: false, reason: 'use-step-id', detail: '不接受下标定位：步骤增删后下标会错位，请用 affairGet 返回的 stepId' };
  }
  if (typeof ref === 'string') {
    const key = ref.trim();
    if (!key) return { ok: false, reason: 'step-ref-invalid', detail: 'stepId 不能为空' };
    const hit = affairSteps(a).some(function (s) { return typeof s.stepId === 'string' && s.stepId === key; });
    if (hit) return { ok: true, stepId: key };
    // 与现有步骤文本重名：这是在用文本定位，给出可执行的修正建议，而不是含糊的 step-not-found
    const asText = affairSteps(a).some(function (s) { return String(s.text || '').trim() === key; });
    if (asText) return { ok: false, reason: 'use-step-id', detail: '这是步骤文本，不是 stepId；请用 affairGet 返回的 stepId 定位步骤' };
    return { ok: true, stepId: key };   // 交给调用方统一报 step-not-found
  }
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    return { ok: false, reason: 'step-ref-invalid', detail: '请传入 { stepId } 或 stepId 字符串' };
  }
  if (ref.index !== undefined || ref.text !== undefined || ref.expectedText !== undefined || ref.name !== undefined) {
    return { ok: false, reason: 'use-step-id', detail: '不接受下标或文本定位：步骤增删后下标会错位，请用 affairGet 返回的 stepId' };
  }
  const stepId = typeof ref.stepId === 'string' ? ref.stepId.trim() : '';
  if (!stepId) return { ok: false, reason: 'step-ref-invalid', detail: '请传入 { stepId } 或 stepId 字符串' };
  return { ok: true, stepId: stepId };
}

// 完成指定步骤（AI 入口，零 DOM）。预算部分复用 affairAdvanceRun，不另写一套。
//
// 入参：
//   id              项目 id
//   ref             { stepId } 或 stepId 字符串；下标 / 文本会被明确拒绝（use-step-id）
//   opts.budgetAmount  prompt 模式下必填；缺省时返回 need-budget-amount，由调用方决定补金额还是放弃
//
// 返回 {ok:true, affairId, cell, done, stepId, granted, achievement, autoChores, budget}
//    | {ok:false, reason, detail}
// reason: not-found / done / step-ref-invalid / use-step-id / step-not-found /
//         step-already-done / budget-amount-invalid / need-budget-amount / txn-failed
function affairCompleteStep(id, ref, opts) {
  const o = (opts && typeof opts === 'object' && !Array.isArray(opts)) ? opts : {};
  const key = String(id === undefined || id === null ? '' : id);
  const a = (state.affairs || []).find(function (x) { return x && x.id === key; });
  if (!a) return { ok: false, reason: 'not-found', detail: '项目不存在' };
  if (a.doneAt) return { ok: false, reason: 'done', detail: '项目已完成' };

  const rr = affairStepRefInput(ref, a);
  if (!rr.ok) return { ok: false, reason: rr.reason, detail: rr.detail };
  const step = affairSteps(a).find(function (s) {
    return typeof s.stepId === 'string' && s.stepId === rr.stepId;
  }) || null;
  if (!step) {
    return { ok: false, reason: 'step-not-found', detail: '步骤不存在：请重新 affairGet 获取当前 stepId（老存档步骤可能还没有 stepId）' };
  }
  if (step.doneAt) return { ok: false, reason: 'step-already-done', detail: '该步骤已完成' };

  const hasAmount = o.budgetAmount !== undefined && o.budgetAmount !== null;
  if (hasAmount) {
    const amt = Number(o.budgetAmount);
    if (!isFinite(amt) || amt <= 0) {
      return { ok: false, reason: 'budget-amount-invalid', detail: '预算金额需大于 0' };
    }
  }
  const amount = hasAmount ? Number(o.budgetAmount) : undefined;
  return affairAdvanceRun(a, step, { amount: amount });
}

// 给已落盘项目追加一步（AI 入口，零 DOM）。
//
// 【不可撤销】现有撤销快照只存 {id, doneAt}（见 affairPushUndo），不含步骤列表：
// 加步骤这一步撤销回不滚。不把步骤列表塞进快照去换可撤销——那会改动快照形状，
// 牵动整条撤销链（对齐规则 / 旧快照兼容 / 自动完成杂事的回退）。因此这里显式
// 返回 undoable:false 与 undoNote，调用方（AI）必须自己记住返回的 stepId。
//
// 已完成项目拒绝（done）：避免出现「完成后又加步骤」的进度与步骤数不一致。
// 经济学上安全：affairTargetAt 只看曲线与格数，不看步骤数，加步骤不改已发放金额。
function affairAddStepCore(id, step) {
  const key = String(id === undefined || id === null ? '' : id);
  const a = (state.affairs || []).find(function (x) { return x && x.id === key; });
  if (!a) return { ok: false, reason: 'not-found', detail: '项目不存在' };
  if (a.doneAt) return { ok: false, reason: 'done', detail: '项目已完成，不能再加步骤' };
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    return { ok: false, reason: 'invalid-input', detail: '步骤需为 { text, plannedAt? }' };
  }
  const text = String(step.text === undefined || step.text === null ? '' : step.text).trim();
  if (!text) return { ok: false, reason: 'text-required', detail: '步骤文本必填' };
  const plannedAt = (step.plannedAt === undefined || step.plannedAt === null) ? null : Number(step.plannedAt);
  if (plannedAt !== null && (!isFinite(plannedAt) || plannedAt <= 0)) {
    return { ok: false, reason: 'planned-at-invalid', detail: '计划时间需为毫秒时间戳' };
  }

  // stepId 在事务内分配：不能在校验阶段写 a.steps（校验失败必须零写入）。
  const r = runCommand({
    label: 'affair-add-step', silentFail: true,
    run: function () {
      if (!Array.isArray(a.steps)) a.steps = [];
      const used = new Set();
      a.steps.forEach(function (s) {
        if (s && typeof s.stepId === 'string' && s.stepId) used.add(s.stepId);
      });
      let stepId = uid();
      while (used.has(stepId)) stepId = uid();
      a.steps.push({ stepId: stepId, text: text, doneAt: null, plannedAt: plannedAt });
      return { ok: true, stepId: stepId, index: a.steps.length - 1, stepCount: a.steps.length };
    }
  });
  if (!r.ok) return { ok: false, reason: 'txn-failed', detail: r.reason || '添加步骤失败' };
  const v = r.value || {};
  return {
    ok: true,
    affairId: key,
    stepId: String(v.stepId || ''),
    index: Number(v.index) || 0,
    stepCount: Number(v.stepCount) || 0,
    undoable: false,
    undoNote: '新增步骤不压撤销快照：撤销该项目的推进不会移除这一步，需要移除请在界面上删除',
  };
}

function affairUndoDepth(a) {
  const stack = (state.affairUndo && state.affairUndo[a.id]) || [];
  return stack.length;
}

// 读取项目当前状态的只读快照。不开事务、不补 stepId（写操作会污染读路径）。
//
// 【红线】必须返回深拷贝投影，绝不能返回 state.affairs[i] 或其嵌套对象的引用。
// 一旦调用方拿到活对象，改一个字段就绕过了 runCommand 的事务、撤销快照与落盘：
// 余额会变而流水不记，撤销会还原到错误水位，AI 也能在无人知情时改写经济参数。
// 因此下面的 curve.values / tags / steps / choreRef / ach / budget 全部重新构造，
// 只有标量字段允许直接取值。
function affairGet(id) {
  const key = String(id === undefined || id === null ? '' : id);
  const a = (state.affairs || []).find(function (x) { return x && x.id === key; });
  if (!a) return { ok: false, reason: 'not-found', detail: '项目不存在' };

  const steps = (Array.isArray(a.steps) ? a.steps : []).map(function (s) {
    if (!s || typeof s !== 'object') return null;
    const choreRef = (s.choreRef && typeof s.choreRef === 'object')
      ? { id: String(s.choreRef.id || ''), origin: String(s.choreRef.origin || '') }
      : null;
    return {
      stepId: typeof s.stepId === 'string' ? s.stepId : '',
      text: String(s.text === undefined || s.text === null ? '' : s.text),
      doneAt: s.doneAt || null,
      plannedAt: s.plannedAt || null,
      choreRef: choreRef,
    };
  }).filter(Boolean);

  const cell = Math.max(0, Math.min(9, Math.round(Number(a.currentCell) || 0)));
  const affinity = {
    id: String(a.id || ''),
    name: String(a.name === undefined || a.name === null ? '' : a.name),
    archived: !!a.archived,
    doneAt: a.doneAt || null,
    startedAt: a.startedAt || null,
    createdAt: a.createdAt || null,
    currentCell: cell,
    totalReward: Number(a.totalReward) || 0,
    progress: { given: round2(Number(a.alreadyGiven) || 0), target: affairTargetAt(a, cell) },
    curveType: affairCurveType(a),
    curve: { type: affairCurveType(a), values: affairCurve(a).slice() },
    domainId: a.domainId || null,
    plannedAt: a.plannedAt || null,
    tags: (Array.isArray(a.tags) ? a.tags : []).slice(),
    steps: steps,
    ach: { enabled: !!(a.ach && a.ach.enabled), amount: Number(a.ach && a.ach.amount) || 0 },
    budget: a.budget ? clone(a.budget) : null,
    canUndo: affairCanUndo(a),
    undoDepth: affairUndoDepth(a),
  };
  return { ok: true, affair: affinity };
}

// 项目列表的只读摘要投影（AI 入口，"今天该做什么"类提问用）。
//
// filter = { archived?, done?, domainId? }
//   archived  缺省 → 只看未归档；true → 只看归档；false → 只看未归档
//   done      缺省 → 不筛；true → 只看已完成；false → 只看未完成
//   domainId  给了非空字符串才按领域筛
//
// 【红线】与 affairGet 同一条：每一项都是重新构造的对象，tags 也 copy，
// 绝不把 state.affairs 的元素或其嵌套数组交出去（否则改返回值就绕过了事务与落盘）。
function affairList(filter) {
  if (filter !== undefined && filter !== null
    && (typeof filter !== 'object' || Array.isArray(filter))) {
    return { ok: false, reason: 'invalid-input', detail: '筛选条件需为对象' };
  }
  const f = (filter && typeof filter === 'object') ? filter : {};
  const domFilter = (f.domainId === undefined || f.domainId === null) ? '' : String(f.domainId);
  const out = [];
  (state.affairs || []).forEach(function (a) {
    if (!a || typeof a !== 'object') return;
    const archived = !!a.archived;
    const done = !!a.doneAt;
    if (f.archived === true) { if (!archived) return; }
    else if (archived) return;                       // 缺省与 false 都排除归档
    if (f.done === true && !done) return;
    if (f.done === false && done) return;
    if (domFilter && String(a.domainId || '') !== domFilter) return;
    out.push({
      id: String(a.id || ''),
      name: String(a.name === undefined || a.name === null ? '' : a.name),
      currentCell: Math.max(0, Math.min(9, Math.round(Number(a.currentCell) || 0))),
      done: done,
      archived: archived,
      plannedAt: a.plannedAt || null,
      tags: (Array.isArray(a.tags) ? a.tags : []).slice(),
      stepCount: affairSteps(a).length,
    });
  });
  return { ok: true, count: out.length, affairs: out };
}

export {
  affairCreate, affairGet, affairList, affairAdvance, affairCompleteStep, affairAddStepCore, affairPlanBudget,
  applyAffairValue, reverseAffairValue, affairApplyProgress,
  AFFAIR_UNDO_LIMIT, affairCanUndo, affairPushUndo, undoStepDoneAt, affairDelegatedChoresBrief, undoAutoChores, affairUndoAction,
  _completeAffairStep, advanceAffairStep, completeAffair, completeAffairStep,
  affairDelete, restoreAffair, undoAffairDelete, dismissAffairDeleteUndo
};
