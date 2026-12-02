import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { api } from './shim.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
    cards: { exemption: 0, star: 0 },
    assetDefs: [builtinDef(), starDef()],
    flows: [],
  }, patch || {}));
}

function draft(over) {
  return Object.assign({
    id: 'star2', name: '月亮', unit: '个',
    maxBalance: '', maxIssuedPerPeriod: '',
    cycle: 'week', anchor: '1',
  }, over || {});
}

function fillForm(over) {
  const v = Object.assign({
    originalId: '', id: 'star2', name: '月亮', unit: '个',
    maxBalance: '', maxIssued: '', cycle: 'week', anchor: '1',
  }, over || {});
  const set = (id, value) => { document.getElementById(id).value = value; };
  set('assetOriginalId', v.originalId);
  set('assetId', v.id);
  set('assetName', v.name);
  set('assetUnit', v.unit);
  set('assetMaxBalance', v.maxBalance);
  set('assetMaxIssued', v.maxIssued);
  set('assetCycle', v.cycle);
  set('assetAnchor', v.anchor);
  document.getElementById('assetFormHint').textContent = '';
}

function formHint() {
  return document.getElementById('assetFormHint').textContent;
}

describe('S8 资产定义校验', () => {
  beforeEach(() => seed());

  it('非法 id 被拒绝并给出格式说明', () => {
    const r = api.validateAssetDraft(draft({ id: 'Star-2' }), { defs: api.getState().assetDefs });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_ID_INVALID');
    expect(r.message).toContain('资产 ID 不合法');
  });

  it('exemption 不再是保留 id：新建时按重复 id 校验', () => {
    const r = api.validateAssetDraft(draft({ id: 'exemption' }), { defs: api.getState().assetDefs });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_ID_DUP');
  });

  it('重复 id 被拒绝', () => {
    const r = api.validateAssetDraft(draft({ id: 'star' }), { defs: api.getState().assetDefs });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_ID_DUP');
    expect(r.message).toContain('star');
  });

  it('重复名称被拒绝（忽略自身）', () => {
    const r = api.validateAssetDraft(draft({ name: '星星' }), { defs: api.getState().assetDefs });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_NAME_DUP');
    const self = api.validateAssetDraft(draft({ id: 'star', name: '星星' }), { defs: api.getState().assetDefs, originalId: 'star' });
    expect(self.ok).toBe(true);
  });

  it('余额上限低于当前余额被拒绝', () => {
    const r = api.validateAssetDraft(draft({ maxBalance: '4' }), { defs: api.getState().assetDefs, balance: 5 });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_MAX_BALANCE_BELOW_BALANCE');
    expect(r.message).toContain('当前余额 5');
  });

  it('单期发放上限低于本期已发被拒绝', () => {
    const r = api.validateAssetDraft(draft({ maxIssuedPerPeriod: '2' }), { defs: api.getState().assetDefs, periodIssued: 3 });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_MAX_ISSUED_BELOW_METER');
    expect(r.message).toContain('本期已发 3');
  });

  it('exemption 可按普通资产规则修改', () => {
    const r = api.validateAssetDraft(draft({ id: 'exemption', name: '新名字' }), { defs: api.getState().assetDefs, originalId: 'exemption' });
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({ id: 'exemption', name: '新名字' });
  });

  it('合法输入返回规范化值，空上限为 null', () => {
    const r = api.validateAssetDraft(draft(), { defs: api.getState().assetDefs });
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({ id: 'star2', name: '月亮', unit: '个', maxBalance: null, maxIssuedPerPeriod: null });
    expect(r.value.issuePeriod).toEqual({ cycle: 'week', anchor: 1 });
  });
});

