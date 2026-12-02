import { AI_SCHEMA, AI_STALL_DAYS, BLOCKER_KINDS, CAVEATS, UNITS, bytesOf, digestOf, isoOf, triple } from './ai-common.js';
import { LOG_MAX } from './constants.js';
import { affairCurve, affairCurveType, affairLastAdvance, affairSteps, affairTargetAt, currencyOf, effectiveLastTs, getTaskDomainIds, round2, round4 } from './pure.js';
import { choreCycleOf, choreHistoryOf } from './chore-cycle.js';
import { state } from './state.js';
import { budgetBounds, dayDiff, dayKeyOf, now } from './time.js';
import { blockedByOf, daysSinceAdvanceOf } from './ai-view.js';
import { choreDeadlineTs, choreDoneNow, choreOverdueDays, domainName, domainProgress, metricValue } from './utils.js';
// ai-entities.js —— AI 透明层 L1：按类分页的完整实体（纯投影：零 DOM、零写入）
//
// L0 回答「现在怎么样」，L1 回答「具体是哪一条、卡在哪、下一步做什么」。
// 每个实体都必须同时具备八件事：id 同屏带名字、单位、时间三重标注、字段字典、
// 系统代算派生值、证据指针、null≠0、盲区声明。少一件，外部模型就会自己补一个错的。
//
// 体积纪律：单次 ≤25KB，且截断必须显式声明（truncated / omitted / nextCursor），绝不悄悄截。

const L1_MAX_BYTES = 25000;
// 软上限：给 refs 与截断声明预留余量，保证最终 estBytes 一定 ≤ 硬上限。
const L1_SOFT_BYTES = 23600;
const ITEM_MAX = 50;
const EVIDENCE_LOGS = 1;
const REF_MAX = 80;

const KIND_META = {
  affair: { label: '项目', limit: 20, order: '进行中优先，再按停滞天数从多到少' },
  task: { label: '任务', limit: 20, order: '未归档优先，再按上次打卡从久到近（从未打卡最前）' },
  chore: { label: '杂事', limit: 30, order: '未完成优先，再按超期天数从多到少' },
  domain: { label: '领域', limit: 50, order: '按领域进度值从多到少' },
  budgetCategory: { label: '预算分类', limit: 20, order: '按名称' },
  asset: { label: '资产', limit: 20, order: '未归档优先，再按余额从多到少' },
  product: { label: '商品', limit: 20, order: '按名称' },
  flow: { label: '动作流', limit: 20, order: '启用优先，再按最近运行时间从近到远' },
  achievement: { label: '里程碑', limit: 20, order: '按名称' },
  metric: { label: '指标', limit: 20, order: '按名称' },
  loan: { label: '贷款', limit: 20, order: '按欠款金额从多到少' },
};
const AI_KINDS = Object.keys(KIND_META);

// 字段字典：外部模型最容易读错的键，在这里一次说清（覆盖 L1 输出里的语义字段）。
const FIELDS = {
  id: '稳定标识，本身无语义；同屏必带 name',
  name: '用户可见名称',
  status: "active / done / archived；archived 只是从界面收起，数据仍在",
  domain: '领域引用 {id,name}；null 表示未归属任何领域（结算为活力点）',
  time: '时间三重标注 {ts, iso, rel}；rel 是相对今天的自然日差',
  daysSinceAdvance: '系统代算：距上次推进的自然日差；null=从未推进',
  daysSinceCheckIn: '系统代算：距上次打卡的自然日差；null=从未打卡',
  overdueDays: '系统代算：按各自到期日算出的超期天数，0=未超期',
  progress: '项目进度对象：cell 是格数不是百分比；paid/payableAtCell 是已发/当前格应付',
  curve: 'curve.values 是十格累计支付比例（%）',
  nextStep: '系统代算：第一个未完成步骤；null=没有未完成步骤',
  stalled: '系统代算：daysSinceAdvance≥' + AI_STALL_DAYS + ' 天；不代表放弃',
  blockedBy: '系统代算：推进会被拒绝的原因；空数组=没有已知阻塞',
  evidence: '证据指针：具体流水 id；lost=true 表示流水已被裁剪，证据已丢失',
  unit: '该数值的单位键，见顶层 units',
  missingValue: 'null 的伴生说明：no-data=没有材料，不是 0',
  logs: '流水是唯一事实来源；只保留最近 ' + LOG_MAX + ' 条',
};

