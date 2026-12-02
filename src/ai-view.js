import { AI_SCHEMA, AI_STALL_DAYS, BLOCKER_KINDS, CAVEATS, UNITS, digestOf, isoOf, triple, tzName } from './ai-common.js';
import { LOG_MAX, SCHEMA_VERSION, STATS_KEEP_DAYS, WEEK_ANCHOR_NAMES } from './constants.js';
import { affairLastAdvance, affairSteps, currencyOf, getTaskDomainIds, round2, round4, taskCheckedToday } from './pure.js';
import { state } from './state.js';
import { addDays, budgetBounds, dayDiff, dayKeyOf, dayStart, now, weekStart } from './time.js';
import { choreDoneNow, choreOverdueDays, domainName } from './utils.js';
import { evaluateWeek } from './score.js';
// ai-view.js —— AI 透明层 L0 摘要（纯投影：零 DOM、零写入、不 import ledger）
//
// 目标：让一个完全没见过本系统的模型读完这份摘要，就能回答
// 「这个人在做什么、卡在哪、最近怎样」，而不用自己去状态里做数据考古。
//
// 三条硬规则：
// 1) 能由系统算的，绝不丢给模型算：停滞天数、下一步、阻塞原因、得分拆解都在这里算好。
// 2) 不知道就说不知道：无数据一律 null + status，绝不用 0 冒充「没有材料」。
// 3) 只有一套序列化：aiSerialize 同时服务 window API、JSON 导出与未来的 MCP。

const AI_LAYER = 'L0';
const FOCUS_LIMIT = 2;
const TASK_LIMIT = 2;
const ATTENTION_LIMIT = 5;
const BUDGET_LIMIT = 8;
const RECENT_DAYS = 7;

const RULES = {
  stallThresholdDays: AI_STALL_DAYS,
  cellMax: 9,
};

function weekInfo(ts) {
  const start = weekStart(ts, 1);
  const end = addDays(start, 7);
  const elapsed = Math.max(0, Math.min(7, dayDiff(ts, start) + 1));
  return { start: start, end: end, key: dayKeyOf(start), elapsedDays: elapsed };
}

// 统计日桶求和（与 cond-eval 的 eachStatsBucket 同口径：end 独占）。
function statsSum(start, end) {
  const out = { v: 0, p: 0, a: 0, ck: 0, activeDays: 0 };
  const s = state.ext && state.ext.stats;
  if (!s || !s.daily) return out;
  const sk = dayKeyOf(start);
  const ek = dayKeyOf(addDays(end, -1));
  Object.keys(s.daily).forEach(function (k) {
    if (k < sk || k > ek) return;
    const b = s.daily[k];
    if (!b) return;
    out.v += Number(b.v) || 0;
    out.p += Number(b.p) || 0;
    out.a += Number(b.a) || 0;
    out.ck += Number(b.ck) || 0;
    out.activeDays++;
  });
  return out;
}

// 用户活动判定：出厂容器（默认领域/分类/示例资产）不算活动。
function hasUserData() {
  const s = state;
  if ((s.logs || []).length) return true;
  if ((s.tasks || []).length || (s.affairs || []).length || (s.chores || []).length
    || (s.achievements || []).length || (s.flows || []).length || (s.loans || []).length) return true;
  if ((s.metrics || []).length) return true;
  const st = s.ext && s.ext.stats;
  if (st && st.daily && Object.keys(st.daily).length) return true;
  if (st && (Number(st.totalCheckins) > 0 || Number(st.totalPurchases) > 0)) return true;
  const cards = s.cards || {};
  if (Object.keys(cards).some(function (k) { return Number(cards[k]) !== 0; })) return true;
  const sc = s.scores || {};
  if (Number(sc.vitality) || Number(sc.achievement)) return true;
  const prog = sc.progress || {};
  if (Object.keys(prog).some(function (k) { return Number(prog[k]) !== 0; })) return true;
  const bd = s.ext && s.ext.budgets;
  if (bd && ((bd.categories || []).length || (bd.ledger || []).length)) return true;
  return false;
}

