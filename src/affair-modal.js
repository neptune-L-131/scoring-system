// affair-modal.js —— 项目弹窗层（从 render-work.js 原样抽出，第三步只搬不改）
//
// 职责：项目编辑/计划/删除确认三个弹窗的全部 DOM 读取、表单草稿、校验定位与脏检查；
// 只把「算出来的入参」交给 affair-core 的事务入口，不自己算账。
// 依赖方向：modal → core（只取 affairDelete），modal 不得 import affair-panel。
//
// 迁移说明（本批约束：行为零变化，**不要再往下切这个文件**）：
// 1) editAffairSteps / editAffairCurve 是可被**重新赋值**的模块级 let，openAffairModal 里
//    直接给它们赋值。ESM 的导入绑定是只读的，一旦声明与赋值分处两个模块，
//    赋值不会报编译错误，而是运行时静默失效。要真正切开必须先改成容器对象
//    （const draft={steps:[],curve:{}}），那是另一轮重构，不属于本次拆分。
// 2) affairAccState / affairOpenSnapshot / editPresetCurve 同理：读写点必须与声明同模块。
// 3) 预算闸门已拆成 affair-core 的纯判定 affairPlanBudget + 各调用点的 UI 弹框，
//    本文件不复制一份，避免出现两套金额弹窗语义。
// 4) 公开表面不变：render-work.js 继续 import 并再导出这里的所有名字，
//    main.js 的 __HANDLERS__ 与 tests/shim.js 的名单都不需要改。
import { affairDelete } from './affair-core.js';
import { affairDeletionChores, delegationCandidates, resolveDelegatedSteps } from './affair-delegate.js';
import { makeChoreRef, stepChoreOriginLabel, stepChoreRef } from './affair-steps.js';
import { budgetBindingHTML, readBudgetBinding } from './budget-binding.js';
import { runCommand } from './command.js';
import { AFFAIR_CURVES } from './constants.js';
import { markModalClean, rejectFields } from './form-contract.js';
import { Ledger } from './ledger.js';
import { closeModal, openModal } from './modal-host.js';
import { save } from './persist.js';
import { affairCurve, affairCurveType, clone, esc, escAttr, fmt, fmtPlan, fromLocalInput, now, round2, toLocalInput, uid } from './pure.js';
import { render } from './render.js';
import { state } from './state.js';
import { toast } from './toast.js';
import { choreDoneNow } from './utils.js';

// ===== 编辑草稿（模块级可变状态，读写点必须都在本文件）=====
let editAffairSteps=[];
// 项目弹窗三组折叠的展开状态：会话内记住，不落盘。
// 默认展开「基本信息」「步骤与预算」，收起「奖励与成果」——日常最常改的是步骤，
// 奖励/曲线是一次性设定，收起后用标题行摘要兜底。
const AFFAIR_ACC_DEFAULT={basic:true,reward:false,steps:true};
let affairAccState=Object.assign({},AFFAIR_ACC_DEFAULT);
// 打开弹窗时的表单快照，用于 Esc 关闭前的脏检查（空串 = 当前不应触发脏检查）
let affairOpenSnapshot='';
// 项目奖励曲线（10 格累计比例，格 9 恒为 100）
let editAffairCurve={type:'even',values:AFFAIR_CURVES.even.slice()};
// 项目预设
let editPresetCurve={type:'even',values:AFFAIR_CURVES.even.slice()};

