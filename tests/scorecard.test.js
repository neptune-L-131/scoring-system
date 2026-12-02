// 记分卡引擎（第三批）：词表 / rev0 等价 / 周冻结 / 回溯 / L0 接入
//
// 本文件只通过 shim 的 api.* 访问被测逻辑，不直接 import src。
// 硬验收：rev0 与旧硬编码公式 `prog + vit*0.5 + ach*10 + ck*2` 逐位相等。
import { describe, it, expect, beforeEach } from 'vitest';
import { api } from './shim.js';

const NOW = new Date(2026, 11, 2, 12, 0, 0, 0).getTime(); // 周三
const WEEK_START = api.weekStart(NOW, 1);                 // 2026-11-30（周一）
const WEEK_END = api.addDays(WEEK_START, 7);
const PREV_START = api.addDays(WEEK_START, -7);           // 2026-11-23

function bucket(over) {
  return Object.assign({ v: 0, p: 0, a: 0, ck: 0, inv: 0, cons: 0, prod: 0 }, over || {});
}

// 从 start 起逐天写日桶；list[i] 为第 i 天的桶（null 表示当天没有桶）
function seedDays(start, list) {
  api.patchState(function (s) {
    const daily = {};
    list.forEach(function (b, i) {
      if (!b) return;
      daily[api.dayKeyOf(api.addDays(start, i))] = bucket(b);
    });
    s.ext.stats.daily = daily;
  });
}

function rev0() {
  return api.rev0Card();
}

beforeEach(() => {
  api.__setClockForTest(() => NOW);
  api.resetState();
});

describe('记分卡数据形状：封闭词表 + 4 种聚合', () => {
  it('词表是 A 类 13 个可复算指标，聚合只有 4 种', () => {
    expect(api.SCORE_METRIC_KEYS).toEqual([
      'progress', 'vitality', 'achievement', 'checkins', 'invest', 'consume',
      'new_tasks', 'new_domains', 'affair_completed', 'affair_steps', 'chore_completed',
      'budget_spent', 'budget_overspend',
    ]);
    expect(api.SCORE_AGGS).toEqual(['sum', 'per_day', 'days_met', 'max_day']);
    api.SCORE_METRIC_KEYS.forEach(k => {
      expect(api.SCORE_METRICS[k].label).toBeTruthy();
      expect(api.SCORE_METRICS[k].source).toBeTruthy();
      expect(api.SCORE_METRICS[k].caveat).toBeTruthy();
    });
  });

  it('rev0 = 进度值×1 + 活力点×0.5 + 成果点×10 + 打卡次数×2，且能通过校验', () => {
    const card = rev0();
    expect(card.terms.map(t => [t.metric, t.weight, t.agg])).toEqual([
      ['progress', 1, 'sum'],
      ['vitality', 0.5, 'sum'],
      ['achievement', 10, 'sum'],
      ['checkins', 2, 'sum'],
    ]);
    expect(api.validateScorecard(card)).toEqual({ ok: true, errors: [] });
  });

  it('没有表达式、代码与 eval：指标不在词表内直接拒绝', () => {
    const bad = { terms: [{ metric: 'eval("x")', weight: 1, agg: 'sum' }] };
    const r = api.validateScorecard(bad);
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/不在封闭词表内/);
  });
});