function dataNoteOf(hasData) {
  if (!hasData) {
    return '空库/新用户：只有默认领域、集合、商店分类与 1 张示例资产，没有任何任务、项目、杂事、流水或预算。'
      + '0 是真实余额，未知一律 null。';
  }
  const active = (state.affairs || []).filter(function (a) { return a && !a.doneAt && !a.archived; }).length;
  return '有数据。'
    + (active ? '' : '当前没有进行中的项目。')
    + '日志仅 300 条，更早只剩日聚合（最多 ' + STATS_KEEP_DAYS + ' 天）；预算只覆盖已记录金额。';
}

function balancesOf() {
  const sc = state.scores || {};
  const prog = sc.progress || {};
  const byDomain = Object.keys(prog).map(function (id) {
    return { domain: { id: id, name: domainName(id) }, value: round2(Number(prog[id]) || 0), unit: 'progress' };
  });
  byDomain.sort(function (a, b) { return Math.abs(b.value) - Math.abs(a.value); });
  return {
    vitality: { value: round2(Number(sc.vitality) || 0), unit: 'vitality' },
    achievement: { value: round2(Number(sc.achievement) || 0), unit: 'achievement' },
    progress: { byDomain: byDomain, unit: 'progress' },
  };
}

function daysSinceAdvanceOf(a, ts) {
  const last = affairLastAdvance(a) || 0;
  if (!last) return null;
  const d = dayDiff(ts, last);
  return d > 0 ? d : 0;
}

// 预算绑定为什么推不动：与 affairAdvance 返回的 need-budget-amount 同一判定。
function blockedByOf(a) {
  const b = a && a.budget;
  if (!b || typeof b !== 'object' || !b.categoryId) return [];
  const bd = state.ext && state.ext.budgets;
  const cats = (bd && Array.isArray(bd.categories)) ? bd.categories : [];
  const cat = cats.find(function (c) { return c && c.id === b.categoryId; }) || null;
  const ref = cat ? { id: cat.id, name: String(cat.name || '') } : { id: String(b.categoryId), name: null };
  if (!cat) {
    return [{ kind: 'budget-category-missing', category: ref, ask: '预算绑定指向的分类已删除；推进不会记账，需要重新绑定' }];
  }
  if (cat.enabled === false) {
    return [{ kind: 'budget-category-disabled', category: ref, ask: '预算分类已停用；推进不会记账' }];
  }
  if (b.mode === 'prompt') {
    return [{ kind: 'need-budget-amount', category: ref, ask: '该项目的预算绑定是「每次推进填金额」；不带金额推进会被拒绝' }];
  }
  return [];
}

function projectAffair(a, ts) {
  const last = affairLastAdvance(a) || 0;
  const days = daysSinceAdvanceOf(a, ts);
  const steps = affairSteps(a);
  const next = steps.find(function (s) { return s && !s.doneAt; }) || null;
  const cell = Math.max(0, Math.min(9, Math.round(Number(a.currentCell) || 0)));
  const hasDomain = !!a.domainId;
  return {
    id: String(a.id || ''),
    name: String(a.name === undefined || a.name === null ? '' : a.name),
    domain: a.domainId ? { id: String(a.domainId), name: domainName(a.domainId) } : null,
    cell: cell,
    rewardTotal: round2(Number(a.totalReward) || 0),
    rewardUnit: hasDomain ? 'progress' : 'vitality',
    lastAdvance: triple(last, ts),
    daysSinceAdvance: days,
    nextStep: next ? String(next.text || '') : null,
    blocked: blockedByOf(a).map(function (b) { return b.kind; }),
  };
}

function activeAffairProjections(ts) {
  return (state.affairs || [])
    .filter(function (a) { return a && !a.doneAt && !a.archived; })
    .map(function (a) { return projectAffair(a, ts); });
}

