import { AI_SCHEMA, BLOCKER_KINDS, CAVEATS, UNITS, digestOf, isoOf, triple } from './ai-common.js';
import { BUDGET_LEDGER_MAX, LOG_MAX, TRACE_KEEP } from './constants.js';
import { weekScore } from './cond-eval.js';
import { affairSteps, currencyOf, round2, round4 } from './pure.js';
import { state } from './state.js';
import { addDays, budgetBounds, dayDiff, dayKeyOf, now, weekStart } from './time.js';
import { aiEntityItems } from './ai-entities.js';
import { listTraces, traceCoverage, traceLostBefore } from './trace.js';
// ai-why.js —— AI 透明层 why：四种「为什么」（纯投影：零 DOM、零写入、不 import ledger）
//
//   score  「这个分数怎么来的」  → 逐项 input×weight + 同源重算校验 + 逐日证据
//   affair 「这个项目为什么停着」→ 上次推进、停滞天数、下一步、阻塞、证据指针
//   rule   「这条规则为什么触发」→ 读判定留痕（点态指标只能当时记）
//   budget 「这个分类为什么被罚」→ 限额/扩容/净花费/超支/水位 + 触发条目
//
// 一条硬规则：每条陈述都要带证据指针（流水 id / 账目 id / 留痕 id / 具体字段名）。
// 证据不在了就写「证据已丢失」，绝不补一段看起来合理的解释。

const TOPICS = ['score', 'affair', 'rule', 'budget'];

function str(v) { return v === undefined || v === null ? '' : String(v); }
function num(v) { return Number(v) || 0; }

function base(topic, ts) {
  return {
    schema: AI_SCHEMA,
    layer: 'why',
    topic: topic,
    generatedAt: isoOf(ts),
    stateDigest: digestOf(state),
    units: UNITS,
    caveats: CAVEATS,
    blockerKinds: BLOCKER_KINDS,
  };
}

function statsDaysIn(start, end) {
  const s = state.ext && state.ext.stats;
  const daily = (s && s.daily) || {};
  const sk = dayKeyOf(start);
  const ek = dayKeyOf(addDays(end, -1));
  const out = [];
  Object.keys(daily).sort().forEach(function (k) {
    if (k < sk || k > ek) return;
    const b = daily[k] || {};
    out.push({
      day: k,
      progress: num(b.p),
      vitality: num(b.v),
      achievement: num(b.a),
      checkins: num(b.ck),
    });
  });
  return out;
}

