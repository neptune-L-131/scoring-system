import { BudgetEngine } from './budget.js';
import { checkAchievements } from './business.js';
import { choreOrderRemove } from './chore-list.js';
import { runCommand } from './command.js';
import { BACKUP_KEY, STAGE_PRESET_KEY } from './constants.js';
import { defaults, newExtState, tierCurrency } from './defaults.js';
import { execBoughtCount, noteExecBuy } from './exec-quota.js';
import { assetGrantCore, setLastTickDay } from './entities.js';
import { noteCheckinActivity, validProductTier } from './gate.js';
import { Ledger, applyCheckinGain } from './ledger.js';
import { closeModal, openModal } from './modal-host.js';
import { markModalClean, rejectFields } from './form-contract.js';
import { normalizeAssetPrice, normalizeProductBudget, normalizeProductExec, normalizeProductGate, normalizeProductGrants, resolveLoadVerdict, setLoadIssue } from './normalize.js';
import { commit, save } from './persist.js';
import { dayKey, logAmt, round2, clone, fmt, getTaskDomainIds, now, splitCents, taskHasType, taskScoreTypes, uid } from './pure.js';
import { _loanAutoPaySkipOnce, loanInterestStart, processDailyTaskDebts, processLoans, processLoansWithDecayReserve, skipNextLoanAutoPay } from './debt.js';
import { closeChoreDoneZone, resetWorkUiState } from './work-ui-state.js';
import { fillDomainChecklist, fillSelect } from './shell.js';
import { render } from './render.js';
import { resetStagePresets, setState, state } from './state.js';
import { dayDiff } from './time.js';
import { toast } from './toast.js';
import { domainName, promptName } from './utils.js';
import { runFlowInTxn } from './flow-engine.js';
// library.js —— 集合/领域/任务/成就/指标/商品/每日结算/清数据等业务操作
// 由 app.js 按功能拆分（第五轮可维护性重构），行为不变。

// ===== Collections =====
function addCollection(){
  const inp=document.getElementById('collAddName');
  const name=inp.value.trim();
  if(!name){toast('请输入集合名称','err');return}
  state.collections.push({id:uid(),name:name});
  Ledger.event('创建集合「'+name+'」','create');
  save();
  inp.value='';
  document.getElementById('collAdd').style.display='none';
  toast('集合「'+name+'」已创建');
  render();
}
function delCollection(id){
  const c=state.collections.find(x=>x.id===id);
  if(!c)return;
  if(id==='c_default'){toast('默认集合不可删除','err');return}
  const inColl=state.tasks.filter(t=>t.collectionId===id).length;
  if(!confirm('删除集合「'+c.name+'」？'+(inColl?'其中 '+inColl+' 个任务将移至默认集合。':'')))return;
  // Save affected tasks for undo
  const affectedTasks=state.tasks.filter(t=>t.collectionId===id).map(t=>({id:t.id,prevCollectionId:id}));
  // reassign tasks to default
  state.tasks.forEach(t=>{if(t.collectionId===id)t.collectionId='c_default'});
  // Save collection position for undo
  const collIndex=state.collections.indexOf(c);
  const collCopy=clone(c);
  state.collections=state.collections.filter(x=>x.id!==id);
  Ledger.event('删除集合「'+c.name+'」','delete-coll',{collCopy:collCopy,collIndex:collIndex,affectedTasks:affectedTasks});
  commit('集合已删除，任务已移至默认');
}
function renameCollection(id){
  const c=state.collections.find(x=>x.id===id);
  if(!c)return;
  const name=promptName('重命名集合：',c.name,20,function(n){return state.collections.some(x=>x.id!==id&&x.name===n);});
  if(name===null)return;
  c.name=name;
  commit();
}

// ===== Domains =====
function addDomain(){
  const inp=document.getElementById('domAddName');
  const name=inp.value.trim();
  if(!name){toast('请输入领域名称','err');return}
  const id=uid();
  state.domains.push({id:id,name:name,createdAt:now()});
  state.scores.progress[id]=0;
  Ledger.event('创建领域「'+name+'」','create');
  save();
  inp.value='';
  document.getElementById('domAddInline').style.display='none';
  toast('领域「'+name+'」已创建');
  render();
}
function delDomain(id){
  const d=state.domains.find(x=>x.id===id);
  if(!d)return;
  if(id==='d_default'){return runCommand({reject:{reason:'default',toast:{msg:'默认领域不可删除',type:'err'}}});}
  if(!confirm('删除领域「'+d.name+'」？\n（进度值将合并至默认领域，可在银行流水撤销此操作）'))return;
  const domIndex=state.domains.indexOf(d);
  const domCopy=clone(d);
  const prevUnlocked={};
  state.achievements.forEach(a=>{prevUnlocked[a.id]=!!a.unlocked;});

  // 领域删除是一个整体动作：任务/里程碑改挂、进度合并、活跃度清理、预算引用清理、
  // 成果点复核必须同事务提交，否则中途失败会留下“领域没了但进度没合并”的错账。
  // 失败保持迁移前的静默语义（不提示、不落盘、不渲染）。
  runCommand({
    label:'delete-domain',silentFail:true,
    run:function(){
    // Save affected tasks for undo
    const affectedTasks=[];
    state.tasks.forEach(t=>{
      const dids=getTaskDomainIds(t);
      if(dids.includes(id)){
        affectedTasks.push({id:t.id,prevDomainIds:clone(t.domainIds||[]),prevDomainId:t.domainId||null});
        const newDids=dids.filter(x=>x!==id);
        if(newDids.length===0)newDids.push('d_default');
        t.domainIds=newDids;
        delete t.domainId;
      }
    });

    // Save affected achievements for undo
    const affectedAchs=[];
    state.achievements.forEach(a=>{
      if(a.domainId===id){
        affectedAchs.push({id:a.id,prevDomainId:id});
        a.domainId='d_default';
      }
    });

    // merge progress into default
    const progressVal=state.scores.progress[id]||0;
    Ledger.post({op:'grant',account:'progress:d_default',delta:progressVal,visible:false,reason:{src:'delete-domain'}});
    // 账户按 0 归零后移除键，等价于原来的 delete
    if(id in state.scores.progress)Ledger.post({op:'adjust',account:'progress:'+id,target:0,visible:false,reason:{src:'delete-domain'}});
    delete state.scores.progress[id];

    // 幽灵活跃度：领域没了但 ext.activity 还留着按日计数，会污染同 id 重建后的门槛统计
    let activityCopy=null;
    if(state.ext&&state.ext.activity&&state.ext.activity[id]){
      activityCopy=clone(state.ext.activity[id]);
      delete state.ext.activity[id];
    }

    // 预算引用清理：目标领域被删后规则会永远发不出奖励，统一改挂默认领域（撤销时还原）
    const budgetFixes=[];
    const bd=state.ext&&state.ext.budgets;
    if(bd&&Array.isArray(bd.categories)){
      bd.categories.forEach(function(cat){
        if(!cat)return;
        let changed=false;
        if(cat.defaultProgressDomainId===id){
          budgetFixes.push({catId:cat.id,type:'default',prev:id});
          cat.defaultProgressDomainId='d_default';changed=true;
        }
        (Array.isArray(cat.rules)?cat.rules:[]).forEach(function(r){
          if(r&&r.target&&r.target.domainId===id){
            budgetFixes.push({catId:cat.id,ruleId:r.id,type:'rule',prev:id});
            r.target.domainId='d_default';changed=true;
          }
        });
        if(changed)cat.updatedAt=now();
      });
    }

    state.domains=state.domains.filter(x=>x.id!==id);
    // 筛选状态指向被删领域时同步清空，否则任务列表会按一个不存在的领域过滤成空白
    if(state.filterDomain===id)state.filterDomain=null;
    Ledger.event('删除领域「'+d.name+'」','delete-domain',{
      domCopy:domCopy,domIndex:domIndex,progressVal:progressVal,
      affectedTasks:affectedTasks,affectedAchs:affectedAchs,
      activityCopy:activityCopy,budgetFixes:budgetFixes
    });
    checkAchievements();

    // 删除动作本身可能因进度合并触发其他领域里程碑解锁；记录这些“副作用成果点”，
    // 撤销删除时一并回收，否则撤销后凭空多出一笔解锁。
    const triggeredAchs=[];
    const achLogIds=[];
    state.achievements.forEach(function(a){
      if(a.unlocked&&!prevUnlocked[a.id]){
        triggeredAchs.push({id:a.id,points:Number(a.points)||0});
        const lg=state.logs.find(function(l){return l.src==='achievement'&&l.achId===a.id;});
        if(lg)achLogIds.push(lg.id);
      }
    });
    const ev=state.logs.find(function(l){return l.src==='delete-domain'&&l.time&&l.domCopy&&l.domCopy.id===id;});
    if(ev){ev.triggeredAchs=triggeredAchs;ev.achLogIds=achLogIds;}
    return {toast:{msg:'领域已删除，进度已合并至默认'}};
    }
  });
}
function renameDomain(id){
  const d=state.domains.find(x=>x.id===id);
  if(!d)return;
  const name=promptName('重命名领域：',d.name,20,function(n){return state.domains.some(x=>x.id!==id&&x.name===n);});
  if(name===null)return;
  d.name=name;
  commit();
}

