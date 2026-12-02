import { beforeEach, describe, expect, it } from 'vitest';
import { api } from './shim.js';

function builtinDef() {
  return api.defaultAssetDefs()[0];
}

function starDef() {
  return {
    v: 1, id: 'star', name: '星星', unit: '颗',
    maxBalance: 10, maxIssuedPerPeriod: 3,
    issuePeriod: { cycle: 'week', anchor: 1 },
    enabled: true, archived: false, origin: 'user', createdAt: 1, updatedAt: 1,
  };
}

function seed(patch) {
  api.resetState(Object.assign({
    cards: { exemption: 0, star: 7 },
    assetDefs: [builtinDef(), starDef()],
    flows: [],
    products: [],
  }, patch || {}));
}

function live() {
  return api.getLive();
}

function flowLogs() {
  return (live().logs || []).filter(l => l && l.src === 'manual-adjust');
}

describe('资产手动调整余额', () => {
  beforeEach(() => seed());

  it('列表卡片提供「调整余额」入口，弹窗默认目标余额为 0', () => {
    api.renderAssetDefs();
    const html = document.getElementById('assetDefsList').innerHTML;
    expect(html).toContain('调整余额');
    expect(html).toContain('openAssetAdjustModal(');

    const r = api.openAssetAdjustModal('star');
    expect(r.ok).toBe(true);
    expect(document.getElementById('assetAdjustAssetId').value).toBe('star');
    expect(document.getElementById('assetAdjustTarget').value).toBe(0);
    expect(document.getElementById('assetAdjustCurrent').textContent).toContain('当前余额：7');
  });

  it('弹窗确认后把余额设成目标值', () => {
    api.openAssetAdjustModal('star');
    document.getElementById('assetAdjustTarget').value = '3';
    const r = api.confirmAssetAdjust();
    expect(r.ok).toBe(true);
    expect(live().cards.star).toBe(3);
  });

  it('调整到 0 后可以停用', () => {
    expect(api.adjustAssetBalance('star', '0').ok).toBe(true);
    expect(live().cards.star).toBe(0);
    expect(api.toggleAssetEnabled('star').ok).toBe(true);
    expect(live().assetDefs.find(d => d.id === 'star').enabled).toBe(false);
  });

  it('调整到 0 后可以归档', () => {
    expect(api.adjustAssetBalance('star', '0').ok).toBe(true);
    expect(api.archiveAssetDef('star').ok).toBe(true);
    expect(live().assetDefs.find(d => d.id === 'star').archived).toBe(true);
  });

  it('调整到 0 后可以删除', () => {
    expect(api.adjustAssetBalance('star', '0').ok).toBe(true);
    expect(api.delAssetDef('star').ok).toBe(true);
    expect(live().assetDefs.some(d => d.id === 'star')).toBe(false);
  });

  it('负数目标被拒绝，余额与流水都不变', () => {
    const r = api.adjustAssetBalance('star', '-2');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_ADJUST_NEGATIVE');
    expect(r.message).toContain('不能为负数');
    expect(live().cards.star).toBe(7);
    expect(live().logs).toHaveLength(0);
  });

  it('调到等于余额上限：成功', () => {
    const r = api.adjustAssetBalance('star', '10');
    expect(r.ok).toBe(true);
    expect(r.changed).toBe(true);
    expect(live().cards.star).toBe(10);
    expect(flowLogs()).toHaveLength(1);
  });

  it('超过余额上限直接拒绝，余额与流水都不变，自检全绿', () => {
    const r = api.adjustAssetBalance('star', '11');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_ADJUST_OVER_CAP');
    expect(r.message).toContain('超过上限 10');
    expect(r.message).toContain('请先提高上限');
    expect(live().cards.star).toBe(7);
    expect(live().logs).toHaveLength(0);
    const report = api.runConsistencyChecks(true);
    expect(report.filter(x => !x.ok && !x.skip)).toEqual([]);
  });

  it('目标与当前余额相同时不产生流水', () => {
    const r = api.adjustAssetBalance('star', '7');
    expect(r.ok).toBe(true);
    expect(r.changed).toBe(false);
    expect(r.code).toBe('ASSET_ADJUST_NO_CHANGE');
    expect(live().cards.star).toBe(7);
    expect(live().logs).toHaveLength(0);
  });

  it('写一条可见的主账本流水，带原因说明与资产动作类别', () => {
    expect(api.adjustAssetBalance('star', '0').ok).toBe(true);
    const logs = flowLogs();
    expect(logs).toHaveLength(1);
    const log = logs[0];
    expect(log.st).toBe('card');
    expect(log.card).toBe('star');
    expect(log.amt).toBe(-7);
    expect(log.desc).toContain('手动调整');
    expect(log.desc).toContain('7 → 0');
    expect(log.assetCat).toBe('adjust');
    expect(log.before).toBe(7);
    expect(log.after).toBe(0);
    // 可见流水，不进隐形调整记录
    expect((live().ext.shadow || []).some(r => r.src === 'manual-adjust')).toBe(false);

    api.renderBank();
    const html = document.getElementById('logList').innerHTML;
    expect(html).toContain('-7 张');
    expect(html).toContain('log-undo');
    expect(html).toContain('undoLog(');
  });

  it('不触碰资产周期计量 assetMeters', () => {
    api.patchState(s => {
      s.ext.assetMeters.byAsset.star = { '2099-W01': { issued: 3, spent: 2 } };
    });
    expect(api.adjustAssetBalance('star', '0').ok).toBe(true);
    expect(live().ext.assetMeters.byAsset.star).toEqual({ '2099-W01': { issued: 3, spent: 2 } });
  });

  it('撤销后余额回到调整前的值，而不是简单减 delta', () => {
    expect(api.adjustAssetBalance('star', '0').ok).toBe(true);
    const log = flowLogs()[0];
    // 调整后又被消耗 2，简单减 delta 会得到 -5；正确口径应回到 7
    api.patchState(s => { s.cards.star = -5; });
    const r = api.undoLog(log.id);
    expect(r.ok).toBe(true);
    expect(live().cards.star).toBe(7);
    expect(live().logs.some(l => l.id === log.id)).toBe(false);
    expect((live().ext.reversedLogs || []).some(l => l.id === log.id)).toBe(true);
  });

  it('普通调整与撤销后，经济自检保持全绿', () => {
    expect(api.adjustAssetBalance('star', '0').ok).toBe(true);
    const log = flowLogs()[0];
    expect(api.undoLog(log.id).ok).toBe(true);
    const report = api.runConsistencyChecks(true);
    expect(report.filter(r => !r.ok && !r.skip)).toEqual([]);
  });

  it('删除资产后撤销调整被拒绝，不产生孤儿余额或资产定义', () => {
    expect(api.adjustAssetBalance('star', '0').ok).toBe(true);
    const log = flowLogs()[0];
    expect(api.delAssetDef('star').ok).toBe(true);
    expect(live().assetDefs.some(d => d.id === 'star')).toBe(false);

    const r = api.undoLog(log.id);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('资产已删除，无法撤销这次调整');
    expect(r.error && r.error.code).toBe('ASSET_ADJUST_ASSET_MISSING');
    expect(live().logs.some(l => l.id === log.id)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(live().cards, 'star')).toBe(false);

    const parsed = api.parseState(JSON.stringify(live()));
    expect(parsed.assetDefs.some(d => d.id === 'star')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parsed.cards, 'star')).toBe(false);
    const report = api.runConsistencyChecks(true);
    expect(report.filter(x => !x.ok && !x.skip)).toEqual([]);
  });
});