// ===== why.score =====
function whyScore(o, ts) {
  const isPrev = str(o.period) === 'prev';
  const start = isPrev ? addDays(weekStart(ts, 1), -7) : weekStart(ts, 1);
  const end = addDays(start, 7);
  const days = statsDaysIn(start, end);
  const has = days.length > 0;
  const b = { p: 0, v: 0, a: 0, ck: 0 };
  days.forEach(function (d) {
    b.p += d.progress; b.v += d.vitality; b.a += d.achievement; b.ck += d.checkins;
  });
  function term(metric, label, weight, input, source) {
    return {
      metric: metric,
      label: label,
      weight: weight,
      input: has ? round2(input) : null,
      contribution: has ? round2(input * weight) : null,
      source: source,
      status: has ? 'ok' : 'no-data',
    };
  }
  const range = 'stats.daily[' + dayKeyOf(start) + '..' + dayKeyOf(addDays(end, -1)) + ']';
  const terms = [
    term('progress', '进度值', 1, b.p, range + '.p'),
    term('vitality', '活力点', 0.5, b.v, range + '.v'),
    term('achievement', '成果点', 10, b.a, range + '.a'),
    term('checkins', '打卡次数', 2, b.ck, range + '.ck'),
  ];
  const sum = has ? round2(terms.reduce(function (s, t) { return s + t.contribution; }, 0)) : null;
  const raw = weekScore(start, end);
  const recomputed = round2(raw.score);
  const matches = has ? Math.abs(recomputed - num(sum)) < 0.005 : null;

  const elapsed = Math.max(0, Math.min(7, dayDiff(ts, start) + 1));
  const horizon = isPrev ? 7 : elapsed;
  const missing = [];
  for (let i = 0; i < horizon; i += 1) {
    const key = dayKeyOf(addDays(start, i));
    if (!days.some(function (d) { return d.day === key; })) missing.push(key);
  }
  const prevDays = statsDaysIn(addDays(start, -7), start);
  const comparable = !has
    ? { prevWeek: false, why: (isPrev ? '上周' : '本周') + '没有任何日聚合或事件，分数为 null，无法比较' }
    : (!prevDays.length
      ? { prevWeek: false, why: '上周没有任何记录，没有可比对象' }
      : { prevWeek: true, why: '同一内置公式 rev 0，且两周都有记录' });

  const payload = Object.assign(base('score', ts), {
    status: has ? 'ok' : 'no-data',
    period: {
      start: dayKeyOf(start),
      end: dayKeyOf(end),
      endExclusive: true,
      days: 7,
      elapsedDays: elapsed,
      kind: isPrev ? 'prev-week' : 'current-week',
    },
    formula: {
      id: 'builtin.week',
      rev: 0,
      author: 'system',
      intent: '系统内置的默认压缩：完成 > 投入 > 活跃',
      rendered: '进度值×1 + 活力点×0.5 + 成果点×10 + 打卡次数×2',
      caveat: '权重来自出厂默认，无外部依据；改公式需要新增 rev，旧周不会被覆盖',
    },
    terms: terms,
    sum: sum,
    score: sum,
    verify: {
      recomputed: has ? recomputed : null,
      matches: matches,
      source: 'cond-eval.weekScore（与页面同源）',
      note: has ? '拆解与总分同源重算；对不上会在这里报 false，而不是换一套口径' : '无数据，不做校验',
    },
    coverage: {
      daysWithData: days.length,
      missingDays: has ? missing : [],
      partial: has && missing.length > 0,
      logsTruncated: (state.logs || []).length >= LOG_MAX,
      note: '日聚合最多保留 400 天；日志只保留最近 ' + LOG_MAX + ' 条',
    },
    comparable: comparable,
    evidence: {
      type: 'daily-buckets',
      days: days.slice(0, 7).map(function (d) {
        return {
          day: d.day, progress: round2(d.progress), vitality: round2(d.vitality),
          achievement: round2(d.achievement), checkins: round2(d.checkins),
        };
      }),
      note: '每一行的 input 都等于 days 里对应字段之和，可逐日复核',
    },
  });
  if (!has) payload.reason = '窗口内没有任何日聚合：分数为 null，不是 0';
  return payload;
}

