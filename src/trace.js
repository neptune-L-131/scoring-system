import { TRACE_KEEP } from './constants.js';
import { now, uid } from './pure.js';
import { state } from './state.js';
// trace.js —— 判定留痕（AI 透明层 L1/why 的证据底座）
//
// 为什么必须落盘：affair_stall / chore_idle / budget_remaining 这类点态指标，
// 值只在「求值那一刻」成立；事后既不能复算，也不能从流水反推。所以
// 「这条规则为什么触发」只有两种诚实做法——当时记，或者永远答不了。这里选前者。
//
// 三条硬规则：
// 1) 只记真正动钱的两处：动作流条件求值、预算惩罚。产品门槛不记（不产生流水）。
// 2) 只读影子：不做任何经济计算、不被任何判定读取，写失败也只是少一条证据。
// 3) 环形缓冲 TRACE_KEEP 条；写入与读档走同一个 normalizeTraceEntry，
//    保证「存档 → 读回」逐字等价，且被挤掉的记录能被 why 明确判定为「已丢失」。

const TRACE_KINDS = ['flow', 'budget'];
const LEAF_MAX = 12;
const PLAIN_MAX_KEYS = 24;
const PLAIN_MAX_ITEMS = 24;

// 只保留可 JSON 化的标量/浅结构：留痕是证据快照，不是任意对象仓库。
function plain(v, depth) {
  const d = depth || 0;
  if (v === null || v === undefined) return null;
  const t = typeof v;
  if (t === 'number') return isFinite(v) ? v : null;
  if (t === 'string') return v;
  if (t === 'boolean') return v;
  if (d >= 3) return null;
  if (Array.isArray(v)) {
    return v.slice(0, PLAIN_MAX_ITEMS).map(function (x) { return plain(x, d + 1); });
  }
  if (t === 'object') {
    const out = {};
    Object.keys(v).slice(0, PLAIN_MAX_KEYS).forEach(function (k) {
      out[k] = plain(v[k], d + 1);
    });
    return out;
  }
  return null;
}

function normalizeLeaf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const metric = typeof raw.metric === 'string' ? raw.metric : '';
  if (!metric) return null;
  const leaf = {
    metric: metric,
    op: typeof raw.op === 'string' ? raw.op : '>=',
    threshold: isFinite(Number(raw.threshold)) ? Number(raw.threshold) : 0,
    actual: (raw.actual === null || raw.actual === undefined || !isFinite(Number(raw.actual))) ? null : Number(raw.actual),
    pass: raw.pass === true,
  };
  if (typeof raw.label === 'string' && raw.label) leaf.label = raw.label;
  if (typeof raw.targetType === 'string' && raw.targetType) leaf.targetType = raw.targetType;
  if (typeof raw.target === 'string' && raw.target) leaf.target = raw.target;
  if (typeof raw.targetName === 'string' && raw.targetName) leaf.targetName = raw.targetName;
  if (typeof raw.range === 'string' && raw.range) leaf.range = raw.range;
  if (isFinite(Number(raw.days)) && raw.days !== null && raw.days !== undefined) leaf.days = Number(raw.days);
  if (typeof raw.note === 'string' && raw.note) leaf.note = raw.note;
  return leaf;
}