function tasksFocus(ts) {
  const list = (state.tasks || []).filter(function (t) { return t && !t.archived; }).map(function (t) {
    return {
      id: String(t.id || ''),
      name: String(t.name === undefined || t.name === null ? '' : t.name),
      domains: getTaskDomainIds(t).map(function (id) { return domainName(id); }),
      lastCheckIn: triple(Number(t.lastCheckIn) || 0, ts),
      checkedToday: taskCheckedToday(t),
    };
  });
  list.sort(function (a, b) {
    const at = a.lastCheckIn ? a.lastCheckIn.ts : 0;
    const bt = b.lastCheckIn ? b.lastCheckIn.ts : 0;
    return bt - at;
  });
  return list;
}

function countsOf(ts) {
  const tasks = state.tasks || [];
  const affairs = state.affairs || [];
  const chores = state.chores || [];
  const activeAffairs = affairs.filter(function (a) { return a && !a.doneAt && !a.archived; });
  return {
    tasks: {
      active: tasks.filter(function (t) { return t && !t.archived; }).length,
      archived: tasks.filter(function (t) { return t && t.archived; }).length,
    },
    affairs: {
      active: activeAffairs.length,
      done: affairs.filter(function (a) { return a && a.doneAt && !a.archived; }).length,
      stalled: activeAffairs.filter(function (a) {
        const d = daysSinceAdvanceOf(a, ts);
        return d !== null && d >= AI_STALL_DAYS;
      }).length,
      archived: affairs.filter(function (a) { return a && a.archived; }).length,
    },
    chores: {
      open: chores.filter(function (c) { return c && !c.archived && !choreDoneNow(c, ts); }).length,
      overdue: chores.filter(function (c) { return c && !c.archived && choreOverdueDays(c, ts) > 0; }).length,
      archived: chores.filter(function (c) { return c && c.archived; }).length,
    },
    assets: (state.assetDefs || []).filter(function (d) { return d && !d.archived; }).length,
    flows: (state.flows || []).length,
    achievements: (state.achievements || []).length,
    loans: (state.loans || []).length,
  };
}

function budgetRows(ts) {
  const bd = state.ext && state.ext.budgets;
  const cats = (bd && Array.isArray(bd.categories)) ? bd.categories : [];
  const periods = (bd && bd.periods) || {};
  const rows = [];
  cats.forEach(function (cat) {
    if (!cat || cat.enabled === false) return;
    const cycle = cat.cycle === 'month' ? 'month' : 'week';
    const anchor = Math.min(7, Math.max(1, Math.round(Number(cat.anchor) || 1)));
    const b = budgetBounds(cycle, ts, anchor);
    const map = periods[cat.id] || {};
    const p = map[b.key] || null;
    const limit = round4((Number(cat.limit) || 0) + (p ? (Number(p.topupAmount) || 0) : 0));
    const spent = p ? round4(Number(p.spent) || 0) : null;
    const refund = p ? round4(Number(p.refund) || 0) : null;
    const netSpent = p ? Math.max(0, round4(spent - refund)) : null;
    const overspend = p ? Math.max(0, round4(netSpent - limit)) : null;
    rows.push({
      id: String(cat.id || ''),
      name: String(cat.name === undefined || cat.name === null ? '' : cat.name),
      currency: currencyOf(cat),
      period: {
        key: b.key,
        start: dayKeyOf(b.start),
        end: dayKeyOf(b.end),
      },
      limit: limit,
      spent: spent,
      overspend: overspend,
      status: p ? (overspend > 0 ? 'overspend' : 'ok') : 'no-data',
    });
  });
  return rows;
}

// 摘要只放前 N 个分类；attention 用完整 rows，避免第 9 个分类的超支被截掉。
function budgetBlock(rows) {
  const over = rows.filter(function (r) { return r.overspend !== null && r.overspend > 0; });
  const block = {
    categories: rows.slice(0, BUDGET_LIMIT),
    overspent: over.slice(0, BUDGET_LIMIT).map(function (r) {
      return { id: r.id, name: r.name, overspend: r.overspend, currency: r.currency };
    }),
    omitted: Math.max(0, rows.length - BUDGET_LIMIT),
    caveat: '分币种不求和；无账目时 spent/overspend=null',
  };
  if (over.length > BUDGET_LIMIT) block.overspentOmitted = over.length - BUDGET_LIMIT;
  return block;
}

