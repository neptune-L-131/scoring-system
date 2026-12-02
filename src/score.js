import { SCORECARD_MAX_ITEMS, SCORECARD_MAX_TERMS, SCORECARD_VERSION, SCORECARD_WEEK_KEEP, SCORE_ABS_MAX, SCORE_EXTREME_INPUT, SCORE_FREEZE_LOOKBACK } from './constants.js';
import { choreIsCyclic } from './chore-cycle.js';
import { eachStatsBucket } from './cond-eval.js';
import { currencyOf, round2, round4 } from './pure.js';
import { state } from './state.js';
import { addDays, budgetBounds, dayKeyOf, now, weekStart } from './time.js';
// score.js —— 记分卡引擎（本周得分的唯一计算口径）
//
// 为什么是记分卡而不是表达式语言：一行一个「指标 × 权重」，词表封闭、聚合只有 4 种，
// 没有四则运算树、没有变量、没有函数、没有 eval。校验是静态的（字段级），
// 所以「AI 改公式」的最坏后果是口径偏差，不是执行任意代码。
//
// 三条硬规则：
// 1) 得分不参与经济：不写 state.scores、不进 COND_METRIC_KEYS、不 import ledger、不发点。
// 2) 空数据是 null 不是 0：窗口内没有任何日聚合 → value:null、status:'no-data'。
// 3) rev0 与旧 weekScore 逐位相等：内部累加顺序与浮点运算顺序完全沿用
//    `prog + vit*0.5 + ach*10 + ck*2`，因此 raw 可以直接与 weekScore().score 做 === 比较。
//
// 两个数必须分清：
//   raw   —— 未舍入的累加（Σ 输入 × 权重），是「等价性」的口径，与旧公式逐位相同；
//   value —— 账单口径：每行先四舍五入到 2 位，再求和再舍入（用户看到的表格必须能加得上）。
// rev0 的 value 与 raw 在 2 位小数的日桶数据上恒等；L0 的 week.score 用 value。

// ===== 词表（A 类：窗口可复算）=====
// bucket:true 表示指标来自 stats.daily 的标量，支持 days_met / max_day；
// bucket:false 表示按实体字段在窗口内计数，只支持 sum / per_day。
const SCORE_METRICS = {
  progress: { label: '进度值', unit: 'progress', scalar: 'p', bucket: true, source: 'stats.daily.p', caveat: '净额；按曲线发放，不等于完成度' },
  vitality: { label: '活力点', unit: 'vitality', scalar: 'v', bucket: true, source: 'stats.daily.v', caveat: '含消费扣减，可为负' },
  achievement: { label: '成果点', unit: 'achievement', scalar: 'a', bucket: true, source: 'stats.daily.a', caveat: '里程碑/项目/奖励混在一起' },
  checkins: { label: '打卡次数', unit: 'count', scalar: 'ck', bucket: true, source: 'stats.daily.ck', caveat: '只数成功提交' },
  invest: { label: '打卡花费', unit: 'vitality', scalar: 'inv', bucket: true, source: 'stats.daily.inv', caveat: '名为投资，实为打卡定价' },
  consume: { label: '商店消费', unit: 'vitality', scalar: 'cons', bucket: true, source: 'stats.daily.cons', caveat: '只含活力点支付' },
  new_tasks: { label: '新建任务', unit: 'count', bucket: false, source: 'task.createdAt', caveat: '不代表完成' },
  new_domains: { label: '新建领域', unit: 'count', bucket: false, source: 'domain.createdAt', caveat: '罕见' },
  affair_completed: { label: '完成项目', unit: 'count', bucket: false, source: 'affair.doneAt', caveat: '只数完成，不数推进' },
  affair_steps: { label: '完成步骤', unit: 'count', bucket: false, source: 'step.doneAt', caveat: '委派步骤也算' },
  chore_completed: { label: '完成杂事', unit: 'count', bucket: false, source: 'chore.history', caveat: '循环杂事逐条计' },
  budget_spent: { label: '预算花费', unit: 'money', bucket: false, source: 'budgets.periods', caveat: '分类锚点不同则不可合并；多币种为 null' },
  budget_overspend: { label: '预算超支', unit: 'money', bucket: false, source: 'budgets.periods', caveat: '只算惩罚水位口径' },
};
const SCORE_METRIC_KEYS = Object.keys(SCORE_METRICS);
// 聚合只有 4 种（每个都有中文名，不需要学）
const SCORE_AGGS = ['sum', 'per_day', 'days_met', 'max_day'];
const SCORE_AGG_NAMES = { sum: '合计', per_day: '日均', days_met: '达标天数', max_day: '单日最高' };
const DAY_AGGS = ['days_met', 'max_day'];
const OPS = ['>=', '>', '<=', '<', '==', '!='];

// ===== rev0：现行硬编码公式的记分卡形态 =====
// 内容等于 `进度值×1 + 活力点×0.5 + 成果点×10 + 打卡次数×2`。
// round=2 而不是设计稿示例里的 1：L0 的账单一直按 2 位小数展示，改成 1 会改变首屏数字。
const REV0_TERMS = [
  { metric: 'progress', weight: 1, agg: 'sum' },
  { metric: 'vitality', weight: 0.5, agg: 'sum' },
  { metric: 'achievement', weight: 10, agg: 'sum' },
  { metric: 'checkins', weight: 2, agg: 'sum' },
];
const REV0_INTENT = '系统内置的默认压缩：完成 > 投入 > 活跃；权重来自出厂默认，无外部依据';

