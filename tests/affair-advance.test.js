// AI 接口第二段：预算闸门拆分 + affairAdvance。
//
// 关注三件事：
// 1) 纯判定 affairPlanBudget 只读不写（none / ok / skip / need-amount 四态）；
// 2) AI 入口 affairAdvance 缺金额时返回 need-budget-amount 且状态完全不变；
// 3) 四个 UI 调用点在 prompt 模式下仍然弹框、确认后写账、取消后不写账。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { api } from './shim.js';

const CURVE = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

const PROMPT_BUDGET = { categoryId: 'bc1', mode: 'prompt', amount: 0, lastAmount: 0 };
const FIXED_BUDGET = { categoryId: 'bc1', mode: 'fixed', amount: 20 };

function seed(over) {
  api.resetState({
    domains: [{ id: 'd_default', name: '默认' }],
    scores: { vitality: 100, progress: { d_default: 0 }, achievement: 0 },
    affairs: [Object.assign({
      id: 'a1', name: '装修', domainId: 'd_default', totalReward: 10,
      curve: { type: 'even', values: CURVE.slice() },
      currentCell: 0, alreadyGiven: 0, steps: [], ach: { enabled: false, amount: 0 },
      createdAt: 1, startedAt: null, doneAt: null, archived: false, budget: null,
    }, over || {})],
  });
  api.patchState(function (s) {
    s.ext.budgets.categories.push(api.normalizeBudgetCategory({
      id: 'bc1', name: '餐饮', cycle: 'week', anchor: 1, limit: 100,
      defaultProgressDomainId: 'd_default',
    }, { domainIds: new Set(['d_default']) }));
  });
}

function liveAffair(id) {
  return api.getLive().affairs.find(function (x) { return x && x.id === id; });
}
function ledger() { return api.getState().ext.budgets.ledger; }
function undoDepth(id) {
  const s = api.getState();
  return ((s.affairUndo || {})[id] || []).length;
}
function dlgTitle() {
  return globalThis.document.getElementById('budgetAmountTitle').textContent;
}
function dlgOpen() {
  // 弹窗打开时一定会把标题改写成“项目推进：<名字>”；调用前先用 resetDlg() 置哨兵，
  // 才能可靠区分“这次真的弹了”与“上一次弹过后残留的文本”。
  return dlgTitle() === '项目推进：装修';
}
function resetDlg() {
  globalThis.document.getElementById('budgetAmountTitle').textContent = '__idle__';
}
function confirmAmount(v) {
  globalThis.document.getElementById('budgetAmountInput').value = String(v);
  api.budgetAmountConfirm();
}

beforeEach(function () { seed(); });

describe('affairPlanBudget：纯判定四态', () => {
  it('未绑定预算 → none，不读分类也不产生计划', () => {
    seed({ budget: null });
    const p = api.affairPlanBudget(liveAffair('a1'), undefined);
    expect(p.status).toBe('none');
    expect(p.plan).toBeNull();
    expect(p.amount).toBe(0);
  });

  it('prompt 模式缺金额 → need-amount，带分类信息且不写任何状态', () => {
    seed({ budget: Object.assign({}, PROMPT_BUDGET) });
    const before = JSON.stringify(api.getState());
    const p = api.affairPlanBudget(liveAffair('a1'), undefined);
    expect(p.status).toBe('need-amount');
    expect(p.request).toMatchObject({
      kind: 'affair', id: 'a1', title: '项目推进：装修',
      categoryId: 'bc1', categoryName: '餐饮', direction: 'spend', currency: 'CNY',
    });
    expect(JSON.stringify(api.getState())).toBe(before);
  });

  it('prompt 模式给了金额 → ok，计划金额就是传入值', () => {
    seed({ budget: Object.assign({}, PROMPT_BUDGET) });
    const p = api.affairPlanBudget(liveAffair('a1'), { amount: 12.5 });
    expect(p.status).toBe('ok');
    expect(p.amount).toBe(12.5);
    expect(p.plan).toMatchObject({ ok: true, amount: 12.5, source: 'affair' });
  });

  it('固定金额 → ok，直接用绑定金额', () => {
    seed({ budget: Object.assign({}, FIXED_BUDGET) });
    const p = api.affairPlanBudget(liveAffair('a1'), undefined);
    expect(p.status).toBe('ok');
    expect(p.amount).toBe(20);
  });

  it('分类已删除 / 已停用 → skip（不是失败），prompt 模式也不再要金额', () => {
    seed({ budget: { categoryId: 'gone', mode: 'prompt', amount: 0, lastAmount: 0 } });
    const p = api.affairPlanBudget(liveAffair('a1'), undefined);
    expect(p.status).toBe('skip');
    expect(p.reason).toContain('已删除');

    seed({ budget: { categoryId: 'bc1', mode: 'prompt', amount: 0, lastAmount: 0 } });
    api.patchState(function (s) { s.ext.budgets.categories[0].enabled = false; });
    const p2 = api.affairPlanBudget(liveAffair('a1'), undefined);
    expect(p2.status).toBe('skip');
    expect(p2.reason).toContain('已停用');
  });
});

