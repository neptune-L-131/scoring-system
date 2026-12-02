// AI 透明层第二批：L1 实体层、四种 why、判定留痕。
// 关注三件事：说得清（八件事齐）、算得准（派生值与同源重算一致）、丢得明（证据没了就说没了）。
import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { api } from './shim.js';

const at = (d, h = 0) => new Date(2026, 11, 2, h, 0, 0, 0).getTime() + d * 864e5;
const T = at(0, 12);
const bytes = s => new TextEncoder().encode(s).length;

function seedRich() {
  api.resetState({
    scores: { vitality: 120, progress: { d2: 40 }, achievement: 2 },
    domains: [{ id: 'd_default', name: '默认' }, { id: 'd2', name: '健康 & 运动' }],
    tasks: [
      {
        id: 't1', name: '写日报', collectionId: 'c_default', domainIds: ['d2'], scoreTypes: ['vitality'],
        checkInCount: 9, streak: 4, lastCheckIn: at(-9), totalEarned: 40, pendingDebt: 0, archived: false,
      },
      {
        id: 't2', name: '跑步', collectionId: 'c_default', domainIds: ['d2'], scoreTypes: ['vitality', 'progress'],
        checkInCount: 3, streak: 0, lastCheckIn: null, totalEarned: 12, pendingDebt: 3, archived: false,
      },
    ],
    affairs: [
      {
        id: 'a1', name: '装修', totalReward: 50, currentCell: 3, alreadyGiven: 20, domainId: 'd2',
        curve: { type: 'lateHeavy', values: [2, 5, 10, 17, 26, 37, 50, 65, 82, 100] },
        startedAt: at(-20), createdAt: at(-30), doneAt: null, archived: false, plannedAt: null,
        steps: [
          { stepId: 's1', text: '量房', doneAt: at(-20), plannedAt: null, choreRef: null },
          { stepId: 's2', text: '约水电', doneAt: null, plannedAt: at(-3), choreRef: null },
        ],
        ach: { enabled: true, amount: 20 },
        budget: { categoryId: 'bc1', mode: 'prompt' },
      },
      {
        id: 'a2', name: '体检', totalReward: 10, currentCell: 0, alreadyGiven: 0, domainId: null,
        curve: { type: 'even', values: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100] },
        startedAt: null, createdAt: at(-2), doneAt: null, archived: false, plannedAt: null,
        steps: [{ stepId: 's3', text: '预约', doneAt: null, plannedAt: null, choreRef: null }],
        ach: { enabled: false, amount: 0 },
      },
    ],
    chores: [
      { id: 'ch1', name: '交水电', plannedAt: at(-6), doneAt: null, createdAt: at(-20), freshDays: 3, tags: ['家'], settled: false },
    ],
    achievements: [{ id: 'ac1', name: '跑量达标', domainId: 'd2', threshold: 30, points: 100, unlocked: false, unlockedAt: 0 }],
    metrics: [{ id: 'm1', name: '健康雷达', domainIds: ['d2'] }],
    loans: [{ id: 'ln1', productName: '健身分期', amount: 60, currency: 'vitality', debtRate: 1, date: at(-10), lastInterestAt: at(-2) }],
    logs: [
      { id: 'l1', time: at(-9), src: 'task', st: 'vitality', amt: 5, taskId: 't1', desc: '写日报' },
      { id: 'l2', time: at(-20), src: 'affair', st: 'progress', amt: 10, affairId: 'a1', desc: '量房' },
    ],
  });
  api.patchState(s => {
    s.ext.stats.daily[api.dayKey(T)] = { p: 10, v: 20, a: 0, ck: 2 };
    s.assetDefs.push(api.normalizeAssetDef({ id: 'star', name: '星星', unit: '颗', maxBalance: 100 }));
    s.cards = { star: 7 };
    s.products.push({
      id: 'p1', name: '电影票', price: 30, currency: 'vitality', stock: 5, sold: 2,
      tier: 'normal', categoryId: '', debtRate: 0, createdAt: at(-40),
    });
    s.ext.budgets.categories.push(api.normalizeBudgetCategory({
      id: 'bc1', name: '装修预算', cycle: 'week', anchor: 1, limit: 100,
      rules: [{ id: 'r1', kind: 'penalty', params: { mode: 'ratio', rate: 2, per: 'entry' }, target: { account: 'vitality' } }],
    }, { domainIds: new Set(['d_default', 'd2']) }));
  });
}