// ===== 项目预设 =====
function applyAffairPreset(){
  const sel=document.getElementById('affairPresetSel');
  const p=state.affairPresets.find(function(x){return x.id===sel.value;});
  if(!p)return;
  document.getElementById('affairReward').value=p.totalReward;
  editAffairCurve={type:p.curve.type,values:(p.curve.values||AFFAIR_CURVES.even).slice()};
  setAffairCurve(editAffairCurve.type);
  document.getElementById('affairAchEnabled').checked=!!(p.ach&&p.ach.enabled);
  document.getElementById('affairAchAmount').value=(p.ach&&p.ach.amount)?p.ach.amount:1;
  toggleAffairAch();
}
function openPresetModal(id){
  document.getElementById('presetId').value=id||'';
  const del=document.getElementById('presetDelBtn');
  if(id){
    const p=state.affairPresets.find(function(x){return x.id===id;});
    if(!p)return;
    document.getElementById('presetModalTitle').textContent='编辑预设';
    document.getElementById('presetName').value=p.name;
    document.getElementById('presetReward').value=p.totalReward;
    editPresetCurve={type:p.curve.type,values:(p.curve.values||AFFAIR_CURVES.even).slice()};
    setPresetCurve(editPresetCurve.type);
    document.getElementById('presetAchEnabled').checked=!!(p.ach&&p.ach.enabled);
    document.getElementById('presetAchAmount').value=(p.ach&&p.ach.amount)?p.ach.amount:1;
    togglePresetAch();
    if(del)del.style.display='';
  }else{
    document.getElementById('presetModalTitle').textContent='新建预设';
    document.getElementById('presetName').value='';
    document.getElementById('presetReward').value='';
    editPresetCurve={type:'even',values:AFFAIR_CURVES.even.slice()};
    setPresetCurve('even');
    document.getElementById('presetAchEnabled').checked=false;
    document.getElementById('presetAchAmount').value=1;
    togglePresetAch();
    if(del)del.style.display='none';
  }
  openModal('presetModal');
  markModalClean('presetModal');
  setTimeout(function(){document.getElementById('presetName').focus();},50);
}
function presetCurvePreview(){
  const total=Number(document.getElementById('presetReward').value)||0;
  const vals=editPresetCurve.values;
  let pts='';
  for(let i=0;i<10;i++){pts+='<b>'+(i+1)+'</b><i>'+fmt(round2(vals[i]/100*total))+'</i>';}
  return pts;
}
function presetCurveRefresh(){const p=document.getElementById('presetCurvePreview');if(p)p.innerHTML=presetCurvePreview();}
function setPresetCurve(type){
  editPresetCurve.type=type;
  document.querySelectorAll('#presetCurveRow .curve-btn').forEach(function(b){b.classList.toggle('on',b.dataset.curve===type);});
  if(type!=='custom'&&AFFAIR_CURVES[type])editPresetCurve.values=AFFAIR_CURVES[type].slice();
  const custom=document.getElementById('presetCurveCustom');
  if(custom){custom.style.display=(type==='custom')?'':'none';if(type==='custom')renderPresetCurveCustom();}
  const prev=document.getElementById('presetCurvePreview');
  if(prev)prev.innerHTML=presetCurvePreview();
}
function renderPresetCurveCustom(){
  const cont=document.getElementById('presetCurveCustom');
  if(!cont)return;
  cont.innerHTML=editPresetCurve.values.map(function(v,i){
    return '<label class="curve-cell"><span>'+(i+1)+'</span><input type="number" min="0" max="100" step="1" value="'+v+'" data-i="'+i+'" oninput="presetCurveInput('+i+',this.value)"></label>';
  }).join('');
}
function presetCurveInput(i,v){
  const n=Number(v);if(!isNaN(n))editPresetCurve.values[i]=Math.max(0,Math.min(100,n));
  const prev=document.getElementById('presetCurvePreview');
  if(prev)prev.innerHTML=presetCurvePreview();
}
function getPresetCurve(){
  const values=editPresetCurve.values.slice();
  values[9]=100;
  return {type:editPresetCurve.type,values:values};
}
function togglePresetAch(){
  const on=document.getElementById('presetAchEnabled').checked;
  const row=document.getElementById('presetAchAmountRow');
  if(row)row.style.display=on?'':'none';
}
function savePreset(){
  const id=document.getElementById('presetId').value;
  const name=document.getElementById('presetName').value.trim();
  const rewardRaw=Number(document.getElementById('presetReward').value);
  const rewardInvalid=!isNaN(rewardRaw)&&rewardRaw<0;
  const errs=[];
  if(!name)errs.push({field:'presetName',msg:'请输入预设名称'});
  if(rewardInvalid)errs.push({field:'presetReward',msg:'总奖励需 ≥ 0'});
  if(errs.length){const first=rejectFields('presetModal',errs);if(!first)toast(errs[0].msg,'err');return;}
  let totalReward=isNaN(rewardRaw)||rewardRaw<0?0:rewardRaw;
  const curve=getPresetCurve();
  const achEnabled=document.getElementById('presetAchEnabled').checked;
  const achAmount=Math.max(0,Number(document.getElementById('presetAchAmount').value)||0);
  const ach={enabled:achEnabled,amount:achEnabled?achAmount:0};
  if(id){
    const p=state.affairPresets.find(function(x){return x.id===id;});
    if(!p)return;
    p.name=name;p.totalReward=totalReward;p.curve=curve;p.ach=ach;
  }else{
    state.affairPresets.push({id:uid(),name:name,totalReward:totalReward,curve:curve,ach:ach});
  }
  save();
  closeModal('presetModal');
  toast(id?'预设已更新':'预设已创建');
  render();
}
function delPreset(id){
  const p=state.affairPresets.find(function(x){return x.id===id;});
  if(!p)return;
  if(!confirm('删除预设「'+p.name+'」？'))return;
  state.affairPresets=state.affairPresets.filter(function(x){return x.id!==id;});
  save();
  closeModal('presetModal');
  toast('预设已删除');
  render();
}