describe('S8 资产定义处理器', () => {
  beforeEach(() => seed());

  it('非法输入在表单提示中可见且不写入 state', () => {
    const before = api.getState();
    fillForm({ id: 'BAD ID' });
    const r = api.handleAssetSave();
    expect(r.ok).toBe(false);
    expect(formHint()).toContain('资产 ID 不合法');
    const after = api.getState();
    expect(after.assetDefs).toEqual(before.assetDefs);
    expect(after.cards).toEqual(before.cards);
  });

  it('新建资产写入定义与零余额', () => {
    fillForm();
    const r = api.handleAssetSave();
    expect(r.ok).toBe(true);
    const def = api.getState().assetDefs.find(d => d.id === 'star2');
    expect(def).toMatchObject({ name: '月亮', unit: '个', origin: 'user', enabled: true, archived: false });
    expect(api.getState().cards.star2).toBe(0);
  });

  it('编辑默认播种的资产可改名并写回', () => {
    api.openAssetModal('exemption');
    document.getElementById('assetName').value = '改名';
    const r = api.handleAssetSave();
    expect(r.ok).toBe(true);
    expect(api.getState().assetDefs.find(d => d.id === 'exemption').name).toBe('改名');
  });

  it('停用有余额的资产被拒绝', () => {
    seed({ cards: { exemption: 0, star: 5 } });
    const r = api.toggleAssetEnabled('star');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_BALANCE_NOT_ZERO');
    expect(r.message).toContain('仍有余额 5');
    expect(api.getState().assetDefs.find(d => d.id === 'star').enabled).toBe(true);
  });

  it('余额为 0 时可以停用并保留定义', () => {
    const r = api.toggleAssetEnabled('star');
    expect(r.ok).toBe(true);
    expect(api.getState().assetDefs.find(d => d.id === 'star').enabled).toBe(false);
  });

  it('归档同样要求余额为 0，恢复后回到原启用状态', () => {
    seed({ cards: { exemption: 0, star: 2 } });
    expect(api.archiveAssetDef('star').ok).toBe(false);
    seed();
    expect(api.archiveAssetDef('star').ok).toBe(true);
    expect(api.getState().assetDefs.find(d => d.id === 'star').archived).toBe(true);
    expect(api.unarchiveAssetDef('star').ok).toBe(true);
    const def = api.getState().assetDefs.find(d => d.id === 'star');
    expect(def.archived).toBe(false);
    expect(def.enabled).toBe(true);
  });

  it('默认播种的资产可停用、可删除，与普通资产同权', () => {
    expect(api.toggleAssetEnabled('exemption').ok).toBe(true);
    expect(api.getState().assetDefs.find(d => d.id === 'exemption').enabled).toBe(false);
    expect(api.delAssetDef('exemption').ok).toBe(true);
    expect(api.getState().assetDefs.some(d => d.id === 'exemption')).toBe(false);
  });

  it('默认播种的资产有余额时同样受余额校验保护', () => {
    seed({ cards: { exemption: 2, star: 0 } });
    const r = api.delAssetDef('exemption');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_BALANCE_NOT_ZERO');
    expect(api.getState().assetDefs.some(d => d.id === 'exemption')).toBe(true);
  });

  it('被动作流引用的资产不能删除', () => {
    seed({
      flows: [{ id: 'f1', name: '周结流', steps: [{ id: 's1', atom: 'asset.grant', params: { assetId: 'star', amount: 1 } }] }],
    });
    const r = api.delAssetDef('star');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_REFERENCED_BY_FLOW');
    expect(r.message).toContain('动作流');
    expect(api.getState().assetDefs.some(d => d.id === 'star')).toBe(true);
  });

  it('无余额且无引用时可以删除，并同步清理余额与计量桶', () => {
    seed({ cards: { exemption: 0, star: 0 } });
    api.patchState(s => {
      s.ext.assetMeters.byAsset.star = { '2026-W46': { issued: 2 } };
    });
    const r = api.delAssetDef('star');
    expect(r.ok).toBe(true);
    expect(api.getState().assetDefs.some(d => d.id === 'star')).toBe(false);
    expect('star' in api.getState().cards).toBe(false);
    expect(api.getState().ext.assetMeters.byAsset.star).toBeUndefined();
  });

  it('引用扫描覆盖动作流步骤与商品', () => {
    seed({
      flows: [{ id: 'f1', name: '周结流', steps: [{ id: 's1', atom: 'asset.spend', params: { assetId: 'star', amount: 1 } }] }],
      products: [
        { id: 'p1', name: '兑换星星', price: 1, assetPrice: { assetId: 'star', amount: 1 }, grants: [] },
        { id: 'p2', name: '买星星', price: 1, assetPrice: null, grants: [{ kind: 'asset', assetId: 'star', amount: 2 }] },
      ],
    });
    const refs = api.assetReferencesOf('star');
    expect(refs).toHaveLength(3);
    expect(refs[0]).toMatchObject({ kind: 'flow', name: '周结流', stepLabel: 's1', action: '消耗' });
    expect(refs[1]).toMatchObject({ kind: 'product', name: '兑换星星', stepLabel: '资产定价', action: '消耗' });
    expect(refs[2]).toMatchObject({ kind: 'product', name: '买星星', stepLabel: '购买赠送', action: '赠送' });
  });
});