// 本周得分：走记分卡引擎（rev0 与旧硬编码公式逐位相等），
// 这里只做「引擎结果 → L0 既有字段」的投影，不另算一遍。
// activeDays 用引擎的 daysWithData，口径与旧 statsSum().activeDays 完全相同。
function weekBlock(w, prev) {
  const r = evaluateWeek(w.start, w.end, { elapsedDays: w.elapsedDays });
  const has = r.coverage.daysWithData > 0;
  const terms = r.terms.map(function (t) {
    return {
      metric: t.metric,
      label: t.label,
      input: t.input,
      weight: t.weight,
      contribution: t.contribution,
    };
  });
  let topTerm = null;
  if (has) {
    topTerm = terms.reduce(function (best, t) {
      return (!best || t.contribution > best.contribution) ? t : best;
    }, null);
  }
  let comparable;
  if (!has) {
    comparable = { prevWeek: false, why: '本周没有任何日聚合或事件，分数为 null，无法比较' };
  } else if (!prev || prev.activeDays === 0) {
    comparable = { prevWeek: false, why: '上周没有任何记录，没有可比对象' };
  } else {
    comparable = { prevWeek: true, why: '同一内置公式 rev 0，且两周都有记录' };
  }
  return {
    range: {
      start: dayKeyOf(w.start),
      end: dayKeyOf(w.end),
      endExclusive: true,
      days: 7,
      elapsedDays: w.elapsedDays,
    },
    score: {
      value: has ? r.value : null,
      status: has ? 'ok' : 'no-data',
      activeDays: r.coverage.daysWithData,
      formula: {
        id: r.card.id,
        rev: r.card.rev,
        author: r.card.author,
      },
      terms: terms,
      topTerm: topTerm ? { metric: topTerm.metric, label: topTerm.label, contribution: topTerm.contribution } : null,
      comparable: comparable,
    },
  };
}

function recentOf(ts) {
  const end = addDays(dayStart(ts), 1);
  const start = addDays(end, -RECENT_DAYS);
  const b = statsSum(start, end);
  const logs = state.logs || [];
  let lastTs = 0;
  logs.forEach(function (l) {
    const t = Number(l && l.time) || 0;
    if (t > lastTs) lastTs = t;
  });
  const lastEvent = lastTs ? triple(lastTs, ts) : null;
  return {
    window: { start: dayKeyOf(start), end: dayKeyOf(addDays(end, -1)) },
    status: b.activeDays ? 'ok' : 'no-events',
    activeDays: b.activeDays,
    checkins: round2(b.ck),
    progress: round2(b.p),
    vitality: round2(b.v),
    achievement: round2(b.a),
    lastEvent: lastEvent,
  };
}