// ===== 快速添加 =====
function addAffairFromInput(){
  const inp=document.getElementById('affairInput');
  if(!inp)return;
  const name=inp.value.trim();
  if(!name){toast('请输入项目名称','err');return;}
  state.affairs.push({id:uid(),name:name,totalReward:0.1,curve:{type:'even',values:AFFAIR_CURVES.even.slice()},currentCell:0,alreadyGiven:0,domainId:null,plannedAt:null,steps:[],ach:{enabled:false,amount:0},createdAt:now(),startedAt:null,doneAt:null});
  Ledger.event('创建项目「'+name+'」','affair-create');
  save();
  inp.value='';
  inp.focus();
  render();
}

// ===== 计划弹窗 =====
function openAffairPlanModal(id){
  const a=state.affairs.find(function(x){return x.id===id;});
  if(!a)return;
  document.getElementById('affairPlanId').value=id;
  document.getElementById('affairPlanInput').value=a.plannedAt?toLocalInput(a.plannedAt):'';
  openModal('affairPlanModal');
  markModalClean('affairPlanModal');
}

function saveAffairPlan(){
  const id=document.getElementById('affairPlanId').value;
  const a=state.affairs.find(function(x){return x.id===id;});
  if(!a)return;
  const v=document.getElementById('affairPlanInput').value;
  if(!v){
    const first=rejectFields('affairPlanModal',[{field:'affairPlanInput',msg:'请选择日期时间'}]);
    if(!first)toast('请选择日期时间','err');
    return;
  }
  a.plannedAt=fromLocalInput(v);
  save();
  closeModal('affairPlanModal');
  toast('已规划项目「'+a.name+'」');
  render();
}

// ===== 项目弹窗：折叠分组、摘要、脏检查 =====
const AFFAIR_CURVE_NAMES={even:'平均',lateHeavy:'后重',earlyHeavy:'前重',allAtEnd:'全押后',custom:'自定义'};
const AFFAIR_ACC_IDS={basic:'affairAccBasic',reward:'affairAccReward',steps:'affairAccSteps'};