// ===== 小工具 =====
function str(v) { return v === undefined || v === null ? '' : String(v); }
function t(ts, ref) { return triple(ts, ref); }
function num(v) { return Number(v) || 0; }
function bytes(s) { return bytesOf(s); }

function logUnit(l) {
  if (l.st === 'vitality') return 'vitality';
  if (l.st === 'progress') return 'progress';
  if (l.st === 'achievement') return 'achievement';
  return 'count';
}

function logView(l, ref) {
  return {
    id: str(l.id),
    at: t(l.time, ref),
    src: str(l.src),
    desc: str(l.desc).slice(0, 40),
    amount: num(l.amt),
    unit: logUnit(l),
  };
}

// 证据窗口：流水被 LOG_MAX 裁掉后，早于最早留存流水的证据就永久消失了。
function coverageOf() {
  const logs = state.logs || [];
  let earliest = 0;
  let latest = 0;
  logs.forEach(function (l) {
    const at = num(l && l.time);
    if (!at) return;
    if (!earliest || at < earliest) earliest = at;
    if (at > latest) latest = at;
  });
  return { n: logs.length, earliest: earliest, latest: latest, truncated: logs.length >= LOG_MAX };
}

function evidenceOf(list, ref, expectTs, cov) {
  const out = {
    logCount: list.length,
    logs: list.slice(0, EVIDENCE_LOGS).map(function (l) { return logView(l, ref); }),
    lost: false,
  };
  // 有「应当留下流水」的时间点，却一条都找不到：只能说明证据已不在，不能编。
  if (!list.length && expectTs) {
    if (!cov.earliest) out.lost = true;
    else if (num(expectTs) < cov.earliest) out.lost = true;
    if (out.lost) out.lostReason = '该时间点的流水早于最早留存记录（只保留最近 ' + LOG_MAX + ' 条），证据已丢失';
  }
  return out;
}

function indexLogs() {
  const byAffair = new Map();
  const byTask = new Map();
  const byChore = new Map();
  const byCard = new Map();
  function push(map, key, l) {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(l);
  }
  (state.logs || []).forEach(function (l) {
    if (!l) return;
    push(byAffair, str(l.affairId), l);
    push(byTask, str(l.taskId), l);
    push(byChore, str(l.choreId), l);
    push(byCard, str(l.card), l);
  });
  return { byAffair: byAffair, byTask: byTask, byChore: byChore, byCard: byCard };
}

function listOf(map, id) { return map.get(str(id)) || []; }

// ===== 各类实体 =====
function affairItem(a, ts, cov, idx) {
  const last = affairLastAdvance(a) || 0;
  const days = daysSinceAdvanceOf(a, ts);
  const steps = affairSteps(a);
  const next = steps.find(function (s) { return s && !s.doneAt; }) || null;
  const cell = Math.max(0, Math.min(9, Math.round(num(a.currentCell))));
  const hasDomain = !!a.domainId;
  const logs = listOf(idx.byAffair, a.id);
  const achLogs = logs.filter(function (l) { return l && l.st === 'achievement' && num(l.amt) > 0; });
  const doneAt = num(a.doneAt);
  let granted;
  if (achLogs.length) granted = { value: true, evidence: [str(achLogs[0].id)] };
  else if (!doneAt) granted = { value: false };
  else if (cov.earliest && doneAt < cov.earliest) {
    granted = { value: null, status: 'unknown', reason: '完成时间早于最早留存流水，无法确认成果点是否发放' };
  } else granted = { value: false };

  const status = a.archived ? 'archived' : (doneAt ? 'done' : 'active');
  const item = {
    id: str(a.id),
    name: str(a.name),
    status: status,
    domain: a.domainId ? { id: str(a.domainId), name: domainName(a.domainId) } : null,
    time: {
      created: t(a.createdAt, ts),
      started: t(a.startedAt, ts),
      planned: t(a.plannedAt, ts),
      lastAdvance: t(last, ts),
      done: t(doneAt, ts),
      daysSinceAdvance: days,
    },
    progress: {
      cell: cell,
      cellMax: 9,
      meaning: '十格进度：每推进一次加一格，不是完成百分比',
      paid: round2(num(a.alreadyGiven)),
      payableAtCell: affairTargetAt(a, cell),
      totalReward: round2(num(a.totalReward)),
      unit: hasDomain ? 'progress' : 'vitality',
      settleAccount: hasDomain ? ('progress:' + str(a.domainId)) : 'vitality',
      unitNote: '有领域时结算为该领域进度值；无领域时结算为活力点',
    },
    curve: {
      type: affairCurveType(a),
      values: affairCurve(a).slice(),
      meaning: '每格累计支付比例（%）',
    },
    steps: steps.map(function (s) {
      const ref = (s.choreRef && typeof s.choreRef === 'object') ? {
        id: str(s.choreRef.id),
        name: choreName(s.choreRef.id),
      } : null;
      return {
        stepId: str(s.stepId),
        text: str(s.text),
        done: !!s.doneAt,
        doneAt: t(s.doneAt, ts),
        plannedAt: t(s.plannedAt, ts),
        choreRef: ref,
      };
    }),
    nextStep: next ? { stepId: str(next.stepId), text: str(next.text), plannedAt: t(next.plannedAt, ts) } : null,
    stalled: days !== null && days >= AI_STALL_DAYS,
    stallNote: days === null
      ? '从未推进：没有可用的推进时间点'
      : '系统只能看到「' + days + ' 天没有写入」，无法区分在思考、在等别人、还是放弃了',
    blockedBy: blockedByOf(a),
    ach: {
      enabled: !!(a.ach && a.ach.enabled),
      amount: num(a.ach && a.ach.amount),
      unit: 'achievement',
      granted: granted.value,
    },
    budget: budgetRefView(a.budget),
    evidence: evidenceOf(logs, ts, last, cov),
  };
  if (granted.reason) item.ach.grantedReason = granted.reason;
  if (granted.evidence) item.ach.grantedEvidence = granted.evidence;
  return item;
}