function rev0Rev() {
  return {
    rev: 0,
    author: 'system',
    intent: REV0_INTENT,
    window: { kind: 'week', anchor: 1 },
    terms: REV0_TERMS.map(function (t) { return { metric: t.metric, weight: t.weight, agg: t.agg }; }),
    round: 2,
    cap: null,
    createdAt: 0,
  };
}

// ===== 形状归一 =====
function normalizeCap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hasMin = raw.min !== undefined && raw.min !== null && isFinite(Number(raw.min));
  const hasMax = raw.max !== undefined && raw.max !== null && isFinite(Number(raw.max));
  if (!hasMin && !hasMax) return null;
  const out = {};
  if (hasMin) out.min = Number(raw.min);
  if (hasMax) out.max = Number(raw.max);
  if (out.min !== undefined && out.max !== undefined && out.min > out.max) return null;
  return out;
}

function normalizeTerm(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const metric = typeof raw.metric === 'string' ? raw.metric : '';
  if (!SCORE_METRICS[metric]) return null;
  const weight = Number(raw.weight);
  if (!isFinite(weight) || weight === 0 || weight < -100 || weight > 100) return null;
  const agg = SCORE_AGGS.indexOf(raw.agg) >= 0 ? raw.agg : 'sum';
  const out = { metric: metric, weight: weight, agg: agg };
  const cap = normalizeCap(raw.cap);
  if (cap) out.cap = cap;
  if (agg === 'days_met') {
    const atLeast = Number(raw.atLeast);
    out.atLeast = isFinite(atLeast) ? atLeast : 1;
  }
  if (typeof raw.note === 'string' && raw.note) out.note = raw.note.slice(0, 120);
  return out;
}

// 一个 rev 就是「可求值的记分卡」。写入侧与读档侧共用这一个形状定义。
function normalizeScorecardRev(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const terms = [];
  const src = Array.isArray(raw.terms) ? raw.terms : [];
  for (let i = 0; i < src.length && terms.length < SCORECARD_MAX_TERMS; i += 1) {
    const t = normalizeTerm(src[i]);
    if (t) terms.push(t);
  }
  if (!terms.length) return null;
  const rev = Math.max(0, Math.round(Number(raw.rev) || 0));
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 64) : 'builtin.week',
    name: typeof raw.name === 'string' && raw.name ? raw.name.slice(0, 40) : '本周得分',
    rev: rev,
    author: raw.author === 'user' ? 'user' : (raw.author === 'ai' ? 'ai' : 'system'),
    intent: typeof raw.intent === 'string' ? raw.intent.slice(0, 200) : '',
    window: { kind: 'week', anchor: 1 },
    terms: terms,
    round: 2,
    cap: normalizeCap(raw.cap),
    createdAt: Number(raw.createdAt) || 0,
  };
}

function rev0Card() {
  return normalizeScorecardRev(Object.assign({ id: 'builtin.week', name: '本周得分' }, rev0Rev()));
}

function normalizeWeekRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = Number(raw.r);
  const s = Number(raw.s);
  const c = Number(raw.c);
  if (!isFinite(r) || r < 0 || !isFinite(s)) return null;
  const t = [];
  const src = Array.isArray(raw.t) ? raw.t : [];
  for (let i = 0; i < src.length && i < SCORECARD_MAX_TERMS; i += 1) {
    const v = Number(src[i]);
    t.push(isFinite(v) ? round2(v) : 0);
  }
  return { r: Math.round(r), t: t, s: round2(s), c: Math.max(0, Math.min(7, Math.round(c) || 0)) };
}

const WEEK_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeWeekMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const keys = Object.keys(raw).filter(function (k) { return WEEK_KEY_RE.test(k); }).sort();
  const start = Math.max(0, keys.length - SCORECARD_WEEK_KEEP);
  for (let i = start; i < keys.length; i += 1) {
    const rec = normalizeWeekRecord(raw[keys[i]]);
    if (rec) out[keys[i]] = rec;
  }
  return out;
}

function normalizeScoreItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 64) : '';
  if (!id) return null;
  const name = typeof raw.name === 'string' && raw.name ? raw.name.slice(0, 40) : '本周得分';
  const revs = [];
  const seen = {};
  (Array.isArray(raw.revs) ? raw.revs : []).forEach(function (r) {
    const n = normalizeScorecardRev(Object.assign({ id: id, name: name }, r));
    if (!n || seen[n.rev]) return;
    seen[n.rev] = true;
    revs.push(n);
  });
  revs.sort(function (a, b) { return a.rev - b.rev; });
  if (!revs.length) return null;
  return { id: id, name: name, revs: revs };
}

// ===== 存储形状（state.ext.scorecards）=====
function defaultScorecards() {
  return {
    v: SCORECARD_VERSION,
    active: 'builtin.week',
    items: [{ id: 'builtin.week', name: '本周得分', revs: [normalizeScorecardRev(Object.assign({ id: 'builtin.week', name: '本周得分' }, rev0Rev()))] }],
    weeks: {},
  };
}

