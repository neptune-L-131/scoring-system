// 记分卡编辑界面（第四批）：建卡 / 保存前校验 / 多卡 / 回溯 / 空库 null
//
// 只通过 shim 的 api.* 访问被测逻辑。硬约束：
// - 保存前必须调用 validateScorecard，非法输入要落到可读提示且不改 state；
// - 多卡总数上限 8（含内置卡），第 9 张被拒绝；
// - 空库下自定义卡分数必须是 null + no-data，不能显示 0；
// - 得分/编辑/回溯都不碰经济（scores / logs 不变）。
import { describe, it, expect, beforeEach } from 'vitest';
import { api } from './shim.js';

const NOW = new Date(2026, 11, 2, 12, 0, 0, 0).getTime(); // 周三
const WEEK_START = api.weekStart(NOW, 1);                  // 2026-11-30（周一）
const WEEK_END = api.addDays(WEEK_START, 7);
const PREV_START = api.addDays(WEEK_START, -7);            // 2026-11-23

function el(id) { return globalThis.document.getElementById(id); }
function hint() { return el('scorecardFormHint').textContent; }
function twoTermCard(name) {
  return { name: name, terms: [{ metric: 'progress', weight: 1, agg: 'sum' }] };
}
// 回溯面板是展开/收起开关；这里幂等地把它置为目标状态（最多切两次）
function ensureBackfill(open) {
  const cur = api.toggleScorecardBackfill();
  if (cur.open !== open) api.toggleScorecardBackfill();
}

beforeEach(() => {
  api.__setClockForTest(() => NOW);
  api.resetState();
  hint();
});

describe('空库建卡：保存成功，但分数是 null 而不是 0', () => {
  it('只用「项目完成数×5 + 打卡×1」建卡：保存成功、自动成为当前卡、分数 null/no-data', () => {
    const scoresBefore = JSON.stringify(api.getState().scores);
    const logsBefore = JSON.stringify(api.getState().logs);

    api.openScorecardNew();
    el('scorecardName').value = '项目与打卡';
    el('scorecardIntent').value = '只看产出，不看投入';
    el('scMetric0').value = 'affair_completed';
    el('scWeight0').value = '5';
    el('scMetric1').value = 'checkins';
    el('scWeight1').value = '1';

    const r = api.saveScorecard();
    expect(r.ok).toBe(true);
    expect(hint()).toBe('');

    const st = api.getState();
    const item = st.ext.scorecards.items.find(x => x.name === '项目与打卡');
    expect(item).toBeTruthy();
    expect(item.revs[0].terms).toEqual([
      { metric: 'affair_completed', weight: 5, agg: 'sum' },
      { metric: 'checkins', weight: 1, agg: 'sum' },
    ]);
    expect(st.ext.scorecards.active).toBe(item.id);
    expect(api.activeScorecard().id).toBe(item.id);

    const e = api.evaluateWeek(WEEK_START, WEEK_END, { elapsedDays: 3 });
    expect(e.value).toBeNull();
    expect(e.status).toBe('no-data');
    expect(e.terms.every(t => t.input === null)).toBe(true);
    expect(e.terms.every(t => t.contribution === null)).toBe(true);

    // 得分与编辑都不进经济
    expect(JSON.stringify(api.getState().scores)).toBe(scoresBefore);
    expect(JSON.stringify(api.getState().logs)).toBe(logsBefore);
  });

  it('账单在空库显示 null + no-data，不显示 0', () => {
    api.resetState();
    api.renderScorecardPanel();
    const html = el('scorecardPanel').innerHTML;
    expect(html).toContain('null');
    expect(html).toContain('no-data');
    expect(html).toContain('本周还没有材料');
  });
});

describe('保存前校验：非法权重要被拒绝且有可读提示', () => {
  it('权重 0：拒绝保存，提示第 1 行，state 不被改写', () => {
    api.openScorecardNew();
    el('scorecardName').value = '坏卡';
    el('scMetric0').value = 'progress';
    el('scWeight0').value = '0';
    const before = JSON.stringify(api.getState().ext);

    const r = api.saveScorecard();
    expect(r.ok).toBe(false);
    expect(r.code).toBe('SCORECARD_INVALID');
    expect(hint()).toContain('第 1 行');
    expect(hint()).toContain('权重不能为 0');
    expect(JSON.stringify(api.getState().ext)).toBe(before);
  });

  it('权重 101：拒绝保存并说明取值范围', () => {
    api.openScorecardNew();
    el('scorecardName').value = '坏卡';
    el('scMetric0').value = 'progress';
    el('scWeight0').value = '101';

    const r = api.saveScorecard();
    expect(r.ok).toBe(false);
    expect(hint()).toContain('-100..100');
    expect(api.getState().ext.scorecards).toBeUndefined();
  });

  it('指标不在封闭词表：拒绝保存，提示可用指标', () => {
    const r = api.createScorecard({ name: '坏卡', terms: [{ metric: 'eval("x")', weight: 1 }] });
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toContain('不在封闭词表内');
    expect(api.getState().ext.scorecards).toBeUndefined();
  });
});