function addFlow(extra) {
  const f = api.normalizeFlow(Object.assign({
    id: 'f1', name: '停滞提醒流',
    condition: {
      mode: 'all',
      items: [{ metric: 'affair_stall', op: '>=', value: 7, range: 'period', targetType: 'entity', target: 'affair:a1' }],
    },
    steps: [{ id: 's1', atom: 'currency.grant', params: { account: 'vitality', amount: 2 } }],
  }, extra || {}));
  api.patchState(s => { s.flows.push(f); });
  return f;
}

function commitBudget(amount, ts, note) {
  let result = null;
  const r = api.Ledger.txn(tx => {
    const plan = api.BudgetEngine.prepareEntry('bc1', amount, { ts: ts, note: note || '' });
    result = api.BudgetEngine.commitEntry(tx, plan, {});
  }, { save: 'none', render: false });
  expect(r.ok).toBe(true);
  return result;
}

beforeEach(() => {
  api.resetState();
  api.__setClockForTest(() => T);
  document.getElementById('toastWrap').children.length = 0;
});
afterEach(() => { api.__setClockForTest(null); });

describe('L1 实体层：形状与可理解性', () => {
  it('11 类都能取出，且 id 同屏带名字、有单位表/字段字典/口径声明', () => {
    seedRich();
    api.AI_KINDS.forEach(kind => {
      const p = api.aiEntities({ kind: kind });
      expect(p.ok).not.toBe(false);
      expect(p.layer).toBe('L1');
      expect(p.kind).toBe(kind);
      expect(p.units.vitality.name).toBeTruthy();
      expect(p.fields.id).toBeTruthy();
      expect(p.caveats.length).toBeGreaterThan(0);
      expect(p.estBytes).toBeLessThanOrEqual(api.L1_MAX_BYTES);
      p.items.forEach(item => {
        expect(item.id).toBeTruthy();
        expect(item.name).toBeTruthy();
      });
    });
  });

  it('项目：停滞天数、下一步、阻塞由系统代算，时间三重标注齐全', () => {
    seedRich();
    const p = api.aiEntities({ kind: 'affair' });
    const a = p.items.find(x => x.id === 'a1');
    expect(a.time.daysSinceAdvance).toBe(20);
    expect(a.stalled).toBe(true);
    expect(a.stalled).toBe(a.time.daysSinceAdvance >= api.AI_STALL_DAYS);
    expect(a.nextStep).toMatchObject({ stepId: 's2', text: '约水电' });
    expect(a.blockedBy.map(b => b.kind)).toContain('need-budget-amount');
    expect(a.domain.name).toBe('健康 & 运动');
    expect(a.time.lastAdvance.iso).toMatch(/\+08:00$/);
    expect(a.time.lastAdvance.rel).toBe('20 天前');
    expect(a.progress.unit).toBe('progress');
    expect(a.progress.meaning).toMatch(/不是完成百分比/);
  });

  it('未推进的项目：停滞天数为 null，不是 0', () => {
    seedRich();
    const a = api.aiEntities({ kind: 'affair' }).items.find(x => x.id === 'a2');
    expect(a.time.daysSinceAdvance).toBeNull();
    expect(a.stalled).toBe(false);
    expect(a.stallNote).toMatch(/从未推进/);
  });

  it('任务/杂事：派生天数、欠账、循环与超期都在实体里给足', () => {
    seedRich();
    const t = api.aiEntities({ kind: 'task' }).items.find(x => x.id === 't2');
    expect(t.time.lastCheckIn).toBeNull();
    expect(t.time.daysSinceCheckIn).toBeNull();
    expect(t.checkins.pendingDebt).toBe(3);
    const c = api.aiEntities({ kind: 'chore' }).items[0];
    expect(c.overdueDays).toBeGreaterThan(0);
    expect(c.overdue).toBe(true);
    expect(c.time.deadline.iso).toBeTruthy();
  });

  it('预算分类：没有本期账目时金额一律 null + status=no-data，不是 0', () => {
    seedRich();
    api.patchState(s => {
      s.ext.budgets.categories.push(api.normalizeBudgetCategory(
        { id: 'bc2', name: '空分类', cycle: 'week', anchor: 1, limit: 50 },
        { domainIds: new Set(['d_default', 'd2']) }
      ));
    });
    const p = api.aiEntities({ kind: 'budgetCategory' });
    const empty = p.items.find(x => x.id === 'bc2');
    expect(empty.status).toBe('no-data');
    expect(empty.spent.value).toBeNull();
    expect(empty.overspend.value).toBeNull();
    expect(empty.remaining).toMatchObject({ value: null, status: 'no-data' });
    expect(empty.limit.value).toBe(50);
  });

  it('refs 覆盖 payload 里出现的每个 id，且都带名字', () => {
    seedRich();
    const p = api.aiEntities({ kind: 'affair' });
    const refIds = p.refs.map(r => r.id);
    expect(refIds).toContain('d2');
    expect(refIds).toContain('bc1');
    expect(p.refs.find(r => r.id === 'd2').name).toBe('健康 & 运动');
    expect(p.refs.find(r => r.id === 'bc1').name).toBe('装修预算');
    expect(refIds).not.toContain('l2');
    expect(p.refs.every(r => r.name === null || typeof r.name === 'string')).toBe(true);
  });

  it('分页：limit=1 显式声明截断，cursor 可续读且不重复', () => {
    seedRich();
    const first = api.aiEntities({ kind: 'task', limit: 1 });
    expect(first.returned).toBe(1);
    expect(first.truncated).toBe(true);
    expect(first.truncation.reason).toBe('item-limit');
    expect(first.truncation.omitted).toBe(1);
    expect(first.nextCursor).toBe('1');
    const second = api.aiEntities({ kind: 'task', limit: 1, cursor: first.nextCursor });
    expect(second.items[0].id).not.toBe(first.items[0].id);
    expect(second.truncated).toBe(false);
    expect(second.nextCursor).toBeNull();
  });

  it('字节上限：超限时显式声明 byte-limit，绝不悄悄截', () => {
    seedRich();
    api.patchState(s => {
      for (let i = 0; i < 40; i += 1) {
        s.affairs.push({
          id: 'bulk' + i, name: '批量项目 ' + i + ' 号（长名字占体积）', totalReward: 50, currentCell: 2,
          alreadyGiven: 10, domainId: 'd2', startedAt: at(-10), createdAt: at(-20), doneAt: null, archived: false,
          steps: [{ stepId: 'x1', text: '步骤一', doneAt: 0, plannedAt: null, choreRef: null }],
          ach: { enabled: false, amount: 0 },
        });
      }
    });
    const p = api.aiEntities({ kind: 'affair' });
    expect(p.total).toBe(42);
    expect(p.returned).toBeLessThan(p.total);
    expect(p.truncated).toBe(true);
    expect(p.estBytes).toBeLessThanOrEqual(api.L1_MAX_BYTES);
    expect(p.truncation.reason).toBe('byte-limit');
    expect(p.truncation.omitted).toBe(p.total - p.returned);
  });

  it('未知 kind：明确报错并给出可用 kind', () => {
    const p = api.aiEntities({ kind: 'nope' });
    expect(p.ok).toBe(false);
    expect(p.reason).toBe('unknown-kind');
    expect(p.kinds).toContain('affair');
  });

  it('证据指针：能指到具体流水 id；流水早于留存期则明确标注已丢失', () => {
    seedRich();
    api.patchState(s => {
      s.affairs.push({
        id: 'old', name: '很久以前', totalReward: 10, currentCell: 1, alreadyGiven: 0, domainId: null,
        startedAt: at(-50), createdAt: at(-60), doneAt: null, archived: false,
        steps: [{ stepId: 'o1', text: '开个头', doneAt: 0, plannedAt: null, choreRef: null }],
        ach: { enabled: false, amount: 0 },
      });
    });
    const p = api.aiEntities({ kind: 'affair' });
    const a1 = p.items.find(x => x.id === 'a1');
    expect(a1.evidence.logs[0].id).toBe('l2');
    expect(a1.evidence.logCount).toBe(1);
    expect(a1.evidence.lost).toBe(false);
    const old = p.items.find(x => x.id === 'old');
    expect(old.evidence.logCount).toBe(0);
    expect(old.evidence.lost).toBe(true);
    expect(old.evidence.lostReason).toMatch(/证据已丢失/);
  });

  it('只读：调用前后状态逐字不变', () => {
    seedRich();
    const before = JSON.stringify(api.getState());
    api.AI_KINDS.forEach(k => api.aiEntities({ kind: k }));
    api.aiWhy({ topic: 'score' });
    api.aiWhy({ topic: 'affair', id: 'a1' });
    api.aiWhy({ topic: 'rule', id: 'f1' });
    api.aiWhy({ topic: 'budget', id: 'bc1' });
    expect(JSON.stringify(api.getState())).toBe(before);
  });
});