// 归一化永远保证：内置 rev0 存在（否则「所有历史都能按同一口径重算」这个地基就没了）。
function normalizeScorecards(raw) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const items = [];
  const seenId = {};
  (Array.isArray(src.items) ? src.items : []).forEach(function (it) {
    if (items.length >= SCORECARD_MAX_ITEMS) return;
    const n = normalizeScoreItem(it);
    if (!n || seenId[n.id]) return;
    seenId[n.id] = true;
    items.push(n);
  });
  let base = items.find(function (x) { return x.id === 'builtin.week'; }) || null;
  if (!base) {
    base = normalizeScoreItem({ id: 'builtin.week', name: '本周得分', revs: [rev0Rev()] });
    items.unshift(base);
  } else if (!base.revs.some(function (r) { return r.rev === 0; })) {
    base.revs.unshift(normalizeScorecardRev(Object.assign({ id: 'builtin.week', name: '本周得分' }, rev0Rev())));
  }
  const ids = {};
  items.forEach(function (x) { ids[x.id] = true; });
  const active = (typeof src.active === 'string' && ids[src.active]) ? src.active : 'builtin.week';
  const weeks = {};
  const srcWeeks = (src.weeks && typeof src.weeks === 'object' && !Array.isArray(src.weeks)) ? src.weeks : {};
  Object.keys(srcWeeks).forEach(function (cid) {
    if (!ids[cid]) return;
    const map = normalizeWeekMap(srcWeeks[cid]);
    if (Object.keys(map).length) weeks[cid] = map;
  });
  return { v: SCORECARD_VERSION, active: active, items: items, weeks: weeks };
}

function scorecardStore() {
  if (!state.ext || typeof state.ext !== 'object') state.ext = {};
  let sc = state.ext.scorecards;
  if (!sc || typeof sc !== 'object' || !Array.isArray(sc.items) || !sc.items.length) {
    sc = defaultScorecards();
    state.ext.scorecards = sc;
  }
  if (!sc.weeks || typeof sc.weeks !== 'object' || Array.isArray(sc.weeks)) sc.weeks = {};
  return sc;
}

// 当前生效的卡（只读）：没有存储时就是内置 rev0，因此空库也有确定的分数口径。
function activeScorecard() {
  const sc = state.ext && state.ext.scorecards;
  if (!sc || typeof sc !== 'object' || !Array.isArray(sc.items) || !sc.items.length) return rev0Card();
  const id = typeof sc.active === 'string' ? sc.active : 'builtin.week';
  const item = sc.items.find(function (x) { return x && x.id === id; }) || null;
  if (!item || !Array.isArray(item.revs) || !item.revs.length) return rev0Card();
  // 取 rev 最大的那一版（不依赖数组顺序）；写入口只追加，读入口不该假设顺序
  let last = item.revs[0];
  item.revs.forEach(function (r) { if (r && Number(r.rev) >= Number(last.rev)) last = r; });
  const card = normalizeScorecardRev(Object.assign({ id: item.id, name: item.name }, last));
  return card || rev0Card();
}

// ===== 读取侧（可枚举 / 指定卡 / 版本历史）=====
// 只读：没有存储时按内置 rev0 回答，绝不因为「看一眼」就创建 state.ext.scorecards。
function readScorecards() {
  const sc = state.ext && state.ext.scorecards;
  if (!sc || typeof sc !== 'object' || !Array.isArray(sc.items) || !sc.items.length) return null;
  return sc;
}

function latestRevOf(item) {
  const revs = (item && Array.isArray(item.revs)) ? item.revs : [];
  let last = null;
  revs.forEach(function (r) { if (r && (!last || Number(r.rev) >= Number(last.rev))) last = r; });
  return last;
}

function newCardId(items) {
  const used = {};
  (items || []).forEach(function (x) { if (x && x.id) used[x.id] = true; });
  let i = 1;
  let id = 'sf_' + i;
  while (used[id]) { i += 1; id = 'sf_' + i; }
  return id;
}

// 指定 id 的当前生效版（只读）。builtin.week 在没有存储时也能取到 rev0。
function scorecardOf(cardId) {
  const id = String(cardId || '');
  const sc = readScorecards();
  if (!sc) return id === 'builtin.week' || !id ? rev0Card() : null;
  const item = sc.items.find(function (x) { return x && x.id === id; }) || null;
  if (!item) return null;
  const last = latestRevOf(item);
  if (!last) return null;
  return normalizeScorecardRev(Object.assign({ id: item.id, name: item.name }, last)) || null;
}

function scorecardList() {
  const sc = readScorecards();
  if (!sc) return [{ id: 'builtin.week', name: '本周得分', rev: 0, revCount: 1, author: 'system', isActive: true }];
  const active = (typeof sc.active === 'string' && sc.active) ? sc.active : 'builtin.week';
  return sc.items.map(function (item) {
    const last = latestRevOf(item);
    return {
      id: item.id,
      name: item.name || (last && last.name) || '本周得分',
      rev: last ? Math.max(0, Math.round(Number(last.rev) || 0)) : 0,
      revCount: Array.isArray(item.revs) ? item.revs.length : 0,
      author: last && last.author ? last.author : 'system',
      isActive: item.id === active,
    };
  });
}