// ===== why.affair =====
function whyAffair(o, ts) {
  const id = str(o.id);
  if (!id) return Object.assign(base('affair', ts), { ok: false, reason: 'id-required', detail: 'why({topic:"affair", id}) 需要项目 id' });
  const item = aiEntityItems('affair').find(function (x) { return x.id === id; }) || null;
  if (!item) {
    return Object.assign(base('affair', ts), {
      ok: false, reason: 'not-found',
      detail: '项目不存在（可能是 id 写错，或已被删除；删除的项目可由撤销快照恢复）',
    });
  }
  const a = (state.affairs || []).find(function (x) { return x && x.id === id; }) || null;
  const steps = affairSteps(a);
  let lastDoneStep = null;
  steps.forEach(function (s) {
    if (s.doneAt && (!lastDoneStep || s.doneAt > lastDoneStep.doneAt)) lastDoneStep = s;
  });
  const startedAt = num(a.startedAt);
  const fieldEvidence = [];
  if (startedAt) fieldEvidence.push({ field: 'startedAt', at: triple(startedAt, ts) });
  if (lastDoneStep) {
    fieldEvidence.push({
      field: 'steps[' + str(lastDoneStep.stepId) + '].doneAt',
      stepId: str(lastDoneStep.stepId), text: str(lastDoneStep.text),
      at: triple(lastDoneStep.doneAt, ts),
    });
  }

  const since = item.time.daysSinceAdvance;
  const causes = [];
  if (since === null) {
    causes.push({ kind: 'never-advanced', text: '从未推进：没有 startedAt，也没有已完成步骤，停滞天数无法计算', evidence: { fields: [] } });
  } else if (item.stalled) {
    causes.push({
      kind: 'no-write',
      text: '已 ' + since + ' 天没有新的推进写入（系统只看写入，不看意图）',
      evidence: { fields: fieldEvidence.map(function (x) { return x.field; }) },
    });
  }
  item.blockedBy.forEach(function (b) {
    causes.push({
      kind: b.kind,
      text: b.ask,
      evidence: { categoryId: b.category && b.category.id, categoryName: b.category && b.category.name },
    });
  });
  if (item.nextStep && item.nextStep.plannedAt && item.nextStep.plannedAt.ts < now()) {
    causes.push({
      kind: 'next-step-overdue',
      text: '下一步「' + item.nextStep.text + '」的计划时间已过 ' + Math.max(0, dayDiff(now(), item.nextStep.plannedAt.ts)) + ' 天',
      evidence: { stepId: item.nextStep.stepId, plannedAt: item.nextStep.plannedAt.iso },
    });
  }
  if (!item.nextStep && item.status !== 'done') {
    causes.push({
      kind: 'no-open-step',
      text: '没有未完成的步骤：再推进一次会直接完成整个项目（结算到 ' + item.progress.settleAccount + '）',
      evidence: { cell: item.progress.cell, cellMax: item.progress.cellMax },
    });
  }
  if (!causes.length) {
    causes.push({ kind: 'no-signal', text: '系统没有找到可判定的停顿原因；空白不代表没有问题', evidence: {} });
  }

  return Object.assign(base('affair', ts), {
    status: 'ok',
    ref: { id: item.id, name: item.name },
    answer: {
      stalled: item.stalled,
      daysSinceAdvance: since,
      summary: item.stalled
        ? ('项目「' + item.name + '」已 ' + since + ' 天没有推进' + (item.blockedBy.length ? '，且有 ' + item.blockedBy.length + ' 个已知阻塞' : ''))
        : ('项目「' + item.name + '」' + (item.status === 'done' ? '已完成' : '未判定为停滞')),
    },
    causes: causes,
    nextStep: item.nextStep,
    progress: item.progress,
    steps: {
      total: item.steps.length,
      done: item.steps.filter(function (s) { return s.done; }).length,
      open: item.steps.filter(function (s) { return !s.done; }).map(function (s) { return { stepId: s.stepId, text: s.text, plannedAt: s.plannedAt }; }),
    },
    time: item.time,
    evidence: {
      fields: fieldEvidence,
      logs: item.evidence.logs,
      logCount: item.evidence.logCount,
      lost: item.evidence.lost,
      lostReason: item.evidence.lostReason || null,
      note: '停滞天数由 startedAt 与已完成步骤的最后时间算出；流水只保留最近 ' + LOG_MAX + ' 条',
    },
    caveat: '停滞只表示「没有写入」，无法区分在思考、在等别人、还是放弃了',
  });
}

// ===== why.rule =====
function readingOf(trace) {
  return {
    verdict: trace.verdict,
    mode: trace.mode,
    leaves: trace.leaves.map(function (l) {
      return {
        metric: l.metric,
        label: l.label || null,
        actual: l.actual,
        op: l.op,
        threshold: l.threshold,
        pass: l.pass,
        note: l.note || null,
      };
    }),
    effect: trace.effect,
  };
}

function whyRule(o, ts) {
  const id = str(o.id);
  const kind = str(o.kind) || 'flow';
  if (kind !== 'flow' && kind !== 'budget') {
    return Object.assign(base('rule', ts), { ok: false, reason: 'bad-kind', detail: 'kind 只能是 flow 或 budget' });
  }
  const cov = traceCoverage();
  const q = { kind: kind, refId: id };
  if (o.at !== undefined && o.at !== null) q.at = Number(o.at) || 0;

  let refExists = null;
  if (id) {
    if (kind === 'flow') refExists = (state.flows || []).some(function (f) { return f && f.id === id; });
    else {
      const bd = state.ext && state.ext.budgets;
      refExists = ((bd && bd.categories) || []).some(function (c) { return c && c.id === id; });
    }
    if (!refExists) {
      return Object.assign(base('rule', ts), {
        ok: false, reason: 'not-found', query: q,
        detail: kind === 'flow' ? '动作流不存在' : '预算分类不存在',
        traces: traceView(cov),
      });
    }
  }

  const list = listTraces({ kind: kind, refId: id, limit: 5 });
  if (!list.length) {
    return Object.assign(base('rule', ts), {
      status: 'no-trace',
      ok: true,
      query: q,
      replayable: false,
      reason: id
        ? '这条规则在留痕窗口内没有触发记录；留痕只记「条件成立并真的执行」的那一次'
        : '留痕窗口内没有任何该类型的判定',
      traces: traceView(cov),
      note: '点态指标（停滞/超期/预算余额）事后无法复算，所以「为什么触发」只能靠当时记录；没记录就只能说没有',
    });
  }

  const evidenceLost = q.at ? traceLostBefore(q.at) : false;
  const matches = list.map(function (tr) {
    return {
      traceId: tr.id,
      at: triple(tr.at, ts),
      ref: { id: tr.refId, name: tr.refName },
      invokedAt: tr.judged,
      replayable: false,
      reading: readingOf(tr),
      effect: tr.effect,
      hasEffect: !!(tr.effect && Object.keys(tr.effect).length),
      runKey: tr.runKey || null,
      runId: tr.runId || null,
      entryId: tr.entryId || null,
      ledgerIds: tr.ledgerIds || [],
    };
  });
  return Object.assign(base('rule', ts), {
    status: 'ok',
    ok: true,
    query: q,
    judgedAt: matches[0].at,
    replayable: false,
    evidenceLost: evidenceLost,
    evidenceLostReason: evidenceLost
      ? '询问的时间点早于最早留痕（' + (cov.from ? isoOf(cov.from) : '无') + '），当时的判定已无法还原'
      : null,
    matched: matches.length,
    matches: matches,
    traces: traceView(cov),
    note: '叶子里的 actual 是「求值当时」取到的值（点态指标事后不可复算）；这里复述的是留痕，不是重算',
  });
}