// 唯一形状定义：写入侧与读档侧共用，避免「内存里一套、存档里另一套」。
function normalizeTraceEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  const at = Number(raw.at);
  const kind = TRACE_KINDS.indexOf(raw.kind) >= 0 ? raw.kind : '';
  if (!id || !kind || !isFinite(at) || at <= 0) return null;
  const leaves = [];
  const srcLeaves = Array.isArray(raw.leaves) ? raw.leaves : [];
  for (let i = 0; i < srcLeaves.length && leaves.length < LEAF_MAX; i += 1) {
    const leaf = normalizeLeaf(srcLeaves[i]);
    if (leaf) leaves.push(leaf);
  }
  const out = {
    id: id,
    at: at,
    kind: kind,
    refId: typeof raw.refId === 'string' ? raw.refId : '',
    refName: typeof raw.refName === 'string' ? raw.refName : '',
    mode: raw.mode === 'any' ? 'any' : 'all',
    verdict: raw.verdict === true,
    leaves: leaves,
    effect: plain(raw.effect || {}, 0),
    // judged：点态判定只在「当时」成立。任何后续 why 都只能复述这条留痕。
    judged: 'point-in-time',
  };
  if (typeof raw.runKey === 'string' && raw.runKey) out.runKey = raw.runKey;
  if (typeof raw.runId === 'string' && raw.runId) out.runId = raw.runId;
  if (typeof raw.entryId === 'string' && raw.entryId) out.entryId = raw.entryId;
  if (Array.isArray(raw.ledgerIds) && raw.ledgerIds.length) {
    out.ledgerIds = raw.ledgerIds.slice(0, 8).map(function (x) { return String(x); });
  }
  return out;
}

function traceStore() {
  if (!state.ext || typeof state.ext !== 'object') state.ext = {};
  if (!Array.isArray(state.ext.traces)) state.ext.traces = [];
  return state.ext.traces;
}

function pushTrace(entry) {
  const list = traceStore();
  list.push(entry);
  if (list.length > TRACE_KEEP) list.splice(0, list.length - TRACE_KEEP);
  return entry;
}

// 读档归一：旧存档没有 traces → 空数组；坏条目丢弃；总数裁到 TRACE_KEEP。
function normalizeTraces(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  const start = Math.max(0, raw.length - TRACE_KEEP);
  for (let i = start; i < raw.length; i += 1) {
    const e = normalizeTraceEntry(raw[i]);
    if (e) out.push(e);
  }
  return out;
}

// 动作流条件求值留痕：叶子真假 + 组合方式 + 本次效果。只在「条件成立并真的执行」时写。
function recordFlowTrace(input) {
  const d = input || {};
  const flow = d.flow || {};
  const cond = d.cond || { leaves: [], mode: 'all', pass: true };
  const totals = d.totals || {};
  const effect = {
    type: 'flow-run',
    runId: String(d.runId || ''),
    trigger: String(d.trigger || ''),
    granted: Number(totals.granted) || 0,
    spent: Number(totals.spent) || 0,
    assetGranted: Number(totals.assetGranted) || 0,
    assetSpent: Number(totals.assetSpent) || 0,
    steps: Number(totals.steps) || 0,
  };
  if (d.ledgerId) effect.ledgerId = String(d.ledgerId);
  return pushTrace(normalizeTraceEntry({
    id: 'tr_' + uid(),
    at: Number(d.ts) || now(),
    kind: 'flow',
    refId: String(flow.id || ''),
    refName: String(flow.name || ''),
    mode: cond.mode,
    verdict: true,
    leaves: cond.leaves || [],
    effect: effect,
    runKey: String(d.runKey || ''),
    runId: String(d.runId || ''),
    ledgerIds: d.ledgerId ? [String(d.ledgerId)] : [],
  }));
}

