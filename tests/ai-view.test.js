// AI 透明层 L0：空库可读、null≠0、只读、单一序列化、预算/停滞口径。
// 盲测问卷在 tests/tools/ai-brief-blind.mjs；这里只钉可自动判定的结构不变式。
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api } from './shim.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = new Date(2026, 11, 2, 12, 0, 0, 0).getTime(); // 2026-12-02（周三）12:00
const at = n => api.addDays(NOW, n);
const key = n => api.dayKeyOf(api.addDays(NOW, n));
const bytes = s => Buffer.byteLength(String(s), 'utf8');

function seedRich() {
  api.resetState({
    scores: { vitality: 12.5, progress: { d2: 7 }, achievement: 3 },
    domains: [{ id: 'd_default', name: '默认' }, { id: 'd2', name: '健康 & 运动' }],
    tasks: [
      {
        id: 't1', name: '写日报', collectionId: 'c_default', domainIds: ['d2'], scoreTypes: ['vitality'],
        initialValue: 10, interestRate: 10, debtRate: 20, vitalityCost: 0,
        checkInCount: 9, streak: 4, lastCheckIn: at(0) + 3600000, totalEarned: 40, pendingDebt: 0, archived: false,
      },
      {
        id: 't2', name: '跑步', collectionId: 'c_default', domainIds: ['d2'], scoreTypes: ['vitality', 'progress'],
        initialValue: 8, interestRate: 5, debtRate: 10, vitalityCost: 0,
        checkInCount: 3, streak: 0, lastCheckIn: at(-1) + 3600000, totalEarned: 12, pendingDebt: 0, archived: false,
      },
      {
        id: 't3', name: '旧任务', collectionId: 'c_default', domainIds: ['d_default'], scoreTypes: ['vitality'],
        initialValue: 5, interestRate: 5, debtRate: 10, vitalityCost: 0,
        checkInCount: 1, streak: 0, lastCheckIn: null, totalEarned: 1, pendingDebt: 0, archived: true,
      },
    ],
    affairs: [
      {
        id: 'a1', name: '装修', totalReward: 50, currentCell: 3, alreadyGiven: 20, domainId: 'd2',
        curve: { type: 'lateHeavy', values: [2, 5, 10, 17, 26, 37, 50, 65, 82, 100] },
        startedAt: at(-9), createdAt: at(-20), doneAt: null, archived: false, plannedAt: null,
        steps: [
          { stepId: 's1', text: '量房', doneAt: at(-9), plannedAt: null, choreRef: null },
          { stepId: 's2', text: '约水电', doneAt: null, plannedAt: at(1), choreRef: null },
        ],
        ach: { enabled: false, amount: 0 },
        budget: { categoryId: 'bc1', mode: 'prompt' },
      },
      {
        id: 'a2', name: '体检', totalReward: 10, currentCell: 0, alreadyGiven: 0, domainId: null,
        curve: { type: 'even', values: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100] },
        startedAt: null, createdAt: at(-2), doneAt: null, archived: false, plannedAt: null,
        steps: [{ stepId: 's3', text: '预约', doneAt: null, plannedAt: null, choreRef: null }],
        ach: { enabled: false, amount: 0 },
      },
      {
        id: 'a3', name: '已完成项目', totalReward: 5, currentCell: 9, alreadyGiven: 5, domainId: 'd2',
        curve: { type: 'even', values: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100] },
        startedAt: at(-12), createdAt: at(-15), doneAt: at(-3), archived: false,
        plannedAt: null, steps: [], ach: { enabled: false, amount: 0 },
      },
    ],
    chores: [
      {
        id: 'c1', name: '交水费', createdAt: at(-12), plannedAt: at(-10), done: false, doneAt: null,
        archived: false, freshDays: 3, settled: false, decayKey: null, tags: [],
      },
      {
        id: 'c2', name: '浇花', createdAt: at(-1), plannedAt: null, done: false, doneAt: null,
        archived: false, freshDays: 7, settled: false, decayKey: null, tags: [],
      },
    ],
    logs: [
      { id: 'l1', time: at(0) + 3600000, st: 'vitality', amt: 2, desc: '打卡「写日报」', src: 'checkin', dom: 'd2', taskId: 't1' },
      { id: 'l2', time: at(-1), st: 'progress', amt: 1, desc: '项目「装修」进度结算', src: 'affair', affairId: 'a1', dom: 'd2' },
    ],
  });

  api.patchState(s => {
    s.ext.stats.daily = {};
    [[-9, { v: 1, p: 1, a: 0, ck: 1 }],
      [-8, { v: 2, p: 1, a: 0, ck: 1 }],
      [-2, { v: 2, p: 1, a: 0, ck: 1 }],
      [-1, { v: 2, p: 1, a: 1, ck: 1 }],
      [0, { v: 2, p: 2, a: 0, ck: 1 }]].forEach(row => { s.ext.stats.daily[key(row[0])] = row[1]; });
    s.ext.budgets.categories = [
      {
        id: 'bc1', name: '装修', enabled: true, cycle: 'week', anchor: 1, limit: 100, currency: 'CNY',
        rules: [], overdraft: { rate: 1, maxRealityPerPeriod: 0, maxCostPerPeriod: 0, currency: 'vitality' },
      },
      {
        id: 'bc2', name: '餐饮', enabled: true, cycle: 'week', anchor: 1, limit: 50, currency: 'CNY',
        rules: [], overdraft: { rate: 1, maxRealityPerPeriod: 0, maxCostPerPeriod: 0, currency: 'vitality' },
      },
    ];
    s.ext.budgets.periods = { bc1: {} };
    const wKey = 'W:' + api.weekKey(NOW, 1);
    s.ext.budgets.periods.bc1[wKey] = {
      key: wKey, start: at(-2), end: at(5), spent: 140, refund: 0, entryCount: 2,
      topupAmount: 0, topupCost: 0, penalizedOverspend: 40, penaltyCharged: 0,
      feedbackGranted: 0, ruleTotals: {}, rewardSettled: false, rewardAmount: 0,
    };
  });
}