describe('rev0 等价：与旧硬编码公式逐位相等', () => {
  const CASES = [
    ['空库：没有任何日桶', []],
    ['只有进度值', [{ p: 42 }, { p: 8 }]],
    ['只有活力点（含 0.5 权重）', [{ v: 21 }, { v: -3 }]],
    ['成果点 + 打卡次数', [{ a: 2, ck: 7 }, { a: 0, ck: 1 }]],
    ['负贡献（净额为负）', [{ p: -12.5, v: -30, a: -1, ck: 0 }, { v: -4.5 }]],
    ['两位小数', [{ p: 12.34, v: 21.05, a: 0.5, ck: 3 }, { p: 0.01, v: -0.02, a: 1.5, ck: 4 }]],
  ];

  CASES.forEach(([name, list]) => {
    it(name + '：raw === weekScore().score（=== 严格相等）', () => {
      seedDays(WEEK_START, list);
      const engine = api.evaluateWeek(WEEK_START, WEEK_END, { elapsedDays: 7 });
      const legacy = api.weekScore(WEEK_START, WEEK_END);
      expect(engine.raw).toBe(legacy.score);
      // 有数据时账单口径 = raw 按 2 位小数展示
      if (engine.coverage.daysWithData > 0) {
        expect(engine.value).toBe(api.round2(legacy.score));
        expect(engine.status).toBe('ok');
      } else {
        expect(engine.value).toBeNull();
        expect(engine.status).toBe('no-data');
        expect(legacy.score).toBe(0); // 旧实现把空集当 0；新引擎保留 raw=0 但 value=null
      }
    });
  });

  it('窗口边界：窗口外的日桶不参与（与 weekScore 同口径）', () => {
    api.patchState(function (s) {
      const daily = {};
      daily[api.dayKeyOf(api.addDays(WEEK_START, -1))] = bucket({ p: 1000, v: 1000 });
      daily[api.dayKeyOf(WEEK_START)] = bucket({ p: 5, v: 2, a: 1, ck: 3 });
      daily[api.dayKeyOf(api.addDays(WEEK_END, 1))] = bucket({ p: 999, v: 999 });
      s.ext.stats.daily = daily;
    });
    const engine = api.evaluateWeek(WEEK_START, WEEK_END, { elapsedDays: 7 });
    const legacy = api.weekScore(WEEK_START, WEEK_END);
    expect(engine.raw).toBe(legacy.score);
    expect(engine.raw).toBe(5 + 2 * 0.5 + 1 * 10 + 3 * 2);
  });

  it('逐行拆解可加总：value = round2(Σ contribution)', () => {
    seedDays(WEEK_START, [{ p: 42.5, v: 21.05, a: 2, ck: 7 }]);
    const r = api.evaluateWeek(WEEK_START, WEEK_END, { elapsedDays: 7 });
    const sum = r.terms.reduce((s, t) => s + t.contribution, 0);
    expect(r.value).toBe(api.round2(sum));
    expect(r.terms.map(t => t.metric)).toEqual(['progress', 'vitality', 'achievement', 'checkins']);
  });

  it('负贡献可以发生：分数可以是负数', () => {
    seedDays(WEEK_START, [{ v: -40 }]);
    const r = api.evaluateWeek(WEEK_START, WEEK_END, { elapsedDays: 7 });
    expect(r.raw).toBe(-20);
    expect(r.value).toBe(-20);
  });

  it('多组数据交叉核对：任意组合下 raw 与 weekScore 全等', () => {
    const combos = [
      { p: 1, v: 2, a: 3, ck: 4 },
      { p: -1, v: 0, a: 0, ck: 0 },
      { p: 0.1, v: 0.2, a: 0.3, ck: 0.4 },
      { p: 7, v: -3.5, a: 2, ck: 9 },
      { p: 99.99, v: 99.99, a: 99, ck: 99 },
    ];
    combos.forEach(function (c) {
      seedDays(WEEK_START, [c, { p: c.p / 2, v: c.v / 2, a: c.a / 2, ck: c.ck / 2 }]);
      const engine = api.evaluateWeek(WEEK_START, WEEK_END, { elapsedDays: 7 });
      expect(engine.raw).toBe(api.weekScore(WEEK_START, WEEK_END).score);
    });
  });
});