function traceView(cov) {
  return {
    n: cov.n,
    cap: TRACE_KEEP,
    from: cov.from ? isoOf(cov.from) : null,
    to: cov.to ? isoOf(cov.to) : null,
    full: cov.full,
    truncated: cov.full,
    note: '环形缓冲最多 ' + TRACE_KEEP + ' 条；被挤掉的判定永远答不了「为什么」',
  };
}

// ===== why.budget =====
function ledgerView(e, ts) {
  return {
    id: str(e.id),
    at: triple(e.ts, ts),
    amount: round4(num(e.amount)),
    currency: str(e.currency),
    source: str(e.source),
    status: str(e.status),
    note: str(e.note).slice(0, 40),
    penaltyLogIds: (e.links && Array.isArray(e.links.penaltyLogIds)) ? e.links.penaltyLogIds.slice(0, 4) : [],
    feedbackLogIds: (e.links && Array.isArray(e.links.feedbackLogIds)) ? e.links.feedbackLogIds.slice(0, 4) : [],
  };
}

function budgetOne(cat, ts) {
  const bd = state.ext && state.ext.budgets;
  const periods = (bd && bd.periods) || {};
  const ledger = (bd && Array.isArray(bd.ledger)) ? bd.ledger : [];
  const cycle = cat.cycle === 'month' ? 'month' : 'week';
  const anchor = Math.min(7, Math.max(1, Math.round(num(cat.anchor) || 1)));
  const b = budgetBounds(cycle, ts, anchor);
  const p = (periods[cat.id] || {})[b.key] || null;
  const limit = round4(num(cat.limit) + (p ? num(p.topupAmount) : 0));
  const spent = p ? round4(num(p.spent)) : null;
  const refund = p ? round4(num(p.refund)) : null;
  const net = p ? Math.max(0, round4(num(p.spent) - num(p.refund))) : null;
  const overspend = p ? Math.max(0, round4(net - limit)) : null;

  const entries = ledger.filter(function (e) {
    return e && e.categoryId === cat.id && e.periodKey === b.key && e.status === 'active';
  });
  const penaltyTraces = listTraces({ kind: 'budget', refId: cat.id, limit: 3 });
  const rules = (Array.isArray(cat.rules) ? cat.rules : []).map(function (r) {
    return {
      id: str(r.id),
      kind: str(r.kind),
      params: r.params || {},
      total: p && p.ruleTotals ? round4(num(p.ruleTotals[r.id])) : null,
      note: 'total 是本周期这条规则累计产生的虚拟点数',
    };
  });
  const lostLedger = p && num(p.spent) > 0 && entries.length === 0;
  const lostTrace = p && num(p.penaltyCharged) > 0 && penaltyTraces.length === 0;
  // 账目 → 留痕：把「这笔记账当时是哪条规则判的」直接挂回条目上
  const traceOfEntry = {};
  penaltyTraces.forEach(function (tr) {
    if (tr.entryId) traceOfEntry[tr.entryId] = tr.id;
  });
  return {
    category: { id: str(cat.id), name: str(cat.name) },
    status: p ? (overspend > 0 ? 'overspend' : 'ok') : 'no-data',
    currency: currencyOf(cat),
    cycle: cycle,
    anchor: anchor,
    period: {
      key: str(b.key),
      start: dayKeyOf(b.start),
      end: dayKeyOf(b.end),
      days: Math.max(1, dayDiff(b.end, b.start)),
    },
    numbers: {
      limit: { value: p ? limit : null, unit: 'money' },
      topup: p ? { amount: round4(num(p.topupAmount)), cost: round4(num(p.topupCost)), unit: 'money' } : null,
      spent: { value: spent, unit: 'money' },
      refund: { value: refund, unit: 'money' },
      netSpent: { value: net, unit: 'money' },
      overspend: { value: overspend, unit: 'money' },
      remaining: p ? { value: round4(limit - net), unit: 'money' } : { value: null, unit: 'money', status: 'no-data' },
      penaltyCharged: p ? { value: round4(num(p.penaltyCharged)), unit: 'vitality-or-achievement' } : null,
      penalizedOverspend: p ? { value: round4(num(p.penalizedOverspend)), unit: 'money' } : null,
    },
    answer: p
      ? (overspend > 0
        ? ('本期净花费 ' + net + ' > 限额 ' + limit + '，超支 ' + overspend + ' ' + currencyOf(cat))
        : ('本期净花费 ' + net + '，限额 ' + limit + '，未超支'))
      : '本期没有任何账目：限额与超支都是 null，不是 0',
    rules: rules,
    entries: entries.slice(-5).map(function (e) {
      const v = ledgerView(e, ts);
      v.penaltyTraceIds = traceOfEntry[e.id] ? [traceOfEntry[e.id]] : [];
      return v;
    }),
    entryCount: entries.length,
    penaltyTraces: penaltyTraces.map(function (tr) {
      return { traceId: tr.id, at: triple(tr.at, ts), leaves: tr.leaves, effect: tr.effect };
    }),
    evidenceLost: lostLedger || lostTrace,
    evidenceLostReason: lostLedger
      ? '本期有花费但账目区找不到对应条目：账目只保留最近 ' + BUDGET_LEDGER_MAX + ' 条，触发条目已丢失'
      : (lostTrace ? '本期扣过惩罚但留痕已不在（留痕只保留最近 ' + TRACE_KEEP + ' 条）' : null),
    caveat: '超支与水位是点态口径；这里的金额由账目重算，规则触发原因来自当时的留痕',
  };
}