// ===== Task CRUD =====
let pendingTaskSave=null;
function saveTaskData(data){
  const recalc=data.recalc;
  delete data.recalc; // don't store on task object
  
  if(data.id){
    const t=state.tasks.find(x=>x.id===data.id);
    if(!t)return;

    // 领域变更：让用户选择历史累计分数与流水的处理方式
    const oldDids=getTaskDomainIds(t);
    const newDids=data.domainIds||['d_default'];
    const oldSet=new Set(oldDids);
    const newSet=new Set(newDids);
    const domainChanged=oldDids.some(d=>!newSet.has(d))||newDids.some(d=>!oldSet.has(d));
    if(!recalc&&domainChanged){
      pendingTaskSave={taskId:t.id,data:data,oldDids:oldDids,newDids:newDids};
      const msg=document.getElementById('domainChangeMsg');
      if(msg){
        msg.textContent='任务「'+data.name+'」的领域由「'+oldDids.map(domainName).join('、')+'」变更为「'+newDids.map(domainName).join('、')+'」。请选择历史累计分数与流水的处理方式：';
      }
      openModal('domainChangeModal');
      return false;
    }

    // 重算/迁移失败时 finalize 返回 false：参数未写入，调用方不得提示保存成功
    return finalizeTaskSave(t,data,{
      recalc:recalc,
      domainMode:(recalc&&domainChanged)?'recalc':null,
      oldDids:oldDids,
      newDids:newDids
    });
  }else{
    const nt={
      id:uid(),name:data.name,description:data.description||'',scoreTypes:data.scoreTypes||['vitality'],
      domainIds:data.domainIds||['d_default'],collectionId:data.collectionId||'c_default',
      initialValue:data.initialValue,interestRate:data.interestRate,debtRate:data.debtRate,
      vitalityCost:data.vitalityCost||0,
      lastCheckIn:null,checkInCount:0,totalEarned:0,streak:0,createdAt:now(),archived:false,
      budget:data.budget||null
    };
    if(data.stageRewards)nt.stageRewards=data.stageRewards;
    state.tasks.push(nt);
    Ledger.event('创建任务「'+data.name+'」','create');
    save();
    return true;
  }
}

// 领域变更弹窗的两个选项
function resolveDomainChange(mode){
  const p=pendingTaskSave;
  pendingTaskSave=null;
  closeModal('domainChangeModal');
  if(!p)return;
  const t=state.tasks.find(x=>x.id===p.taskId);
  if(!t)return;
  const ok=finalizeTaskSave(t,p.data,{recalc:false,domainMode:mode,oldDids:p.oldDids,newDids:p.newDids});
  closeModal('taskModal');
  if(!ok){toast('保存失败：历史迁移未完成，参数未修改','err');return;}
  toast('任务已更新（'+(mode==='migrate'?'连同历史迁移':'仅影响未来')+'）');
  render();
}
function cancelDomainChange(){
  pendingTaskSave=null;
  closeModal('domainChangeModal');
}