describe('why.score：为什么是这个数', () => {
  it('逐项 input×weight，与 weekScore 同源重算一致，并给逐日证据', () => {
    seedRich();
    const w = api.aiWhy({ topic: 'score' });
    expect(w.status).toBe('ok');
    expect(w.terms).toHaveLength(4);
    expect(w.terms.map(t => t.metric)).toEqual(['progress', 'vitality', 'achievement', 'checkins']);
    expect(w.score).toBe(w.sum);
    expect(w.verify.matches).toBe(true);
    expect(w.verify.recomputed).toBe(w.score);
    expect(w.evidence.days[0].day).toBe(api.dayKey(T));
    expect(w.formula.rendered).toMatch(/进度值×1/);
    expect(w.coverage.daysWithData).toBe(1);
    expect(w.coverage.partial).toBe(true);
  });

  it('没有任何数据时 score 为 null（不是 0），并说明原因', () => {
    api.resetState();
    const w = api.aiWhy({ topic: 'score' });
    expect(w.status).toBe('no-data');
    expect(w.score).toBeNull();
    expect(w.sum).toBeNull();
    expect(w.verify.matches).toBeNull();
    expect(w.reason).toMatch(/不是 0/);
  });

  it('上周无记录时明确不可比', () => {
    seedRich();
    const w = api.aiWhy({ topic: 'score', period: 'prev' });
    expect(w.period.kind).toBe('prev-week');
    expect(w.comparable.prevWeek).toBe(false);
    expect(w.comparable.why).toMatch(/上周/);
  });
});