function whyBudget(o, ts) {
  const id = str(o.id);
  const bd = state.ext && state.ext.budgets;
  const cats = (bd && Array.isArray(bd.categories)) ? bd.categories : [];
  if (id) {
    const cat = cats.find(function (c) { return c && c.id === id; }) || null;
    if (!cat) {
      return Object.assign(base('budget', ts), { ok: false, reason: 'not-found', detail: '预算分类不存在', query: { id: id } });
    }
    const one = budgetOne(cat, ts);
    return Object.assign(base('budget', ts), {
      status: one.status,
      ok: true,
      query: { id: id },
      category: one.category,
      detail: one,
      judgedAt: triple(ts, ts),
      replayable: false,
      note: '规则触发原因读判定留痕；金额由账目重算。分类锚点=' + one.anchor + '，周期=' + one.cycle,
    });
  }
  const all = cats.map(function (c) { return budgetOne(c, ts); });
  return Object.assign(base('budget', ts), {
    status: all.length ? 'ok' : 'no-data',
    ok: true,
    query: { id: '' },
    reason: all.length ? null : '没有任何预算分类：这里没有材料，不是零花费',
    categories: all,
    judgedAt: triple(ts, ts),
    replayable: false,
    note: '不指定 id 时按分类逐个给；分币种不求和',
  });
}

// ===== 入口 =====
function aiWhy(opts) {
  const o = (opts && typeof opts === 'object' && !Array.isArray(opts)) ? opts : {};
  const ts = now();
  const topic = str(o.topic);
  if (TOPICS.indexOf(topic) < 0) {
    return {
      schema: AI_SCHEMA, layer: 'why', ok: false, reason: 'unknown-topic',
      detail: 'topic 必须是：' + TOPICS.join(' / '),
      topics: TOPICS, generatedAt: isoOf(ts),
    };
  }
  if (topic === 'score') return whyScore(o, ts);
  if (topic === 'affair') return whyAffair(o, ts);
  if (topic === 'rule') return whyRule(o, ts);
  return whyBudget(o, ts);
}

export { TOPICS, aiWhy };