describe('affairAdvance：AI 路径', () => {
  it('不给金额且绑定是 prompt → need-budget-amount，状态完全不变', () => {
    seed({ budget: Object.assign({}, PROMPT_BUDGET) });
    const before = api.getState();
    const r = api.affairAdvance('a1');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('need-budget-amount');
    expect(r.budget.categoryName).toBe('餐饮');

    const after = api.getState();
    expect(after.affairs[0]).toMatchObject({ currentCell: 0, alreadyGiven: 0, doneAt: null });
    expect(after.affairs[0].budget.lastAmount).toBe(0);
    expect(after.logs).toEqual(before.logs);
    expect(after.ext.budgets.ledger).toEqual([]);
    expect((after.affairUndo || {}).a1 || []).toEqual([]);
    expect(after.scores.progress.d_default).toBe(0);
  });

  it('给金额 → 正常推进并写现实账，金额与明细正确', () => {
    seed({ budget: Object.assign({}, PROMPT_BUDGET) });
    const r = api.affairAdvance('a1', { budgetAmount: 9.5 });
    expect(r.ok).toBe(true);
    expect(r.cell).toBe(9);
    expect(r.done).toBe(true);
    expect(r.granted).toBe(10);
    expect(r.budget).toMatchObject({ status: 'ok', amount: 9.5, categoryId: 'bc1' });
    expect(r.budget.entryId).toBeTruthy();

    const a = liveAffair('a1');
    expect(a.currentCell).toBe(9);
    expect(a.alreadyGiven).toBe(10);
    expect(a.doneAt).toBeTruthy();
    expect(a.budget.lastAmount).toBe(9.5);
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0]).toMatchObject({ amount: 9.5, source: 'affair', status: 'active' });
    expect(ledger()[0].links.affairId).toBe('a1');
    expect(undoDepth('a1')).toBe(1);
  });

  it('项目不存在 / 已完成 → 明确失败，不再静默', () => {
    expect(api.affairAdvance('nope')).toMatchObject({ ok: false, reason: 'not-found' });
    seed({ doneAt: 123, currentCell: 9, alreadyGiven: 10 });
    expect(api.affairAdvance('a1')).toMatchObject({ ok: false, reason: 'done' });
  });

  it('有未完成步骤：完成第一步并推进一格，返回 stepId', () => {
    seed({ steps: [{ text: '拆旧', stepId: 's1', doneAt: null }, { text: '铺线', stepId: 's2', doneAt: null }] });
    const r = api.affairAdvance('a1');
    expect(r.ok).toBe(true);
    expect(r.cell).toBe(1);
    expect(r.stepId).toBe('s1');
    expect(r.granted).toBe(2);
    expect(liveAffair('a1').steps[0].doneAt).toBeTruthy();
    expect(liveAffair('a1').steps[1].doneAt).toBeNull();
  });

  it('指定目标格数：只允许向前，越界直接失败', () => {
    const r = api.affairAdvance('a1', { cell: 3 });
    expect(r.ok).toBe(true);
    expect(r.cell).toBe(3);
    expect(r.granted).toBe(4);

    expect(api.affairAdvance('a1', { cell: 3 })).toMatchObject({ ok: false, reason: 'not-forward' });
    expect(api.affairAdvance('a1', { cell: 2 })).toMatchObject({ ok: false, reason: 'not-forward' });
    expect(api.affairAdvance('a1', { cell: 10 })).toMatchObject({ ok: false, reason: 'cell-out-of-range' });
    expect(api.affairAdvance('a1', { cell: -1 })).toMatchObject({ ok: false, reason: 'cell-out-of-range' });
    expect(api.affairAdvance('a1', { cell: 2.5 })).toMatchObject({ ok: false, reason: 'cell-out-of-range' });
    expect(liveAffair('a1').currentCell).toBe(3);
  });

  it('分类失效 → 不是失败：推进照常，但返回 budget-skip 且不写账', () => {
    seed({ budget: { categoryId: 'gone', mode: 'prompt', amount: 0, lastAmount: 0 } });
    const r = api.affairAdvance('a1');
    expect(r.ok).toBe(true);
    expect(r.cell).toBe(9);
    expect(r.budget.status).toBe('skip');
    expect(ledger()).toEqual([]);
  });

  it('事务失败 → txn-failed，进度、账目、快照全部回滚', () => {
    seed({ budget: Object.assign({}, FIXED_BUDGET) });
    const real = api.BudgetEngine.commitEntry;
    api.BudgetEngine.commitEntry = function () { throw new Error('boom'); };
    try {
      const r = api.affairAdvance('a1');
      expect(r.ok).toBe(false);
      expect(r.reason).toBe('txn-failed');
    } finally {
      api.BudgetEngine.commitEntry = real;
    }
    const s = api.getState();
    expect(s.affairs[0]).toMatchObject({ currentCell: 0, alreadyGiven: 0, doneAt: null });
    expect(s.ext.budgets.ledger).toEqual([]);
    expect(s.logs).toEqual([]);
    expect((s.affairUndo || {}).a1 || []).toEqual([]);
  });

  it('金额非法 → budget-amount-invalid，零写入', () => {
    seed({ budget: Object.assign({}, PROMPT_BUDGET) });
    expect(api.affairAdvance('a1', { budgetAmount: 0 })).toMatchObject({ ok: false, reason: 'budget-amount-invalid' });
    expect(api.affairAdvance('a1', { budgetAmount: -3 })).toMatchObject({ ok: false, reason: 'budget-amount-invalid' });
    expect(liveAffair('a1').currentCell).toBe(0);
    expect(ledger()).toEqual([]);
  });
});