function scorecardHistory(cardId) {
  const sc = readScorecards();
  if (!sc) {
    if (cardId && cardId !== 'builtin.week') return [];
    return [{ rev: 0, author: 'system', intent: REV0_INTENT, terms: REV0_TERMS.length, createdAt: 0, current: true }];
  }
  const item = sc.items.find(function (x) { return x && x.id === cardId; }) || null;
  if (!item) return [];
  const last = latestRevOf(item);
  const maxRev = last ? Math.max(0, Math.round(Number(last.rev) || 0)) : -1;
  const revs = (Array.isArray(item.revs) ? item.revs : []).slice().sort(function (a, b) {
    return Number(a && a.rev) - Number(b && b.rev);
  });
  return revs.map(function (r) {
    const n = normalizeScorecardRev(Object.assign({ id: item.id, name: item.name }, r));
    if (!n) return null;
    return { rev: n.rev, author: n.author, intent: n.intent, terms: n.terms.length, createdAt: n.createdAt, current: n.rev === maxRev };
  }).filter(Boolean);
}

function scoreFail(code, message, extra) {
  return Object.assign({ ok: false, code: code, message: message }, extra || {});
}

// ===== 写入侧（保存前一律 validateScorecard；失败不改 state）=====
// 新建一张卡：占一个名额（总上限 SCORECARD_MAX_ITEMS，含内置卡），成功后自动切为当前卡。
function createScorecard(raw) {
  const r = raw || {};
  const sc = readScorecards();
  const count = sc ? sc.items.length : 1;
  if (count >= SCORECARD_MAX_ITEMS) {
    return scoreFail('SCORECARD_LIMIT', '最多 ' + SCORECARD_MAX_ITEMS + ' 张记分卡（含内置卡），当前已有 ' + count + ' 张；请先删除不需要的卡');
  }
  const name = String(r.name === null || r.name === undefined ? '' : r.name).trim();
  if (!name) return scoreFail('SCORECARD_NAME_REQUIRED', '请填写记分卡名称');
  if (name.length > 40) return scoreFail('SCORECARD_NAME_TOO_LONG', '记分卡名称最多 40 个字符');
  const v = validateScorecard(r);
  if (!v.ok) return scoreFail('SCORECARD_INVALID', '保存被拒绝：' + v.errors[0], { errors: v.errors });
  const store = scorecardStore();
  const id = newCardId(store.items);
  const card = normalizeScorecardRev({
    id: id, name: name, rev: 1, author: 'user', intent: r.intent,
    terms: r.terms, round: 2, cap: r.cap, createdAt: now(),
  });
  if (!card) return scoreFail('SCORECARD_INVALID', '保存被拒绝：记分卡形状不合法');
  store.items.push({ id: id, name: name, revs: [card] });
  store.active = id;
  return { ok: true, card: card, rev: card.rev, message: '已新建记分卡「' + name + '」（第 1 版）并切换为当前口径' };
}

// 给一张卡追加新版本（旧版本永久保留）。baseRev 用于 CAS：与当前最大 rev 不一致即拒绝。
function saveScorecardRev(cardId, raw, opts) {
  const r = raw || {};
  const o = opts || {};
  const sc = readScorecards();
  const item = sc ? sc.items.find(function (x) { return x && x.id === cardId; }) : null;
  if (!item) return scoreFail('SCORECARD_NOT_FOUND', '记分卡不存在或已被删除');
  const last = latestRevOf(item);
  const curRev = last ? Math.max(0, Math.round(Number(last.rev) || 0)) : 0;
  if (o.baseRev !== undefined && o.baseRev !== null && Number(o.baseRev) !== curRev) {
    return scoreFail('SCORECARD_STALE', '公式已被修改（当前第 ' + curRev + ' 版），请重新打开编辑', { rev: curRev });
  }
  const name = String(r.name === null || r.name === undefined ? '' : r.name).trim() || item.name || '本周得分';
  if (name.length > 40) return scoreFail('SCORECARD_NAME_TOO_LONG', '记分卡名称最多 40 个字符');
  const v = validateScorecard(r);
  if (!v.ok) return scoreFail('SCORECARD_INVALID', '保存被拒绝：' + v.errors[0], { errors: v.errors });
  const card = normalizeScorecardRev({
    id: item.id, name: name, rev: curRev + 1, author: 'user', intent: r.intent,
    terms: r.terms, round: 2, cap: r.cap, createdAt: now(),
  });
  if (!card) return scoreFail('SCORECARD_INVALID', '保存被拒绝：记分卡形状不合法');
  item.name = name;
  item.revs.push(card);
  item.revs.sort(function (a, b) { return Number(a && a.rev) - Number(b && b.rev); });
  return { ok: true, card: card, rev: card.rev, message: '已保存「' + name + '」第 ' + card.rev + ' 版' };
}

// 切换当前使用的卡（不改任何历史与冻结值）。
function setActiveScorecard(cardId) {
  const id = String(cardId || '');
  const sc = readScorecards();
  if (!sc) {
    if (id === 'builtin.week' || !id) return { ok: true, id: 'builtin.week', message: '当前只有内置卡「本周得分」' };
    return scoreFail('SCORECARD_NOT_FOUND', '记分卡不存在');
  }
  const item = sc.items.find(function (x) { return x && x.id === id; }) || null;
  if (!item) return scoreFail('SCORECARD_NOT_FOUND', '记分卡不存在');
  sc.active = id;
  return { ok: true, id: id, message: '已切换到「' + (item.name || id) + '」' };
}

// ===== 取值 =====
function countEventsInWindow(start, end) {
  let n = 0;
  (state.logs || []).forEach(function (l) {
    if (l && inWindow(l.time, start, end)) n += 1;
  });
  return n;
}