function finalizeTaskSave(t,data,opts){
  if(opts.recalc){
    // 重算在独立事务里执行；失败时状态已整体回滚，这里必须立刻退出，
    // 不能再把新参数写进对象、记「修改任务」事件或提示保存成功。
    const rr=recalcTaskHistory(t,data);
    if(!rr||!rr.ok)return false;
  }else if(opts.domainMode==='migrate'){
    // 1) 该任务的全部打卡流水改到新领域
    // 同时把流水自身的 splits 与活跃度索引一起搬走：撤销是按流水自带的分配明细
    // 精确反向的，只改 dom 会让撤销从旧领域扣钱、并把活跃度记在旧领域。
    // 流水改写与进度搬运必须同事务：中途失败不能留下“日志改了但账没搬”的半成品。
    const txr=Ledger.txn(function(){
      const migNew=(opts.newDids&&opts.newDids.length)?opts.newDids:['d_default'];
      state.logs.forEach(l=>{
        if(l.src!=='checkin'||l.taskId!==t.id)return;
        const prevDids=String(l.dom||'').split(',').filter(Boolean);
        noteCheckinActivity(prevDids.length?prevDids:(opts.oldDids||[]),-1,l.time);
        l.dom=migNew.join(',');
        noteCheckinActivity(migNew,1,l.time);
        if(Array.isArray(l.splits)&&l.splits.length){
          const amt=Number(logAmt(l,'progress'))||0;
          // 按分精确分摊：各领域之和逐分等于原额，撤销回放时不会出现 3.3333… 的浮点尾巴
          const parts=splitCents(amt,migNew.length);
          l.splits=migNew.map(function(did,i){return{dom:did,amt:parts[i]};});
        }
        // 流水被原地改写：同步重算它对统计日桶/生命周期的贡献
        Ledger.reagg(l);
      });
      // 2) 累计进度值从旧领域搬到新领域（按原分摊方式等分）
      if(taskHasType(t,'progress')&&(data.scoreTypes||[]).indexOf('progress')>=0){
        const earned=t.totalEarned||0;
        if(earned!==0&&opts.oldDids.length&&opts.newDids.length){
          // 与流水 splits 同一口径：按分均摊，扣/加两侧各自逐分等于 earned
          const oldParts=splitCents(-earned,opts.oldDids.length);
          opts.oldDids.forEach((did,i)=>{
            Ledger.post({op:'grant',account:'progress:'+did,delta:oldParts[i],visible:false,reason:{src:'task-domain-migrate'}});
          });
          const newParts=splitCents(earned,opts.newDids.length);
          opts.newDids.forEach((did,i)=>{
            Ledger.post({op:'grant',account:'progress:'+did,delta:newParts[i],visible:false,reason:{src:'task-domain-migrate'}});
          });
        }
      }
    },{label:'task-domain-migrate',save:'none',render:false});
    if(!txr.ok)return false;
  }

  Object.assign(t,data);
  if(!data.stageRewards)delete t.stageRewards;
  if(opts.domainMode){
    const modeLabel=opts.domainMode==='migrate'?'连同历史迁移':(opts.domainMode==='future'?'仅影响未来':'重算历史');
    Ledger.event('任务「'+data.name+'」领域变更：'+modeLabel,'task-domain',{taskId:t.id,oldDomains:opts.oldDids,newDomains:opts.newDids,mode:opts.domainMode});
  }
  Ledger.event('修改任务「'+data.name+'」','edit');
  save();
  return true;
}

// Replay all check-in logs for a task using new parameters
function recalcTaskHistory(t, newData){
  return Ledger.txn(function(){
  // Collect all check-in logs for this task, sorted ascending by time
  const checkinLogs=state.logs.filter(l=>l.src==='checkin'&&l.taskId===t.id)
    .sort((a,b)=>a.time-b.time);
  
  if(checkinLogs.length===0)return;
  
  // Step 1: Undo all old amounts from scores
  checkinLogs.forEach(log=>{
    // Undo old net amount (including 'both' check-ins)
    applyCheckinGain(log,-1);
    // 退款必须读这条打卡实际关联的成本流水，而不是用任务当前的 vitalityCost 反算：
    // 历史上没扣过成本的打卡不能因为后来加了成本就被凭空退款。
    const linkedCost=state.logs.find(l=>l.src==='cost'&&(l.link||'')===log.id);
    const actualCost=linkedCost?Math.abs(Number(linkedCost.amt)||0):0;
    if(actualCost>0){
      Ledger.post({op:'grant',account:'vitality',delta:actualCost,visible:false,reason:{src:'recalc-cost'}});
    }
  });
  
  // Step 2: New parameters
  const newInitial=newData.initialValue;
  const newInterest=newData.interestRate;
  const newDebt=newData.debtRate;
  const newCost=newData.vitalityCost||0;
  const newDids=newData.domainIds||['d_default'];
  const newScoreTypes=taskScoreTypes(newData);
  
  // Step 3: Replay each check-in
  let runningStreak=0;
  let runningLastCheckIn=null;
  let totalEarned=0;
  
  checkinLogs.forEach((log,idx)=>{
    const logTime=log.time;
    let gapDays=0;
    if(runningLastCheckIn){
      gapDays=dayDiff(logTime,runningLastCheckIn);
    }
    
    const isFirst=(idx===0&&!runningLastCheckIn);
    let newStreak, broken=false;
    if(isFirst){
      newStreak=1;
    }else if(gapDays<=0){
      newStreak=runningStreak||1;
    }else if(gapDays===1){
      newStreak=runningStreak+1;
    }else{
      newStreak=1; broken=true;
    }
    
    // 与 calcCheckIn 逐项对齐：bonus → gross → debt → net，每一步都保留两位
    const bonus=round2(newInitial*(newInterest/100)*Math.max(0,newStreak-1));
    const gross=round2(newInitial+bonus);
    // Debt: pendingDebt reduces earnable amount at check-in; not tracked in replay
    const debt=0;
    const net=round2(gross-debt);
    
    // Apply new net to scores (distribute across new domains)
    if(newScoreTypes.indexOf('vitality')>=0)Ledger.post({op:'grant',account:'vitality',delta:net,visible:false,reason:{src:'recalc'}});
    let newParts=null;
    if(newScoreTypes.indexOf('progress')>=0){
      newParts=splitCents(net,newDids.length);
      newDids.forEach((did,i)=>{
        Ledger.post({op:'grant',account:'progress:'+did,delta:newParts[i],visible:false,reason:{src:'recalc'}});
      });
    }
    
    if(newCost>0){
      Ledger.post({op:'grant',account:'vitality',delta:-newCost,visible:false,reason:{src:'recalc-cost'}});
    }
    
    // Update log entry（清除旧的双分值字段，避免统计仍读到旧值）
    delete log.amtV;delete log.amtP;
    log.amt=net;
    log.st=(newScoreTypes.indexOf('vitality')>=0&&newScoreTypes.indexOf('progress')>=0)?'both':(newScoreTypes.indexOf('progress')>=0?'progress':'vitality');
    log.dom=newScoreTypes.indexOf('progress')>=0?newDids.join(','):'';
    // 重放后刷新分配明细，保证后续撤销仍能逐领域精确反向
    if(newParts)log.splits=newDids.map((did,i)=>({dom:did,amt:newParts[i]}));
    else delete log.splits;
    // 打卡流水字段被重写：同步刷新统计贡献（旧 agg 先扣、新值再加）
    Ledger.reagg(log);
    let desc='「'+newData.name+'」打卡';
    if(bonus>0)desc+=' (连胜'+newStreak+'天 +'+fmt(bonus)+')';
    if(newCost>0)desc+=' (消耗活力-'+fmt(newCost)+')';
    log.desc=desc;
    log.prevStreak=runningStreak;
    log.prevLastCheckIn=runningLastCheckIn;
    
    // Update linked cost log if exists
    const costLog=state.logs.find(l=>l.src==='cost'&&(l.link||'')===log.id);
    if(costLog||newCost>0){
      if(costLog){
        if(newCost>0){
          costLog.amt=-newCost;
          costLog.desc='「'+newData.name+'」消耗活力点';
          Ledger.reagg(costLog);
        }else{
          Ledger.removeLogs(l=>l.id!==costLog.id);
        }
      }else if(newCost>0){
        Ledger.append({id:uid(),time:logTime,st:'vitality',amt:-newCost,desc:'「'+newData.name+'」消耗活力点',src:'cost',dom:'',taskId:t.id,link:log.id});
      }
    }
    
    totalEarned+=net;
    runningStreak=newStreak;
    runningLastCheckIn=logTime;
  });
  
  // Step 4: Update task state
  t.streak=runningStreak;
  t.lastCheckIn=runningLastCheckIn;
  t.totalEarned=round2(totalEarned);
  t.checkInCount=checkinLogs.length;
  
  // Re-check achievements for affected domain(s)
  if(newScoreTypes.indexOf('progress')>=0){
    newDids.forEach(did=>checkAchievements(did));
  }
  processDailyTaskDebts(true);
  processLoansWithDecayReserve();
  },{label:'recalc',save:'none',render:false});
}
function delTask(id){
  const t=state.tasks.find(x=>x.id===id);
  if(!t)return;
  const taskIndex=state.tasks.indexOf(t);
  const taskCopy=clone(t);

  // 删除任务涉及的进度搬运、任务移除、成果点复核必须整体提交或整体回滚
  // 迁移前只落盘不渲染不提示，这里保持（render:false + silentFail）。
  runCommand({
    label:'delete-task',render:false,silentFail:true,
    run:function(){
    // Move earned progress to default domain so it isn't orphaned
    let progressMoved=null;
    if(taskHasType(t,'progress')&&(t.totalEarned||0)!==0){
      const dids=getTaskDomainIds(t);
      // 按分均摊：各领域扣减之和逐分等于回填额，删除与撤销都不会留下 3.3333… 的浮点尾巴
      const parts=splitCents(t.totalEarned,dids.length);
      const fromDomains=dids.map((did,i)=>({did:did,amount:parts[i]}));
      dids.forEach((did,i)=>{
        Ledger.post({op:'grant',account:'progress:'+did,delta:-parts[i],visible:false,reason:{src:'delete-task'}});
      });
      const totalMoved=parts.reduce((a,v)=>a+Math.round(v*100),0)/100;
      Ledger.post({op:'grant',account:'progress:d_default',delta:totalMoved,visible:false,reason:{src:'delete-task'}});
      progressMoved={fromDomains:fromDomains,totalMoved:totalMoved};
    }

    state.tasks=state.tasks.filter(x=>x.id!==id);
    Ledger.event('删除任务「'+t.name+'」','delete-task',{taskCopy:taskCopy,taskIndex:taskIndex,progressMoved:progressMoved});
    checkAchievements();
    processDailyTaskDebts(true);
    processLoansWithDecayReserve();
    }
  });
}