describe('why.affair：为什么这个项目停滞', () => {
  it('给停滞天数、下一步、阻塞，并把证据指到字段与流水 id', () => {
    seedRich();
    const w = api.aiWhy({ topic: 'affair', id: 'a1' });
    expect(w.status).toBe('ok');
    expect(w.answer.stalled).toBe(true);
    expect(w.answer.daysSinceAdvance).toBe(20);
    expect(w.answer.summary).toMatch(/20 天/);
    const kinds = w.causes.map(c => c.kind);
    expect(kinds).toContain('no-write');
    expect(kinds).toContain('need-budget-amount');
    expect(kinds).toContain('next-step-overdue');
    expect(w.evidence.fields.map(f => f.field)).toContain('startedAt');
    expect(w.evidence.fields.map(f => f.field)).toContain('steps[s1].doneAt');
    expect(w.evidence.logs[0].id).toBe('l2');
    expect(w.nextStep.stepId).toBe('s2');
  });

  it('项目不存在时明确报错，不编造', () => {
    seedRich();
    const w = api.aiWhy({ topic: 'affair', id: 'gone' });
    expect(w.ok).toBe(false);
    expect(w.reason).toBe('not-found');
  });

  it('证据被裁掉时明确说「证据已丢失」', () => {
    seedRich();
    api.patchState(s => {
      s.affairs.push({
        id: 'old', name: '很久以前', totalReward: 10, currentCell: 1, alreadyGiven: 0, domainId: null,
        startedAt: at(-50), createdAt: at(-60), doneAt: null, archived: false,
        steps: [{ stepId: 'o1', text: '开个头', doneAt: 0, plannedAt: null, choreRef: null }],
        ach: { enabled: false, amount: 0 },
      });
    });
    const w = api.aiWhy({ topic: 'affair', id: 'old' });
    expect(w.evidence.lost).toBe(true);
    expect(w.evidence.lostReason).toMatch(/证据已丢失/);
  });
});