function walkKeys(value, out) {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) value.forEach(v => walkKeys(v, out));
  else Object.keys(value).forEach(k => { out.add(k); walkKeys(value[k], out); });
  return out;
}

beforeEach(() => {
  api.__setClockForTest(() => NOW);
  api.resetState();
});

describe('L0 空库', () => {
  it('空库也能生成有意义的摘要，且不把「未知」写成 0', () => {
    const b = api.aiBrief();
    expect(b.schema).toBe('ai.layer/1');
    expect(b.layer).toBe('L0');
    expect(b.hasData).toBe(false);
    expect(b.dataNote).toMatch(/空库|新用户/);
    expect(b.balances.vitality.value).toBe(0);       // 真实余额 0
    expect(b.week.score.value).toBeNull();           // 不知道，不是 0
    expect(b.week.score.status).toBe('no-data');
    expect(b.week.score.terms.every(t => t.input === null && t.contribution === null)).toBe(true);
    expect(b.week.score.topTerm).toBeNull();
    expect(b.focus.affairs).toEqual([]);
    expect(b.focus.tasks).toEqual([]);
    expect(b.focus.mostStalled).toBeNull();
    expect(b.focus.blocked).toEqual([]);
    expect(b.attention).toEqual([]);
    expect(b.attentionNote).toBeTruthy();
    expect(b.coverage.blindSpots.some(x => x.indexOf('当前没有任何事件') >= 0)).toBe(true);
    expect(b.coverage.logs.n).toBe(0);
    expect(b.coverage.logs.from).toBeNull();
  });

  it('目录列出 L1/L2/why：L1 与 why 可用，L2 仍不可用', () => {
    const b = api.aiBrief();
    const byLayer = {};
    b.catalog.forEach(x => { byLayer[x.layer] = x; });
    expect(byLayer.L1.available).toBe(true);
    expect(byLayer.L1.kinds).toContain('affair');
    expect(byLayer.L1.kinds).toContain('chore');
    expect(byLayer.L1.kinds).toContain('budgetCategory');
    expect(byLayer.L2.available).toBe(false);
    expect(byLayer.why.available).toBe(true);
    expect(byLayer.why.topics).toBe('score,affair,rule,budget');
    expect(b.catalogNote).toMatch(/L2/);
    expect(b.howToRead).toMatch(/null/);
  });

  it('口径声明包含 currentCell 与 totalReward 两处误读', () => {
    const text = api.aiBrief().caveats.join('\n');
    expect(text).toContain('currentCell');
    expect(text).toContain('totalReward');
  });

  it('体积在 2–6KB 内，且可序列化为 JSON', () => {
    const json = api.aiBriefJSON();
    expect(bytes(json)).toBeGreaterThan(1000);
    expect(bytes(json)).toBeLessThanOrEqual(6144);
    expect(() => JSON.parse(json)).not.toThrow();
  });
});