function affairAccGroup(key){
  const id=AFFAIR_ACC_IDS[key];
  return id?document.getElementById(id):null;
}
function applyAffairAccState(){
  Object.keys(AFFAIR_ACC_IDS).forEach(function(k){
    const el=affairAccGroup(k);
    if(el&&el.classList)el.classList.toggle('open',!!affairAccState[k]);
  });
}
// 内联入口：切换分组并记住本次会话的选择
function toggleAffairAcc(key){
  if(!(key in AFFAIR_ACC_IDS))return;
  affairAccState[key]=!affairAccState[key];
  applyAffairAccState();
}
// 校验失败时把目标分组强行展开（不改变用户对其它分组的记忆）
function expandAffairAcc(key){
  if(!(key in AFFAIR_ACC_IDS))return;
  affairAccState[key]=true;
  applyAffairAccState();
}
// 折叠标题行的摘要：收起后仍能看出这一组里装了什么
function affairAccSummaryRefresh(){
  const basicSum=document.getElementById('affairAccBasicSum');
  if(basicSum){
    const nameEl=document.getElementById('affairName');
    const name=nameEl?String(nameEl.value||'').trim():'';
    const timeEl=document.getElementById('affairPlannedAt');
    let planned='';
    if(timeEl&&timeEl.value){planned='🕒 '+fmtPlan(fromLocalInput(timeEl.value));}
    basicSum.textContent=[name||'未命名',planned].filter(Boolean).join(' · ');
  }
  const rewardSum=document.getElementById('affairAccRewardSum');
  if(rewardSum){
    const rEl=document.getElementById('affairReward');
    const total=rEl?Number(rEl.value):0;
    const parts=[total>0?('总奖励 '+fmt(total)):'未设置奖励'];
    parts.push(AFFAIR_CURVE_NAMES[editAffairCurve.type]||'自定义');
    const achEl=document.getElementById('affairAchEnabled');
    if(achEl&&achEl.checked)parts.push('成果点');
    rewardSum.textContent=parts.join(' · ');
  }
  const stepsSum=document.getElementById('affairAccStepsSum');
  if(stepsSum)stepsSum.textContent=editAffairSteps.length?(editAffairSteps.length+' 步'):'暂无步骤';
}
function affairFieldValue(id){
  const el=document.getElementById(id);
  return el?String(el.value==null?'':el.value):'';
}
function affairFieldChecked(id){
  const el=document.getElementById(id);
  return !!(el&&el.checked);
}
// 表单快照只用于判断“有没有未保存改动”，不参与保存与数据形状
function affairFormSnapshot(){
  return JSON.stringify({
    name:affairFieldValue('affairName'),
    reward:affairFieldValue('affairReward'),
    domain:affairFieldValue('affairDomain'),
    plannedAt:affairFieldValue('affairPlannedAt'),
    ach:affairFieldChecked('affairAchEnabled'),
    achAmount:affairFieldValue('affairAchAmount'),
    curve:editAffairCurve,
    steps:editAffairSteps,
    budget:readBudgetBinding('affair')
  });
}
function affairIsDirty(){
  return affairOpenSnapshot!==''&&affairFormSnapshot()!==affairOpenSnapshot;
}
// 关闭项目弹窗：有未保存改动时先确认；force=true 用于保存成功、删除成功等已提交路径
function closeAffairModal(force){
  if(!force&&affairIsDirty()){
    if(!confirm('项目还有未保存的修改，确定放弃并关闭？'))return false;
  }
  affairOpenSnapshot='';
  closeModal('affairModal');
  return true;
}
function requestAffairModalClose(){
  return closeAffairModal(false);
}

function openAffairModal(id){
  document.getElementById('affairId').value=id||'';
  const sel=document.getElementById('affairDomain');
  let dHtml='<option value="">不关联（记活力点）</option>';
  dHtml+=state.domains.map(function(d){return '<option value="'+d.id+'">'+esc(d.name)+'</option>';}).join('');
  sel.innerHTML=dHtml;
  const psSel=document.getElementById('affairPresetSel');
  if(psSel){
    psSel.innerHTML='<option value="">不套用</option>'+state.affairPresets.map(function(p){return '<option value="'+p.id+'">'+esc(p.name)+'</option>';}).join('');
    psSel.value='';
  }
  const delBtn=document.getElementById('affairDelBtn');
  if(id){
    const a=state.affairs.find(function(x){return x.id===id;});
    if(!a)return;
    document.getElementById('affairModalTitle').textContent='编辑项目';
    document.getElementById('affairName').value=a.name;
    document.getElementById('affairReward').value=(a.totalReward===undefined?'':a.totalReward);
    document.getElementById('affairPlannedAt').value=a.plannedAt?toLocalInput(a.plannedAt):'';
    sel.value=a.domainId||'';
    editAffairSteps=clone(a.steps||[]);
    editAffairCurve={type:affairCurveType(a),values:affairCurve(a).slice()};
    setAffairCurve(editAffairCurve.type);
    document.getElementById('affairAchEnabled').checked=!!(a.ach&&a.ach.enabled);
    document.getElementById('affairAchAmount').value=(a.ach&&a.ach.amount)?a.ach.amount:1;
    toggleAffairAch();
    if(delBtn)delBtn.style.display='';
  }else{
    document.getElementById('affairModalTitle').textContent='新建项目';
    document.getElementById('affairName').value='';
    document.getElementById('affairReward').value='';
    document.getElementById('affairPlannedAt').value='';
    sel.value='';
    editAffairSteps=[];
    editAffairCurve={type:'even',values:AFFAIR_CURVES.even.slice()};
    setAffairCurve('even');
    document.getElementById('affairAchEnabled').checked=false;
    document.getElementById('affairAchAmount').value=1;
    toggleAffairAch();
    if(delBtn)delBtn.style.display='none';
  }
  renderAffairSteps();
  const budBox=document.getElementById('affairBudgetBind');
  if(budBox)budBox.innerHTML=budgetBindingHTML('affair',id?state.affairs.find(function(x){return x.id===id;}):null);
  if(budBox)budgetBindingModeChange('affair');
  applyAffairAccState();
  affairAccSummaryRefresh();
  affairOpenSnapshot=affairFormSnapshot();
  openModal('affairModal');
  setTimeout(function(){document.getElementById('affairName').focus();},50);
}

