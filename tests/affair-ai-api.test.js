// AI 接口第一段与第三段：affairCreate / affairGet / affairCompleteStep / affairAddStepCore / affairList。
// 关注三件事：校验失败零写入、写入走单个事务、读接口交出的是深拷贝而不是活对象。
import { describe, it, expect, beforeEach } from 'vitest';
import { api } from './shim.js';

const AT = 1735689600000;      // 2025-01-01 00:00:00 +08:00
const AT2 = 1735776000000;     // 次日

function seed() {
  api.resetState({
    domains: [{ id: 'd_default', name: '默认' }, { id: 'd2', name: '健康' }],
    scores: { vitality: 0, progress: { d_default: 0 }, achievement: 0 },
    affairs: [],
  });
}

function live() { return api.getLive(); }
function liveAffair(id) { return live().affairs.find(function (x) { return x && x.id === id; }); }

beforeEach(seed);

describe('affairCreate', () => {
  it('创建成功：名称/奖励/计划时间/标签/步骤落库，stepId 已生成且唯一', () => {
    const r = api.affairCreate({
      name: '  装修  ', totalReward: 100, plannedAt: AT, domainId: 'd_default',
      tags: ['家庭', '@周末', '家庭'],
      steps: [{ text: '拆旧' }, { text: '铺线', plannedAt: AT2 }],
    });
    expect(r.ok).toBe(true);
    expect(r.affairId).toBeTruthy();
    expect(r.steps).toBe(2);

    const a = liveAffair(r.affairId);
    expect(a).toBeTruthy();
    expect(a.name).toBe('装修');
    expect(a.totalReward).toBe(100);
    expect(a.currentCell).toBe(0);
    expect(a.alreadyGiven).toBe(0);
    expect(a.doneAt).toBeNull();
    expect(a.startedAt).toBeNull();
    expect(a.domainId).toBe('d_default');
    expect(a.plannedAt).toBe(AT);
    expect(a.archived).toBe(false);
    expect(a.tags).toEqual(['家庭', '@周末']);   // 归一化去重，保留原拼写与顺序

    expect(a.steps.length).toBe(2);
    expect(a.steps[0].text).toBe('拆旧');
    expect(a.steps[0].doneAt).toBeNull();
    expect(a.steps[0].plannedAt).toBeNull();
    expect(a.steps[1].text).toBe('铺线');
    expect(a.steps[1].plannedAt).toBe(AT2);
    expect(a.steps[0].stepId).toBeTruthy();
    expect(a.steps[1].stepId).toBeTruthy();
    expect(a.steps[0].stepId).not.toBe(a.steps[1].stepId);

    const s = api.getState();
    expect(s.affairs.length).toBe(1);
    expect(s.logs.some(function (l) { return l.src === 'affair-create' && /装修/.test(l.desc); })).toBe(true);
  });

  it('缺省值：不给奖励/曲线/步骤也能创建，奖励为 0、曲线为 even', () => {
    const r = api.affairCreate({ name: '只有名字' });
    expect(r.ok).toBe(true);
    const a = liveAffair(r.affairId);
    expect(a.totalReward).toBe(0);
    expect(a.steps).toEqual([]);
    expect(a.tags).toEqual([]);
    expect(a.budget).toBeNull();
    expect(a.ach).toEqual({ enabled: false, amount: 0 });
    expect(a.curve.type).toBe('even');
    expect(a.curve.values).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  });

  it('名称为空：返回 name-required，零写入', () => {
    const r = api.affairCreate({ name: '   ' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('name-required');
    expect(typeof r.detail).toBe('string');
    const s = api.getState();
    expect(s.affairs.length).toBe(0);
    expect(s.logs.length).toBe(0);
  });

  it('步骤格式非法：返回 steps-invalid，零写入', () => {
    const bad = [
      { name: 'A', steps: '两步' },
      { name: 'B', steps: [{ text: '  ' }] },
      { name: 'C', steps: [null] },
      { name: 'D', steps: [{ text: 'ok' }, { text: '第二步', plannedAt: '不是时间' }] },
    ];
    bad.forEach(function (input) {
      const r = api.affairCreate(input);
      expect(r.ok, JSON.stringify(input)).toBe(false);
      expect(r.reason, JSON.stringify(input)).toBe('steps-invalid');
    });
    const s = api.getState();
    expect(s.affairs.length).toBe(0);
    expect(s.logs.length).toBe(0);
  });

  it('其它非法入参按原因分类拒绝，且都不落库', () => {
    expect(api.affairCreate({ name: 'A', totalReward: -1 }).reason).toBe('reward-invalid');
    expect(api.affairCreate({ name: 'A', curve: { type: 'even', values: [1, 2] } }).reason).toBe('curve-invalid');
    expect(api.affairCreate({ name: 'A', domainId: 'ghost' }).reason).toBe('domain-not-found');
    expect(api.affairCreate({ name: 'A', plannedAt: -5 }).reason).toBe('planned-at-invalid');
    expect(api.affairCreate({ name: 'A', tags: '家庭' }).reason).toBe('tags-invalid');
    expect(api.affairCreate({ name: 'A', ach: { enabled: true, amount: -1 } }).reason).toBe('ach-invalid');
    expect(api.affairCreate({ name: 'A', budget: 'bc1' }).reason).toBe('budget-invalid');
    expect(api.affairCreate('不是对象').reason).toBe('invalid-input');
    const s = api.getState();
    expect(s.affairs.length).toBe(0);
    expect(s.logs.length).toBe(0);
  });

  it('创建走事务：事务体抛错时状态完全回滚', () => {
    // 创建只写一条账本事件、不发奖，所以创建期唯一的账务入口是 Ledger.event
    // （Ledger.post 在创建阶段不会被调用，见 affair-core 的注释）。
    const realEvent = api.Ledger.event;
    api.Ledger.event = function () { throw new Error('boom'); };
    try {
      const r = api.affairCreate({ name: '会被回滚', totalReward: 10, steps: [{ text: '一步' }] });
      expect(r.ok).toBe(false);
      expect(r.reason).toBe('txn-failed');
    } finally {
      api.Ledger.event = realEvent;
    }

    let s = api.getState();
    expect(s.affairs.length).toBe(0);
    expect(s.logs.length).toBe(0);

    // 回滚后事务状态干净，下一次创建照常成功
    const ok = api.affairCreate({ name: '重试成功' });
    expect(ok.ok).toBe(true);
    s = api.getState();
    expect(s.affairs.length).toBe(1);
    expect(s.logs.some(function (l) { return l.src === 'affair-create'; })).toBe(true);
  });
});

describe('affairGet', () => {
  it('返回项目快照的字段与进度', () => {
    const created = api.affairCreate({
      name: '装修', totalReward: 100, domainId: 'd_default',
      tags: ['家庭'], steps: [{ text: '拆旧' }],
    });
    const r = api.affairGet(created.affairId);
    expect(r.ok).toBe(true);
    const a = r.affair;
    expect(a.id).toBe(created.affairId);
    expect(a.name).toBe('装修');
    expect(a.currentCell).toBe(0);
    expect(a.totalReward).toBe(100);
    expect(a.progress).toEqual({ given: 0, target: 10 });  // even 曲线第 0 档 = 10%
    expect(a.curveType).toBe('even');
    expect(a.tags).toEqual(['家庭']);
    expect(a.steps.length).toBe(1);
    expect(a.steps[0].text).toBe('拆旧');
    expect(a.steps[0].choreRef).toBeNull();
    expect(a.canUndo).toBe(false);
    expect(a.undoDepth).toBe(0);
  });

  it('返回的是深拷贝：改返回值不影响 state（红线）', () => {
    const created = api.affairCreate({
      name: '装修', totalReward: 100, tags: ['家庭'],
      steps: [{ text: '拆旧' }],
      budget: { categoryId: 'bc1', mode: 'fixed', amount: 20, lastAmount: 0 },
    });
    const snap = api.affairGet(created.affairId).affair;
    snap.name = '被改过';
    snap.currentCell = 9;
    snap.tags.push('脏标签');
    snap.steps[0].text = '被改过的步骤';
    snap.curve.values[0] = 999;
    snap.ach.amount = 999;
    snap.budget.amount = 999;

    const again = api.affairGet(created.affairId).affair;
    expect(again.name).toBe('装修');
    expect(again.currentCell).toBe(0);
    expect(again.tags).toEqual(['家庭']);
    expect(again.steps[0].text).toBe('拆旧');
    expect(again.curve.values[0]).toBe(10);
    expect(again.ach.amount).toBe(0);
    expect(again.budget.amount).toBe(20);
  });

  it('返回对象与 state 内的对象没有任何共享引用', () => {
    const created = api.affairCreate({
      name: '装修', tags: ['家庭'], steps: [{ text: '拆旧' }],
      budget: { categoryId: 'bc1', mode: 'fixed', amount: 20, lastAmount: 0 },
    });
    const a = liveAffair(created.affairId);
    const snap = api.affairGet(created.affairId).affair;
    expect(snap).not.toBe(a);
    expect(snap.steps).not.toBe(a.steps);
    expect(snap.steps[0]).not.toBe(a.steps[0]);
    expect(snap.tags).not.toBe(a.tags);
    expect(snap.curve.values).not.toBe(a.curve.values);
    expect(snap.curve).not.toBe(a.curve);
    expect(snap.ach).not.toBe(a.ach);
    expect(snap.budget).not.toBe(a.budget);
  });

  it('只读：老存档的步骤没有 stepId 时返回空串，且不在读路径上补写', () => {
    api.patchState(function (s) {
      s.affairs.push({
        id: 'old', name: '老项目', totalReward: 10,
        curve: { type: 'even', values: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100] },
        currentCell: 0, alreadyGiven: 0, steps: [{ text: '第一步', doneAt: null }],
        ach: { enabled: false, amount: 0 }, budget: null,
      });
    });
    const r = api.affairGet('old');
    expect(r.ok).toBe(true);
    expect(r.affair.steps[0].stepId).toBe('');
    const s = api.getState();
    expect(Object.prototype.hasOwnProperty.call(s.affairs.find(function (x) { return x.id === 'old'; }).steps[0], 'stepId')).toBe(false);
  });

  it('查不存在的 id：明确失败，不抛异常', () => {
    expect(function () { api.affairGet('nope'); }).not.toThrow();
    expect(api.affairGet('nope')).toEqual({ ok: false, reason: 'not-found', detail: '项目不存在' });
    expect(api.affairGet(undefined).reason).toBe('not-found');
    expect(api.affairGet(null).reason).toBe('not-found');
  });

  it('canUndo / undoDepth 随推进变化', () => {
    const created = api.affairCreate({
      name: '装修', totalReward: 100, steps: [{ text: '拆旧' }, { text: '铺线' }],
    });
    api.advanceAffairStep(created.affairId);
    const a = api.affairGet(created.affairId).affair;
    expect(a.currentCell).toBe(1);
    expect(a.steps[0].doneAt).toBeTruthy();
    expect(a.canUndo).toBe(true);
    expect(a.undoDepth).toBe(1);
    expect(a.progress.given).toBe(20);
  });
});

// ===== 第三段：affairCompleteStep / affairAddStepCore / affairList =====

function made(steps, over) {
  const r = api.affairCreate(Object.assign({ name: '装修', totalReward: 10, steps: steps }, over || {}));
  expect(r.ok).toBe(true);
  return r.affairId;
}
function snapOf(id) { return api.affairGet(id).affair; }
function undoDepth(id) { return ((api.getState().affairUndo || {})[id] || []).length; }
function dlgTitle() { return globalThis.document.getElementById('budgetAmountTitle').textContent; }
function resetDlg() { globalThis.document.getElementById('budgetAmountTitle').textContent = '__idle__'; }
function addCategory() {
  api.patchState(function (s) {
    s.ext.budgets.categories.push(api.normalizeBudgetCategory({
      id: 'bc1', name: '餐饮', cycle: 'week', anchor: 1, limit: 100,
      defaultProgressDomainId: 'd_default',
    }, { domainIds: new Set(['d_default']) }));
  });
}

describe('affairCompleteStep', () => {
  it('按 stepId 完成「指定的那一步」，不是第一个未完成的', () => {
    const id = made([{ text: '拆旧' }, { text: '铺线' }, { text: '验收' }]);
    const s2 = snapOf(id).steps[1].stepId;
    const r = api.affairCompleteStep(id, { stepId: s2 });
    expect(r.ok).toBe(true);
    expect(r.stepId).toBe(s2);
    expect(r.cell).toBe(1);
    expect(r.granted).toBe(2);          // even 曲线第 1 档 = 20% × 10
    const a = snapOf(id);
    expect(a.steps[0].doneAt).toBeNull();
    expect(a.steps[1].doneAt).toBeTruthy();
    expect(a.steps[2].doneAt).toBeNull();
  });

  it('也接受裸 stepId 字符串', () => {
    const id = made([{ text: '拆旧' }]);
    const s1 = snapOf(id).steps[0].stepId;
    expect(api.affairCompleteStep(id, s1).ok).toBe(true);
    expect(snapOf(id).steps[0].doneAt).toBeTruthy();
  });

  it('下标 / 文本定位一律拒绝为 use-step-id，且零写入', () => {
    const id = made([{ text: '拆旧' }, { text: '铺线' }]);
    const before = api.getState();
    const bad = [0, { index: 0 }, { index: -1 }, { text: '拆旧' }, { expectedText: '拆旧' }];
    bad.forEach(function (ref) {
      const r = api.affairCompleteStep(id, ref);
      expect(r.ok, JSON.stringify(ref)).toBe(false);
      expect(r.reason, JSON.stringify(ref)).toBe('use-step-id');
      expect(r.detail).toContain('stepId');
    });
    // 传「步骤文本」而不是 stepId：同样拒绝并指回 stepId
    expect(api.affairCompleteStep(id, '拆旧')).toMatchObject({ ok: false, reason: 'use-step-id' });

    const after = api.getState();
    expect(after.affairs).toEqual(before.affairs);
    expect(after.logs).toEqual(before.logs);
    expect(undoDepth(id)).toBe(0);
  });

  it('stepId 不存在 / 步骤已完成 / 项目已完成 / 项目不存在：各自明确失败', () => {
    const id = made([{ text: '拆旧' }, { text: '铺线' }]);
    expect(api.affairCompleteStep(id, { stepId: 'ghost' })).toMatchObject({ ok: false, reason: 'step-not-found' });
    expect(api.affairCompleteStep('nope', { stepId: 'x' })).toMatchObject({ ok: false, reason: 'not-found' });
    expect(api.affairCompleteStep(id, {})).toMatchObject({ ok: false, reason: 'step-ref-invalid' });

    const s1 = snapOf(id).steps[0].stepId;
    expect(api.affairCompleteStep(id, { stepId: s1 }).ok).toBe(true);
    const again = api.affairCompleteStep(id, { stepId: s1 });
    expect(again).toMatchObject({ ok: false, reason: 'step-already-done' });
    expect(again.detail).toBeTruthy();
    expect(snapOf(id).currentCell).toBe(1);      // 重复调用不推进
  });

  it('最后一步完成即整个项目收口（cell=9 + done）', () => {
    const id = made([{ text: '拆旧' }], { ach: { enabled: true, amount: 3 } });
    const s1 = snapOf(id).steps[0].stepId;
    const r = api.affairCompleteStep(id, { stepId: s1 });
    expect(r.cell).toBe(9);
    expect(r.done).toBe(true);
    expect(r.achievement).toBe(3);
    expect(snapOf(id).doneAt).toBeTruthy();
    expect(api.affairCompleteStep(id, { stepId: s1 })).toMatchObject({ ok: false, reason: 'done' });
  });

  it('prompt 预算：不给金额 → need-budget-amount 且不弹框、零写入；给金额 → 推进并写账', () => {
    addCategory();
    const id = made([{ text: '拆旧' }], { budget: { categoryId: 'bc1', mode: 'prompt', amount: 0, lastAmount: 0 } });
    const s1 = snapOf(id).steps[0].stepId;
    resetDlg();

    const r = api.affairCompleteStep(id, { stepId: s1 });
    expect(r).toMatchObject({ ok: false, reason: 'need-budget-amount' });
    expect(r.budget.categoryName).toBe('餐饮');
    expect(dlgTitle()).toBe('__idle__');       // core 不弹框
    expect(snapOf(id).steps[0].doneAt).toBeNull();
    expect(undoDepth(id)).toBe(0);
    expect(api.getState().ext.budgets.ledger).toEqual([]);

    const r2 = api.affairCompleteStep(id, { stepId: s1 }, { budgetAmount: 8 });
    expect(r2.ok).toBe(true);
    expect(r2.cell).toBe(9);                    // 只有一个步骤，完成即收口
    expect(r2.budget).toMatchObject({ status: 'ok', amount: 8, categoryId: 'bc1' });
    const led = api.getState().ext.budgets.ledger;
    expect(led).toHaveLength(1);
    expect(led[0]).toMatchObject({ amount: 8, source: 'affair' });

    // 金额非法：明确失败，零写入
    const id2 = made([{ text: '第二项' }], { budget: { categoryId: 'bc1', mode: 'prompt', amount: 0, lastAmount: 0 } });
    const sX = snapOf(id2).steps[0].stepId;
    expect(api.affairCompleteStep(id2, { stepId: sX }, { budgetAmount: 0 }))
      .toMatchObject({ ok: false, reason: 'budget-amount-invalid' });
    expect(snapOf(id2).steps[0].doneAt).toBeNull();
  });
});

describe('affairAddStepCore', () => {
  it('对已落盘项目追加步骤：分配 stepId、落盘、返回 undoable:false', () => {
    const id = made([{ text: '拆旧' }]);
    const logsBefore = api.getState().logs.length;
    const r = api.affairAddStepCore(id, { text: '  铺线  ', plannedAt: AT2 });
    expect(r.ok).toBe(true);
    expect(r.affairId).toBe(id);
    expect(r.stepId).toBeTruthy();
    expect(r.index).toBe(1);
    expect(r.stepCount).toBe(2);
    expect(r.undoable).toBe(false);
    expect(r.undoNote).toContain('撤销');

    const a = snapOf(id);
    expect(a.steps).toHaveLength(2);
    expect(a.steps[1]).toMatchObject({ text: '铺线', doneAt: null, plannedAt: AT2 });
    expect(a.steps[1].stepId).toBe(r.stepId);
    expect(a.steps[0].stepId).not.toBe(r.stepId);
    // 加步骤不发奖、不记账、不压撤销快照（只有 affairCreate 留下的那一条事件）
    expect(api.getState().logs).toHaveLength(logsBefore);
    expect(undoDepth(id)).toBe(0);
  });

  it('拒绝已完成项目；文本必填；非法入参一律零写入', () => {
    const id = made([]);
    expect(api.affairAddStepCore('nope', { text: '一步' })).toMatchObject({ ok: false, reason: 'not-found' });
    expect(api.affairAddStepCore(id, { text: '   ' })).toMatchObject({ ok: false, reason: 'text-required' });
    expect(api.affairAddStepCore(id, { text: '一步', plannedAt: -1 })).toMatchObject({ ok: false, reason: 'planned-at-invalid' });
    expect(api.affairAddStepCore(id, '一步')).toMatchObject({ ok: false, reason: 'invalid-input' });
    expect(snapOf(id).steps).toEqual([]);

    const done = made([]);
    api.affairAdvance(done);                     // 无步骤 → 直接收口
    expect(api.affairAddStepCore(done, { text: '补一步' })).toMatchObject({ ok: false, reason: 'done' });
    expect(snapOf(done).steps).toEqual([]);
  });

  it('撤销回不滚（undoable:false 的实证）：推进 → 加步骤 → 撤销，步骤仍在', () => {
    const id = made([{ text: '拆旧' }, { text: '铺线' }]);
    api.affairAdvance(id);
    const depth = undoDepth(id);
    expect(depth).toBe(1);

    const add = api.affairAddStepCore(id, { text: '追加一步' });
    expect(add.ok).toBe(true);
    expect(undoDepth(id)).toBe(depth);           // 加步骤不压快照

    api.affairUndoAction(id);
    const a = snapOf(id);
    expect(a.currentCell).toBe(0);               // 进度回退了
    expect(a.steps).toHaveLength(3);             // 但新加的步骤还在
    expect(a.steps[2].text).toBe('追加一步');
  });
});

describe('affairList', () => {
  it('默认只列未归档项目，摘要字段齐全', () => {
    const id = made([{ text: '拆旧' }, { text: '铺线' }], { plannedAt: AT, tags: ['家庭'] });
    api.patchState(function (s) {
      s.affairs.push({
        id: 'arch', name: '归档项目', totalReward: 1, currentCell: 0, alreadyGiven: 0,
        steps: [], ach: { enabled: false, amount: 0 }, archived: true,
      });
    });
    const r = api.affairList();
    expect(r.ok).toBe(true);
    expect(r.count).toBe(1);
    expect(r.affairs).toHaveLength(1);
    expect(r.affairs[0]).toEqual({
      id: id, name: '装修', currentCell: 0, done: false, archived: false,
      plannedAt: AT, tags: ['家庭'], stepCount: 2,
    });

    const arch = api.affairList({ archived: true });
    expect(arch.count).toBe(1);
    expect(arch.affairs[0]).toMatchObject({ id: 'arch', archived: true, done: false });
  });

  it('筛选：done / domainId；非法入参明确拒绝', () => {
    const openId = made([], { domainId: 'd_default' });
    const otherId = made([], { domainId: 'd2' });
    const doneId = made([]);
    api.affairAdvance(doneId);

    expect(api.affairList({ done: true }).affairs.map(function (x) { return x.id; })).toEqual([doneId]);
    expect(api.affairList({ done: false }).count).toBe(2);
    expect(api.affairList({ domainId: 'd2' }).affairs.map(function (x) { return x.id; })).toEqual([otherId]);
    expect(api.affairList({ done: false, domainId: 'd_default' }).affairs.map(function (x) { return x.id; })).toEqual([openId]);
    expect(api.affairList('不是对象')).toMatchObject({ ok: false, reason: 'invalid-input' });
  });

  it('返回的是深拷贝：改返回值不影响 state（红线）', () => {
    const id = made([{ text: '拆旧' }], { tags: ['家庭'] });
    const live = api.getLive().affairs.find(function (x) { return x.id === id; });
    const item = api.affairList().affairs[0];
    expect(item).not.toBe(live);
    expect(item.tags).not.toBe(live.tags);

    item.name = '被改过';
    item.currentCell = 9;
    item.done = true;
    item.tags.push('脏标签');
    item.stepCount = 99;

    const again = api.affairList().affairs[0];
    expect(again.name).toBe('装修');
    expect(again.currentCell).toBe(0);
    expect(again.done).toBe(false);
    expect(again.tags).toEqual(['家庭']);
    expect(again.stepCount).toBe(1);
  });
});