describe('S8 资产定义渲染与清空数据说明', () => {
  beforeEach(() => seed());

  it('列表渲染统一操作入口与引用提示', () => {
    seed({
      flows: [{ id: 'f1', name: '周结流', steps: [{ id: 's1', atom: 'asset.grant', params: { assetId: 'star', amount: 1 } }] }],
    });
    api.renderAssetDefs();
    const html = document.getElementById('assetDefsList').innerHTML;
    expect(html).not.toContain('内置资产：名称、单位、上限与周期由系统固定');
    expect(html).toContain('编辑');
    expect(html).toContain('停用');
    expect(html).toContain('归档');
    expect(html).toContain('删除');
    expect(html).toContain('引用：动作流');
    expect(html).toContain('执行到该步骤会失败');
    expect(html).toContain('余额 0 ');
  });

  it('清空数据弹窗明确“只清零余额、保留定义”', () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    expect(html).toContain('只把资产余额清零');
    expect(html).toContain('资产定义与动作流配置保留');
  });
});

describe('资产定义删除撤销', () => {
  it('仍有余额时维持既有行为：拒绝删除，不产生撤销快照', () => {
    seed({ cards: { exemption: 0, star: 5 } });
    const r = api.delAssetDef('star');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_BALANCE_NOT_ZERO');
    expect(api.getLive().assetDefs.some(d => d.id === 'star')).toBe(true);
    expect(api.getLive().assetDeleteUndo).toEqual([]);
  });

  it('被动作流引用时维持既有行为：拒绝删除', () => {
    seed({
      flows: [{ id: 'f1', name: '周结流', steps: [{ id: 's1', atom: 'asset.grant', params: { assetId: 'star', amount: 1 } }] }],
    });
    const r = api.delAssetDef('star');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_REFERENCED_BY_FLOW');
    expect(api.getLive().assetDefs.some(d => d.id === 'star')).toBe(true);
  });

  it('删除后撤销：定义、原下标、余额键与计量回到删除前状态', () => {
    seed({ cards: { exemption: 0, star: 0 } });
    api.patchState(s => {
      s.logs = [{ id: 'l1', time: 1, st: 'card', card: 'star', amt: 1, assetCat: 'issue', text: '发放' }];
      s.ext.assetMeters.byAsset.star = { issued: 1, spent: 0 };
    });
    expect(api.delAssetDef('star').ok).toBe(true);

    const live = api.getLive();
    expect(live.assetDefs.some(d => d.id === 'star')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(live.cards, 'star')).toBe(false);
    expect(live.ext.assetMeters.byAsset.star).toBeUndefined();
    expect(live.assetDeleteUndo).toHaveLength(1);
    const rec = live.assetDeleteUndo[0];
    expect(rec.index).toBe(1);

    expect(api.restoreAssetDeletion(rec.id).ok).toBe(true);
    const after = api.getLive();
    expect(after.assetDefs.map(d => d.id)).toEqual(['exemption', 'star']);
    expect(after.cards.star).toBe(0);
    expect(after.ext.assetMeters.byAsset.star).toEqual({ issued: 1, spent: 0 });
    expect(after.logs[0].card).toBe('star');
    expect(after.assetDeleteUndo).toEqual([]);
  });

  it('同 id 已被占用时恢复拒绝且零写入，快照保留', () => {
    seed();
    api.delAssetDef('star');
    const rec = api.getLive().assetDeleteUndo[0];
    api.patchState(s => { s.assetDefs.push(starDef()); });
    const before = JSON.stringify(api.getLive().assetDefs);

    const r = api.restoreAssetDeletion(rec.id);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(api.getLive().assetDefs)).toBe(before);
    expect(api.getLive().assetDeleteUndo).toHaveLength(1);
  });

  it('仅被历史流水引用时仍可删除，撤销后引用重新指向同一资产', () => {
    seed();
    api.patchState(s => {
      s.logs = [{ id: 'l1', time: 1, st: 'card', card: 'star', amt: 1, assetCat: 'issue', text: '发放' }];
    });
    expect(api.delAssetDef('star').ok).toBe(true);
    const rec = api.getLive().assetDeleteUndo[0];
    expect(api.restoreAssetDeletion(rec.id).ok).toBe(true);
    expect(api.getLive().assetDefs.some(d => d.id === 'star')).toBe(true);
    expect(api.getLive().logs[0].card).toBe('star');
  });

  it('被商品引用时拒绝删除，错误码与动作流引用平行', () => {
    seed({
      products: [{
        id: 'p1', name: '星星商品',
        grants: [{ kind: 'asset', assetId: 'star', amount: 1 }],
      }],
    });
    const r = api.delAssetDef('star');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_REFERENCED_BY_PRODUCT');
    expect(r.message).toContain('商品');
    expect(api.getLive().assetDefs.some(d => d.id === 'star')).toBe(true);
  });

  it('负余额同样拒绝删除，提示说明需清零', () => {
    seed({ cards: { exemption: 0, star: -3 } });
    const r = api.delAssetDef('star');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_BALANCE_NOT_ZERO');
    expect(r.message).toContain('余额为 -3');
    expect(r.message).toContain('需清零');
  });

  it('读档保留合法快照、丢弃损坏条目', () => {
    const raw = api.defaults();
    raw.assetDeleteUndo = [
      { v: 1, id: 'u1', def: { id: 'star', name: '星星' }, index: 1 },
      null,
      { v: 1, id: 'u2' },
      { v: 1, id: 'u3', def: [] },
    ];
    const parsed = api.parseState(JSON.stringify(raw));
    expect(parsed.assetDeleteUndo).toHaveLength(1);
    expect(parsed.assetDeleteUndo[0].id).toBe('u1');
  });
});