function handleAffairSave(){
  const id=document.getElementById('affairId').value;
  const name=document.getElementById('affairName').value.trim();
  const rewardRaw=Number(document.getElementById('affairReward').value);
  const rewardInvalid=!isNaN(rewardRaw)&&rewardRaw<0;
  let totalReward=isNaN(rewardRaw)||rewardRaw<0?0:rewardRaw;
  const curve=getAffairCurve();
  const achEnabled=document.getElementById('affairAchEnabled').checked;
  const achAmount=Math.max(0,Number(document.getElementById('affairAchAmount').value)||0);
  const domainId=document.getElementById('affairDomain').value||null;
  const plannedAt=fromLocalInput(document.getElementById('affairPlannedAt').value);
  const steps=readAffairSteps();
  if(!name||rewardInvalid){
    // 校验失败时展开所在分组并聚焦字段，避免错误被折叠藏起来
    expandAffairAcc('basic');
    const errs=[];
    if(!name)errs.push({field:'affairName',msg:'请输入项目名称'});
    if(rewardInvalid)errs.push({field:'affairReward',msg:'总奖励需 ≥ 0'});
    const first=rejectFields('affairModal',errs);
    if(!first)toast(errs[0].msg,'err');
    return;
  }
  const budget=readBudgetBinding('affair');
  const ach={enabled:achEnabled,amount:achEnabled?achAmount:0};
  // 步骤委派（引用已有杂事 / 就地新建）与项目本身必须在同一条事务里落盘：
  // 候选校验失败不下发任何写入；就地新建的杂事由 Ledger 快照随事务一起回滚。
  const r=runCommand({
    label:id?'affair-edit':'affair-create',
    run:function(){
      const resolved=resolveDelegatedSteps(id,steps);
      if(!resolved.ok)return {ok:false,reason:resolved.reason};
      const finalSteps=resolved.steps;
      if(id){
        const a=state.affairs.find(function(x){return x.id===id;});
        if(!a)return {ok:false,reason:'项目已不存在'};
        a.name=name;a.totalReward=totalReward;a.curve=curve;a.ach=ach;a.domainId=domainId;
        if(!a.doneAt)a.plannedAt=plannedAt;
        a.steps=finalSteps;
        a.budget=budget;
        Ledger.event('修改项目「'+name+'」','affair-edit');
      }else{
        state.affairs.push({id:uid(),name:name,totalReward:totalReward,curve:curve,currentCell:0,alreadyGiven:0,domainId:domainId,plannedAt:plannedAt,steps:finalSteps,ach:ach,createdAt:now(),startedAt:null,doneAt:null,budget:budget});
        Ledger.event('创建项目「'+name+'」','affair-create');
      }
      return {toast:{msg:id?'项目已更新':'项目已创建'}};
    }
  });
  if(!r.ok){
    // 步骤/委派校验失败时展开步骤分组，让错误原因有可定位的落点
    const stepIssue=editAffairSteps.some(function(s){
      return !!(s&&(stepChoreRef(s)||(typeof s.pendingChoreName==='string'&&s.pendingChoreName.trim())));
    });
    if(stepIssue)expandAffairAcc('steps');
    return;
  }
  affairOpenSnapshot='';
  closeModal('affairModal');
}