describe('四个 UI 调用点：prompt 模式仍弹框、确认写账、取消不写账', () => {
  it('调用点 1/4：completeAffairStep（_completeAffairStep）', () => {
    seed({
      budget: Object.assign({}, PROMPT_BUDGET),
      steps: [{ text: '拆旧', stepId: 's1', doneAt: null }, { text: '铺线', stepId: 's2', doneAt: null }],
    });

    resetDlg();
    const r = api.completeAffairStep('a1', 0);
    expect(r).toMatchObject({ ok: false, reason: 'need-budget-amount' });
    expect(dlgOpen()).toBe(true);
    expect(liveAffair('a1')).toMatchObject({ currentCell: 0, alreadyGiven: 0 });
    expect(liveAffair('a1').steps[0].doneAt).toBeNull();
    expect(ledger()).toEqual([]);

    confirmAmount(8);
    const a = liveAffair('a1');
    expect(a.currentCell).toBe(1);
    expect(a.alreadyGiven).toBe(2);
    expect(a.steps[0].doneAt).toBeTruthy();
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0]).toMatchObject({ amount: 8, source: 'affair' });
    expect(ledger()[0].links.affairId).toBe('a1');
  });

  it('调用点 1/4 取消：进度、收益、账目都不留', () => {
    seed({
      budget: Object.assign({}, PROMPT_BUDGET),
      steps: [{ text: '拆旧', stepId: 's1', doneAt: null }],
    });
    resetDlg();
    expect(api.completeAffairStep('a1', 0).reason).toBe('need-budget-amount');
    api.budgetAmountCancel();

    const s = api.getState();
    expect(s.affairs[0]).toMatchObject({ currentCell: 0, alreadyGiven: 0, doneAt: null });
    expect(s.affairs[0].steps[0].doneAt).toBeNull();
    expect(s.ext.budgets.ledger).toEqual([]);
    expect(s.scores.progress.d_default).toBe(0);
    expect((s.affairUndo || {}).a1 || []).toEqual([]);
  });

  it('调用点 2/4：advanceAffairStep（无步骤 → 收口）', () => {
    seed({ budget: Object.assign({}, PROMPT_BUDGET) });

    resetDlg();
    const r = api.advanceAffairStep('a1');
    expect(r).toMatchObject({ ok: false, reason: 'need-budget-amount' });
    expect(dlgOpen()).toBe(true);
    expect(liveAffair('a1')).toMatchObject({ currentCell: 0, alreadyGiven: 0, doneAt: null });
    expect(ledger()).toEqual([]);

    confirmAmount(5);
    const a = liveAffair('a1');
    expect(a.currentCell).toBe(9);
    expect(a.doneAt).toBeTruthy();
    expect(a.alreadyGiven).toBe(10);
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0].amount).toBe(5);
  });

  it('调用点 2/4 取消：不推进、不写账', () => {
    seed({ budget: Object.assign({}, PROMPT_BUDGET) });
    resetDlg();
    expect(api.advanceAffairStep('a1').reason).toBe('need-budget-amount');
    api.budgetAmountCancel();
    const s = api.getState();
    expect(s.affairs[0]).toMatchObject({ currentCell: 0, alreadyGiven: 0, doneAt: null });
    expect(s.ext.budgets.ledger).toEqual([]);
    expect((s.affairUndo || {}).a1 || []).toEqual([]);
  });

  it('调用点 3/4：completeAffair（有未完成步骤也直接收口）', () => {
    seed({
      budget: Object.assign({}, PROMPT_BUDGET),
      steps: [{ text: '拆旧', stepId: 's1', doneAt: null }],
    });

    resetDlg();
    const r = api.completeAffair('a1');
    expect(r).toMatchObject({ ok: false, reason: 'need-budget-amount' });
    expect(dlgOpen()).toBe(true);
    expect(liveAffair('a1').currentCell).toBe(0);
    expect(ledger()).toEqual([]);

    confirmAmount(6);
    const a = liveAffair('a1');
    expect(a.currentCell).toBe(9);
    expect(a.doneAt).toBeTruthy();
    expect(a.steps[0].doneAt).toBeNull();      // 收口不补步骤完成态（与拆分前一致）
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0].amount).toBe(6);
  });

  it('调用点 3/4 取消：保持原状', () => {
    seed({ budget: Object.assign({}, PROMPT_BUDGET) });
    resetDlg();
    expect(api.completeAffair('a1').reason).toBe('need-budget-amount');
    api.budgetAmountCancel();
    const s = api.getState();
    expect(s.affairs[0]).toMatchObject({ currentCell: 0, alreadyGiven: 0, doneAt: null });
    expect(s.ext.budgets.ledger).toEqual([]);
  });

  it('无预算绑定：四个入口都不弹框、正常结算', () => {
    seed({ budget: null });
    resetDlg();
    const r1 = api.advanceAffairStep('a1');
    expect(r1.ok).toBe(true);
    expect(r1.cell).toBe(9);
    expect(dlgTitle()).toBe('__idle__');      // 标题没被改写成项目弹框
    expect(ledger()).toEqual([]);
  });

  it('无预算绑定：completeAffairStep / completeAffair 也不弹框', () => {
    seed({ budget: null, steps: [{ text: '拆旧', stepId: 's1', doneAt: null }, { text: '铺线', stepId: 's2', doneAt: null }] });
    resetDlg();

    const r1 = api.completeAffairStep('a1', 0);
    expect(r1.ok).toBe(true);
    expect(r1.cell).toBe(1);
    expect(dlgTitle()).toBe('__idle__');

    seed({ budget: null, steps: [{ text: '拆旧', stepId: 's1', doneAt: null }] });
    resetDlg();
    const r2 = api.completeAffair('a1');
    expect(r2.ok).toBe(true);
    expect(r2.cell).toBe(9);
    expect(dlgTitle()).toBe('__idle__');
    expect(ledger()).toEqual([]);
  });
});

