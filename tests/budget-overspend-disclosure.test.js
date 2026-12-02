// 「超支但没有任何处置」的可见性契约：预览面板 / 绑定弹窗 / 自动记账 toast。
// 只断言展示文案，不改任何金额公式（经济口径由 budget.test.js 与 baseline 守）。
import { describe, it, expect } from 'vitest';
import { api } from './shim.js';

// shim 的 createElement 只存 textContent、不更新 innerHTML，会让 esc() 输出空串。
// 与 dump-render 同样处理：把 textContent 落到转义后的 innerHTML，才能断言真实渲染文本。
const realCreateElement = globalThis.document.createElement.bind(globalThis.document);
globalThis.document.createElement = function (tag) {
  const el = realCreateElement(tag);
  let text = '';
  Object.defineProperty(el, 'textContent', {
    configurable: true,
    get() { return text; },
    set(v) {
      text = String(v == null ? '' : v);
      el.innerHTML = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    },
  });
  return el;
};

const BASE = {
  id: 'bc1', name: '餐饮', cycle: 'week', anchor: 1, limit: 100,
  defaultProgressDomainId: 'd_default',
};
const NO_OVERDRAFT = { enabled: false, currency: 'achievement', rate: 2, maxRealityPerPeriod: 0, maxCostPerPeriod: 150 };

function seed(cat, scores) {
  api.resetState({
    domains: [{ id: 'd_default', name: '默认' }],
    scores: Object.assign({ vitality: 0, progress: {}, achievement: 0 }, scores || {}),
  });
  api.patchState(s => {
    s.ext.budgets.categories.push(api.normalizeBudgetCategory(cat, { domainIds: new Set(['d_default']) }));
  });
}

function penaltyRule(overrides) {
  return api.normalizeBudgetRule(Object.assign({
    id: 'pen1', kind: 'penalty', enabled: true, priority: 1,
    when: { mode: 'all', items: [] },
    target: { account: 'vitality', domainId: '' },
    params: { mode: 'fixed', value: 5, capPerPeriod: null, minAmount: 0, per: 'episode' },
  }, overrides || {}));
}

// 刻意永不成立的条件：用来构造「配了惩罚但本笔未触发」
const NEVER_WHEN = {
  mode: 'all',
  items: [{ range: 'period', metric: 'budget_period_overspend', op: '>', value: 99999, targetType: 'all', target: '', newFilter: 'none', aggregate: 'sum' }],
};

function preview(amount, opts) {
  return api.BudgetEngine.preview('bc1', amount, Date.now(), opts || {});
}

describe('记账预览：超支但无处置必须显式说明', () => {
  it('没配惩罚：写明“未配置”，且不再承诺结算惩罚', () => {
    seed(Object.assign({}, BASE, { overdraft: NO_OVERDRAFT }));
    const plan = preview(150);
    expect(plan.ok).toBe(true);
    const html = api.budgetPreviewHTML(plan, plan);
    expect(html).toContain('该分类未配置超支惩罚');
    expect(html).toContain('本笔不会产生额外后果');
    expect(html).not.toContain('将按规则结算惩罚');
  });

  it('配了惩罚但本笔未触发：区分“配了”与“没配”', () => {
    seed(Object.assign({}, BASE, { overdraft: NO_OVERDRAFT, rules: [penaltyRule({ when: NEVER_WHEN })] }));
    const plan = preview(150);
    expect(plan.effects.length).toBe(0);
    const html = api.budgetPreviewHTML(plan, plan);
    expect(html).toContain('本笔未触发已配置的惩罚');
    expect(html).not.toContain('未配置超支惩罚');
    expect(html).not.toContain('将按规则结算惩罚');
  });

  it('配了惩罚且触发：列出惩罚并保留结算提示', () => {
    seed(Object.assign({}, BASE, { overdraft: NO_OVERDRAFT, rules: [penaltyRule()] }));
    const plan = preview(150);
    expect(plan.effects.some(e => e.kind === 'penalty')).toBe(true);
    const html = api.budgetPreviewHTML(plan, plan);
    expect(html).toContain('超支惩罚 -5');
    expect(html).toContain('确认后将按规则结算惩罚');
  });

  it('勾选扩容抵掉超支后，不再谎报“会让本期超支”', () => {
    seed(
      Object.assign({}, BASE, { overdraft: { enabled: true, currency: 'achievement', rate: 2, maxRealityPerPeriod: 300, maxCostPerPeriod: 150 } }),
      { achievement: 100 },
    );
    const base = preview(150);
    expect(base.needsTopup && base.needsTopup.affordable).toBe(true);
    const withTopup = preview(150, { topup: base.needsTopup.amount });
    expect(withTopup.overspendAfter).toBe(0);
    const html = api.budgetPreviewHTML(withTopup, base);
    expect(html).not.toContain('会让本期超支');
    expect(html).not.toContain('本期超支');
  });

  it('水位徽标说人话：惩罚判定水位（不隐藏）', () => {
    seed(Object.assign({}, BASE, { overdraft: NO_OVERDRAFT }));
    api.Ledger.txn(() => {
      const plan = api.BudgetEngine.prepareEntry('bc1', 150, { ts: Date.now() });
      api.BudgetEngine.commitEntry(null, plan, {});
    }, { save: 'none', render: false });
    const card = api.budgetCatCardHTML(api.BudgetEngine.category('bc1'), Date.now());
    expect(card).toContain('惩罚判定水位');
    expect(card).not.toContain('已计惩罚水位');
  });
});