describe('聚合与上下限', () => {
  it('cap.min 把一行贡献钉在最低值（消费 ×-0.5，最低 -20）', () => {
    seedDays(WEEK_START, [{ cons: 10 }, { cons: 30 }, { cons: 40 }]);
    const card = {
      rev: 1,
      terms: [{ metric: 'consume', weight: -0.5, agg: 'sum', cap: { min: -20 } }],
    };
    const r = api.evaluateScorecard(card, WEEK_START, WEEK_END, { elapsedDays: 7 });
    expect(r.terms[0].input).toBe(80);
    expect(r.terms[0].contribution).toBe(-20);
    expect(r.value).toBe(-20);
  });

  it('per_day 用已过天数做分母；days_met 只数达标天；max_day 取单日最高', () => {
    seedDays(WEEK_START, [{ p: 6 }, { p: 2 }, null, { p: 9 }]);
    const perDay = api.evaluateScorecard({ rev: 1, terms: [{ metric: 'progress', weight: 1, agg: 'per_day' }] }, WEEK_START, WEEK_END, { elapsedDays: 4 });
    expect(perDay.terms[0].input).toBe(api.round2(17 / 4));
    const daysMet = api.evaluateScorecard({ rev: 1, terms: [{ metric: 'progress', weight: 1, agg: 'days_met', atLeast: 5 }] }, WEEK_START, WEEK_END, { elapsedDays: 7 });
    expect(daysMet.terms[0].input).toBe(2);
    const maxDay = api.evaluateScorecard({ rev: 1, terms: [{ metric: 'progress', weight: 1, agg: 'max_day' }] }, WEEK_START, WEEK_END, { elapsedDays: 7 });
    expect(maxDay.terms[0].input).toBe(9);
  });

  it('预算指标：多币种非 null 求和被拒绝，单币种可求和', () => {
    const b = api.budgetBounds('week', WEEK_START, 1);
    api.patchState(function (s) {
      s.ext.budgets.categories = [
        { id: 'bc1', name: '装修', enabled: true, cycle: 'week', anchor: 1, limit: 100, currency: 'CNY' },
      ];
      s.ext.budgets.periods = { bc1: {} };
      s.ext.budgets.periods.bc1[b.key] = { spent: 140, refund: 0, topupAmount: 0 };
    });
    const one = api.evaluateScorecard(
      { rev: 1, terms: [{ metric: 'budget_spent', weight: 1, agg: 'sum' }, { metric: 'budget_overspend', weight: 1, agg: 'sum' }] },
      WEEK_START, WEEK_END, { elapsedDays: 7 },
    );
    expect(one.terms[0].input).toBe(140);
    expect(one.terms[1].input).toBe(40);

    api.patchState(function (s) {
      s.ext.budgets.categories.push({ id: 'bc2', name: '旅行', enabled: true, cycle: 'week', anchor: 1, limit: 50, currency: 'USD' });
      s.ext.budgets.periods.bc2 = {};
      s.ext.budgets.periods.bc2[b.key] = { spent: 10, refund: 0, topupAmount: 0 };
    });
    const mixed = api.evaluateScorecard({ rev: 1, terms: [{ metric: 'budget_spent', weight: 1, agg: 'sum' }] }, WEEK_START, WEEK_END, { elapsedDays: 7 });
    expect(mixed.terms[0].input).toBeNull();
    expect(mixed.terms[0].status).toBe('mixed');
  });
});

describe('校验器：12 类非法输入全部拒绝且理由可读', () => {
  const bad = [
    ['空词表', { terms: [] }],
    ['指标不在词表', { terms: [{ metric: 'mood', weight: 1 }] }],
    ['权重为 0', { terms: [{ metric: 'progress', weight: 0 }] }],
    ['权重非有限', { terms: [{ metric: 'progress', weight: NaN }] }],
    ['权重越界', { terms: [{ metric: 'progress', weight: 101 }] }],
    ['聚合非法', { terms: [{ metric: 'progress', weight: 1, agg: 'mean' }] }],
    ['days_met 用在实体指标', { terms: [{ metric: 'new_tasks', weight: 1, agg: 'days_met', atLeast: 1 }] }],
    ['max_day 用在实体指标', { terms: [{ metric: 'new_tasks', weight: 1, agg: 'max_day' }] }],
    ['days_met 缺 atLeast', { terms: [{ metric: 'progress', weight: 1, agg: 'days_met' }] }],
    ['重复行', { terms: [{ metric: 'progress', weight: 1 }, { metric: 'progress', weight: 1 }] }],
    ['cap.min > cap.max', { terms: [{ metric: 'progress', weight: 1, cap: { min: 5, max: 1 } }] }],
    ['行数超限', { terms: new Array(13).fill(0).map((_, i) => ({ metric: 'progress', weight: 1, agg: 'sum', note: 'r' + i })) }],
  ];
  bad.forEach(([name, card]) => {
    it(name, () => {
      const r = api.validateScorecard(card);
      expect(r.ok).toBe(false);
      expect(r.errors.length).toBeGreaterThan(0);
      expect(r.errors[0]).toMatch(/[\u4e00-\u9fa5]/);
    });
  });

  it('极端 fixture 越界被拒绝（权重 100 × 2e4 输入）', () => {
    const r = api.validateScorecard({ terms: [{ metric: 'progress', weight: 100 }] });
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toMatch(/V7/);
  });
});