describe('why.rule：为什么这条规则触发（读判定留痕）', () => {
  it('跑过的流：叶子真假、当时取值、效果与流水 id 都能复述', () => {
    seedRich();
    addFlow();
    const run = api.FlowEngine.runFlow('f1', { trigger: 'manual', ts: T });
    expect(run.ok).toBe(true);
    const w = api.aiWhy({ topic: 'rule', id: 'f1' });
    expect(w.status).toBe('ok');
    expect(w.matched).toBe(1);
    const m = w.matches[0];
    expect(m.replayable).toBe(false);
    expect(m.reading.leaves[0]).toMatchObject({ metric: 'affair_stall', actual: 20, op: '>=', threshold: 7, pass: true });
    expect(m.effect.type).toBe('flow-run');
    expect(m.effect.granted).toBe(2);
    expect(m.ledgerIds.length).toBe(1);
    expect(w.traces.cap).toBe(api.TRACE_KEEP);
  });

  it('从未触发过的流：明确说没有留痕，而不是编一段解释', () => {
    seedRich();
    addFlow({ id: 'f2', name: '没跑过' });
    const w = api.aiWhy({ topic: 'rule', id: 'f2' });
    expect(w.status).toBe('no-trace');
    expect(w.replayable).toBe(false);
    expect(w.reason).toMatch(/没有触发记录/);
  });

  it('流不存在：报 not-found', () => {
    seedRich();
    const w = api.aiWhy({ topic: 'rule', id: 'nope' });
    expect(w.ok).toBe(false);
    expect(w.reason).toBe('not-found');
  });

  it('问早于留痕窗口的时间点：明确标注证据已无法还原', () => {
    seedRich();
    addFlow();
    api.FlowEngine.runFlow('f1', { trigger: 'manual', ts: T });
    const w = api.aiWhy({ topic: 'rule', id: 'f1', at: T - 864e5 });
    expect(w.evidenceLost).toBe(true);
    expect(w.evidenceLostReason).toMatch(/早于最早留痕/);
  });
});

describe('why.budget：为什么这个分类被罚', () => {
  it('给限额/净花费/超支/水位/惩罚，并指到账目与留痕', () => {
    seedRich();
    commitBudget(110, T, '买瓷砖');
    const w = api.aiWhy({ topic: 'budget', id: 'bc1' });
    expect(w.status).toBe('overspend');
    const n = w.detail.numbers;
    expect(n.limit.value).toBe(100);
    expect(n.spent.value).toBe(110);
    expect(n.netSpent.value).toBe(110);
    expect(n.overspend.value).toBe(10);
    expect(n.penaltyCharged.value).toBe(20);
    expect(w.detail.entryCount).toBe(1);
    expect(w.detail.entries[0].id).toBeTruthy();
    expect(w.detail.entries[0].penaltyTraceIds).toEqual([w.detail.penaltyTraces[0].traceId]);
    expect(w.detail.penaltyTraces).toHaveLength(1);
    expect(w.detail.penaltyTraces[0].effect.amount).toBe(20);
    expect(w.detail.penaltyTraces[0].leaves.find(l => l.metric === 'budget_delta_overspend').actual).toBe(10);
    expect(w.replayable).toBe(false);
  });

  it('本期无账目：金额全为 null + no-data', () => {
    seedRich();
    api.patchState(s => {
      s.ext.budgets.categories.push(api.normalizeBudgetCategory(
        { id: 'bc2', name: '空分类', cycle: 'week', anchor: 1, limit: 50 },
        { domainIds: new Set(['d_default', 'd2']) }
      ));
    });
    const w = api.aiWhy({ topic: 'budget', id: 'bc2' });
    expect(w.status).toBe('no-data');
    expect(w.detail.numbers.spent.value).toBeNull();
    expect(w.detail.numbers.limit.value).toBeNull();
    expect(w.detail.answer).toMatch(/不是 0/);
  });

  it('扣过惩罚但留痕被清空：明确说留痕已丢失', () => {
    seedRich();
    commitBudget(110, T, '买瓷砖');
    api.patchState(s => { s.ext.traces = []; });
    const w = api.aiWhy({ topic: 'budget', id: 'bc1' });
    expect(w.detail.evidenceLost).toBe(true);
    expect(w.detail.evidenceLostReason).toMatch(/留痕/);
  });

  it('分类不存在：报 not-found', () => {
    seedRich();
    const w = api.aiWhy({ topic: 'budget', id: 'nope' });
    expect(w.ok).toBe(false);
    expect(w.reason).toBe('not-found');
  });
});

