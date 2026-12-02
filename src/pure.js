import { AFFAIR_CURVES, ASSET_LOG_CATS, ASSET_LOG_CAT_NAMES, COND_AFFAIR_METRICS, COND_ASSET_METRICS, COND_CHORE_METRICS, COND_ENTITY_KINDS, COND_ENTITY_METRICS, COND_ENTITY_ONLY_METRICS, COND_ENTITY_POINT_METRICS, COND_GATE_METRICS, COND_POINT_METRICS, CURRENCIES, STAGE_NAMES, WEEK_ANCHOR_NAMES } from './constants.js';
import * as time from './time.js';
// pure.js —— 纯函数底层（不读写全局 state、不调用 Ledger、import 时无副作用）
// 由 utils/state/business/conditions/normalize/budget/render-work 抽离（第六轮循环依赖治理），实现逐字未改。

function uid(){return Date.now().toString(36)+Math.random().toString(36).slice(2,5)}
function fmt(n){
  if(n===null||n===undefined||isNaN(n))return'0';
  const r=Math.round(n*100000)/100000;
  if(r===0){
    // Non-zero but too small for 5 decimal places — show more precision
    if(n>0)return parseFloat(n.toFixed(10)).toString();
    if(n<0)return parseFloat(n.toFixed(10)).toString();
    return'0';
  }
  if(Number.isInteger(r))return''+r;
  // Show up to 5 decimal places, trim trailing zeros
  return parseFloat(r.toFixed(5)).toString();
}
// 时间源已收敛到 time.js：这里保留同名函数作为兼容层（P1 会把其余日期工具也改为委托）。
function now(){return time.now()}
function daysSince(ts){return ts?(Date.now()-ts)/864e5:0}
function effectiveLastTs(task){return Math.max(task.lastCheckIn||0,task.lastExempt||0)}
function taskCheckedToday(task){
  if(!task||!task.lastCheckIn)return false;
  return time.isToday(task.lastCheckIn);
}
function fmtTime(ts){
  if(!ts)return '从未';
  const d=new Date(ts),n=new Date(),diff=(n-d)/864e5;
  if(diff<1&&d.getDate()===n.getDate()&&d.getMonth()===n.getMonth())
    return '今天 '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
  if(diff<2)return '昨天';
  if(diff<7)return Math.floor(diff)+'天前';
  return(d.getMonth()+1)+'/'+d.getDate();
}
// 项目族的日期格式化（从 render-work.js 原样下沉：panel 与 modal 都要用，放 pure 才不造环）
function frSameDay(ts1,ts2){const a=new Date(ts1),b=new Date(ts2);return a.getFullYear()===b.getFullYear()&&a.getMonth()===b.getMonth()&&a.getDate()===b.getDate();}
function fmtClock(ts){const d=new Date(ts);return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');}
function fmtPlan(ts){const d=new Date(ts);return (d.getMonth()+1)+'/'+d.getDate()+' '+fmtClock(ts);}
function fmtDateCal(ts){const d=new Date(ts),wd=['日','一','二','三','四','五','六'];return (d.getMonth()+1)+'月'+d.getDate()+'日 周'+wd[d.getDay()];}
function toLocalInput(ts){if(!ts)return '';const d=new Date(ts);const p=function(x){return String(x).padStart(2,'0');};return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+'T'+p(d.getHours())+':'+p(d.getMinutes());}
function fromLocalInput(v){if(!v)return null;const t=new Date(v).getTime();return isNaN(t)?null:t;}
function esc(s){const d=document.createElement('div');d.textContent=s;return d.innerHTML}
function escAttr(s){return esc(String(s==null?'':s)).replace(/"/g,'&quot;');}
// 任务所属领域（新装/导入均由 parseState 归一为 domainIds 数组）
function getTaskDomainIds(t){
  if(t.domainIds&&Array.isArray(t.domainIds)&&t.domainIds.length>0)return t.domainIds;
  return['d_default'];
}
function taskScoreTypes(t){
  if(t.scoreTypes&&Array.isArray(t.scoreTypes)&&t.scoreTypes.length>0)return t.scoreTypes;
  return ['vitality'];
}
function taskHasType(t,type){return taskScoreTypes(t).indexOf(type)>=0;}
function logHasType(l,st){return l.st==='both'?(st==='vitality'||st==='progress'):l.st===st;}
// 深拷贝（优先原生 structuredClone，旧环境回退 JSON 往返）
function clone(o){
  if(typeof structuredClone==='function'){
    try{return structuredClone(o);}catch(e){}
  }
  return JSON.parse(JSON.stringify(o));
}
// 按"分"为单位平均分摊：尾差按领域顺序逐个 +1 分，保证各份之和逐分等于原额
function splitCents(amount,n){
  if(!n||n<1)return[];
  const cents=Math.round((Number(amount)||0)*100);
  const sign=cents<0?-1:1;
  const abs=Math.abs(cents);
  const base=Math.floor(abs/n);
  const rem=abs-base*n;
  const out=[];
  for(let i=0;i<n;i++)out.push(sign*(base+(i<rem?1:0))/100);
  return out;
}

function round2(v){return Math.round(v*100)/100;}
function logAmt(l,type){
  if(type==='vitality'&&typeof l.amtV==='number')return l.amtV;
  if(type==='progress'&&typeof l.amtP==='number')return l.amtP;
  return l.amt;
}

function stageRewards(t){const sr=t&&t.stageRewards;return sr&&(Array.isArray(sr.v)||Array.isArray(sr.p))?sr:null;}
function taskIsStaged(t){return !!stageRewards(t);}
function stageValues(t,type){const sr=stageRewards(t);if(!sr)return null;const arr=type==='vitality'?sr.v:sr.p;return Array.isArray(arr)&&arr.length===5?arr:null;}
function stageSel(t){const sr=stageRewards(t);const l=sr&&typeof sr.last==='number'?sr.last:0;return Math.max(0,Math.min(9,Math.round(l)));}
function stageValueAt(t,type,cell){const v=stageValues(t,type);if(!v)return 0;if(cell>=9)return v[4]+(v[4]-v[3])/2;const i=cell>>1,rem=cell&1;return rem?(v[i]+v[i+1])/2:v[i];}
function stageCellLabel(cell){if(cell<=8&&cell%2===0)return STAGE_NAMES[cell/2];return STAGE_NAMES[Math.min(4,(cell-1)>>1)]+'+';}
function stageNetAt(t,type,cell,c){
  const base=stageValueAt(t,type,cell);
  const info=c||calcCheckIn(t);
  return Math.max(0,round2(base+(info.bonus||0)-(info.debt||0)));
}
function calcCheckIn(task){
  // Determine calendar-day gap since last check-in
  const isFirst=!task.lastCheckIn;
  let gapDays=0;
  if(!isFirst){
    // 日历日差（time.dayDiff），不再用毫秒差四舍五入：DST 切换日也恒为整数天
    gapDays=time.dayDiff(time.now(), effectiveLastTs(task));
  }

  // Determine streak state
  let curStreak=task.streak||0;
  if(curStreak===0&&!isFirst)curStreak=1;
  
  let newStreak, broken=false;
  if(isFirst){
    newStreak=1;                       // first ever check-in
  }else if(gapDays<=0){
    newStreak=curStreak;               // same day — streak unchanged
  }else if(gapDays===1){
    newStreak=curStreak+1;             // consecutive next day — streak grows
  }else{
    newStreak=1; broken=true;          // gap ≥ 2 — streak resets
  }

  // Interest bonus: grows with consecutive-day streak
  // 统一精度口径：连胜利息、毛额、欠债、净额都保留两位，预览与结算共用这一份结果
  const bonus=round2(task.initialValue*(task.interestRate/100)*Math.max(0,newStreak-1));
  const gross=round2(task.initialValue+bonus);

  // Debt: subtract accumulated pendingDebt from the earnable amount.
  // If net goes negative, the excess is deducted from total scores at check-in.
  const pendingDebt=round2(task.pendingDebt||0);
  const net=round2(gross-pendingDebt);

  return{gross:gross,bonus:bonus,debt:pendingDebt,net:net,gapDays:gapDays,newStreak:newStreak,broken:broken,isFirst:isFirst,curStreak:curStreak};
}

function calcSkip(task){
  const isFirst=!task.lastCheckIn;
  let gapDays=0;
  if(!isFirst){
    gapDays=time.dayDiff(time.now(), effectiveLastTs(task));
  }

  // If first check-in or same day, skipping today has no penalty yet
  if(isFirst||gapDays<=0){
    return{debt:0,gapAfterSkip:1,desc:'今日未打卡，明日开始累积待扣债'};
  }

  const gapAfterSkip=gapDays+1;
  const dailyDebt=round2(task.initialValue*(task.debtRate/100));
  const currentPending=round2(task.pendingDebt||0);

  if(gapDays===1){
    // Checked in yesterday, skipping today → tomorrow gap=2, first debt day
    if(task.debtRate>0){
      const tomorrowPending=round2(currentPending+dailyDebt);
      return{debt:dailyDebt,gapAfterSkip:gapAfterSkip,desc:'今日不打卡，明日待扣债+'+fmt(dailyDebt)+' (累计'+fmt(tomorrowPending)+')'};
    }else{
      return{debt:0,gapAfterSkip:gapAfterSkip,desc:'今日不打卡，连胜中断'};
    }
  }else{
    // Already in debt period (gap >= 2), another day adds more
    if(task.debtRate>0){
      const tomorrowPending=round2(currentPending+dailyDebt);
      return{debt:dailyDebt,gapAfterSkip:gapAfterSkip,desc:'已断更'+(gapDays-1)+'天，明日待扣债+'+fmt(dailyDebt)+' (累计'+fmt(tomorrowPending)+')'};
    }else{
      return{debt:0,gapAfterSkip:gapAfterSkip,desc:'已断更'+(gapDays-1)+'天'};
    }
  }
}

function dayKey(ts){
  const d=new Date(ts);
  return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
}
function weekStartKey(ts,anchor){
  return time.weekKey(ts,anchor);
}
function weekStartTs(anchor,ts){
  return time.weekStart(ts,anchor);
}
function periodKey(cfg,ts){
  return time.periodKeyOf(cfg,ts);
}
function dayStartTs(ts){return time.dayStart(ts);}
function prevPeriodRange(act,ts){
  if(act.period==='day'){const s=time.dayStart(ts);return {start:time.addDays(s,-1),end:s};}
  if(act.period==='month'){
    const cur=time.rangeOf('month',ts);
    return {start:time.rangeOf('month',time.addDays(cur.start,-1)).start,end:cur.start};
  }
  const cur=time.weekStart(ts,act.anchor||1);
  return {start:time.addDays(cur,-7),end:cur};
}
function condWindowByRange(range,act,ts,days){
  if(range==='today'){const s=time.dayStart(ts);return {start:s,end:time.addDays(s,1)};}
  // 最近 N 天是"滚动时长窗口"（从 ts 往前 N×24 小时），不是日历日边界：
  // 这里保留毫秒位移，避免在有夏令时的时区改变条件求值结果。
  if(range==='recent'){const d=Math.max(1,Math.round(Number(days)||7));return {start:ts-d*864e5,end:ts};}
  // 预算规则的条件在当期实时求值：周期范围 = 预算分类当前周期（而非周期活动的“上一周期”）
  if(act&&act._periodRange)return act._periodRange;
  return prevPeriodRange(act,ts);
}
function validRange(r){return r==='period'||r==='total'||r==='recent'||r==='today';}
function normOp(op){return ['>','<','<=','>='].indexOf(op)>=0?op:'>=';}
function isPointMetric(m){return COND_POINT_METRICS.indexOf(m)>=0;}
// ===== 单实体条件（D1）=====
// target 形状与 entity-kit.normalizeEntityRef 一致：'kind:id'；首批只认项目/杂事。
function parseEntityTarget(raw){
  const s=(typeof raw==='string')?raw.trim():'';
  const i=s.indexOf(':');
  if(i<=0)return null;
  const kind=s.slice(0,i);
  const id=s.slice(i+1);
  if(COND_ENTITY_KINDS.indexOf(kind)<0||!id||id.length>64)return null;
  return {kind:kind,id:id};
}
function isEntityMetricFor(kind,metric){
  const list=COND_ENTITY_METRICS[kind];
  return !!list&&list.indexOf(metric)>=0;
}
// 实体条件下按「读实体字段/当刻状态」取值的指标；事件触发编译期拒绝。
function isEntityPointMetric(metric){return COND_ENTITY_POINT_METRICS.indexOf(metric)>=0;}
// 只在单实体目标下才有定义的指标：非 entity 目标下不套聚合读法。
function isEntityOnlyMetric(metric){return COND_ENTITY_ONLY_METRICS.indexOf(metric)>=0;}
// 资产类指标：主体是「某一份资产」；asset_hold 是事件时刻即确定的点态值
function isAssetMetric(m){return COND_ASSET_METRICS.indexOf(m)>=0;}
function isAssetHoldMetric(m){return m==='asset_hold';}
function validAssetCat(c){return ASSET_LOG_CATS.indexOf(c)>=0;}
function assetCatName(c){return ASSET_LOG_CAT_NAMES[c]||'未知';}
// 资产流水三要素的读取口径：缺字段一律显示「未知」，不改写旧流水
function assetLogMeta(l){
  const rec=(l&&typeof l==='object')?l:{};
  return {
    cat:validAssetCat(rec.assetCat)?rec.assetCat:'',
    catName:assetCatName(rec.assetCat),
    from:rec.assetFrom?String(rec.assetFrom):'未知',
    to:rec.assetTo?String(rec.assetTo):'未知'
  };
}
function isAffairMetric(m){return COND_AFFAIR_METRICS.indexOf(m)>=0;}
function isChoreMetric(m){return COND_CHORE_METRICS.indexOf(m)>=0;}
function isStage1Metric(m){return isAffairMetric(m)||isChoreMetric(m)||m==='task_idle';}
function isGateMetric(m){return COND_GATE_METRICS.indexOf(m)>=0;}
function toNum(v,def){const n=Number(v);return isFinite(n)?n:(def===undefined?0:def);}
function toTs(v){const n=Number(v);return (isFinite(n)&&n>0)?n:null;}
function asArray(v){return Array.isArray(v)?v:[];}
function dateKeyOffset(daysAgo){
  return time.keyOffset(daysAgo);
}
function budgetBounds(cycle,ts,anchor){
  return time.budgetBounds(cycle,ts,anchor);
}
function weekAnchorName(a){return WEEK_ANCHOR_NAMES[Math.min(7,Math.max(1,Math.round(Number(a)||1)))];}
function round4(v){return Math.round((Number(v)||0)*10000)/10000;}
// ===== 现实钱币种：只服务预算分类/现实账目，与虚拟积分无关 =====
// 形状守卫：ISO 4217 为 3 位，留出自定义扩展空间到 8 位；不白名单化具体代码。
function isCurrencyCode(v){return typeof v==='string'&&/^[A-Z]{3,8}$/.test(v);}
// 分类币种：缺失/非法一律读作 CNY。只解释，不写回（懒补齐）。
function currencyOf(cat){return isCurrencyCode(cat&&cat.currency)?cat.currency:'CNY';}
// 历史记录（账目/周期/结算快照）币种：缺省固定 CNY。
// 绝不回落到分类当前币种，否则改分类币种会追认改写旧账。
function historicalCurrencyOf(rec){return isCurrencyCode(rec&&rec.currency)?rec.currency:'CNY';}
// 显示金额：表中代码用符号；表外合法代码用「代码 金额」，避免把未知币种误标成 ¥。
function money(amount,code){
  const meta=CURRENCIES[code];
  return meta?meta.symbol+fmt(amount):String(code||'CNY')+' '+fmt(amount);
}
function affairSteps(a){return Array.isArray(a.steps)?a.steps.filter(function(s){return s&&s.text;}):[];}
function affairTotalSteps(a){return affairSteps(a).length;}
function affairDoneSteps(a){return affairSteps(a).filter(function(s){return s.doneAt;}).length;}
function affairLastAdvance(a){
  let ts=a.startedAt||0;
  affairSteps(a).forEach(function(s){if(s.doneAt&&s.doneAt>ts)ts=s.doneAt;});
  return ts||0;
}
function affairCurve(a){return (a.curve&&Array.isArray(a.curve.values)&&a.curve.values.length===10)?a.curve.values:AFFAIR_CURVES.even;}
function affairCurveType(a){return (a.curve&&a.curve.type)||'even';}
function affairTargetAt(a,cell){
  const vals=affairCurve(a);
  const v=vals[cell];
  return round2(((v===undefined?100:v)/100)*(a.totalReward||0));
}
function affairIsDone(a){return !!(a.doneAt)||((a.currentCell||0)>=9);}
function migrateAffair(a){
  if(!a)return a;
  if(typeof a.totalReward!=='number'||isNaN(a.totalReward))a.totalReward=0.1;
  if(typeof a.currentCell!=='number'||isNaN(a.currentCell))a.currentCell=0;
  a.currentCell=Math.max(0,Math.min(9,Math.round(a.currentCell)));
  if(typeof a.alreadyGiven!=='number'||isNaN(a.alreadyGiven))a.alreadyGiven=0;
  if(!a.curve||!Array.isArray(a.curve.values)||a.curve.values.length!==10){
    a.curve={type:'even',values:AFFAIR_CURVES.even.slice()};
  }else{
    a.curve.values=a.curve.values.map(function(v){return toNum(v);});
  }
  if(!a.curve.type)a.curve.type='custom';
  if(!a.ach||typeof a.ach!=='object')a.ach={enabled:false,amount:0};
  if(a.ach.enabled===undefined)a.ach.enabled=false;
  if(typeof a.ach.amount!=='number'||isNaN(a.ach.amount))a.ach.amount=0;
  a.archived=!!a.archived;
  a.archivedAt=a.archivedAt||null;
  return a;
}


export { uid, fmt, now, daysSince, effectiveLastTs, taskCheckedToday, fmtTime, esc, escAttr, clone, splitCents, logHasType, taskScoreTypes, taskHasType, getTaskDomainIds, round2, logAmt, stageRewards, taskIsStaged, stageValues, stageSel, stageValueAt, stageCellLabel, stageNetAt, calcCheckIn, calcSkip, dayKey, weekStartKey, weekStartTs, periodKey, dayStartTs, prevPeriodRange, condWindowByRange, validRange, normOp, isPointMetric, parseEntityTarget, isEntityMetricFor, isEntityPointMetric, isEntityOnlyMetric, isAssetMetric, isAssetHoldMetric, validAssetCat, assetCatName, assetLogMeta, isAffairMetric, isChoreMetric, isStage1Metric, isGateMetric, toNum, toTs, asArray, dateKeyOffset, budgetBounds, weekAnchorName, round4, isCurrencyCode, currencyOf, historicalCurrencyOf, money, affairSteps, affairTotalSteps, affairDoneSteps, affairLastAdvance, affairCurve, affairCurveType, affairTargetAt, affairIsDone, migrateAffair, frSameDay, fmtClock, fmtPlan, fmtDateCal, toLocalInput, fromLocalInput };

function idleDaysSince(baseTs,refTs){
  if(!baseTs)return null;
  const d=time.dayDiff(refTs||time.now(),baseTs);
  return d>0?d:0;
}
function isArchivedEntity(o){return !!(o&&(o.archived||o.archivedAt));}
export { idleDaysSince, isArchivedEntity };
// 统一时间源的兼容出口：调用方可继续从 pure.js 取这些名字。
// now / budgetBounds 已在本文件内定义（内部改为委托 time.js），不在此重复导出。
export { dayStart, dayKeyOf, dayIndex, dayDiff, addDays, todayKey, isToday, weekStart, weekKey, periodKeyOf, rangeOf, keyOffset, relativeDay, businessDayKey } from './time.js';