// 实体计数：n>0 一定是事实；n=0 时只有在窗口内确实有材料（日桶或流水）才算「0 是事实」，
// 空库必须返回 null（设计 §3.3-2），否则「本周完成 0 个项目」会被读成「表现差」。
function entityCount(n, ctx) {
  if (n > 0) return { value: n, status: 'ok', note: null };
  if (ctx.bucketCount > 0 || ctx.events > 0) return { value: 0, status: 'ok', note: null };
  return { value: null, status: 'no-data', note: '窗口内没有任何日聚合或事件' };
}

function bucketContext(start, end, elapsedDays) {
  const keys = [];
  let count = 0;
  eachStatsBucket(start, end, function (b, k) { count += 1; keys.push(k); });
  const horizon = Math.max(1, Math.min(7, Math.round(Number(elapsedDays) || 7)));
  const seriesCache = {};
  const ctx = {
    start: start,
    end: end,
    elapsedDays: horizon,
    bucketCount: count,
    // 空库判定用：窗口内是否有任何流水。只用于把「实体计数 0」区分为
    // 「事实是 0」还是「根本没有材料」，不参与任何金额/分数累加。
    events: countEventsInWindow(start, end),
    keys: keys,
    series: function (scalar) {
      if (seriesCache[scalar]) return seriesCache[scalar];
      const out = [];
      eachStatsBucket(start, end, function (b) { out.push(Number(b[scalar]) || 0); });
      seriesCache[scalar] = out;
      return out;
    },
    sum: function (scalar) {
      let v = 0;
      eachStatsBucket(start, end, function (b) { v += Number(b[scalar]) || 0; });
      return v;
    },
    missingDays: function () {
      const out = [];
      for (let i = 0; i < horizon; i += 1) {
        const key = dayKeyOf(addDays(start, i));
        if (keys.indexOf(key) < 0) out.push(key);
      }
      return out;
    },
  };
  return ctx;
}

function inWindow(ts, start, end) {
  const t = Number(ts) || 0;
  return t >= start && t < end;
}

// 预算聚合：多币种不求和（null + mixed）；分类锚点/周期与窗口不一致时标 partial。
function budgetTotals(start, end) {
  const bd = state.ext && state.ext.budgets;
  const cats = (bd && Array.isArray(bd.categories)) ? bd.categories : [];
  const enabled = cats.filter(function (c) { return c && c.enabled !== false; });
  if (!enabled.length) return { status: 'no-data', value: null, overspend: null, note: '没有启用的预算分类' };
  const curs = {};
  enabled.forEach(function (c) { curs[currencyOf(c)] = true; });
  if (Object.keys(curs).length > 1) {
    return { status: 'mixed', value: null, overspend: null, note: '启用的预算分类跨币种，金额不可加总' };
  }
  let spent = 0;
  let over = 0;
  let anyPeriod = false;
  let mismatch = false;
  enabled.forEach(function (c) {
    const cycle = c.cycle === 'month' ? 'month' : 'week';
    const anchor = Math.min(7, Math.max(1, Math.round(Number(c.anchor) || 1)));
    if (cycle !== 'week' || anchor !== 1) mismatch = true;
    const b = budgetBounds(cycle, start, anchor);
    const map = (bd.periods && bd.periods[c.id]) || null;
    const p = map ? (map[b.key] || null) : null;
    if (!p) return;
    anyPeriod = true;
    const net = Math.max(0, round4((Number(p.spent) || 0) - (Number(p.refund) || 0)));
    const limit = round4((Number(c.limit) || 0) + (Number(p.topupAmount) || 0));
    spent += net;
    over += Math.max(0, round4(net - limit));
  });
  if (!anyPeriod) return { status: 'no-data', value: null, overspend: null, note: '本期没有任何预算账目' };
  return {
    status: mismatch ? 'partial' : 'ok',
    value: round2(spent),
    overspend: round2(over),
    note: mismatch ? '启用分类的周期/锚点与本周不同步，只能作为近似' : null,
  };
}