function choreName(id) {
  const c = (state.chores || []).find(function (x) { return x && x.id === str(id); });
  return c ? str(c.name) : null;
}

function budgetRefView(b) {
  if (!b || typeof b !== 'object' || !b.categoryId) return null;
  const bd = state.ext && state.ext.budgets;
  const cats = (bd && Array.isArray(bd.categories)) ? bd.categories : [];
  const cat = cats.find(function (c) { return c && c.id === b.categoryId; }) || null;
  return {
    categoryId: str(b.categoryId),
    categoryName: cat ? str(cat.name) : null,
    mode: str(b.mode),
    lastAmount: num(b.lastAmount),
    note: 'prompt 模式：不带金额推进会被拒绝（见 blockedBy）',
  };
}

function taskItem(task, ts, cov, idx) {
  const last = num(task.lastCheckIn);
  const days = last ? Math.max(0, dayDiff(ts, last)) : null;
  const logs = listOf(idx.byTask, task.id);
  return {
    id: str(task.id),
    name: str(task.name),
    status: task.archived ? 'archived' : 'active',
    collection: { id: str(task.collectionId), name: collectionName(task.collectionId) },
    domains: getTaskDomainIds(task).map(function (id) { return { id: str(id), name: domainName(id) }; }),
    scoreTypes: Array.isArray(task.scoreTypes) ? task.scoreTypes.slice() : [],
    time: {
      created: t(task.createdAt, ts),
      lastCheckIn: t(last, ts),
      lastExempt: t(task.lastExempt, ts),
      daysSinceCheckIn: days,
    },
    checkins: {
      count: Math.max(0, Math.round(num(task.checkInCount))),
      streak: Math.max(0, Math.round(num(task.streak))),
      checkedToday: !!task.lastCheckIn && dayKeyOf(task.lastCheckIn) === dayKeyOf(ts),
      totalEarned: round2(num(task.totalEarned)),
      totalEarnedUnit: 'vitality',
      pendingDebt: round2(num(task.pendingDebt)),
      pendingDebtUnit: 'vitality',
    },
    cost: { vitalityCost: round2(num(task.vitalityCost)), unit: 'vitality' },
    staged: stageView(task),
    budget: budgetRefView(task.budget),
    evidence: evidenceOf(logs, ts, last, cov),
  };
}

function stageView(task) {
  const sr = task && task.stageRewards;
  if (!sr || (!Array.isArray(sr.v) && !Array.isArray(sr.p))) return { enabled: false };
  return {
    enabled: true,
    last: Math.max(0, Math.min(9, Math.round(num(sr.last)))),
    vitalityByStage: Array.isArray(sr.v) ? sr.v.slice(0, 5) : null,
    progressByStage: Array.isArray(sr.p) ? sr.p.slice(0, 5) : null,
    meaning: '阶段奖励：按 last 格位取档，不是累计值',
  };
}

