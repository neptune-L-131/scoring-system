// AI 透明层 L0 盲测（可重复运行，不是 vitest 用例）
//
// 用法：node tests/tools/ai-brief-blind.mjs
//
// 做什么：
// 1) 生成并打印两份 L0 样本：空库 + 有数据（固定时钟，结果稳定）；
// 2) 用 10 个问题检查「一个没看过代码的模型能否只读 L0 就答对」。
//
// 判断标准（本脚本的硬规则）：
// - 每题的 reader 只能读 L0 对象，不能访问 state、fixture 或重新计算业务值；
// - 答案必须能在 L0 的某个字段里直接找到；
// - 任何需要跨字段推算、需要猜、或字段不存在的题，一律判为不通过（L0 信息不足），
//   不允许用提示词或模型常识补救。
import { api } from '../shim.js';

const FIXED_MS = new Date(2026, 11, 2, 12, 0, 0, 0).getTime(); // 2026-12-02（周三）12:00
api.__setClockForTest(() => FIXED_MS);

const bytes = s => Buffer.byteLength(String(s), 'utf8');
const pretty = v => JSON.stringify(v, null, 2);

// ===== 1. 空库样本 =====
api.resetState();
const empty = api.aiBrief();
const emptyJson = api.aiBriefJSON();

// ===== 2. 有数据样本（固定 fixture） =====
const at = n => api.addDays(FIXED_MS, n);
const key = n => api.dayKeyOf(api.addDays(FIXED_MS, n));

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
      startedAt: at(-9), createdAt: at(-20), doneAt: null, archived: false,
      plannedAt: null,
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
      startedAt: null, createdAt: at(-2), doneAt: null, archived: false,
      plannedAt: null,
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
  const buckets = [
    [-9, { v: 1, p: 1, a: 0, ck: 1 }],
    [-8, { v: 2, p: 1, a: 0, ck: 1 }],
    [-2, { v: 2, p: 1, a: 0, ck: 1 }],
    [-1, { v: 2, p: 1, a: 1, ck: 1 }],
    [0, { v: 2, p: 2, a: 0, ck: 1 }],
  ];
  buckets.forEach(function (row) { s.ext.stats.daily[key(row[0])] = row[1]; });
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
  const wKey = 'W:' + api.weekKey(FIXED_MS, 1);
  s.ext.budgets.periods.bc1[wKey] = {
    key: wKey, start: at(-2), end: at(5), spent: 140, refund: 0, entryCount: 2,
    topupAmount: 0, topupCost: 0, penalizedOverspend: 40, penaltyCharged: 0,
    feedbackGranted: 0, ruleTotals: {}, rewardSettled: false, rewardAmount: 0,
  };
});

const seeded = api.aiBrief();
const seededJson = api.aiBriefJSON();