// ===== Achievement CRUD =====
function saveAchData(data){
  if(data.id){
    const a=state.achievements.find(x=>x.id===data.id);
    if(!a)return;
    Object.assign(a,data);
  }else{
    state.achievements.push({
      id:uid(),name:data.name,domainId:data.domainId,threshold:data.threshold,
      points:data.points,unlocked:false,unlockedAt:null
    });
    Ledger.event('设定里程碑「'+data.name+'」','create');
  }
  save();
  checkAchievements(data.domainId);
}
function delAch(id){
  const a=state.achievements.find(x=>x.id===id);
  if(!a)return;
  const achIndex=state.achievements.indexOf(a);
  const achCopy=clone(a);
  // Don't subtract achievement points — they were earned and should be kept
  state.achievements=state.achievements.filter(x=>x.id!==id);
  Ledger.event('删除里程碑「'+a.name+'」','delete-ach',{achCopy:achCopy,achIndex:achIndex});
  save();
}

// ===== Metric (Radar) CRUD =====
function openMetricModal(id){
  const m=id?state.metrics.find(x=>x.id===id):null;
  document.getElementById('metricId').value=id||'';
  document.getElementById('metricModalTitle').textContent=id?'编辑指标':'自定义指标';
  document.getElementById('metricName').value=m?m.name:'';
  fillDomainChecklist(document.getElementById('metricDomainList'),m?(m.domainIds||[]):['d_default']);
  openModal('metricModal');
  markModalClean('metricModal');
  setTimeout(()=>document.getElementById('metricName').focus(),50);
}
function getCheckedMetricDomains(){
  const ids=[];
  document.querySelectorAll('#metricDomainList .dom-check input:checked').forEach(cb=>ids.push(cb.value));
  return ids;
}
function handleMetricSave(){
  const id=document.getElementById('metricId').value;
  const name=document.getElementById('metricName').value.trim();
  const domainIds=getCheckedMetricDomains();
  const errs=[];
  if(!name)errs.push({field:'metricName',msg:'请输入指标名称'});
  if(!domainIds.length)errs.push({field:'metricDomainList',msg:'请至少选择一个领域'});
  if(errs.length){const first=rejectFields('metricModal',errs);if(!first)toast(errs[0].msg,'err');return}
  if(id){
    const m=state.metrics.find(x=>x.id===id);
    if(!m)return;
    m.name=name;m.domainIds=domainIds;
  }else{
    state.metrics.push({id:uid(),name:name,domainIds:domainIds});
  }
  save();
  closeModal('metricModal');
  toast(id?'指标已更新':'指标已添加');
  render();
}
function delMetric(id){
  const m=state.metrics.find(x=>x.id===id);
  if(!m)return;
  if(!confirm('删除指标「'+m.name+'」？'))return;
  state.metrics=state.metrics.filter(x=>x.id!==id);
  save();
  render();
}

// ===== Shop Categories =====
function addShopCategory(){
  const inp=document.getElementById('shopCatAddName');
  const name=inp.value.trim();
  if(!name){toast('请输入分类名称','err');return}
  state.shopCategories.push({id:uid(),name:name});
  Ledger.event('创建商品分类「'+name+'」','create');
  save();
  inp.value='';
  document.getElementById('shopCatAdd').style.display='none';
  toast('分类「'+name+'」已创建');
  render();
}
function delShopCategory(id){
  const c=state.shopCategories.find(x=>x.id===id);
  if(!c)return;
  if(id==='sc_default'){toast('默认分类不可删除','err');return}
  if(!confirm('删除商品分类「'+c.name+'」？\n（商品将移至默认分类，可在银行流水撤销此操作）'))return;
  const catIndex=state.shopCategories.indexOf(c);
  const catCopy=clone(c);
  const affectedProducts=[];
  state.products.forEach(p=>{
    if(p.categoryId===id){
      affectedProducts.push({id:p.id,prevCategoryId:id});
      p.categoryId='sc_default';
    }
  });
  state.shopCategories=state.shopCategories.filter(x=>x.id!==id);
  Ledger.event('删除商品分类「'+c.name+'」','delete-shopcat',{catCopy:catCopy,catIndex:catIndex,affectedProducts:affectedProducts});
  save();
  toast('分类已删除，商品已移至默认');
  render();
}
function renameShopCategory(id){
  const c=state.shopCategories.find(x=>x.id===id);
  if(!c)return;
  const name=promptName('重命名分类：',c.name,20,function(n){return state.shopCategories.some(x=>x.id!==id&&x.name===n);});
  if(name===null)return;
  c.name=name;
  commit();
}
function fillShopCatSelect(sel,selected){fillSelect(sel,state.shopCategories,selected);}