function attentionOf(ts, budgetRows) {
  const items = [];
  const SEV = { high: 0, medium: 1, low: 2 };
  const KIND = { 'affair-stalled': 0, 'budget-overspend': 1, 'chore-overdue': 2, 'affair-blocked': 3 };

  (state.affairs || []).forEach(function (a) {
    if (!a || a.doneAt || a.archived) return;
    const days = daysSinceAdvanceOf(a, ts);
    const blocked = blockedByOf(a);
    if (days !== null && days >= AI_STALL_DAYS) {
      items.push({
        kind: 'affair-stalled',
        severity: 'high',
        ref: { id: String(a.id || ''), name: String(a.name || '') },
        label: '项目「' + String(a.name || '') + '」已 ' + days + ' 天没有推进',
        facts: {
          daysSinceAdvance: days,
        },
      });
      return;
    }
    if (blocked.length) {
      items.push({
        kind: 'affair-blocked',
        severity: 'medium',
        ref: { id: String(a.id || ''), name: String(a.name || '') },
        label: '项目「' + String(a.name || '') + '」推进前需要先处理预算绑定',
        facts: { daysSinceAdvance: days, blocked: blocked.map(function (x) { return x.kind; }) },
      });
    }
  });

  (state.chores || []).forEach(function (c) {
    if (!c || c.archived) return;
    const d = choreOverdueDays(c, ts);
    if (d > 0) {
      items.push({
        kind: 'chore-overdue',
        severity: d >= 7 ? 'high' : 'medium',
        ref: { id: String(c.id || ''), name: String(c.name || '') },
        label: '杂事「' + String(c.name || '') + '」已超期 ' + d + ' 天',
        facts: { overdueDays: d },
      });
    }
  });

  (budgetRows || []).forEach(function (r) {
    if (r.overspend === null || !(r.overspend > 0)) return;
    items.push({
      kind: 'budget-overspend',
      severity: 'high',
      ref: { id: r.id, name: r.name },
      label: '预算「' + r.name + '」本期超支 ' + r.overspend + ' ' + r.currency,
      facts: {
        overspend: r.overspend,
        currency: r.currency,
        periodKey: r.period.key,
      },
    });
  });

  items.sort(function (a, b) {
    const sa = SEV[a.severity] - SEV[b.severity];
    if (sa) return sa;
    const ka = KIND[a.kind] - KIND[b.kind];
    if (ka) return ka;
    const da = Number((a.facts && (a.facts.daysSinceAdvance || a.facts.overdueDays)) || 0);
    const db = Number((b.facts && (b.facts.daysSinceAdvance || b.facts.overdueDays)) || 0);
    return db - da;
  });
  const total = items.length;
  return {
    items: items.slice(0, ATTENTION_LIMIT),
    omitted: Math.max(0, total - ATTENTION_LIMIT),
    note: total
      ? (total > ATTENTION_LIMIT ? '前 ' + ATTENTION_LIMIT + ' 条，共 ' + total + ' 条' : '共 ' + total + ' 条')
      : '没有系统可判定的异常；空白不代表没有问题',
  };
}

function coverageOf(hasData, budgets) {
  const logs = state.logs || [];
  const s = state.ext && state.ext.stats;
  const daily = (s && s.daily) || {};
  const keys = Object.keys(daily).sort();
  let logFrom = 0;
  let logTo = 0;
  logs.forEach(function (l) {
    const t = Number(l && l.time) || 0;
    if (!t) return;
    if (!logFrom || t < logFrom) logFrom = t;
    if (t > logTo) logTo = t;
  });
  const periods = (state.ext && state.ext.budgets && state.ext.budgets.periods) || {};
  let periodCount = 0;
  Object.keys(periods).forEach(function (id) {
    const map = periods[id] || {};
    periodCount += Object.keys(map).length;
  });
  const spanDays = keys.length >= 2 ? (dayDiff(new Date(keys[keys.length - 1] + 'T00:00:00').getTime(), new Date(keys[0] + 'T00:00:00').getTime()) + 1) : keys.length;
  const blindSpots = [
    '没有叙事与日内时序：不记录当时在做什么、为什么',
    '缺席原因不可推断：休息、逃避、等别人都不区分',
    '日志仅最近 ' + LOG_MAX + ' 条；更早只剩按天聚合（最多 ' + STATS_KEEP_DAYS + ' 天）',
    '点态指标（停滞/超期/预算余额）只在求值那刻成立；预算只记已录入金额',
  ];
  if (!hasData) blindSpots.push('当前没有任何事件：无法描述你在做什么、进展如何、卡在哪');
  if (logs.length >= LOG_MAX) blindSpots.push('日志已满，最早的事件可能已被截断');
  if (!budgets || !budgets.categories.length) blindSpots.push('没有启用的预算分类，看不到现实花费结构');
  return {
    logs: {
      n: logs.length,
      from: logFrom ? isoOf(logFrom) : null,
      to: logTo ? isoOf(logTo) : null,
      truncated: logs.length >= LOG_MAX,
    },
    statsDays: keys.length,
    statsRange: keys.length ? { from: keys[0], to: keys[keys.length - 1] } : null,
    budgetPeriods: periodCount,
    recomputableWeeks: spanDays >= 7 ? Math.floor(spanDays / 7) : 0,
    blindSpots: blindSpots,
  };
}