function collectionName(id) {
  const c = (state.collections || []).find(function (x) { return x && x.id === str(id); });
  return c ? str(c.name) : null;
}

function choreItem(c, ts, cov, idx) {
  const done = choreDoneNow(c, ts);
  const overdue = choreOverdueDays(c, ts);
  const cy = choreCycleOf(c);
  const hist = choreHistoryOf(c);
  const lastAct = num(c.doneAt) || num(c.plannedAt) || num(c.createdAt);
  const logs = listOf(idx.byChore, c.id);
  return {
    id: str(c.id),
    name: str(c.name),
    status: c.archived ? 'archived' : (done ? 'done' : 'open'),
    done: done,
    overdueDays: overdue,
    overdue: overdue > 0,
    tags: Array.isArray(c.tags) ? c.tags.slice() : [],
    time: {
      created: t(c.createdAt, ts),
      planned: t(c.plannedAt, ts),
      done: t(c.doneAt, ts),
      deadline: t(choreDeadlineTs(c), ts),
      daysSinceActivity: lastAct ? Math.max(0, dayDiff(ts, lastAct)) : null,
    },
    cycle: cy ? {
      unit: cy.unit,
      interval: cy.interval,
      nextDue: t(cy.nextDue, ts),
      lastDue: t(cy.lastDue, ts),
      note: '循环杂事：完成只推进到未来第一个到期日，不累积多张待办',
    } : null,
    history: {
      n: hist.length,
      lastDone: hist.length ? t(num(hist[hist.length - 1].ts), ts) : null,
      meaning: '循环杂事按 history 逐条计完成；一次性杂事看 done/doneAt',
    },
    unsettled: !c.settled && (done || hist.some(function (e) { return e && !e.settled && !e.voided; })),
    budgetRef: c.budgetRef ? {
      categoryId: str(c.budgetRef.categoryId),
      amount: num(c.budgetRef.amount),
      currency: str(c.budgetRef.currency) || null,
    } : null,
    evidence: evidenceOf(logs, ts, num(c.doneAt), cov),
  };
}

function domainItem(d, ts) {
  const progress = round2(domainProgress(d.id));
  const tasks = (state.tasks || []).filter(function (x) {
    return x && !x.archived && getTaskDomainIds(x).indexOf(d.id) >= 0;
  });
  const affairs = (state.affairs || []).filter(function (a) { return a && a.domainId === d.id; });
  const activeAffairs = affairs.filter(function (a) { return !a.doneAt && !a.archived; });
  let lastTs = 0;
  tasks.forEach(function (x) {
    const v = effectiveLastTs(x);
    if (v > lastTs) lastTs = v;
  });
  activeAffairs.forEach(function (a) {
    const v = affairLastAdvance(a);
    if (v > lastTs) lastTs = v;
  });
  return {
    id: str(d.id),
    name: str(d.name),
    progress: { value: progress, unit: 'progress' },
    counts: {
      tasksActive: tasks.length,
      affairsActive: activeAffairs.length,
      affairsDone: affairs.filter(function (a) { return !!a.doneAt; }).length,
    },
    time: { created: t(d.createdAt, ts), lastActivity: t(lastTs, ts) },
    metricRefs: (state.metrics || []).filter(function (m) {
      return m && Array.isArray(m.domainIds) && m.domainIds.indexOf(d.id) >= 0;
    }).map(function (m) { return { id: str(m.id), name: str(m.name) }; }),
  };
}