describe('停用 vs 归档：恢复后的状态告知', () => {
  function lastToast() {
    const wrap = document.getElementById('toastWrap');
    return wrap.children.length ? wrap.children[wrap.children.length - 1].textContent : '';
  }
  function clearToasts() {
    document.getElementById('toastWrap').children.length = 0;
  }

  beforeEach(() => seed());

  it('停用后再归档，恢复时明确告知仍为停用状态', () => {
    expect(api.toggleAssetEnabled('star').ok).toBe(true);
    expect(api.archiveAssetDef('star').ok).toBe(true);
    clearToasts();
    const r = api.unarchiveAssetDef('star');
    expect(r.ok).toBe(true);
    expect(lastToast()).toContain('仍为停用状态');
    const def = api.getState().assetDefs.find(d => d.id === 'star');
    expect(def.archived).toBe(false);
    expect(def.enabled).toBe(false);
  });

  it('启用中的资产恢复时保持普通恢复文案', () => {
    expect(api.archiveAssetDef('star').ok).toBe(true);
    clearToasts();
    const r = api.unarchiveAssetDef('star');
    expect(r.ok).toBe(true);
    expect(r.message).not.toContain('停用');
    expect(lastToast()).not.toContain('停用');
  });

  it('已归档资产点启用被拒绝，并提示先恢复归档', () => {
    expect(api.archiveAssetDef('star').ok).toBe(true);
    const r = api.toggleAssetEnabled('star');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('ASSET_ARCHIVED');
    expect(r.message).toContain('请先恢复归档');
  });
});