// 单个指标在窗口内的取值。返回 {value,status,note}，value 为 null 表示「不知道」。
function metricValue(term, ctx) {
  const meta = SCORE_METRICS[term.metric];
  const agg = term.agg || 'sum';
  if (meta.bucket) {
    if (!ctx.bucketCount) return { value: null, status: 'no-data', note: '窗口内没有任何日聚合' };
    if (agg === 'days_met') {
      const atLeast = isFinite(Number(term.atLeast)) ? Number(term.atLeast) : 1;
      const n = ctx.series(meta.scalar).filter(function (x) { return x >= atLeast; }).length;
      return { value: n, status: 'ok', note: null };
    }
    if (agg === 'max_day') {
      const s = ctx.series(meta.scalar);
      return { value: s.length ? Math.max.apply(null, s) : 0, status: 'ok', note: null };
    }
    const total = ctx.sum(meta.scalar);
    if (agg === 'per_day') {
      const denom = Math.max(1, ctx.elapsedDays);
      return { value: total / denom, status: 'ok', note: null };
    }
    return { value: total, status: 'ok', note: null };
  }
  // 实体计数类：有材料时 0 是事实；空库返回 null（见 entityCount）
  if (term.metric === 'new_tasks') {
    return entityCount((state.tasks || []).filter(function (t) { return t && inWindow(t.createdAt, ctx.start, ctx.end); }).length, ctx);
  }
  if (term.metric === 'new_domains') {
    return entityCount((state.domains || []).filter(function (d) { return d && inWindow(d.createdAt, ctx.start, ctx.end); }).length, ctx);
  }
  if (term.metric === 'affair_completed') {
    return entityCount((state.affairs || []).filter(function (a) { return a && inWindow(a.doneAt, ctx.start, ctx.end); }).length, ctx);
  }
  if (term.metric === 'affair_steps') {
    let n = 0;
    (state.affairs || []).forEach(function (a) {
      ((a && a.steps) || []).forEach(function (s) {
        if (s && s.text && inWindow(s.doneAt, ctx.start, ctx.end)) n += 1;
      });
    });
    return entityCount(n, ctx);
  }
  if (term.metric === 'chore_completed') {
    // 与 cond-eval.choreWindowValue 同口径：循环杂事按 history 逐条计，一次性用 doneAt
    let n = 0;
    (state.chores || []).forEach(function (c) {
      if (!c) return;
      if (choreIsCyclic(c)) {
        (Array.isArray(c.history) ? c.history : []).forEach(function (e) {
          if (!e || !Number(e.due)) return;
          const t = Number(e.ts) || 0;
          if (t > 0 && inWindow(t, ctx.start, ctx.end)) n += 1;
        });
        return;
      }
      if (inWindow(c.doneAt, ctx.start, ctx.end)) n += 1;
    });
    return entityCount(n, ctx);
  }
  const bt = budgetTotals(ctx.start, ctx.end);
  if (term.metric === 'budget_spent') {
    return { value: bt.status === 'no-data' ? null : bt.value, status: bt.status, note: bt.note };
  }
  if (term.metric === 'budget_overspend') {
    return { value: bt.status === 'no-data' ? null : bt.overspend, status: bt.status, note: bt.note };
  }
  return { value: null, status: 'unsupported', note: '指标不在词表内' };
}

function clampContribution(v, cap) {
  if (!cap) return v;
  if (cap.min !== undefined && v < cap.min) return cap.min;
  if (cap.max !== undefined && v > cap.max) return cap.max;
  return v;
}

function evaluateTerm(term, ctx) {
  const meta = SCORE_METRICS[term.metric];
  const mv = metricValue(term, ctx);
  const base = {
    metric: term.metric,
    label: meta.label,
    weight: term.weight,
    agg: term.agg,
    source: meta.source,
    caveat: meta.caveat,
  };
  if (mv.value === null) {
    return Object.assign(base, { input: null, contribution: null, status: mv.status, note: mv.note || term.note || null });
  }
  const rawContribution = clampContribution(mv.value * term.weight, term.cap);
  return Object.assign(base, {
    input: round2(mv.value),
    contribution: round2(rawContribution),
    rawContribution: rawContribution,
    status: mv.status,
    note: term.note || mv.note || null,
  });
}

// 求值：同一 state + 同一窗口 → 同一结果；内部不读 now()（窗口与 elapsedDays 由调用方给）。
function evaluateScorecard(card, start, end, opts) {
  const o = opts || {};
  const c = normalizeScorecardRev(card);
  if (!c) {
    return {
      ok: false, status: 'invalid', value: null, raw: null, terms: [],
      coverage: { daysWithData: 0, missingDays: [], partial: false, elapsedDays: 0 },
      card: null, reason: '记分卡不合法：至少需要一行合法指标',
    };
  }
  const ctx = bucketContext(start, end, o.elapsedDays);
  const terms = c.terms.map(function (t) { return evaluateTerm(t, ctx); });
  const known = terms.filter(function (t) { return t.input !== null; });
  let value = null;
  // raw 是未舍入的累加器：没有任何已知行时是 0（空集之和），
  // 这样 rev0 的 raw 与旧 weekScore().score 在空库上也逐位相等（都是 0）。
  let raw = 0;
  if (known.length) {
    value = round2(terms.reduce(function (s, t) { return s + (t.contribution || 0); }, 0));
    raw = terms.reduce(function (s, t) { return s + (t.rawContribution || 0); }, 0);
    if (c.cap) {
      value = round2(clampContribution(value, c.cap));
      raw = clampContribution(raw, c.cap);
    }
  }
  let status = 'ok';
  if (!known.length) status = 'no-data';
  else if (known.length < terms.length || terms.some(function (t) { return t.status === 'partial'; })) status = 'partial';
  const finite = value === null || (isFinite(value) && Math.abs(value) <= SCORE_ABS_MAX);
  if (!finite) {
    return {
      ok: false, status: 'invalid', value: null, raw: null, terms: terms,
      coverage: { daysWithData: ctx.bucketCount, missingDays: [], partial: false, elapsedDays: ctx.elapsedDays },
      card: c, reason: '结果超出 |score| ≤ ' + SCORE_ABS_MAX,
    };
  }
  const missing = ctx.missingDays();
  return {
    ok: true,
    status: status,
    value: value,
    raw: raw,
    terms: terms,
    coverage: {
      daysWithData: ctx.bucketCount,
      days: 7,
      elapsedDays: ctx.elapsedDays,
      missingDays: missing,
      partial: ctx.bucketCount > 0 && missing.length > 0,
    },
    card: {
      id: c.id, name: c.name, rev: c.rev, author: c.author,
      intent: c.intent, round: c.round, cap: c.cap,
      window: c.window,
    },
  };
}

// L0 / 页面用的默认入口：当前生效的卡 + 指定窗口。
function evaluateWeek(start, end, opts) {
  return evaluateScorecard(activeScorecard(), start, end, opts);
}