// ===== Product CRUD =====
function productGateContext(){
  return{
    domainIds:new Set(state.domains.map(function(d){return d.id;})),
    achIds:new Set(state.achievements.map(function(a){return a.id;})),
    catIds:new Set((state.ext.budgets.categories||[]).map(function(c){return c.id;}))
  };
}
function saveProdData(data){
  const tier=validProductTier(data.tier);
  const ctx=productGateContext();
  const gate=normalizeProductGate(data.gate,ctx);
  const assetPrice=normalizeAssetPrice(data.assetPrice);
  const grants=normalizeProductGrants(data.grants);
  const exec=normalizeProductExec(data.exec);
  // 有资产定价时，贷款与现实预算一律不生效（双保险：UI 已禁用，这里再清一次）
  const budget=assetPrice?{categoryId:'',amount:0}:normalizeProductBudget(data.budget,ctx);
  const debtRate=assetPrice?0:(data.debtRate||0);
  const currency=tierCurrency(tier);
  if(data.id){
    const p=state.products.find(x=>x.id===data.id);
    if(!p)return;
    Object.assign(p,data,{tier:tier,gate:gate,budget:budget,currency:currency,assetPrice:assetPrice,grants:grants,exec:exec,debtRate:debtRate});
  }else{
    state.products.push({
      id:uid(),name:data.name,desc:data.desc,currency:currency,
      tier:tier,gate:gate,budget:budget,
      price:data.price,stock:data.stock,categoryId:data.categoryId||'sc_default',
      debtRate:debtRate,assetPrice:assetPrice,grants:grants,exec:exec,
      sold:0,createdAt:now()
    });
    Ledger.event('上架商品「'+data.name+'」','create');
  }
  save();
}
function delProd(id){
  const p=state.products.find(x=>x.id===id);
  if(!p)return;
  const prodIndex=state.products.indexOf(p);
  const prodCopy=clone(p);
  state.products=state.products.filter(x=>x.id!==id);
  Ledger.event('删除商品「'+p.name+'」','delete-prod',{prodCopy:prodCopy,prodIndex:prodIndex});
  save();
}
function prodFail(code,reason,extra){
  const e=new Error(reason);
  e.__txn=true;
  e.code=code;
  e.info=Object.assign({reason:reason},extra||{});
  throw e;
}
// 执行权商品：购买次数按执行权的周期口径统计（计数落 ext.execBuys，不依赖会被裁剪的流水）
// anchor 必须由调用方传入「这条流」的 trigger.anchor：限购的周期边界要与流一致。
function execBoughtInPeriod(productId,exec,ts,anchor){
  return execBoughtCount(state.ext&&state.ext.execBuys,productId,exec,ts,anchor);
}
// 动作流周期锚点（1=周一 … 7=周日）；流对象缺失时回落 1，与旧行为一致
function execFlowAnchor(flow){
  return (flow&&flow.trigger&&flow.trigger.anchor)||1;
}
// 动作流执行失败 → 面向用户的中文原因（只做显示映射，不改执行语义）
function execErrorText(err){
  const code=(err&&err.code)||'';
  const info=(err&&err.info)||{};
  if(code==='FLOW_NOT_FOUND')return '绑定的动作流不存在';
  if(code==='FLOW_DISABLED')return '绑定的动作流已停用';
  if(code==='FLOW_COMPILE_FAILED')return '绑定的动作流配置无效';
  if(code==='FLOW_INSUFFICIENT')return '执行时余额或资产不足';
  if(code==='FLOW_ASSET_PERIOD_CAP')return '执行时资产已达到本周期发放上限';
  if(code==='FLOW_ASSET_CAP')return '执行时资产会超出余额上限';
  if(code==='FLOW_RUN_LIMIT'||code==='FLOW_AMOUNT_LIMIT'||code==='FLOW_AMOUNT_TOO_MANY')return '执行时超出动作流的单次上限';
  if(code==='FLOW_CREATE_LIMIT')return '执行时创建数量超出单次上限';
  if(code==='FLOW_NAME_TOO_LONG')return '执行时创建的事项名称过长';
  if(code==='FLOW_INVALID_ACCOUNT'||code==='FLOW_INVALID_ENTITY')return '执行时引用的事项或账户无效';
  if(code==='FLOW_CONDITION_ERROR')return '执行时条件求值失败';
  if(info.reason)return String(info.reason);
  return '动作流执行未完成'+(code?('（'+code+'）'):'');
}
function buyProduct(id){
  const p=state.products.find(x=>x.id===id);
  if(!p)return;
  if(p.stock===0){return runCommand({reject:{reason:'sold-out',toast:{msg:'已售罄',type:'err'}}});}
  // 运行时再归一一次，防止导入/旧存档里出现脏的资产定价与赠送
  const assetPrice=normalizeAssetPrice(p.assetPrice);
  const grants=normalizeProductGrants(p.grants);
  const execCfg=normalizeProductExec(p.exec);
  const hasAssetPrice=!!assetPrice;
  const tier=validProductTier(p.tier);
  const cur=tierCurrency(tier);
  const cn=cur==='vitality'?'活力点':'成果点';
  const price=Number(p.price)||0;
  const hasCurrencyLeg=price>0;
  // 旧商品（无资产定价/无赠送/无执行权）保持完全旧路径；新路径才引入 orderId 与主腿标记
  const orderId=(hasAssetPrice||grants.length||execCfg)?uid():'';
  const grantAssetDef=function(assetId){
    return (state.assetDefs||[]).find(function(d){return d&&d.id===assetId;})||null;
  };
  let assetDef=null;
  if(hasAssetPrice){
    assetDef=grantAssetDef(assetPrice.assetId);
    if(!assetDef||assetDef.enabled===false||assetDef.archived){
      return runCommand({reject:{reason:'asset-price-invalid',toast:{msg:'商品绑定的资产不可用，请重新编辑商品',type:'err'}}});
    }
  }
  // 贷款决策必须等事务内的预算结算完成后再判断：reconcileDue 可能先发放结余奖励，
  // 让余额在购买前变得够用；按事务外的旧余额借贷会凭空多开一笔贷。
  let willLoan=false;
  let loanAmt=0;
  const loanId=uid();

  let budgetMsg='';
  let assetMsg='';
  let grantMsg='';
  let execMsg='';
  let execRunId='';
  runCommand({
    label:'buyProduct',
    // 迁移前口径：有 reason 提示 reason；条件不满足提示固定文案；其余失败静默
    failText:function(err){
      const info=(err&&err.info)||{};
      if(info.reason)return info.reason;
      if(err&&err.code==='PURCHASE_DENIED')return '购买条件未满足';
      return '';
    },
    run:function(tx){
    // 唯一门槛判定点：策略拒绝抛事务错误，由 txn 统一回滚
    Ledger.checkPurchase(p);
    if(!hasCurrencyLeg&&!hasAssetPrice)prodFail('INVALID_PRICE','价格需大于 0');
    // 执行权：先确认目标动作流可用，再确认本周期购买次数未超限（只读预检，失败整单回滚）
    let execFlow=null;
    let execAnchor=1;
    if(execCfg){
      execFlow=(state.flows||[]).find(function(f){return f&&f.id===execCfg.flowId;})||null;
      if(!execFlow)prodFail('EXEC_FLOW_MISSING','购买失败：商品绑定的动作流不存在');
      if(execFlow.enabled===false||execFlow.invalid)prodFail('EXEC_FLOW_DISABLED','购买失败：商品绑定的动作流已停用');
      if(execFlow.trigger&&execFlow.trigger.type==='event')prodFail('EXEC_FLOW_EVENT','购买失败：事件触发流不能作为执行权');
      // 限购周期与流自身的周期同源：流配成周日起算，限购也在周日起算
      execAnchor=execFlowAnchor(execFlow);
      const bought=execBoughtInPeriod(p.id,execCfg,now(),execAnchor);
      if(bought>=execCfg.maxPerPeriod){
        prodFail('EXEC_PERIOD_LIMIT','购买失败：本周期最多购买 '+execCfg.maxPerPeriod+' 次（已买 '+bought+' 次）');
      }
    }
    // 资产定价预检：必须在同事务内先确认余额，避免“先记流水后退款”
    if(hasAssetPrice){
      const bal=Number(state.cards[assetPrice.assetId])||0;
      if(bal<assetPrice.amount){
        prodFail('FLOW_INSUFFICIENT','资产不足：需要 '+assetPrice.amount+' 个「'+(assetDef.name||assetPrice.assetId)+'」');
      }
      // 防自循环：赠送同一资产且数量不少于消耗，等于免费刷资产
      grants.forEach(function(g){
        if(g.kind==='asset'&&g.assetId===assetPrice.assetId&&g.amount>=assetPrice.amount){
          prodFail('INVALID_GRANTS','赠送资产不能覆盖资产定价本身（会形成自循环）');
        }
      });
    }
    // 商品绑定现实预算：资产定价商品一律不联动
    let budgetPlan=null;
    if(!hasAssetPrice&&p.budget&&p.budget.categoryId&&Number(p.budget.amount)>0){
      BudgetEngine.reconcileDue(p.budget.categoryId,now());
      budgetPlan=BudgetEngine.prepareEntry(p.budget.categoryId,Number(p.budget.amount),{
        source:'product',productId:p.id,ts:now(),
        note:'购买「'+p.name+'」'
      });
    }
    const balance=Number(state.scores[cur])||0;
    if(hasAssetPrice){
      // 有资产定价：禁止贷款；货币部分必须足额
      if(hasCurrencyLeg&&balance<price){
        prodFail('PURCHASE_DENIED','资产定价商品不支持贷款，'+cn+'不足');
      }
    }else{
      willLoan=balance<price;
      loanAmt=willLoan?round2(price-balance):0;
      if(willLoan&&loanAmt>0)Ledger.post({op:'grant',account:cur,delta:loanAmt,visible:false,reason:{src:'loan-draw'}});
    }
    if(p.stock>0)p.stock--;
    p.sold=(p.sold||0)+1;

    let desc='购买「'+p.name+'」';
    if(hasAssetPrice)desc+='（消耗 '+assetPrice.amount+' '+(assetDef.name||assetPrice.assetId)+'）';
    if(willLoan){
      desc+=' (贷款'+fmt(loanAmt)+' '+cn+')';
      Ledger.liability.open({
        id:loanId,amount:loanAmt,debtRate:p.debtRate||0,currency:cur,
        productId:p.id,productName:p.name,reason:{src:'purchase'}
      });
    }
    let spendRes=null;
    if(hasCurrencyLeg){
      const spendExtra={src:'purchase',desc:desc,prodId:p.id,loanId:willLoan?loanId:'',loanAmt:willLoan?loanAmt:0};
      if(orderId){
        spendExtra.orderId=orderId;
        spendExtra.payLeg='currency';
        spendExtra.primaryPurchase=true;
      }
      spendRes=Ledger.spend(cur,price,spendExtra);
    }
    if(hasAssetPrice){
      // 资产消耗与购买在同一个事务里；可见流水，撤销时按 orderId 整单退
      Ledger.post({
        op:'spend',account:'card:'+assetPrice.assetId,delta:-assetPrice.amount,
        entry:{st:'card',amt:-assetPrice.amount,desc:desc,src:'purchase',card:assetPrice.assetId,
          prodId:p.id,orderId:orderId,payLeg:'asset',primaryPurchase:!hasCurrencyLeg},
        reason:{src:'purchase',assetCat:'spend',assetFrom:'手动操作',assetTo:'兑换「'+p.name+'」'}
      });
      assetMsg=' · 消耗 '+assetPrice.amount+' '+(assetDef.name||assetPrice.assetId);
    }
    if(grants.length){
      grants.forEach(function(g){
        if(g.kind==='asset'){
          const def=grantAssetDef(g.assetId);
          if(!def||def.enabled===false||def.archived){
            prodFail('INVALID_GRANTS','赠送资产「'+g.assetId+'」不可用');
          }
          const gr=assetGrantCore({
            mode:'flow',assetId:g.assetId,amount:g.amount,maxBalance:def.maxBalance,
            entry:function(granted){return {st:'card',amt:granted,desc:'购买「'+p.name+'」赠送「'+def.name+'」×'+granted,src:'purchase-grant',card:g.assetId,prodId:p.id,orderId:orderId,primaryPurchase:false,granted:granted};},
            reason:{src:'purchase-grant',assetCat:'issue',assetFrom:'商品「'+p.name+'」'}
          });
          if(!gr.ok)prodFail('FLOW_ASSET_CAP','赠送「'+def.name+'」会超出余额上限');
          grantMsg+=' · 赠 '+gr.granted+' '+(def.name||g.assetId);
        }else{
          const gcn=g.account==='vitality'?'活力点':'成果点';
          Ledger.post({
            op:'grant',account:g.account,delta:g.amount,
            entry:{st:g.account,amt:g.amount,desc:'购买「'+p.name+'」赠送 '+fmt(g.amount)+' '+gcn,src:'purchase-grant',orderId:orderId,primaryPurchase:false,granted:g.amount},
            reason:{src:'purchase-grant'}
          });
          grantMsg+=' · 赠 '+fmt(g.amount)+' '+gcn;
        }
      });
    }
    // 执行权：付款、赠送之后，在同一事务内执行目标动作流；失败即整单回滚
    if(execCfg){
      let fr=null;
      try{
        fr=runFlowInTxn(execCfg.flowId,{trigger:'purchase',orderId:orderId,productId:p.id,ts:now()});
      }catch(e){
        prodFail('EXEC_FAILED','购买失败：执行「'+(execFlow.name||'动作流')+'」失败：'+execErrorText(e));
      }
      if(!fr||!fr.ok)prodFail('EXEC_FAILED','购买失败：执行「'+(execFlow.name||'动作流')+'」失败：'+execErrorText(fr&&fr.error));
      if(fr.skipped)prodFail('EXEC_SKIPPED','购买失败：执行「'+(execFlow.name||'动作流')+'」条件不成立，未执行');
      execRunId=fr.runId||'';
      // 本周期购买次数 +1：与付款、执行同一事务，失败时由事务快照一并回滚
      noteExecBuy(state.ext&&state.ext.execBuys,p.id,execCfg,now(),execAnchor);
      // 双向识别：购买主腿流水 ↔ 运行记录（撤销时据此整单连带撤销）
      const primary=(state.logs||[]).find(function(l){return l&&l.orderId===orderId&&l.primaryPurchase;});
      if(!primary)prodFail('EXEC_FAILED','购买失败：无法登记本次执行');
      primary.execFlowId=execCfg.flowId;
      primary.execRunId=execRunId;
      execMsg=' · 执行「'+(execFlow.name||'动作流')+'」一次';
    }
    if(budgetPlan){
      const br=BudgetEngine.commitEntry(tx,budgetPlan,{purchaseLogId:spendRes&&spendRes.entryId});
      budgetMsg=' · 记「'+budgetPlan.cat.name+'」'+fmt(budgetPlan.amount);
      if(br&&br.penaltyLogIds&&br.penaltyLogIds.length)budgetMsg+=' · 触发惩罚';
      if(br&&br.feedbackLogIds&&br.feedbackLogIds.length)budgetMsg+=' · 反哺';
    }
    processDailyTaskDebts(true);
    processLoansWithDecayReserve();
    const paidTxt=hasCurrencyLeg?('-' + fmt(price) + ' ' + cn):'';
    // 事件只在事务提交后由命令层派发；旧商品用主腿流水 id 作为事件来源，保证键唯一
    const eventSourceId=orderId||((spendRes&&spendRes.entryId)||'')||uid();
    return {
      toast:{msg:'已购买：'+p.name+(paidTxt?' ('+paidTxt+')':'')+(willLoan?' · 贷款'+fmt(loanAmt):'')+assetMsg+grantMsg+execMsg+budgetMsg},
      events:[{
        kind:'purchase',
        sourceId:eventSourceId,
        occurredAt:now(),
        payload:{
          productId:p.id,tier:tier,price:price,paid:hasCurrencyLeg?price:0,
          assetPayments:hasAssetPrice?[{assetId:assetPrice.assetId,amount:assetPrice.amount}]:[],
          stockAfter:p.stock,orderId:orderId,
          execFlowId:execCfg?execCfg.flowId:'',execRunId:execRunId
        }
      }]
    };
    }
  });
}