describe('周冻结：当周权威，永不覆盖', () => {
  it('冻结上一周：只写一条记录，体积 ≤100B，且空库不写', () => {
    api.resetState();
    const beforeEmpty = JSON.stringify(api.getState());
    expect(api.freezeClosedWeeks(NOW)).toEqual([]);
    expect(JSON.stringify(api.getState())).toBe(beforeEmpty); // 空库不制造空记录

    seedDays(PREV_START, [{ p: 42.5, v: 21.05, a: 2, ck: 7 }]);
    const out = api.freezeClosedWeeks(NOW);
    expect(out).toHaveLength(1);
    expect(out[0].week).toBe(api.dayKeyOf(PREV_START));
    expect(out[0].record).toEqual({ r: 0, t: [42.5, 21.05, 2, 7], s: 87.03, c: 1 });
    expect(out[0].bytes).toBeLessThanOrEqual(100);

    const weeks = api.listFrozenWeeks('builtin.week');
    expect(weeks).toHaveLength(1);
    expect(weeks[0].bytes).toBeLessThanOrEqual(100);
    expect(weeks[0].score).toBe(87.03);
  });

  it('改公式后：上一周的冻结值不变，回溯值按新公式算出并标 backfill', () => {
    seedDays(PREV_START, [{ p: 10, v: 4, a: 1, ck: 2 }]);
    const first = api.freezeClosedWeeks(NOW)[0];
    const frozenScore = first.record.s;
    expect(frozenScore).toBe(10 + 2 + 10 + 4);

    // 新增 rev 1：进度值权重改成 3（其余不变）
    api.patchState(function (s) {
      const item = s.ext.scorecards.items.find(x => x.id === 'builtin.week');
      item.revs.push({
        rev: 1, author: 'user', intent: '更看重推进',
        terms: [
          { metric: 'progress', weight: 3, agg: 'sum' },
          { metric: 'vitality', weight: 0.5, agg: 'sum' },
          { metric: 'achievement', weight: 10, agg: 'sum' },
          { metric: 'checkins', weight: 2, agg: 'sum' },
        ],
        round: 2, cap: null, createdAt: NOW,
      });
    });

    // 再冻结一次：已冻结的周不会被覆盖，也不会新增
    expect(api.freezeClosedWeeks(NOW)).toEqual([]);
    expect(api.listFrozenWeeks('builtin.week')[0].score).toBe(frozenScore);

    // 回溯：只读、按 rev1 重算、标记 backfill
    const before = JSON.stringify(api.getState());
    const back = api.recomputeWeeks({ weeks: 2, now: NOW });
    expect(JSON.stringify(api.getState())).toBe(before); // 不写 state
    expect(back.readOnly).toBe(true);
    expect(back.card.rev).toBe(1);
    const row = back.weeks[0];
    expect(row.week).toBe(api.dayKeyOf(PREV_START));
    expect(row.backfill).toBe(true);
    expect(row.frozen).toBe(frozenScore);
    expect(row.rev).toBe(1);
    expect(row.value).toBe(10 * 3 + 2 + 10 + 4);
    expect(row.delta).toBe(api.round2(row.value - frozenScore));
  });

  it('冻结不碰经济：scores 与 logs 一律不变', () => {
    seedDays(PREV_START, [{ p: 5 }]);
    const sc = JSON.stringify(api.getState().scores);
    api.freezeClosedWeeks(NOW);
    expect(JSON.stringify(api.getState().scores)).toBe(sc);
    expect(api.getState().logs).toEqual([]);
  });
});