// ===== 调用点 4/4：进度轴拖拽（prompt 模式松手补记预算）=====
function fakeTrack(width) {
  const listeners = {};
  return {
    _affairBound: false,
    dataset: {},
    addEventListener: function (type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    dispatch: function (type, ev) { (listeners[type] || []).forEach(function (fn) { fn(ev); }); },
    getBoundingClientRect: function () { return { left: 0, top: 0, width: width, height: 10, right: width, bottom: 10 }; },
    setPointerCapture: function () {},
    releasePointerCapture: function () {},
    querySelector: function () { return null; },
  };
}

function setupDrag() {
  const track = fakeTrack(100);
  const axis = {
    dataset: { affairId: 'a1' },
    querySelector: function (sel) { return sel === '.stage-track' ? track : null; },
  };
  const realQSA = globalThis.document.querySelectorAll;
  globalThis.document.querySelectorAll = function (sel) {
    if (sel === '.affair-axis.draggable') return [axis];
    return realQSA.call(this, sel);
  };
  api.initAffairAxes();
  const ev = function (x) { return { clientX: x, clientY: 0, pointerId: 1, preventDefault: function () {} }; };
  return {
    track: track,
    down: function (x) { track.dispatch('pointerdown', ev(x)); },
    move: function (x) { track.dispatch('pointermove', ev(x)); },
    up: function (x) { track.dispatch('pointerup', ev(x)); },
    restore: function () { globalThis.document.querySelectorAll = realQSA; },
  };
}

describe('调用点 4/4：initAffairAxes 拖拽', () => {
  let drag = null;
  afterEach(function () { if (drag) { drag.restore(); drag = null; } });

  it('松手弹框，确认后按输入金额写账', () => {
    seed({ budget: Object.assign({}, PROMPT_BUDGET) });
    drag = setupDrag();
    resetDlg();
    drag.down(0);
    drag.move(35);          // p=0.35 → 第 3 格
    drag.up(35);

    expect(dlgOpen()).toBe(true);
    expect(ledger()).toEqual([]);
    expect(liveAffair('a1').currentCell).toBe(3);   // 拖拽期只结算了虚拟进度

    confirmAmount(12);
    const a = liveAffair('a1');
    expect(a.currentCell).toBe(3);
    expect(a.alreadyGiven).toBe(4);                 // even 第 3 档 = 40%
    expect(a.budget.lastAmount).toBe(12);
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0]).toMatchObject({ amount: 12, source: 'affair' });
    expect(ledger()[0].links.affairId).toBe('a1');
  });

  it('取消后进度与收益一起回退，不写账', () => {
    seed({ budget: Object.assign({}, PROMPT_BUDGET) });
    drag = setupDrag();
    resetDlg();
    drag.down(0);
    drag.move(25);          // p=0.25 → 第 2 格
    drag.up(25);
    expect(dlgOpen()).toBe(true);

    api.budgetAmountCancel();
    const s = api.getState();
    expect(s.affairs[0]).toMatchObject({ currentCell: 0, alreadyGiven: 0, doneAt: null });
    expect(s.scores.progress.d_default).toBe(0);
    expect(s.ext.budgets.ledger).toEqual([]);
    expect(((s.affairUndo || {}).a1 || [])).toEqual([]);
  });

  it('无预算绑定：松手不弹框，直接提交进度', () => {
    seed({ budget: null });
    drag = setupDrag();
    resetDlg();
    drag.down(0);
    drag.move(35);
    drag.up(35);

    expect(dlgTitle()).toBe('__idle__');
    const s = api.getState();
    expect(s.affairs[0].currentCell).toBe(3);
    expect(s.affairs[0].alreadyGiven).toBe(4);
    expect(s.ext.budgets.ledger).toEqual([]);
  });
});