// ===== Daily task debt processing =====
// Accumulates pending debt on each task (does NOT deduct from total scores).
function unlockTask(taskId){
  const t=state.tasks.find(x=>x.id===taskId);
  if(!t||!t.archived)return;
  const cost=3;
  if((state.scores.vitality||0)<cost){toast('活力点不足（需要'+cost+'点）','err');return}
  runCommand({
    label:'unlock',
    silentFail:true,
    toast:'已解锁「'+t.name+'」，可重新打卡',
    run:function(){
      t.archived=false;
      delete t.archivedAt;
      // Reset streak/debt so it's a fresh start
      t.pendingDebt=0;
      delete t.lastDebtDate;
      Ledger.spend('vitality',cost,{src:'unlock',desc:'解锁归档任务「'+t.name+'」 (-'+cost+'活力)',taskId:t.id});
    }
  });
}

// ===== 手动修正余额（用于修复历史版本重复扣减造成的余额偏差） =====
function manualAdjustBalance(){
  const cur=window.prompt('选择货币：输入 1 = 活力点，2 = 成果点');
  if(cur===null)return;
  const c=String(cur).trim();
  let key='';
  if(c==='1'||c==='活力'||c==='活力点')key='vitality';
  else if(c==='2'||c==='成果'||c==='成果点')key='achievement';
  else{toast('无效的货币选择','err');return}
  const label=key==='vitality'?'活力点':'成果点';
  const before=state.scores[key]||0;
  const raw=window.prompt('「'+label+'」当前余额：'+fmt(before)+'\n请输入调整值（可为负数，如 -2 表示减少 2）');
  if(raw===null)return;
  if(!String(raw).trim()){toast('请输入调整值','err');return}
  const amt=Number(raw);
  if(!isFinite(amt)){toast('请输入有效数字','err');return}
  if(amt===0){toast('调整值为 0，未做修改','err');return}
  const after=Math.round((before+amt)*10000)/10000;
  runCommand({
    label:'manual-adjust',
    silentFail:true,
    toast:label+'已修正：'+fmt(before)+' → '+fmt(after),
    run:function(){
      Ledger.post({
        op:'adjust',account:key,target:after,
        entry:{st:key,amt:amt,desc:'手动修正'+label+'余额 '+fmt(before)+' → '+fmt(after),src:'manual-adjust',dom:'',before:before,after:after},
        reason:{src:'manual-adjust'}
      });
    }
  });
}