// 删除项目：有未完成的委派杂事时，先让用户选「回杂事池」还是「一起删除」；
// 没有委派杂事时保持原来的确认删除流程。
function delAffair(id){
  const a=state.affairs.find(function(x){return x.id===id;});
  if(!a)return;
  const chores=affairDeletionChores(a);
  if(!chores.length){
    if(!confirm('删除项目「'+a.name+'」？'))return;
    applyAffairDelete(id,false);
    return;
  }
  openAffairDeleteModal(a,chores);
}
// 选择面板：沿用现有模态外观；取消（关闭）不产生任何写入。
function openAffairDeleteModal(a,chores){
  const idEl=document.getElementById('affairDeleteId');
  if(idEl)idEl.value=a.id;
  const titleEl=document.getElementById('affairDeleteTitle');
  if(titleEl)titleEl.textContent='删除项目「'+a.name+'」';
  const hintEl=document.getElementById('affairDeleteHint');
  if(hintEl)hintEl.textContent='该项目有 '+chores.length+' 条未完成的委派杂事。回杂事池会保留它们；一起删除会把它们从杂事池移除。';
  const listEl=document.getElementById('affairDeleteChores');
  if(listEl){
    listEl.innerHTML=chores.map(function(c){
      return '<li><span>'+esc(c.name)+'</span>'+(c.archived?'<i>已归档</i>':'')+'</li>';
    }).join('');
  }
  openModal('affairDeleteModal');
}
function cancelAffairDelete(){
  closeModal('affairDeleteModal');
}
function confirmAffairDelete(mode){
  const el=document.getElementById('affairDeleteId');
  const id=el?el.value:'';
  closeModal('affairDeleteModal');
  if(!id)return;
  applyAffairDelete(id,mode==='purge');
}
// 两个分支共用同一条命令入口：项目与委派杂事要么一起删除，要么都不动。
// 事务体已搬到 affair-core.js 的 affairDelete（无 DOM）；这里只保留删除成功后的弹窗收起。
function applyAffairDelete(id,purge){
  const r=affairDelete(id,purge);
  if(r.ok)closeAffairModal(true);
  return r;
}