function budgetCategoryItem(cat, ts) {
  const bd = state.ext && state.ext.budgets;
  const periods = (bd && bd.periods) || {};
  const cycle = cat.cycle === 'month' ? 'month' : 'week';
  const anchor = Math.min(7, Math.max(1, Math.round(num(cat.anchor) || 1)));
  const b = budgetBounds(cycle, ts, anchor);
  const p = (periods[cat.id] || {})[b.key] || null;
  const limit = round4(num(cat.limit) + (p ? num(p.topupAmount) : 0));
  const spent = p ? round4(num(p.spent)) : null;
  const refund = p ? round4(num(p.refund)) : null;
  const net = p ? Math.max(0, round4(num(p.spent) - num(p.refund))) : null;
  const overspend = p ? Math.max(0, round4(net - limit)) : null;
  return {
    id: str(cat.id),
    name: str(cat.name),
    status: p ? (overspend > 0 ? 'overspend' : 'ok') : 'no-data',
    enabled: cat.enabled !== false,
    cycle: cycle,
    anchor: anchor,
    currency: currencyOf(cat),
    limit: { value: limit, unit: 'money' },
    period: {
      key: str(b.key),
      start: dayKeyOf(b.start),
      end: dayKeyOf(b.end),
      days: Math.max(1, dayDiff(b.end, b.start)),
    },
    spent: { value: spent, unit: 'money' },
    refund: { value: refund, unit: 'money' },
    netSpent: { value: net, unit: 'money' },
    overspend: { value: overspend, unit: 'money' },
    remaining: p ? { value: round4(limit - net), unit: 'money' } : { value: null, unit: 'money', status: 'no-data' },
    topup: p ? { amount: round4(num(p.topupAmount)), cost: round4(num(p.topupCost)), unit: 'money' } : null,
    penalty: p ? {
      charged: round4(num(p.penaltyCharged)),
      water: round4(num(p.penalizedOverspend)),
      unit: 'mixed',
      note: 'charged 是已扣的虚拟点；water 是已惩罚过的超支金额（只增不减）',
    } : null,
    rules: (Array.isArray(cat.rules) ? cat.rules : []).map(function (r) {
      return { id: str(r.id), kind: str(r.kind), params: r.params || {} };
    }),
    caveat: '无本期账目时 spent/overspend/remaining 一律 null，不是 0',
  };
}

function assetItem(def, ts, cov, idx) {
  const balance = round2(num((state.cards || {})[def.id]));
  const logs = listOf(idx.byCard, def.id);
  return {
    id: str(def.id),
    name: str(def.name),
    status: def.archived ? 'archived' : (def.enabled === false ? 'disabled' : 'active'),
    unit: str(def.unit) || '张',
    balance: { value: balance, unitKey: 'count' },
    maxBalance: def.maxBalance === null || def.maxBalance === undefined ? null : num(def.maxBalance),
    maxIssuedPerPeriod: def.maxIssuedPerPeriod === null || def.maxIssuedPerPeriod === undefined
      ? null : num(def.maxIssuedPerPeriod),
    issuePeriod: def.issuePeriod ? { cycle: str(def.issuePeriod.cycle), anchor: num(def.issuePeriod.anchor) } : null,
    useRecipe: def.useRecipe ? { type: str(def.useRecipe.type), cost: num(def.useRecipe.cost) } : null,
    time: { created: t(def.createdAt, ts), updated: t(def.updatedAt, ts) },
    evidence: evidenceOf(logs, ts, num(def.updatedAt), cov),
  };
}

function productItem(p, ts) {
  const cat = (state.shopCategories || []).find(function (c) { return c && c.id === p.categoryId; });
  const stock = num(p.stock);
  return {
    id: str(p.id),
    name: str(p.name),
    status: 'active',
    desc: str(p.desc).slice(0, 60),
    tier: str(p.tier),
    price: { value: round2(num(p.price)), unit: str(p.currency) || 'vitality' },
    stock: stock < 0 ? { value: null, status: 'unlimited', raw: stock } : { value: stock, unit: 'count' },
    sold: { value: Math.max(0, Math.round(num(p.sold))), unit: 'count' },
    category: { id: str(p.categoryId), name: cat ? str(cat.name) : null },
    debtRate: { value: round2(num(p.debtRate)), unit: 'percent', note: '每天计息百分比；0=不赊账' },
    assetPrice: p.assetPrice ? { assetId: str(p.assetPrice.assetId), amount: num(p.assetPrice.amount) } : null,
    grants: Array.isArray(p.grants) ? p.grants.slice(0, 3) : [],
    exec: p.exec ? { flowId: str(p.exec.flowId), flowName: flowName(p.exec.flowId), maxPerPeriod: num(p.exec.maxPerPeriod), period: str(p.exec.period) } : null,
    gate: p.gate || null,
    budget: budgetRefView(p.budget ? { categoryId: p.budget.categoryId, mode: 'product' } : null),
    time: { created: t(p.createdAt, ts) },
  };
}

function flowName(id) {
  const f = (state.flows || []).find(function (x) { return x && x.id === str(id); });
  return f ? str(f.name) : null;
}

