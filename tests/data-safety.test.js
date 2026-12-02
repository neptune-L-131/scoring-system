// 数据安全回归：读档不干净（损坏 / 残缺 / 存档丢失）时绝不写盘，
// 保存前留上一版快照，恢复链按 _corrupt → _prev 回退。
import { beforeEach, describe, it, expect } from 'vitest';
import { api } from './shim.js';
import { CORRUPT_KEY, INSTALLED_KEY, KEY, PREV_KEY } from '../src/constants.js';
import { loadIssue } from '../src/normalize.js';

// 最小 IndexedDB 桩：open → transaction → objectStore.get/put/delete
let store = new Map();
const fakeStore = {
  get(k) {
    const req = {};
    queueMicrotask(() => { req.result = store.get(k); if (req.onsuccess) req.onsuccess(); });
    return req;
  },
  put(v, k) { store.set(k, v); },
  delete(k) { store.delete(k); },
};
const fakeDB = {
  objectStoreNames: { contains: () => true },
  createObjectStore() {},
  transaction() {
    const tx = { objectStore: () => fakeStore };
    queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); });
    return tx;
  },
};
globalThis.indexedDB = {
  open() {
    const req = {};
    queueMicrotask(() => { req.result = fakeDB; if (req.onsuccess) req.onsuccess({ target: req }); });
    return req;
  },
};

const validState = vitality => JSON.stringify(Object.assign(api.defaults(), {
  scores: { vitality: vitality, progress: {}, achievement: 0 },
}));

beforeEach(async () => {
  // 先清掉上一个用例遗留的待写入（此时门闩为真，flush 只清 pending 不落盘）
  api.setPersistBlocked(true);
  await api.Persist.flush();
  store = new Map();
  localStorage.clear();
  api.setLoadIssue(null);
  api.setLoadVerdict(null);
  api.setPersistBlocked(false);
  api.resetState();
});

describe('P0-1 读档不干净时禁止写盘', () => {
  it('主键损坏：解析为默认库、锁写，flush 不覆盖原存档', async () => {
    store.set(KEY, '{ broken');
    localStorage.setItem(INSTALLED_KEY, '1');

    const s = await api.loadStateFromStorage();

    expect(loadIssue).toEqual({ type: 'corrupt' });
    expect(api.getLoadVerdict()).toEqual(expect.objectContaining({ type: 'corrupt' }));
    expect(api.persistBlocked()).toBe(true);

    api.setState(s);
    api.save();
    expect(api.Persist.isPending()).toBe(false); // save() 连排程都不该发生
    await api.Persist.flush();

    expect(store.get(KEY)).toBe('{ broken'); // 原存档一字未动
    expect(store.has(PREV_KEY)).toBe(false); // 也没有发生“把空库当上一版”
    expect(store.get(CORRUPT_KEY)).toBe('{ broken'); // 损坏原始内容已另存
  });

  it('残缺存档（salvaged）：只展示可读部分，同样不写盘', async () => {
    const raw = JSON.stringify(api.defaults()) + 'garbage';
    store.set(KEY, raw);

    const s = await api.loadStateFromStorage();

    expect(loadIssue).toEqual({ type: 'salvaged' });
    expect(api.persistBlocked()).toBe(true);

    api.setState(s);
    api.save();
    await api.Persist.flush();
    expect(store.get(KEY)).toBe(raw);
  });

  it('单纯 setPersistBlocked(false) 不能解除读档结论门闩', () => {
    api.setLoadVerdict({ type: 'corrupt' });
    api.setPersistBlocked(false);
    expect(api.persistBlocked()).toBe(true);
  });

  it('probe 解析（导入候选）失败不锁死当前写盘状态', () => {
    api.setLoadVerdict(null);
    api.setPersistBlocked(false);
    api.parseState('{ broken', { probe: true });
    expect(api.persistBlocked()).toBe(false);
    // 非 probe 才代表“本次启动读档”，失败必须锁写
    api.parseState('{ broken');
    expect(api.persistBlocked()).toBe(true);
  });

  it('正常读档不受影响：门闩全开，启动写盘照旧', async () => {
    store.set(KEY, validState(7));

    const s = await api.loadStateFromStorage();

    expect(loadIssue).toBe(null);
    expect(api.getLoadVerdict()).toBe(null);
    expect(api.persistBlocked()).toBe(false);

    api.setState(s);
    api.save();
    await api.Persist.flush();
    expect(JSON.parse(store.get(KEY)).scores.vitality).toBe(7);
  });
});

describe('P0-2 保存前留上一版快照', () => {
  it('第二次保存时把旧值写进 _prev', async () => {
    api.setState(api.defaults());
    api.patchState(s => { s.scores.vitality = 3; });
    api.save();
    await api.Persist.flush();
    const first = store.get(KEY);
    expect(JSON.parse(first).scores.vitality).toBe(3);

    api.patchState(s => { s.scores.vitality = 9; });
    api.save();
    await api.Persist.flush();

    expect(store.get(PREV_KEY)).toBe(first);
    expect(JSON.parse(store.get(KEY)).scores.vitality).toBe(9);
  });

  it('恢复链：_corrupt 缺失时回退到 _prev', async () => {
    store.set(PREV_KEY, validState(5));
    api.setLoadVerdict({ type: 'corrupt' });
    api.setPersistBlocked(true);

    await api.attemptRecovery();

    expect(api.getLoadVerdict()).toBe(null);
    expect(api.persistBlocked()).toBe(false);
    expect(api.getState().scores.vitality).toBe(5);

    await api.Persist.flush();
    expect(store.get(KEY)).toContain('"vitality":5');
  });

  it('恢复链优先 _corrupt：两份都在时用 _corrupt', async () => {
    store.set(CORRUPT_KEY, validState(6));
    store.set(PREV_KEY, validState(5));
    api.setLoadVerdict({ type: 'corrupt' });
    api.setPersistBlocked(true);

    await api.attemptRecovery();

    expect(api.getState().scores.vitality).toBe(6);
  });
});

describe('P0-3 首次安装 vs 存档丢失', () => {
  it('标记存在但主键为空：判定存档丢失，锁写且不新建', async () => {
    localStorage.setItem(INSTALLED_KEY, '1');

    const s = await api.loadStateFromStorage();

    expect(loadIssue).toEqual({ type: 'lost' });
    expect(api.getLoadVerdict()).toEqual(expect.objectContaining({ type: 'lost' }));
    expect(api.persistBlocked()).toBe(true);

    api.setState(s);
    api.save();
    await api.Persist.flush();
    expect(store.has(KEY)).toBe(false); // 绝不在“档案丢了”时无声开张
  });

  it('没有标记且主键为空：首次安装，允许写入并留下标记', async () => {
    const s = await api.loadStateFromStorage();

    expect(loadIssue).toBe(null);
    expect(api.persistBlocked()).toBe(false);

    api.setState(s);
    api.save();
    await api.Persist.flush();

    expect(store.has(KEY)).toBe(true);
    expect(localStorage.getItem(INSTALLED_KEY)).toBe('1');
  });

  it('「新建空库」是显式选择：解除门闩并落盘', async () => {
    localStorage.setItem(INSTALLED_KEY, '1');
    await api.loadStateFromStorage();
    expect(api.persistBlocked()).toBe(true);

    api.startFreshArchive();

    expect(api.persistBlocked()).toBe(false);
    await api.Persist.flush();
    expect(store.has(KEY)).toBe(true);
  });
});