// 预算惩罚留痕：规则参数 + 当时的口径输入 + 实际扣款。ratio / episode / 定额三种都记。
function recordBudgetTrace(input) {
  const d = input || {};
  const cat = d.cat || {};
  const rule = d.rule || {};
  const params = rule.params || {};
  const ctx = d.ctx || {};
  const leaves = [];
  if (params.mode === 'ratio') {
    leaves.push({
      metric: 'budget_delta_overspend', label: '本次新增超支',
      op: '>', threshold: 0, actual: Number(ctx.deltaOverspend) || 0,
      pass: (Number(ctx.deltaOverspend) || 0) > 0,
    });
  } else if (params.per === 'episode') {
    leaves.push({
      metric: 'budget_overspend_episode', label: '本次跨过超支线',
      op: 'cross', threshold: 0,
      actual: round2OrNull(ctx.overspendBefore),
      pass: !((Number(ctx.overspendBefore) || 0) > 0) && (Number(ctx.overspendAfter) || 0) > 0,
    });
  } else {
    leaves.push({
      metric: 'budget_entry_count', label: '本笔记账',
      op: '>=', threshold: 1, actual: Number(ctx.entryCountAfter) || 0, pass: true,
    });
  }
  if (isNum(ctx.overspendAfter)) {
    leaves.push({
      metric: 'budget_period_overspend', label: '本期超支',
      op: '>', threshold: 0, actual: Number(ctx.overspendAfter),
      pass: Number(ctx.overspendAfter) > 0,
    });
  }
  const effect = {
    type: 'penalty',
    ruleId: String(rule.id || ''),
    ruleKind: 'penalty',
    mode: String(params.mode || 'fixed'),
    per: String(params.per || 'entry'),
    rate: isNum(params.rate) ? Number(params.rate) : null,
    value: isNum(params.value) ? Number(params.value) : null,
    amount: Number(d.amount) || 0,
    account: String(d.account || ''),
    deltaOverspend: Number(ctx.deltaOverspend) || 0,
    waterBefore: Number(ctx.waterBefore) || 0,
    waterAfter: Number(d.waterAfter) || 0,
  };
  if (d.ledgerId) effect.ledgerId = String(d.ledgerId);
  return pushTrace(normalizeTraceEntry({
    id: 'tr_' + uid(),
    at: Number(d.ts) || now(),
    kind: 'budget',
    refId: String(cat.id || ''),
    refName: String(cat.name || ''),
    mode: 'all',
    verdict: true,
    leaves: leaves,
    effect: effect,
    entryId: String(d.entryId || ''),
    ledgerIds: d.ledgerId ? [String(d.ledgerId)] : [],
  }));
}

function isNum(v) { return v !== null && v !== undefined && isFinite(Number(v)); }
function round2OrNull(v) { return isNum(v) ? Math.round(Number(v) * 100) / 100 : null; }

// 撤销一次流运行：本次运行的留痕与产出同生共死，否则「撤回到运行前」就不成立。
function removeFlowTraces(runId) {
  const key = String(runId || '');
  if (!key) return 0;
  const list = traceStore();
  const kept = list.filter(function (t) { return !(t && t.kind === 'flow' && t.runId === key); });
  const removed = list.length - kept.length;
  if (removed) {
    list.length = 0;
    kept.forEach(function (t) { list.push(t); });
  }
  return removed;
}

// 只读查询：最新的在最前。limit 缺省 20，上限 TRACE_KEEP。
function listTraces(filter) {
  const f = filter || {};
  const kind = TRACE_KINDS.indexOf(f.kind) >= 0 ? f.kind : '';
  const refId = f.refId === undefined || f.refId === null ? '' : String(f.refId);
  const limit = Math.max(1, Math.min(TRACE_KEEP, Math.round(Number(f.limit) || 20)));
  const out = [];
  const list = traceStore();
  for (let i = list.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const t = list[i];
    if (!t) continue;
    if (kind && t.kind !== kind) continue;
    if (refId && t.refId !== refId) continue;
    out.push(t);
  }
  return out;
}

// 覆盖范围：最早的留痕时间与条数。用来说「这段证据还在不在」。
function traceCoverage() {
  const list = traceStore();
  let from = 0;
  let to = 0;
  list.forEach(function (t) {
    const at = Number(t && t.at) || 0;
    if (!at) return;
    if (!from || at < from) from = at;
    if (at > to) to = at;
  });
  return {
    n: list.length,
    cap: TRACE_KEEP,
    from: from || null,
    to: to || null,
    full: list.length >= TRACE_KEEP,
  };
}

// 某时间点是否早于留痕窗口：早于则「当时的判定留痕已被挤出」。
function traceLostBefore(ts) {
  const n = Number(ts) || 0;
  if (!n) return false;
  const cov = traceCoverage();
  if (!cov.n) return true;
  return n < cov.from;
}

export {
  TRACE_KINDS, normalizeLeaf, normalizeTraceEntry, normalizeTraces,
  recordFlowTrace, recordBudgetTrace, removeFlowTraces,
  listTraces, traceCoverage, traceLostBefore,
};