function flowItem(f, ts) {
  const runs = state.ext && state.ext.flowRuns;
  const recent = Array.isArray(runs && runs.recent) ? runs.recent : [];
  const byId = (runs && runs.byId) || {};
  let last = null;
  for (let i = 0; i < recent.length; i += 1) {
    const rec = byId[recent[i]];
    if (rec && rec.flowId === f.id) { last = rec; break; }
  }
  return {
    id: str(f.id),
    name: str(f.name),
    status: f.invalid ? 'invalid' : (f.enabled === false ? 'disabled' : 'active'),
    trigger: {
      type: str(f.trigger && f.trigger.type),
      period: str(f.trigger && f.trigger.period),
      anchor: num(f.trigger && f.trigger.anchor),
      eventKind: str(f.trigger && f.trigger.event && f.trigger.event.kind) || null,
    },
    condition: conditionView(f.condition),
    limits: f.limits || null,
    steps: { n: Array.isArray(f.steps) ? f.steps.length : 0, atoms: stepAtoms(f.steps) },
    inputs: Array.isArray(f.inputs) ? f.inputs.slice() : [],
    time: {
      created: t(f.createdAt, ts),
      updated: t(f.updatedAt, ts),
      lastRun: last ? t(last.startedAt, ts) : null,
    },
    lastRun: last ? {
      runId: str(last.id),
      status: str(last.status),
      trigger: str(last.trigger),
      periodKey: str(last.periodKey),
      totals: last.deltas || null,
    } : null,
    evidence: last ? { traceHint: 'why({topic:"rule", id:"' + str(f.id) + '"}) 可读这次判定的叶子真假' } : { traceHint: null },
  };
}

function stepAtoms(steps) {
  const out = [];
  (Array.isArray(steps) ? steps : []).forEach(function (s) {
    if (s && typeof s.atom === 'string' && out.indexOf(s.atom) < 0) out.push(s.atom);
  });
  return out.slice(0, 8);
}

function conditionView(c) {
  const cond = c || { mode: 'all', items: [] };
  const items = Array.isArray(cond.items) ? cond.items : [];
  return {
    mode: cond.mode === 'any' ? 'any' : 'all',
    leafCount: items.length,
    isEmpty: items.length === 0,
    note: '空条件=恒成立；叶子真假只在求值当时成立，见 why({topic:"rule"})',
  };
}

function achievementItem(a, ts) {
  const did = str(a.domainId);
  return {
    id: str(a.id),
    name: str(a.name),
    domain: did ? { id: did, name: domainName(did) } : null,
    threshold: { value: round2(num(a.threshold)), unit: 'progress' },
    points: { value: round2(num(a.points)), unit: 'achievement' },
    current: { value: round2(domainProgress(did)), unit: 'progress' },
    unlocked: !!a.unlocked,
    time: { unlockedAt: t(a.unlockedAt, ts) },
    note: '门槛与进度都按所属领域的进度值口径；进度为累计值，不按周重置',
  };
}

function metricItem(m) {
  return {
    id: str(m.id),
    name: str(m.name),
    domains: (Array.isArray(m.domainIds) ? m.domainIds : []).map(function (id) {
      return { id: str(id), name: domainName(id) };
    }),
    value: { value: round2(metricValue(m)), unit: 'progress' },
    caveat: '能力雷达指标只是所辖领域进度值的求和，不是独立测量',
  };
}

function loanItem(l, ts) {
  const last = num(l.lastInterestAt) || num(l.date);
  return {
    id: str(l.id),
    name: str(l.productName) || str(l.id),
    amount: { value: round2(num(l.amount)), unit: str(l.currency) || 'vitality' },
    debtRate: { value: round2(num(l.debtRate)), unit: 'percent', note: '每天复利；0=不计息' },
    time: {
      opened: t(num(l.date), ts),
      lastInterest: t(last, ts),
      daysSinceInterest: last ? Math.max(0, dayDiff(ts, last)) : null,
    },
    productId: str(l.productId) || null,
    caveat: 'amount 已含已计利息；下一次计息按 daysSinceInterest 与 debtRate 复利',
  };
}