describe('存储形状：归一化幂等、坏条目丢弃', () => {
  it('normalizeScorecards 幂等，且永远保留内置 rev0', () => {
    const raw = {
      v: 1,
      active: 'sf_main',
      items: [
        { id: 'sf_main', name: '本周得分', revs: [{ rev: 2, terms: [{ metric: 'progress', weight: 1 }] }] },
        { id: 'broken' },
      ],
      weeks: {
        sf_main: {
          '2026-11-23': { r: 2, t: [1, 2], s: 3.5, c: 7 },
          'bad-key': { r: 2, t: [], s: 1, c: 1 },
          '2026-11-16': { r: 2, t: [], s: 'x', c: 1 },
        },
        ghost: { '2026-11-23': { r: 0, t: [], s: 1, c: 1 } },
      },
    };
    const once = api.normalizeScorecards(raw);
    expect(once.active).toBe('sf_main');
    expect(once.items.map(x => x.id).sort()).toEqual(['builtin.week', 'sf_main']);
    expect(once.items.find(x => x.id === 'builtin.week').revs[0].rev).toBe(0);
    expect(Object.keys(once.weeks)).toEqual(['sf_main']);
    expect(Object.keys(once.weeks.sf_main)).toEqual(['2026-11-23']);
    expect(api.normalizeScorecards(once)).toEqual(once);
  });

  it('没有 scorecards 的存档读入后仍没有该键（空库 state 字节不变）', () => {
    const ext = api.normalizeExt({});
    expect(Object.prototype.hasOwnProperty.call(ext, 'scorecards')).toBe(false);
  });

  it('有 scorecards 的存档读入后形状归一，且读档幂等', () => {
    const ext = api.normalizeExt({ scorecards: { active: 'builtin.week', items: [], weeks: {} } });
    expect(ext.scorecards.items[0].id).toBe('builtin.week');
    expect(api.normalizeExt(ext).scorecards).toEqual(ext.scorecards);
  });
});