// ===== 3. 10 题盲测（reader 只允许读 L0） =====
const QUESTIONS = [
  {
    id: 'Q1', dim: '在做什么',
    q: '这个人在做什么？（列出正在推进的项目和任务）',
    source: 'focus.affairs[].name + focus.tasks[].name',
    read(l0) {
      const a = (l0.focus.affairs || []).map(x => x.name).join('、');
      const t = (l0.focus.tasks || []).map(x => x.name).join('、');
      return a + ' | ' + t;
    },
    expected: '装修、体检 | 写日报、跑步',
  },
  {
    id: 'Q2', dim: '卡在哪',
    q: '哪个项目最久没动，停了几天？',
    source: 'focus.mostStalled',
    read(l0) {
      const m = l0.focus.mostStalled;
      return m ? m.name + '（' + m.daysSinceAdvance + ' 天）' : '没有可判断的项目';
    },
    expected: '装修（9 天）',
  },
  {
    id: 'Q3', dim: '卡在哪',
    q: '那个项目的下一步是什么？',
    source: 'focus.mostStalled.nextStep',
    read(l0) {
      const m = l0.focus.mostStalled;
      return m && m.nextStep ? m.nextStep : '没有登记下一步';
    },
    expected: '约水电',
  },
  {
    id: 'Q4', dim: '卡在哪',
    q: '有没有项目因为「每次推进要填预算金额」而卡住？',
    source: 'focus.blocked[].kinds',
    read(l0) {
      const names = [];
      (l0.focus.blocked || []).forEach(function (b) {
        if ((b.kinds || []).indexOf('need-budget-amount') >= 0) names.push(b.name);
      });
      return names.length ? names.join('、') : '没有';
    },
    expected: '装修',
  },
  {
    id: 'Q5', dim: '最近有没有进展',
    q: '最近 7 天有没有进展？',
    source: 'recent.activeDays / checkins / progress / lastEvent.rel',
    read(l0) {
      const r = l0.recent;
      return r.activeDays + ' 天有记录 · 打卡 ' + r.checkins + ' 次 · 进度值 ' + r.progress
        + ' · 最后事件 ' + (r.lastEvent ? r.lastEvent.rel : '无');
    },
    expected: '3 天有记录 · 打卡 3 次 · 进度值 4 · 最后事件 今天',
  },
  {
    id: 'Q6', dim: '有没有异常',
    q: '系统认为现在有哪些异常/需要注意？',
    source: 'attention[].label',
    read(l0) {
      const list = (l0.attention || []).map(x => x.label);
      return list.length ? list.join('；') : '没有系统可判定的异常';
    },
    expected: '项目「装修」已 9 天没有推进；预算「装修」本期超支 40 CNY；杂事「交水费」已超期 7 天',
  },
  {
    id: 'Q7', dim: '得分口径',
    q: '本周得分是多少、由哪几项组成、贡献最大的是哪项、能和上周直接比吗？',
    source: 'week.score.value / terms / topTerm / comparable',    read(l0) {
      const s = l0.week.score;
      const parts = (s.terms || []).map(t => t.label + '×' + t.input + '=' + t.contribution).join(' / ');
      const top = s.topTerm ? s.topTerm.label + ' ' + s.topTerm.contribution : '无';
      return s.value + ' 分；' + parts + '；最大：' + top
        + '；可比：' + (s.comparable.prevWeek ? '能' : '不能') + '（' + s.comparable.why + '）';
    },
    expected: '23 分；进度值×4=4 / 活力点×6=3 / 成果点×1=10 / 打卡次数×3=6；最大：成果点 10；可比：能（同一内置公式 rev 0，且两周都有记录）',
  },
  {
    id: 'Q8', dim: '预算',
    q: '本周预算有没有超支？哪个分类超了多少？',
    source: 'budgets.overspent[]',
    read(l0) {
      const list = l0.budgets.overspent || [];
      return list.length
        ? list.map(x => x.name + ' 超 ' + x.overspend + ' ' + x.currency).join('；')
        : '没有超支';
    },
    expected: '装修 超 40 CNY',
  },
  {
    id: 'Q9', dim: '数据缺失',
    q: '这套系统现在看不到什么？',
    source: 'coverage.blindSpots[0..1]',
    read(l0) {
      const list = l0.coverage.blindSpots || [];
      return list.slice(0, 2).join('；');
    },
    expected: '没有叙事与日内时序：不记录当时在做什么、为什么；缺席原因不可推断：休息、逃避、等别人都不区分',
  },
  {
    id: 'Q10', dim: '数据缺失',
    q: '哪些值是「不知道」（null）而不是 0？',
    source: 'budgets.categories[].status + focus.affairs[].daysSinceAdvance',
    read(l0) {
      const out = [];
      (l0.budgets.categories || []).forEach(function (c) {
        if (c.status === 'no-data') out.push('预算「' + c.name + '」spent=null（no-data）');
      });
      (l0.focus.affairs || []).forEach(function (a) {
        if (a.daysSinceAdvance === null) out.push('项目「' + a.name + '」daysSinceAdvance=null（从未推进）');
      });
      return out.length ? out.join('；') : '没有 null 值';
    },
    expected: '预算「餐饮」spent=null（no-data）；项目「体检」daysSinceAdvance=null（从未推进）',
  },
];