// ===== 步骤编辑器 =====
function renderAffairSteps(){
  const cont=document.getElementById('affairSteps');
  if(!cont)return;
  if(editAffairSteps.length===0){
    cont.innerHTML='<div class="affair-step-empty">暂无步骤（可选填，保存后可直接「完成」整个项目）</div>';
    affairAccSummaryRefresh();
    return;
  }
  const affairIdEl=document.getElementById('affairId');
  const affairId=affairIdEl?affairIdEl.value:'';
  const last=editAffairSteps.length-1;
  cont.innerHTML=editAffairSteps.map(function(s,i){
    const t=s.plannedAt?toLocalInput(s.plannedAt):'';
    const badge=s.plannedAt?('🕒 '+fmtPlan(s.plannedAt)):'';
    return '<div class="affair-step-row">'
      +'<div class="affair-step-main">'
      +'<button type="button" class="affair-step-move" title="上移" aria-label="上移步骤 '+(i+1)+'"'+(i===0?' disabled':'')+' onclick="affairMoveStep('+i+',-1)">↑</button>'
      +'<button type="button" class="affair-step-move" title="下移" aria-label="下移步骤 '+(i+1)+'"'+(i===last?' disabled':'')+' onclick="affairMoveStep('+i+',1)">↓</button>'
      +'<input type="text" class="affair-step-input" data-i="'+i+'" value="'+escAttr(s.text||'')+'" placeholder="步骤 '+(i+1)+'" maxlength="60" oninput="affairStepInput('+i+',this.value)">'
      +'<button type="button" class="btn btn-sm btn-danger affair-step-del" title="删除步骤" aria-label="删除步骤 '+(i+1)+'" onclick="affairRemoveStep('+i+')">×</button>'
      +'</div>'
      +'<div class="affair-step-sub">'
      +'<input type="datetime-local" class="affair-step-time" value="'+t+'" title="单独安排本步骤执行时间（可选）" oninput="affairStepTime('+i+',this.value)">'
      +'<span class="affair-step-time-badge" id="affairStepBadge'+i+'">'+badge+'</span>'
      +affairStepDelegateHTML(s,i,affairId)
      +'</div>'
      +'</div>';
  }).join('');
  affairAccSummaryRefresh();
}
// 步骤行的「委派杂事」入口：已是委派步骤时显示引用与解除，纯步骤时给出候选下拉 + 就地新建。
function affairStepDelegateHTML(s,i,affairId){
  const ref=stepChoreRef(s);
  if(ref){
    const c=(state.chores||[]).find(function(x){return x.id===ref.id;});
    // 委派的杂事已完成：只在步骤本身还没完成时提示（已完成的步骤再提示只是噪音），
    // 且只做展示，不写 doneAt（项目进度由用户判断，见 affair-delegate.js 的不对称说明）。
    const doneHint=(c&&!s.doneAt&&choreDoneNow(c))
      ?'<span class="affair-step-delegate-hint">委派的杂事已完成</span>':'';
    return '<div class="affair-step-delegate on">'
      +'<span class="affair-step-chore-badge">🔗 '+esc(c?c.name:'（杂事已不存在）')+'<i>'+stepChoreOriginLabel(ref.origin)+'</i></span>'
      +doneHint
      +'<button type="button" class="btn btn-sm" onclick="affairStepUndelegate('+i+')">解除委派</button>'
      +'</div>';
  }
  const pending=(typeof s.pendingChoreName==='string')?s.pendingChoreName.trim():'';
  if(pending){
    return '<div class="affair-step-delegate on">'
      +'<span class="affair-step-chore-badge pending">＋ '+esc(pending)+'<i>保存后创建</i></span>'
      +'<button type="button" class="btn btn-sm" onclick="affairStepUndelegate('+i+')">取消</button>'
      +'</div>';
  }
  const cands=delegationCandidates(affairId,editAffairSteps,i);
  return '<div class="affair-step-delegate">'
    +'<select class="affair-step-chore" onchange="affairStepDelegateExisting('+i+',this.value)">'
    +'<option value="">委派到已有杂事…</option>'
    +cands.map(function(c){return '<option value="'+escAttr(c.id)+'">'+esc(c.name)+'</option>';}).join('')
    +'</select>'
    +'<button type="button" class="btn btn-sm" title="新建一条杂事并委派给此步骤" onclick="affairStepDelegateNew('+i+')">＋<span class="affair-delegate-new-label"> 新建</span></button>'
    +'</div>';
}
// 以下三个动作只改编辑草稿；保存时由 resolveDelegatedSteps 在同一个事务里落盘。
function affairStepDelegateExisting(i,choreId){
  const s=editAffairSteps[i];
  const id=String(choreId||'').trim();
  if(!s||!id)return;
  const ref=makeChoreRef(id,'existing');
  if(!ref)return;
  s.choreRef=ref;
  delete s.pendingChoreName;
  renderAffairSteps();
}
function affairStepDelegateNew(i){
  const s=editAffairSteps[i];
  if(!s)return;
  const raw=window.prompt('新杂事名称',(s.text||'').trim());
  if(raw===null)return;
  const name=String(raw).trim();
  if(!name){toast('请输入杂事名称','err');return;}
  s.pendingChoreName=name;
  delete s.choreRef;
  renderAffairSteps();
}
function affairStepUndelegate(i){
  const s=editAffairSteps[i];
  if(!s)return;
  delete s.choreRef;
  delete s.pendingChoreName;
  renderAffairSteps();
}
function affairStepInput(i,v){if(editAffairSteps[i])editAffairSteps[i].text=v;}
function affairStepTime(i,v){
  if(!editAffairSteps[i])return;
  editAffairSteps[i].plannedAt=fromLocalInput(v);
  const b=document.getElementById('affairStepBadge'+i);
  if(b)b.textContent=editAffairSteps[i].plannedAt?('🕒 '+fmtPlan(editAffairSteps[i].plannedAt)):'';
}
function affairAddStep(){editAffairSteps.push({stepId:uid(),text:'',doneAt:null,plannedAt:null});renderAffairSteps();}
// 上下移动步骤：整体交换步骤对象，stepId / doneAt / 委派引用都跟着走
function affairMoveStep(i,delta){
  const j=i+(Number(delta)||0);
  if(i<0||i>=editAffairSteps.length||j<0||j>=editAffairSteps.length)return;
  const tmp=editAffairSteps[i];
  editAffairSteps[i]=editAffairSteps[j];
  editAffairSteps[j]=tmp;
  renderAffairSteps();
}
function affairRemoveStep(i){editAffairSteps.splice(i,1);renderAffairSteps();}
function readAffairSteps(){
  // 委派步骤的引用随步骤一起保存：编辑名称/时间时不能把 choreRef 冲掉（否则杂事会被动回池）。
  // stepId 同理必须保留：丢了会让同一步骤在两次快照之间换身份，撤销就对不上。
  // pendingChoreName 只是编辑草稿：保存时由 resolveDelegatedSteps 换成真实杂事 id 后删除。
  const seen=Object.create(null);
  return editAffairSteps.filter(function(s){return s&&s.text&&s.text.trim();})
    .map(function(s){
      // 老存档里没 id 的步骤在这里补一次；保存即落盘，之后跨读档保持同一个 id。
      let sid=typeof s.stepId==='string'?s.stepId.trim():'';
      if(!sid||seen[sid]){sid=uid();}
      seen[sid]=true;
      const out={stepId:sid,text:s.text.trim(),doneAt:s.doneAt||null,plannedAt:s.plannedAt||null};
      const ref=stepChoreRef(s);
      if(ref)out.choreRef={id:ref.id,origin:ref.origin};
      const pending=typeof s.pendingChoreName==='string'?s.pendingChoreName.trim():'';
      if(pending&&!ref)out.pendingChoreName=pending;
      return out;
    });
}