describe('序列化与只读', () => {
  it('window/JSON/MCP 共用同一套序列化', () => {
    const b = api.aiBrief();
    expect(api.aiBriefJSON()).toBe(api.aiSerialize(b));
    expect(JSON.parse(api.aiBriefJSON())).toEqual(api.aiBrief());
  });

  it('生成 L0 不写 state，logs 长度不变', () => {
    seedRich();
    const before = JSON.stringify(api.getState());
    const logsBefore = api.getLive().logs.length;
    api.aiBrief();
    api.aiBriefJSON();
    expect(JSON.stringify(api.getState())).toBe(before);
    expect(api.getLive().logs.length).toBe(logsBefore);
  });

  it('stateDigest 在无写入时稳定，有写入时变化', () => {
    seedRich();
    const a = api.aiBrief().stateDigest;
    const b = api.aiBrief().stateDigest;
    expect(a).toBe(b);
    api.patchState(s => { s.logs.unshift({ id: 'lx', time: at(0), st: 'vitality', amt: 1, desc: 'x', src: 'manual' }); });
    expect(api.aiBrief().stateDigest).not.toBe(a);
  });
});

describe('L0 有数据', () => {
  it('本周得分与 weekScore 同源，拆解可求和', () => {
    seedRich();
    const b = api.aiBrief();
    const start = api.weekStart(NOW, 1);
    const end = api.addDays(start, 7);
    const raw = api.weekScore(start, end);
    expect(b.hasData).toBe(true);
    expect(b.week.score.value).toBe(api.round2(raw.score));
    expect(b.week.score.status).toBe('ok');
    const sum = b.week.score.terms.reduce((s, t) => s + t.contribution, 0);
    expect(api.round2(sum)).toBe(b.week.score.value);
    expect(b.week.score.topTerm.label).toBe('成果点');
    expect(b.week.score.topTerm.contribution).toBe(10);
    expect(b.week.score.comparable.prevWeek).toBe(true);
    expect(b.week.score.formula).toMatchObject({ id: 'builtin.week', rev: 0, author: 'system' });
  });

  it('停滞天数、下一步、阻塞原因由系统算好', () => {
    seedRich();
    const b = api.aiBrief();
    expect(b.focus.mostStalled.name).toBe('装修');
    expect(b.focus.mostStalled.daysSinceAdvance).toBe(9);
    expect(b.focus.mostStalled.nextStep).toBe('约水电');
    expect(b.focus.blocked).toHaveLength(1);
    expect(b.focus.blocked[0]).toMatchObject({ name: '装修', kinds: ['need-budget-amount'] });
    expect(b.blockerKinds['need-budget-amount']).toBeTruthy();
    const a1 = b.focus.affairs.find(x => x.id === 'a1');
    expect(a1.cell).toBe(3);
    expect(a1.rewardUnit).toBe('progress');
    expect(a1.domain).toEqual({ id: 'd2', name: '健康 & 运动' });
  });

  it('预算超支与无账目并存：超支是数，无账目是 null', () => {
    seedRich();
    const b = api.aiBrief();
    const bc1 = b.budgets.categories.find(x => x.id === 'bc1');
    const bc2 = b.budgets.categories.find(x => x.id === 'bc2');
    expect(bc1).toMatchObject({ status: 'overspend', spent: 140, overspend: 40, currency: 'CNY' });
    expect(bc2.status).toBe('no-data');
    expect(bc2.spent).toBeNull();
    expect(bc2.overspend).toBeNull();
    expect(b.budgets.overspent).toEqual([{ id: 'bc1', name: '装修', overspend: 40, currency: 'CNY' }]);
  });

  it('异常清单包含停滞、预算超支、杂事超期', () => {
    seedRich();
    const kinds = api.aiBrief().attention.map(x => x.kind);
    expect(kinds).toContain('affair-stalled');
    expect(kinds).toContain('budget-overspend');
    expect(kinds).toContain('chore-overdue');
  });

  it('id 同屏解析成名字，且不含排除键', () => {
    seedRich();
    const b = api.aiBrief();
    b.focus.affairs.forEach(a => {
      expect(a.id).toBeTruthy();
      expect(a.name).toBeTruthy();
      if (a.domain) expect(a.domain.name).toBeTruthy();
    });
    b.focus.tasks.forEach(t => { expect(t.id).toBeTruthy(); expect(t.name).toBeTruthy(); });
    b.attention.forEach(x => { expect(x.ref.id).toBeTruthy(); expect(x.ref.name).toBeTruthy(); });

    const keys = walkKeys(b, new Set());
    ['undoDepth', 'canUndo', 'reversedLogs', 'collapsedColls', 'collapsedAchDoms', 'filterDomain'].forEach(k => {
      expect(keys.has(k)).toBe(false);
    });
  });

  it('有数据时体积仍不超过 6KB', () => {
    seedRich();
    expect(bytes(api.aiBriefJSON())).toBeLessThanOrEqual(6144);
  });
});