// ===== 静态校验（保存前跑一遍，失败即拒绝并给可读理由）=====
function capKeyOf(cap) {
  if (!cap || typeof cap !== 'object') return '';
  return 'c' + (cap.min === undefined ? '' : cap.min) + ':' + (cap.max === undefined ? '' : cap.max);
}

// V7：三组 fixture（空/全零、全 1、极端正负交替）干跑同一套算术，任何一组非有限或越界即拒绝。
function fixtureCheck(terms) {
  const errors = [];
  const fixtures = [
    new Array(terms.length).fill(0),
    new Array(terms.length).fill(1),
    terms.map(function (t, i) { return (i % 2 ? -1 : 1) * SCORE_EXTREME_INPUT; }),
  ];
  fixtures.forEach(function (inputs, idx) {
    let sum = 0;
    terms.forEach(function (t, i) {
      const w = Number(t && t.weight);
      if (!isFinite(w)) return;
      sum += clampContribution(Number(inputs[i]) * w, t && t.cap);
    });
    if (!isFinite(sum)) errors.push('V7 第 ' + (idx + 1) + ' 组 fixture 结果不是有限数');
    else if (Math.abs(sum) > SCORE_ABS_MAX) errors.push('V7 第 ' + (idx + 1) + ' 组 fixture 结果超出 |score| ≤ ' + SCORE_ABS_MAX);
  });
  return errors;
}

function validateScorecard(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['记分卡必须是对象'] };
  const terms = Array.isArray(raw.terms) ? raw.terms : null;
  if (!terms || !terms.length) errors.push('V2 至少需要 1 行');
  if (terms && terms.length > SCORECARD_MAX_TERMS) errors.push('V2 最多 ' + SCORECARD_MAX_TERMS + ' 行');
  const seen = {};
  (terms || []).forEach(function (t, i) {
    const n = '第 ' + (i + 1) + ' 行：';
    if (!t || typeof t !== 'object' || Array.isArray(t)) { errors.push(n + '必须是对象'); return; }
    if (!SCORE_METRICS[t.metric]) errors.push(n + '指标不在封闭词表内（可用：' + SCORE_METRIC_KEYS.join(',') + '）');
    const w = Number(t.weight);
    if (!isFinite(w)) errors.push(n + 'V1 权重必须是有限数');
    else if (w === 0) errors.push(n + 'V2 权重不能为 0');
    else if (w < -100 || w > 100) errors.push(n + 'V2 权重必须在 -100..100');
    const agg = t.agg === undefined ? 'sum' : t.agg;
    if (SCORE_AGGS.indexOf(agg) < 0) errors.push(n + 'V2 聚合方式必须是 ' + SCORE_AGGS.join('/'));
    else {
      if (DAY_AGGS.indexOf(agg) >= 0 && !(SCORE_METRICS[t.metric] && SCORE_METRICS[t.metric].bucket)) {
        errors.push(n + 'V4 ' + SCORE_AGG_NAMES[agg] + '只适用于日桶指标');
      }
      if (agg === 'days_met' && !isFinite(Number(t.atLeast))) errors.push(n + 'V4 days_met 需要 atLeast');
    }
    const key = [t.metric, agg, capKeyOf(t.cap)].join('|');
    if (seen[key]) errors.push(n + 'V3 与前一行重复（同一指标+聚合+上下限）');
    seen[key] = true;
    if (t.cap !== undefined && t.cap !== null) {
      if (typeof t.cap !== 'object' || Array.isArray(t.cap)) errors.push(n + 'V5 cap 必须是对象');
      else {
        if (t.cap.min !== undefined && !isFinite(Number(t.cap.min))) errors.push(n + 'V1 cap.min 必须是有限数');
        if (t.cap.max !== undefined && !isFinite(Number(t.cap.max))) errors.push(n + 'V1 cap.max 必须是有限数');
        if (isFinite(Number(t.cap.min)) && isFinite(Number(t.cap.max)) && Number(t.cap.min) > Number(t.cap.max)) {
          errors.push(n + 'V5 cap.min 不能大于 cap.max');
        }
      }
    }
    if (t.when !== undefined && t.when !== null) {
      const wd = t.when;
      const bad = !wd || typeof wd !== 'object' || Array.isArray(wd)
        || !SCORE_METRICS[wd.metric] || OPS.indexOf(wd.op) < 0 || !isFinite(Number(wd.value));
      if (bad) errors.push(n + 'V6 when 必须是单个叶子 {metric,op,value}');
    }
  });
  if (raw.cap !== undefined && raw.cap !== null) {
    if (typeof raw.cap !== 'object' || Array.isArray(raw.cap)) errors.push('V5 整卡 cap 必须是对象');
    else if (isFinite(Number(raw.cap.min)) && isFinite(Number(raw.cap.max)) && Number(raw.cap.min) > Number(raw.cap.max)) {
      errors.push('V5 整卡 cap.min 不能大于 cap.max');
    }
  }
  if (!errors.length) {
    const norm = [];
    (terms || []).forEach(function (t) { const n = normalizeTerm(t); if (n) norm.push(n); });
    fixtureCheck(norm).forEach(function (e) { errors.push(e); });
  }
  return { ok: !errors.length, errors: errors };
}