const results = QUESTIONS.map(function (item) {
  let answer;
  try {
    answer = item.read(seeded);
  } catch (e) {
    answer = '__READ_ERROR__: ' + e.message;
  }
  return { item: item, answer: answer, pass: answer === item.expected };
});

// ===== 4. 空库可读性检查 =====
const emptyChecks = [
  { name: 'hasData=false', pass: empty.hasData === false, got: String(empty.hasData) },
  { name: '本周得分为 null 且 status=no-data', pass: empty.week.score.value === null && empty.week.score.status === 'no-data', got: String(empty.week.score.value) + '/' + empty.week.score.status },
  { name: 'dataNote 说明是新用户/空库', pass: /空库|新用户/.test(empty.dataNote), got: empty.dataNote.slice(0, 24) + '…' },
  { name: '盲区声明非空且含「当前没有任何事件」', pass: (empty.coverage.blindSpots || []).some(x => x.indexOf('当前没有任何事件') >= 0), got: String((empty.coverage.blindSpots || []).length) + ' 条' },
  { name: 'attention 为空且有说明', pass: Array.isArray(empty.attention) && empty.attention.length === 0 && !!empty.attentionNote, got: String(empty.attention.length) + '/' + empty.attentionNote.slice(0, 18) + '…' },
  { name: 'catalog 列出 L1/L2/why（标为不可用）', pass: (empty.catalog || []).length >= 3 && empty.catalog.every(x => x.available === false), got: (empty.catalog || []).map(x => x.layer).join(',') },
];

// ===== 5. 输出 =====
console.log('================ L0 空库样本 ================');
console.log(pretty(empty));
console.log('\n体积: ' + bytes(emptyJson) + ' bytes（UTF-8）');

console.log('\n================ L0 有数据样本 ================');
console.log(pretty(seeded));
console.log('\n体积: ' + bytes(seededJson) + ' bytes（UTF-8）');

if (process.argv.indexOf('--sizes') >= 0) {
  console.log('\n---- 分段体积（空库 / 有数据） ----');
  Object.keys(seeded).forEach(function (k) {
    console.log(k.padEnd(14) + String(bytes(JSON.stringify(empty[k]))).padStart(6) + ' / ' + bytes(JSON.stringify(seeded[k])));
  });
}

console.log('\n================ 空库可读性检查 ================');
emptyChecks.forEach(function (c) {
  console.log((c.pass ? '[通过] ' : '[不通过] ') + c.name + '  ← ' + c.got);
});

console.log('\n================ 盲测（10 题） ================');
console.log('判断标准：每题只能从 L0 的某个字段直接读出；需要跨字段推算、需要猜、或字段缺失，');
console.log('          一律标为不通过（说明 L0 信息不足），不允许靠提示词补救。\n');
results.forEach(function (r, i) {
  const item = r.item;
  console.log((i + 1) + '. [' + (r.pass ? '通过' : '不通过') + '] ' + item.id + ' · ' + item.dim + ' · ' + item.q);
  console.log('   直接读取：' + item.source);
  console.log('   答案    ：' + r.answer);
  console.log('   标准答案：' + item.expected);
  if (!r.pass) console.log('   判定    ：L0 信息不足（无法直接读出标准答案）');
});

const blindPass = results.filter(r => r.pass).length;
const emptyPass = emptyChecks.filter(c => c.pass).length;
const sizeOk = bytes(emptyJson) <= 6144 && bytes(seededJson) <= 6144;

console.log('\n================ 结果 ================');
console.log('空库检查: ' + emptyPass + '/' + emptyChecks.length);
console.log('盲测: ' + blindPass + '/' + results.length + '（≥8 才算透明层成立）');
console.log('体积: 空库 ' + bytes(emptyJson) + 'B / 有数据 ' + bytes(seededJson) + 'B（上限 6144B）' + (sizeOk ? ' ✓' : ' ✗'));
const ok = emptyPass === emptyChecks.length && blindPass >= 8 && sizeOk;
console.log('总判定: ' + (ok ? 'PASS' : 'FAIL'));
if (!ok) process.exitCode = 1;