describe('通道挂载（静态一致性）', () => {
  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

  it('main.js 挂 window.__ai，且复用 ai-view 的序列化', () => {
    const src = read('main.js');
    expect(src).toContain("from './src/ai-view.js'");
    expect(src).toContain('window.__ai');
    expect(src).toContain('brief: aiBrief');
    expect(src).toContain('json: aiBriefJSON');
    expect(src).toContain('serialize: aiSerialize');
  });

  it('导出按钮与 data.js 走同一个 aiBriefJSON', () => {
    expect(read('index.html')).toContain('exportAIBrief()');
    const data = read('src/data.js');
    expect(data).toContain("from './ai-view.js'");
    expect(data).toContain('aiBriefJSON()');
    expect(data).toContain('exportAIBrief');
  });

  it('sw.js 已登记 ai-view.js 且 VERSION 递增', () => {
    const sw = read('sw.js');
    expect(sw).toContain("'./src/ai-view.js'");
    const m = sw.match(/const VERSION = '(\d{4}-\d{2}-\d{2})\.(\d+)'/);
    expect(m).toBeTruthy();
    expect(Number(m[2])).toBeGreaterThan(12);
  });

  it('ai-view 是纯投影：不碰 DOM、不写盘、不 import ledger', () => {
    const src = read('src/ai-view.js');
    expect(src).not.toMatch(/\bdocument\./);
    expect(src).not.toMatch(/\bwindow\./);
    expect(src).not.toContain('localStorage');
    expect(src).not.toContain("from './ledger.js'");
    expect(src).not.toContain('setState');
  });
});