// ===== 清除数据 =====
// 只清除数据成果，保留任务/项目/杂事/商品/周期/领域/集合等全部设定
function clearDataResults(){
  const emptyExt=newExtState();
  state.scores={vitality:0,progress:{},achievement:0};
  state.loans=[];
  state.logs=[];
  // 撤销/事件类运行时数据：清空后不应还能撤销已不存在的转换或项目删除，也不该残留旧事件
  state.conversions=[];
  state.affairDeleteUndo=[];
  state.choreDeleteUndo=[];
  state.assetDeleteUndo=[];
  state.ext.events=emptyExt.events;
  // 资产：定义（assetDefs）与动作流（flows）属于用户配置，保留；
  // 余额（cards）、周期计量（assetMeters）、运行记录（flowRuns）属于运行时状态，归零。
  const zeroCards={};
  (Array.isArray(state.assetDefs)?state.assetDefs:[]).forEach(function(d){if(d&&d.id)zeroCards[d.id]=0;});
  Object.keys(state.cards||{}).forEach(function(k){if(!(k in zeroCards))zeroCards[k]=0;});
  state.cards=zeroCards;
  state.ext.assetMeters=emptyExt.assetMeters;
  state.ext.flowRuns=emptyExt.flowRuns;
  // 购买流水随清空一起消失，执行权本周期次数同步归零（否则会残留看不见的限购）
  state.ext.execBuys=emptyExt.execBuys;
  (Array.isArray(state.flows)?state.flows:[]).forEach(function(f){if(f)f.lastRun=null;});
  state.lastDebtDate=null;
  state.affairUndo={};
  state.ext.stats=emptyExt.stats;
  // 预算：重置周期实例与账本，保留分类定义与设置
  state.ext.budgets.current={};
  state.ext.budgets.periods={};
  state.ext.budgets.ledger=[];
  state.ext.shadow=[];
  // 撤销留痕副本随主账本一并清空，避免清空后仍能看到已撤销记录
  state.ext.reversedLogs=[];
  // 结果型扩展数据随清空归零；商品门槛等配置类字段保留
  state.ext.activity={};
  state.ext.achievementCounted={};

  // 任务：清零所有运行时状态，让卡片等价于“刚创建但打过 0 次卡”；
  // 任务定义（名称/分值/领域/集合/利率等）与 id/createdAt/archived/archivedAt 一律保留。
  // lastCheckIn=null 本次是有意放开：自动归档已迁移为动作流规则，
  // 归档动作遇到“从未活跃”的任务会跳过（不归档、不删除）。
  state.tasks.forEach(t=>{
    t.lastCheckIn=null;
    delete t.lastExempt;
    t.checkInCount=0;
    t.streak=0;
    t.totalEarned=0;
    t.pendingDebt=0;
    delete t.lastDebtDate;
    if(t.stageRewards&&typeof t.stageRewards==='object')t.stageRewards.last=0;
  });

  state.affairs.forEach(a=>{
    a.currentCell=0;
    a.alreadyGiven=0;
    a.doneAt=null;
    a.startedAt=null;
    if(Array.isArray(a.steps))a.steps.forEach(s=>{s.doneAt=null;});
  });

  // 杂事：清空完成与腐化记录，保留杂事定义与经济配置（含循环设置）
  (state.chores||[]).forEach(c=>{
    c.done=false;
    c.doneAt=null;
    c.settled=false;
    c.decayKey=dayKey(now()); // 腐化从今天重新起算，不追溯历史
    delete c.history;
    if(c.cycle&&typeof c.cycle==='object')c.cycle.lastDue=0;
  });
  closeChoreDoneZone();

  state.achievements.forEach(a=>{a.unlocked=false;a.unlockedAt=null;});

  state.products.forEach(p=>{
    const sold=p.sold||0;
    p.stock=(p.stock===-1||p.stock===undefined||p.stock===null)?-1:(p.stock||0)+sold;
    p.sold=0;
  });

  closeModal('clearDataModal');
  // 纯内存批量赋值，无中途失败路径；重置动作直接落盘
  save();
  render();
  toast('已清除数据成果，所有设定已保留');
}