// ===== 冻结（当周权威，永不覆盖）=====
function utf8Bytes(s) {
  const str = String(s);
  try { return new TextEncoder().encode(str).length; } catch (e) { return str.length * 3; }
}

// 一条周记录的落盘体积（含键与分隔符），设计上限 ≤100B/周。
function weekRecordBytes(weekKey, rec) {
  return utf8Bytes('"' + weekKey + '":' + JSON.stringify(rec) + ',');
}

function pruneWeekMap(map) {
  const keys = Object.keys(map).sort();
  const drop = keys.length - SCORECARD_WEEK_KEEP;
  for (let i = 0; i < drop; i += 1) delete map[keys[i]];
}

function weekRecordOf(result, rev) {
  return {
    r: rev,
    t: result.terms.map(function (t) { return t.input === null ? 0 : t.input; }),
    s: result.value,
    c: result.coverage.daysWithData,
  };
}

// 冻结「已结束但未冻结」的周：有活动才写，空库不制造空记录；已冻结的键永不覆盖。
// 先只读地筛出候选，只有真的存在有活动的周才创建存储（空库不写 state）。
function freezeClosedWeeks(ts, opts) {
  const o = opts || {};
  const at = Number(ts) || now();
  const maxWeeks = Math.max(1, Math.min(52, Math.round(Number(o.maxWeeks) || SCORE_FREEZE_LOOKBACK)));
  const card = activeScorecard();
  const sc0 = state.ext && state.ext.scorecards;
  const existing = (sc0 && sc0.weeks && sc0.weeks[card.id]) || {};
  const curStart = weekStart(at, 1);
  const candidates = [];
  for (let i = 1; i <= maxWeeks; i += 1) {
    const start = addDays(curStart, -7 * i);
    const end = addDays(start, 7);
    const key = dayKeyOf(start);
    if (existing[key]) continue;
    const r = evaluateScorecard(card, start, end, { elapsedDays: 7 });
    if (!r.ok || r.value === null || !r.coverage.daysWithData) continue;
    candidates.push({ week: key, record: weekRecordOf(r, card.rev) });
  }
  if (!candidates.length) return [];
  const sc = scorecardStore();
  const bucket = sc.weeks[card.id] || (sc.weeks[card.id] = {});
  candidates.forEach(function (c) { bucket[c.week] = c.record; });
  pruneWeekMap(bucket);
  return candidates.map(function (c) {
    return { cardId: card.id, week: c.week, record: c.record, bytes: weekRecordBytes(c.week, c.record) };
  });
}

function listFrozenWeeks(cardId) {
  const sc = state.ext && state.ext.scorecards;
  const id = cardId || (sc && sc.active) || 'builtin.week';
  const map = (sc && sc.weeks && sc.weeks[id]) || {};
  return Object.keys(map).sort().map(function (key) {
    const rec = map[key];
    return { week: key, rev: rec.r, inputs: rec.t.slice(), score: rec.s, days: rec.c, bytes: weekRecordBytes(key, rec) };
  });
}

// 回溯重算：用当前 rev 重算最近 N 周。只读——不写 weeks，也不改 state；行里带 backfill 标记。
function recomputeWeeks(opts) {
  const o = opts || {};
  const at = Number(o.now) || now();
  const weeks = Math.max(1, Math.min(57, Math.round(Number(o.weeks) || 4)));
  const card = activeScorecard();
  const sc = state.ext && state.ext.scorecards;
  const frozenMap = (sc && sc.weeks && sc.weeks[card.id]) || {};
  const curStart = weekStart(at, 1);
  const rows = [];
  for (let i = 1; i <= weeks; i += 1) {
    const start = addDays(curStart, -7 * i);
    const end = addDays(start, 7);
    const key = dayKeyOf(start);
    const r = evaluateScorecard(card, start, end, { elapsedDays: 7 });
    const f = frozenMap[key] || null;
    rows.push({
      week: key,
      range: { start: key, end: dayKeyOf(end) },
      rev: card.rev,
      value: r.value,
      status: r.status,
      terms: r.terms.map(function (t) {
        return { metric: t.metric, label: t.label, input: t.input, weight: t.weight, contribution: t.contribution };
      }),
      frozen: f ? f.s : null,
      frozenRev: f ? f.r : null,
      delta: (f && r.value !== null) ? round2(r.value - f.s) : null,
      // 只读标记：这一行是「按现在的口径重算」，不是当时的记录
      backfill: true,
      backfillNote: '按第 ' + card.rev + ' 版公式重算，非当时记录；不会覆盖冻结值',
    });
  }
  return {
    card: { id: card.id, name: card.name, rev: card.rev, author: card.author, intent: card.intent },
    weeks: rows,
    readOnly: true,
    note: '回溯值不写入 weeks；冻结值以 listFrozenWeeks 为准',
  };
}

export {
  SCORE_METRICS, SCORE_METRIC_KEYS, SCORE_AGGS, SCORE_AGG_NAMES,
  rev0Card, rev0Rev,
  normalizeCap, normalizeTerm, normalizeScorecardRev, normalizeWeekRecord,
  defaultScorecards, normalizeScorecards, scorecardStore, activeScorecard,
  scorecardOf, scorecardList, scorecardHistory,
  createScorecard, saveScorecardRev, setActiveScorecard,
  evaluateScorecard, evaluateWeek, validateScorecard, fixtureCheck,
  freezeClosedWeeks, listFrozenWeeks, recomputeWeeks, weekRecordBytes,
};