describe('L0 接入：week.score 与改造前完全一致', () => {
  // 改造前的 weekBlock 原样重建（数据来自 eachStatsBucket，与 statsSum 同口径），
  // 用来做「逐字相等」的对照：任何字段顺序、四舍五入口径的漂移都会在这里暴露。
  function legacyStatsSum(start, end) {
    const out = { v: 0, p: 0, a: 0, ck: 0, activeDays: 0 };
    api.eachStatsBucket(start, end, function (b) {
      out.v += Number(b.v) || 0;
      out.p += Number(b.p) || 0;
      out.a += Number(b.a) || 0;
      out.ck += Number(b.ck) || 0;
      out.activeDays++;
    });
    return out;
  }
  function legacyWeekBlock(b, prev, elapsedDays) {
    const has = b.activeDays > 0;
    const terms = [
      { metric: 'progress', label: '进度值', input: has ? api.round2(b.p) : null, weight: 1, contribution: has ? api.round2(b.p * 1) : null },
      { metric: 'vitality', label: '活力点', input: has ? api.round2(b.v) : null, weight: 0.5, contribution: has ? api.round2(b.v * 0.5) : null },
      { metric: 'achievement', label: '成果点', input: has ? api.round2(b.a) : null, weight: 10, contribution: has ? api.round2(b.a * 10) : null },
      { metric: 'checkins', label: '打卡次数', input: has ? api.round2(b.ck) : null, weight: 2, contribution: has ? api.round2(b.ck * 2) : null },
    ];
    const value = has ? api.round2(terms.reduce(function (s, t) { return s + t.contribution; }, 0)) : null;
    let topTerm = null;
    if (has) {
      topTerm = terms.reduce(function (best, t) { return (!best || t.contribution > best.contribution) ? t : best; }, null);
    }
    const comparable = !has
      ? { prevWeek: false, why: '本周没有任何日聚合或事件，分数为 null，无法比较' }
      : (!prev || prev.activeDays === 0
        ? { prevWeek: false, why: '上周没有任何记录，没有可比对象' }
        : { prevWeek: true, why: '同一内置公式 rev 0，且两周都有记录' });
    return {
      range: {
        start: api.dayKeyOf(WEEK_START), end: api.dayKeyOf(WEEK_END), endExclusive: true,
        days: 7, elapsedDays: elapsedDays,
      },
      score: {
        value: value, status: has ? 'ok' : 'no-data', activeDays: b.activeDays,
        formula: { id: 'builtin.week', rev: 0, author: 'system' },
        terms: terms,
        topTerm: topTerm ? { metric: topTerm.metric, label: topTerm.label, contribution: topTerm.contribution } : null,
        comparable: comparable,
      },
    };
  }

  [
    ['空库', []],
    ['单日四指标', [{ p: 42.5, v: 21, a: 2, ck: 7 }]],
    ['多日含负值', [{ p: -3.25, v: 10.5, a: 0.5, ck: 1 }, { p: 8, v: -20, a: 3, ck: 2 }]],
  ].forEach(([name, list]) => {
    it(name + '：week 块与改造前逐字相等（JSON 全等）', () => {
      api.patchState(function (s) {
        const daily = {};
        daily[api.dayKeyOf(PREV_START)] = bucket({ p: 1 });
        list.forEach(function (b, i) {
          if (!b) return;
          daily[api.dayKeyOf(api.addDays(WEEK_START, i))] = bucket(b);
        });
        s.ext.stats.daily = daily;
      });
      const w = { start: WEEK_START, end: WEEK_END, elapsedDays: 3 };
      const legacy = legacyWeekBlock(legacyStatsSum(w.start, w.end), legacyStatsSum(api.addDays(w.start, -7), w.start), w.elapsedDays);
      const actual = api.aiBrief().week;
      expect(JSON.stringify(actual)).toBe(JSON.stringify(legacy));
    });
  });

  it('有数据时 value/status/activeDays/terms/topTerm/formula 全部沿用旧口径', () => {
    seedDays(WEEK_START, [{ p: 42.5, v: 21, a: 2, ck: 7 }]);
    const b = api.aiBrief();
    const legacy = api.weekScore(WEEK_START, WEEK_END);
    expect(b.week.score.value).toBe(api.round2(legacy.score));
    expect(b.week.score.value).toBe(api.round2(42.5 + 10.5 + 20 + 14));
    expect(b.week.score.status).toBe('ok');
    expect(b.week.score.activeDays).toBe(1);
    expect(b.week.score.terms).toEqual([
      { metric: 'progress', label: '进度值', input: 42.5, weight: 1, contribution: 42.5 },
      { metric: 'vitality', label: '活力点', input: 21, weight: 0.5, contribution: 10.5 },
      { metric: 'achievement', label: '成果点', input: 2, weight: 10, contribution: 20 },
      { metric: 'checkins', label: '打卡次数', input: 7, weight: 2, contribution: 14 },
    ]);
    // 字段顺序也与改造前一致（L0 是逐字序列化给模型的）
    b.week.score.terms.forEach(t => {
      expect(Object.keys(t)).toEqual(['metric', 'label', 'input', 'weight', 'contribution']);
    });
    expect(b.week.score.topTerm).toEqual({ metric: 'progress', label: '进度值', contribution: 42.5 });
    expect(b.week.score.formula).toEqual({ id: 'builtin.week', rev: 0, author: 'system' });
    expect(b.week.score.comparable.prevWeek).toBe(false);
  });

  it('空库：score 为 null + no-data，terms 的 input/contribution 也是 null', () => {
    const b = api.aiBrief();
    expect(b.week.score.value).toBeNull();
    expect(b.week.score.status).toBe('no-data');
    expect(b.week.score.activeDays).toBe(0);
    b.week.score.terms.forEach(t => {
      expect(t.input).toBeNull();
      expect(t.contribution).toBeNull();
    });
    expect(b.week.score.topTerm).toBeNull();
  });

  it('L0 是纯投影：aiBrief 不写 state（含 scorecards）', () => {
    seedDays(WEEK_START, [{ p: 1 }]);
    const before = JSON.stringify(api.getState());
    api.aiBrief();
    api.aiBriefJSON();
    expect(JSON.stringify(api.getState())).toBe(before);
  });

  it('得分不进账户：求值与冻结都不改 scores', () => {
    seedDays(WEEK_START, [{ p: 100, a: 10 }]);
    const scores = JSON.stringify(api.getState().scores);
    api.evaluateWeek(WEEK_START, WEEK_END, { elapsedDays: 7 });
    api.freezeClosedWeeks(NOW);
    expect(JSON.stringify(api.getState().scores)).toBe(scores);
  });
});