describe('多卡：上限 8 张（含内置卡），切换互不影响', () => {
  it('第 9 张卡被上限拒绝', () => {
    // 内置「本周得分」已占 1 个名额，因此还能新建 7 张
    for (let i = 0; i < 7; i += 1) {
      expect(api.createScorecard(twoTermCard('卡' + i)).ok).toBe(true);
    }
    expect(api.scorecardList()).toHaveLength(8);

    const ninth = api.createScorecard(twoTermCard('第九张'));
    expect(ninth.ok).toBe(false);
    expect(ninth.code).toBe('SCORECARD_LIMIT');
    expect(ninth.message).toContain('最多 8 张');
    expect(api.scorecardList()).toHaveLength(8);
  });

  it('每张卡有独立版本历史；保存新版本不覆盖旧版本，也不改别的卡', () => {
    const a = api.createScorecard({ name: 'A', terms: [{ metric: 'progress', weight: 2 }] });
    const b = api.createScorecard({ name: 'B', terms: [{ metric: 'checkins', weight: 1 }] });
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(api.activeScorecard().id).toBe(b.card.id);

    expect(api.setActiveScorecard(a.card.id).ok).toBe(true);
    expect(api.activeScorecard().id).toBe(a.card.id);

    const saved = api.saveScorecardRev(a.card.id, { name: 'A', terms: [{ metric: 'progress', weight: 3 }] });
    expect(saved.ok).toBe(true);
    expect(saved.rev).toBe(2);
    expect(api.scorecardOf(a.card.id).rev).toBe(2);
    expect(api.scorecardOf(a.card.id).terms[0].weight).toBe(3);
    expect(api.scorecardOf(b.card.id).rev).toBe(1);
    expect(api.scorecardHistory(a.card.id).map(x => x.rev)).toEqual([1, 2]);
    expect(api.scorecardHistory(b.card.id).map(x => x.rev)).toEqual([1]);
  });

  it('CAS：baseRev 过期时拒绝写入（不悄悄覆盖别人刚保存的版本）', () => {
    const a = api.createScorecard({ name: 'A', terms: [{ metric: 'progress', weight: 1 }] });
    expect(api.saveScorecardRev(a.card.id, { name: 'A', terms: [{ metric: 'progress', weight: 2 }] }).ok).toBe(true);

    const stale = api.saveScorecardRev(a.card.id, { name: 'A', terms: [{ metric: 'progress', weight: 4 }] }, { baseRev: 1 });
    expect(stale.ok).toBe(false);
    expect(stale.code).toBe('SCORECARD_STALE');
    expect(api.scorecardOf(a.card.id).rev).toBe(2);
  });

  it('切换卡只改 active，不改任何已冻结记录', () => {
    api.patchState(function (s) {
      s.ext.stats.daily = {};
      s.ext.stats.daily[api.dayKeyOf(PREV_START)] = { v: 0, p: 10, a: 0, ck: 0, inv: 0, cons: 0, prod: 0 };
    });
    const frozen = api.freezeClosedWeeks(NOW);
    expect(frozen).toHaveLength(1);
    const weeksBefore = JSON.stringify(api.getState().ext.scorecards.weeks);

    const b = api.createScorecard({ name: 'B', terms: [{ metric: 'checkins', weight: 1 }] });
    expect(b.ok).toBe(true);
    expect(api.scorecardSwitch('builtin.week').ok).toBe(true);
    expect(api.getState().ext.scorecards.active).toBe('builtin.week');
    expect(JSON.stringify(api.getState().ext.scorecards.weeks)).toBe(weeksBefore);
  });
});

describe('回溯：只读、标 backfill、不覆盖冻结值；空库说明没有历史', () => {
  it('空库：说明「没有可回溯的历史」', () => {
    api.resetState();
    ensureBackfill(true);
    const html = el('scorecardPanel').innerHTML;
    expect(html).toContain('没有可回溯的历史');
    const b = api.recomputeWeeks({ weeks: 4, now: NOW });
    expect(b.weeks.every(r => r.value === null)).toBe(true);
    expect(b.readOnly).toBe(true);
    ensureBackfill(false);
  });

  it('有冻结值时：按当前公式重算并标 backfill，state 零写入', () => {
    api.patchState(function (s) {
      s.ext.stats.daily = {};
      s.ext.stats.daily[api.dayKeyOf(PREV_START)] = { v: 0, p: 10, a: 0, ck: 0, inv: 0, cons: 0, prod: 0 };
    });
    api.freezeClosedWeeks(NOW);
    const frozenScore = api.listFrozenWeeks('builtin.week')[0].score;
    expect(frozenScore).toBe(10);

    const saved = api.saveScorecardRev('builtin.week', {
      name: '本周得分',
      terms: [{ metric: 'progress', weight: 3 }],
    });
    expect(saved.ok).toBe(true);
    expect(saved.rev).toBe(1);

    const before = JSON.stringify(api.getState());
    api.renderScorecardPanel();
    ensureBackfill(true);
    const html = el('scorecardPanel').innerHTML;
    expect(html).toContain('backfill');
    ensureBackfill(false);

    // 回溯与面板渲染都不写 state：冻结值仍是旧口径
    expect(JSON.stringify(api.getState())).toBe(before);
    expect(api.listFrozenWeeks('builtin.week')[0].score).toBe(10);
    const back = api.recomputeWeeks({ weeks: 2, now: NOW });
    expect(back.weeks[0].backfill).toBe(true);
    expect(back.weeks[0].frozen).toBe(10);
    expect(back.weeks[0].value).toBe(30);
    expect(back.weeks[0].delta).toBe(20);
  });
});