describe('绑定动作的金额弹窗：不能对超支只字不提', () => {
  function dialogPreview(cat, amount) {
    seed(cat);
    const task = { id: 't9', name: '晨读', budget: { categoryId: 'bc1', mode: 'fixed', amount: 0, direction: 'spend' } };
    api.openBudgetAmountDialog({ kind: 'task', id: 't9', entity: task, title: '打卡', onConfirm() {}, onCancel() {} });
    globalThis.document.getElementById('budgetAmountInput').value = String(amount);
    api.budgetAmountInput();
    return globalThis.document.getElementById('budgetAmountPreview').innerHTML;
  }

  it('超支且没配惩罚：提示超支并说明不扣分', () => {
    const html = dialogPreview(Object.assign({}, BASE, { overdraft: NO_OVERDRAFT }), 150);
    expect(html).toContain('本笔后超支');
    expect(html).toContain('本次不扣分');
  });

  it('超支但配了惩罚且本笔未触发：提示未触发', () => {
    const html = dialogPreview(Object.assign({}, BASE, { overdraft: NO_OVERDRAFT, rules: [penaltyRule({ when: NEVER_WHEN })] }), 150);
    expect(html).toContain('本笔后超支');
    expect(html).toContain('本笔未触发已配置的惩罚');
  });

  it('未超支且无规则：不加任何超支提示', () => {
    const html = dialogPreview(Object.assign({}, BASE, { overdraft: NO_OVERDRAFT }), 10);
    expect(html).not.toContain('超支');
  });
});

describe('unhandledOverspendNote：只在未处置超支时非空', () => {
  it('未超支 / 有惩罚 / 未处置超支 三种结果', () => {
    seed(Object.assign({}, BASE, { overdraft: NO_OVERDRAFT }));
    expect(api.unhandledOverspendNote(preview(10))).toBe('');

    seed(Object.assign({}, BASE, { overdraft: NO_OVERDRAFT, rules: [penaltyRule()] }));
    expect(api.unhandledOverspendNote(preview(150))).toBe('');

    seed(Object.assign({}, BASE, { overdraft: NO_OVERDRAFT }));
    expect(api.unhandledOverspendNote(preview(150))).toBe('（本期已超支 ¥50，未处置）');
  });
});

describe('自动记账 toast：只在未处置超支时追加短后缀', () => {
  function seedBoundTask(cat) {
    api.resetState({
      domains: [{ id: 'd_default', name: '默认' }],
      scores: { vitality: 0, progress: { d_default: 0 }, achievement: 0 },
      tasks: [{
        id: 't1', name: '晨读', collectionId: 'c_default', domainIds: ['d_default'],
        scoreTypes: ['vitality'], initialValue: 5, interestRate: 0, debtRate: 0, vitalityCost: 0,
        checkInCount: 0, streak: 0, lastCheckIn: null, totalEarned: 0, pendingDebt: 0, archived: false,
        budget: { categoryId: 'bc1', mode: 'fixed', amount: 150 },
      }],
    });
    api.patchState(s => {
      s.ext.budgets.categories.push(api.normalizeBudgetCategory(cat, { domainIds: new Set(['d_default']) }));
    });
  }

  function toastTexts() {
    const wrap = globalThis.document.getElementById('toastWrap');
    return (wrap.children || []).map(c => String(c.textContent || ''));
  }

  // toast 容器在 shim 里跨用例复用：先清空，避免上一条“未处置”残留影响断言
  function clearToasts() {
    const wrap = globalThis.document.getElementById('toastWrap');
    if (wrap) { wrap.children.length = 0; wrap.innerHTML = ''; }
  }

  it('未处置超支：打卡成功提示带“未处置”后缀', () => {
    seedBoundTask(Object.assign({}, BASE, { overdraft: NO_OVERDRAFT }));
    clearToasts();
    api.checkIn('t1');
    expect(toastTexts().some(t => t.includes('未处置'))).toBe(true);
  });

  it('配了惩罚：同一场景不加后缀', () => {
    seedBoundTask(Object.assign({}, BASE, { overdraft: NO_OVERDRAFT, rules: [penaltyRule()] }));
    clearToasts();
    api.checkIn('t1');
    expect(toastTexts().some(t => t.includes('未处置'))).toBe(false);
  });
});