// ===== 杂事删除撤销 =====
// 与项目删除同构：删除前整笔快照（对象、原下标、choreOrder 名次），最多留最近 5 条。
// 恢复用快照里的对象克隆，循环杂事的 nextDue / lastDue 原样回填，不重新计算。
const CHORE_DELETE_UNDO_LIMIT=5;
function choreDeleteUndoList(){
  if(!Array.isArray(state.choreDeleteUndo))state.choreDeleteUndo=[];
  return state.choreDeleteUndo;
}
function deleteChoreCore(choreId){
  const id=String(choreId||'');
  const chores=Array.isArray(state.chores)?state.chores:[];
  const c=chores.find(function(x){return x&&x.id===id;});
  if(!c)return {ok:false,reason:'杂事已不存在'};
  const order=Array.isArray(state.choreOrder)?state.choreOrder:[];
  const rec={
    v:1,
    id:uid(),
    at:now(),
    chore:clone(c),
    index:chores.indexOf(c),
    orderIndex:order.indexOf(id),
  };
  state.chores=chores.filter(function(x){return x&&x.id!==id;});
  state.choreOrder=choreOrderRemove(state.choreOrder,id);
  const list=choreDeleteUndoList();
  list.push(rec);
  while(list.length>CHORE_DELETE_UNDO_LIMIT)list.shift();
  Ledger.event('删除杂事「'+c.name+'」','chore-delete');
  return {ok:true,undoId:rec.id};
}
function restoreChoreDeletion(recId){
  const list=choreDeleteUndoList();
  const at=list.findIndex(function(x){return x&&x.id===recId;});
  if(at<0)return {ok:false,reason:'没有可恢复的删除记录'};
  const rec=list[at];
  const c=rec&&rec.chore;
  if(!c||typeof c!=='object'||Array.isArray(c)||!c.id)return {ok:false,reason:'删除记录已损坏'};
  // 冲突校验在任何写入之前：同 id 已存在则整笔拒绝，不做半恢复。
  if((state.chores||[]).some(function(x){return x&&x.id===c.id;}))return {ok:false,reason:'杂事已存在，无法恢复'};
  if(!Array.isArray(state.chores))state.chores=[];
  let index=Number(rec.index);
  if(!isFinite(index))index=state.chores.length;
  index=Math.max(0,Math.min(Math.floor(index),state.chores.length));
  state.chores.splice(index,0,clone(c));
  // choreOrder 按原位置插回；删除时本就不在序列里（orderIndex<0）的不凭空插入。
  if(!Array.isArray(state.choreOrder))state.choreOrder=[];
  const oi=Number(rec.orderIndex);
  if(isFinite(oi)&&oi>=0&&state.choreOrder.indexOf(c.id)<0){
    const j=Math.max(0,Math.min(Math.floor(oi),state.choreOrder.length));
    state.choreOrder.splice(j,0,c.id);
  }
  list.splice(at,1);
  Ledger.event('恢复杂事「'+c.name+'」','chore-restore',{choreId:c.id});
  return {ok:true,id:c.id};
}

// 彻底重置，效果等同于从未使用过本应用（主题设置保留）
function clearEverything(){
  setState(defaults());
  resetWorkUiState();
  setLoadIssue(null);
  // 用户显式选择“彻底重置”，视为放弃原存档：解除读档失败造成的写盘暂停（含读档结论门闩）
  resolveLoadVerdict();
  // 清掉 localStorage 残留：保留损坏备份（事故恢复用），清理阶段预设与备份提醒时间
  try{localStorage.removeItem(STAGE_PRESET_KEY);}catch(e){}
  try{localStorage.removeItem(BACKUP_KEY);}catch(e){}
  resetStagePresets();
  // 重置每日 tick 基准，避免清空后立刻被当成跨天而触发一轮结算
  setLastTickDay(dayKey(now()));
  save();
  const rb=document.getElementById('recoverBar');if(rb)rb.style.display='none';
  closeModal('clearDataModal');
  render();
  toast('已清除全部设置与数据');
}

export { addCollection, delCollection, renameCollection, addDomain, delDomain, renameDomain, pendingTaskSave, saveTaskData, resolveDomainChange, cancelDomainChange, finalizeTaskSave, recalcTaskHistory, delTask, saveAchData, delAch, openMetricModal, getCheckedMetricDomains, handleMetricSave, delMetric, addShopCategory, delShopCategory, renameShopCategory, fillShopCatSelect, productGateContext, saveProdData, delProd, buyProduct, processDailyTaskDebts, unlockTask, _loanAutoPaySkipOnce, loanInterestStart, processLoans, processLoansWithDecayReserve, skipNextLoanAutoPay, manualAdjustBalance, clearDataResults, clearEverything, deleteChoreCore, restoreChoreDeletion, CHORE_DELETE_UNDO_LIMIT };