// 目录：模型无法索取它不知道存在的东西，所以每层都要写清「怎么调、返回什么、多大」。
// 体积按字节给（中文 3 字节），是给模型做上下文预算用的，不是装饰。
function catalogOf() {
  return [
    {
      layer: 'L1', how: 'entities({kind})', available: true, estBytes: 14000,
      kinds: 'affair,task,chore,domain,budgetCategory,asset,product,flow,achievement,metric,loan',
    },
    { layer: 'L2', how: 'raw()', available: false, estBytes: 24000 },
    { layer: 'why', how: 'why({topic,id})', available: true, estBytes: 1400, topics: 'score,affair,rule,budget' },
  ];
}

// L0 主体：纯投影，不写 state、不读 DOM。
export function aiBrief() {
  const ts = now();
  const hasData = hasUserData();
  const w = weekInfo(ts);
  const prevStats = statsSum(addDays(w.start, -7), w.start);
  const budgetRowsAll = budgetRows(ts);
  const budgets = budgetBlock(budgetRowsAll);
  const affairs = activeAffairProjections(ts);
  const tasks = tasksFocus(ts);

  const focusAffairs = affairs.slice().sort(function (a, b) {
    const at = a.lastAdvance ? a.lastAdvance.ts : 0;
    const bt = b.lastAdvance ? b.lastAdvance.ts : 0;
    return bt - at;
  });

  let mostStalled = null;
  affairs.forEach(function (a) {
    if (a.daysSinceAdvance === null) return;
    if (!mostStalled || a.daysSinceAdvance > mostStalled.daysSinceAdvance) mostStalled = a;
  });

  const blocked = affairs.filter(function (a) { return a.blocked.length; })
    .map(function (a) {
      return { id: a.id, name: a.name, kinds: a.blocked };
    });

  const attention = attentionOf(ts, budgetRowsAll);

  return {
    schema: AI_SCHEMA,
    layer: AI_LAYER,
    generatedAt: isoOf(ts),
    stateDigest: digestOf(state),
    app: {
      name: '计分系统',
      schemaVersion: SCHEMA_VERSION,
      timezone: tzName(),
      week: {
        anchor: WEEK_ANCHOR_NAMES[1],
        key: w.key,
        range: [dayKeyOf(w.start), dayKeyOf(w.end)],
        days: 7,
        elapsedDays: w.elapsedDays,
      },
    },
    hasData: hasData,
    dataNote: dataNoteOf(hasData),
    units: UNITS,
    caveats: CAVEATS,
    rules: RULES,
    blockerKinds: BLOCKER_KINDS,
    balances: balancesOf(),
    week: weekBlock(w, prevStats),
    counts: countsOf(ts),
    recent: recentOf(ts),
    focus: {
      affairs: focusAffairs.slice(0, FOCUS_LIMIT),
      tasks: tasks.slice(0, TASK_LIMIT),
      mostStalled: mostStalled ? {
        id: mostStalled.id,
        name: mostStalled.name,
        daysSinceAdvance: mostStalled.daysSinceAdvance,
        nextStep: mostStalled.nextStep,
      } : null,
      blocked: blocked.slice(0, ATTENTION_LIMIT),
      omitted: {
        affairs: Math.max(0, affairs.length - FOCUS_LIMIT),
        tasks: Math.max(0, tasks.length - TASK_LIMIT),
      },
    },
    budgets: budgets,
    attention: attention.items,
    attentionNote: attention.note,
    coverage: coverageOf(hasData, budgets),
    catalog: catalogOf(),
    catalogNote: 'L1/why 已可用，按 catalog 调用；L2 未实现',
    howToRead: 'null=无法得知，不是 0；0=无记录≠没发生。比分数前确认 range 与 formula.rev。',
  };
}

// 唯一序列化器：window API、JSON 导出与未来的 MCP 都走这里。
export function aiSerialize(payload) {
  return JSON.stringify(payload);
}

export function aiBriefJSON() {
  return aiSerialize(aiBrief());
}

export { AI_SCHEMA, AI_LAYER, AI_STALL_DAYS, blockedByOf, daysSinceAdvanceOf };