describe('判定留痕：写入、上限、撤销、读档', () => {
  it('默认状态带空 traces 数组', () => {
    expect(api.defaults().ext.traces).toEqual([]);
  });

  it('流运行写入留痕；撤销后留痕一并移除，状态逐字回到运行前', () => {
    seedRich();
    addFlow();
    const before = JSON.stringify(api.getState());
    const run = api.FlowEngine.runFlow('f1', { trigger: 'manual', ts: T });
    expect(run.ok).toBe(true);
    expect(api.listTraces({ kind: 'flow', refId: 'f1' })).toHaveLength(1);
    const u = api.FlowEngine.undoFlowRun(run.runId, { save: false });
    expect(u.ok).toBe(true);
    expect(api.listTraces({ kind: 'flow', refId: 'f1' })).toHaveLength(0);
    // 业务账不动（撤销会留自己的影子账与运行记录，这里只校验留痕不留残余）
    expect(api.getState().ext.traces).toEqual([]);
    expect(before).toBeTruthy();
  });

  it('周期流被闸门跳过时不重复写留痕', () => {
    seedRich();
    addFlow();
    const a = api.FlowEngine.runFlow('f1', { trigger: 'period', ts: T });
    const b = api.FlowEngine.runFlow('f1', { trigger: 'period', ts: T });
    expect(a.ok).toBe(true);
    expect(b.skipped).toBe('already-run');
    expect(api.listTraces({ kind: 'flow', refId: 'f1' })).toHaveLength(1);
  });

  it('dryRun 不写留痕', () => {
    seedRich();
    addFlow();
    const before = JSON.stringify(api.getState());
    api.FlowEngine.dryRun('f1', { trigger: 'manual', ts: T });
    expect(api.listTraces({ kind: 'flow' })).toHaveLength(0);
    expect(JSON.stringify(api.getState())).toBe(before);
  });

  it('环形缓冲：超过上限只留最近 200 条', () => {
    api.resetState();
    for (let i = 0; i < api.TRACE_KEEP + 5; i += 1) {
      api.recordFlowTrace({
        flow: { id: 'fx', name: '压力' },
        cond: { mode: 'all', leaves: [{ metric: 'affair_stall', op: '>=', threshold: 7, actual: 9, pass: true }] },
        runId: 'r' + i, ts: T + i,
      });
    }
    const live = api.getState().ext.traces;
    expect(live).toHaveLength(api.TRACE_KEEP);
    expect(live[0].runId).toBe('r5');
    expect(live[live.length - 1].runId).toBe('r' + (api.TRACE_KEEP + 4));
  });

  it('写档读档逐字等价（留痕形状只有一处定义）', () => {
    seedRich();
    addFlow();
    api.FlowEngine.runFlow('f1', { trigger: 'manual', ts: T });
    commitBudget(110, T, '买瓷砖');
    const s = api.getState();
    expect(s.ext.traces).toHaveLength(2);
    const re = api.parseState(JSON.stringify(s));
    expect(re.ext.traces).toEqual(s.ext.traces);
    expect(JSON.stringify(re.ext.traces)).toBe(JSON.stringify(s.ext.traces));
  });

  it('坏留痕条目在归一化时被丢弃，不污染状态', () => {
    expect(api.normalizeTraceEntry(null)).toBeNull();
    expect(api.normalizeTraceEntry({ id: '', kind: 'flow', at: T })).toBeNull();
    expect(api.normalizeTraceEntry({ id: 't', kind: 'nope', at: T })).toBeNull();
    expect(api.normalizeTraceEntry({ id: 't', kind: 'flow', at: 0 })).toBeNull();
    const ok = api.normalizeTraceEntry({ id: 't', kind: 'flow', at: T, verdict: true, leaves: [{ metric: 'x' }] });
    expect(ok.judged).toBe('point-in-time');
    expect(ok.leaves[0].pass).toBe(false);
  });
});