// ===== 取数与排序 =====
function buildItems(kind, ts, cov, idx) {
  let list = [];
  if (kind === 'affair') {
    list = (state.affairs || []).filter(Boolean).map(function (a) { return affairItem(a, ts, cov, idx); });
    list.sort(function (a, b) {
      const ra = a.status === 'active' ? 0 : 1;
      const rb = b.status === 'active' ? 0 : 1;
      if (ra !== rb) return ra - rb;
      const da = a.time.daysSinceAdvance === null ? -1 : a.time.daysSinceAdvance;
      const db = b.time.daysSinceAdvance === null ? -1 : b.time.daysSinceAdvance;
      if (db !== da) return db - da;
      return a.name.localeCompare(b.name);
    });
  } else if (kind === 'task') {
    list = (state.tasks || []).filter(Boolean).map(function (x) { return taskItem(x, ts, cov, idx); });
    list.sort(function (a, b) {
      const ra = a.status === 'active' ? 0 : 1;
      const rb = b.status === 'active' ? 0 : 1;
      if (ra !== rb) return ra - rb;
      const ta = a.time.lastCheckIn ? a.time.lastCheckIn.ts : 0;
      const tb = b.time.lastCheckIn ? b.time.lastCheckIn.ts : 0;
      if (ta !== tb) return ta - tb;
      return a.name.localeCompare(b.name);
    });
  } else if (kind === 'chore') {
    list = (state.chores || []).filter(Boolean).map(function (c) { return choreItem(c, ts, cov, idx); });
    list.sort(function (a, b) {
      const ra = a.status === 'open' ? 0 : 1;
      const rb = b.status === 'open' ? 0 : 1;
      if (ra !== rb) return ra - rb;
      if (b.overdueDays !== a.overdueDays) return b.overdueDays - a.overdueDays;
      return a.name.localeCompare(b.name);
    });
  } else if (kind === 'domain') {
    list = (state.domains || []).filter(Boolean).map(function (d) { return domainItem(d, ts); });
    list.sort(function (a, b) { return b.progress.value - a.progress.value || a.name.localeCompare(b.name); });
  } else if (kind === 'budgetCategory') {
    const bd = state.ext && state.ext.budgets;
    list = ((bd && Array.isArray(bd.categories)) ? bd.categories : [])
      .filter(Boolean).map(function (c) { return budgetCategoryItem(c, ts); });
    list.sort(function (a, b) { return a.name.localeCompare(b.name); });
  } else if (kind === 'asset') {
    list = (state.assetDefs || []).filter(Boolean).map(function (d) { return assetItem(d, ts, cov, idx); });
    list.sort(function (a, b) {
      const ra = a.status === 'archived' ? 1 : 0;
      const rb = b.status === 'archived' ? 1 : 0;
      if (ra !== rb) return ra - rb;
      return b.balance.value - a.balance.value || a.name.localeCompare(b.name);
    });
  } else if (kind === 'product') {
    list = (state.products || []).filter(Boolean).map(function (p) { return productItem(p, ts); });
    list.sort(function (a, b) { return a.name.localeCompare(b.name); });
  } else if (kind === 'flow') {
    list = (state.flows || []).filter(Boolean).map(function (f) { return flowItem(f, ts); });
    list.sort(function (a, b) {
      const ra = a.status === 'active' ? 0 : 1;
      const rb = b.status === 'active' ? 0 : 1;
      if (ra !== rb) return ra - rb;
      const ta = a.time.lastRun ? a.time.lastRun.ts : 0;
      const tb = b.time.lastRun ? b.time.lastRun.ts : 0;
      return tb - ta || a.name.localeCompare(b.name);
    });
  } else if (kind === 'achievement') {
    list = (state.achievements || []).filter(Boolean).map(function (a) { return achievementItem(a, ts); });
    list.sort(function (a, b) { return a.name.localeCompare(b.name); });
  } else if (kind === 'metric') {
    list = (state.metrics || []).filter(Boolean).map(metricItem);
    list.sort(function (a, b) { return a.name.localeCompare(b.name); });
  } else if (kind === 'loan') {
    list = (state.loans || []).filter(Boolean).map(function (l) { return loanItem(l, ts); });
    list.sort(function (a, b) { return b.amount.value - a.amount.value || a.name.localeCompare(b.name); });
  }
  return list;
}

// 引用完整性：payload 里出现的每个 {id,name} 都登记到 refs，模型不必回查。
function collectRefs(items) {
  const out = [];
  const seen = new Set();
  function walk(v) {
    if (!v || typeof v !== 'object' || out.length >= REF_MAX) return;
    if (Array.isArray(v)) { v.forEach(walk); return; }
    // 只登记「引用型」对象（自带 name 键）；证据流水用 desc 表达，不混进 refs
    if (typeof v.id === 'string' && v.id && Object.prototype.hasOwnProperty.call(v, 'name')) {
      if (!seen.has(v.id)) {
        seen.add(v.id);
        out.push({ id: v.id, name: typeof v.name === 'string' ? v.name : null });
      }
    }
    Object.keys(v).forEach(function (k) { walk(v[k]); });
  }
  walk(items);
  return out;
}