// ===== 项目奖励曲线 =====
function affairCurvePreview(){
  const total=Number(document.getElementById('affairReward').value)||0;
  const vals=editAffairCurve.values;
  let pts='';
  for(let i=0;i<10;i++){pts+='<b>'+(i+1)+'</b><i>'+fmt(round2(vals[i]/100*total))+'</i>';}
  return pts;
}
function affairCurveRefresh(){
  const p=document.getElementById('affairCurvePreview');
  if(p)p.innerHTML=affairCurvePreview();
  affairAccSummaryRefresh();
}
function setAffairCurve(type){
  editAffairCurve.type=type;
  document.querySelectorAll('#affairCurveRow .curve-btn').forEach(function(b){b.classList.toggle('on',b.dataset.curve===type);});
  if(type!=='custom'&&AFFAIR_CURVES[type])editAffairCurve.values=AFFAIR_CURVES[type].slice();
  const custom=document.getElementById('affairCurveCustom');
  if(custom){custom.style.display=(type==='custom')?'':'none';if(type==='custom')renderAffairCurveCustom();}
  const prev=document.getElementById('affairCurvePreview');
  if(prev)prev.innerHTML=affairCurvePreview();
}
function renderAffairCurveCustom(){
  const cont=document.getElementById('affairCurveCustom');
  if(!cont)return;
  cont.innerHTML=editAffairCurve.values.map(function(v,i){
    return '<label class="curve-cell"><span>'+(i+1)+'</span><input type="number" min="0" max="100" step="1" value="'+v+'" data-i="'+i+'" oninput="affairCurveInput('+i+',this.value)"></label>';
  }).join('');
}
function affairCurveInput(i,v){
  const n=Number(v);if(!isNaN(n))editAffairCurve.values[i]=Math.max(0,Math.min(100,n));
  const prev=document.getElementById('affairCurvePreview');
  if(prev)prev.innerHTML=affairCurvePreview();
}
function getAffairCurve(){
  const type=editAffairCurve.type;
  const values=editAffairCurve.values.slice();
  values[9]=100;
  return {type:type,values:values};
}
function toggleAffairAch(){
  const on=document.getElementById('affairAchEnabled').checked;
  const row=document.getElementById('affairAchAmountRow');
  if(row)row.style.display=on?'':'none';
  affairAccSummaryRefresh();
}

// 只导出 render-work.js 需要再导出的名字，公开表面与抽取前一致（其余是本文件私有）。
export {
  editAffairSteps, editAffairCurve, editPresetCurve,
  applyAffairPreset, openPresetModal, presetCurvePreview, presetCurveRefresh, setPresetCurve,
  renderPresetCurveCustom, presetCurveInput, getPresetCurve, togglePresetAch, savePreset, delPreset,
  addAffairFromInput, openAffairPlanModal, saveAffairPlan,
  toggleAffairAcc, affairAccSummaryRefresh, affairIsDirty, closeAffairModal, requestAffairModalClose,
  openAffairModal, handleAffairSave,
  delAffair, openAffairDeleteModal, cancelAffairDelete, confirmAffairDelete,
  renderAffairSteps, affairStepDelegateHTML, affairStepDelegateExisting, affairStepDelegateNew, affairStepUndelegate,
  affairStepInput, affairStepTime, affairAddStep, affairMoveStep, affairRemoveStep, readAffairSteps,
  affairCurvePreview, affairCurveRefresh, setAffairCurve, renderAffairCurveCustom, affairCurveInput, getAffairCurve, toggleAffairAch
};