function basePayload(kind, ts, fullTotal) {
  return {
    schema: AI_SCHEMA,
    layer: 'L1',
    kind: kind,
    kindLabel: KIND_META[kind].label,
    generatedAt: isoOf(ts),
    stateDigest: digestOf(state),
    order: KIND_META[kind].order,
    total: fullTotal,
    limit: 0,
    returned: 0,
    cursor: '0',
    nextCursor: null,
    truncated: false,
    truncation: null,
    maxBytes: L1_MAX_BYTES,
    estBytes: 0,
    estBytesFull: 0,
    units: UNITS,
    caveats: CAVEATS,
    blockerKinds: BLOCKER_KINDS,
    fields: FIELDS,
    coverage: coverageView(ts),
    items: [],
    refs: [],
  };
}

function coverageView(ts) {
  const cov = coverageOf();
  return {
    logs: {
      n: cov.n,
      from: cov.earliest ? isoOf(cov.earliest) : null,
      to: cov.latest ? isoOf(cov.latest) : null,
      truncated: cov.truncated,
      note: '流水只保留最近 ' + LOG_MAX + ' 条；更早的证据不可恢复',
    },
    blindSpots: [
      '缺席原因不可推断：休息、逃避、等别人都不区分',
      '点态指标（停滞/超期/预算余额）只在求值那刻成立；早于流水保留期的证据已丢失',
    ],
  };
}

// ===== 入口 =====
function aiEntities(opts) {
  const o = (opts && typeof opts === 'object' && !Array.isArray(opts)) ? opts : {};
  const ts = now();
  const kind = String(o.kind || '');
  if (AI_KINDS.indexOf(kind) < 0) {
    return {
      schema: AI_SCHEMA, layer: 'L1', ok: false, reason: 'unknown-kind',
      detail: 'kind 必须是：' + AI_KINDS.join(' / '),
      kinds: AI_KINDS, generatedAt: isoOf(ts),
    };
  }
  const cov = coverageOf();
  const idx = indexLogs();
  const all = buildItems(kind, ts, cov, idx);
  const maxLimit = Math.max(1, Math.min(ITEM_MAX, Math.round(Number(o.limit) || KIND_META[kind].limit)));
  let offset = Math.round(Number(o.cursor) || 0);
  if (!isFinite(offset) || offset < 0) offset = 0;
  if (offset > all.length) offset = all.length;

  const payload = basePayload(kind, ts, all.length);
  payload.limit = maxLimit;
  payload.cursor = String(offset);

  const fullJson = JSON.stringify(all);
  payload.estBytesFull = bytes(fullJson) + bytes(JSON.stringify(payload));

  let cutByBytes = false;
  for (let i = offset; i < all.length && payload.items.length < maxLimit; i += 1) {
    payload.items.push(all[i]);
    payload.refs = collectRefs(payload.items);
    if (bytes(JSON.stringify(payload)) > L1_SOFT_BYTES) {
      payload.items.pop();
      payload.refs = collectRefs(payload.items);
      cutByBytes = true;
      break;
    }
  }
  const returned = payload.items.length;
  const consumed = offset + returned;
  payload.returned = returned;
  payload.truncated = consumed < all.length;
  if (payload.truncated) {
    payload.nextCursor = String(consumed);
    const remain = all.length - consumed;
    payload.truncation = {
      reason: cutByBytes ? 'byte-limit' : 'item-limit',
      omitted: remain,
      nextCursor: String(consumed),
      note: cutByBytes
        ? '本次触到 ' + L1_MAX_BYTES + ' 字节上限，剩余 ' + remain + ' 条未返回；用 cursor=' + consumed + ' 继续'
        : '本次达到单页上限 ' + maxLimit + ' 条，剩余 ' + remain + ' 条未返回；用 cursor=' + consumed + ' 继续',
    };
  }
  payload.estBytes = bytes(JSON.stringify(payload));
  return payload;
}

// 供 why 复用同一条投影：解释与实体必须读同一份事实，否则两边会对不上。
function aiEntityItems(kind) {
  const ts = now();
  return buildItems(kind, ts, coverageOf(), indexLogs());
}

export { AI_KINDS, KIND_META, L1_MAX_BYTES, FIELDS, aiEntities, aiEntityItems, buildItems, coverageOf };
