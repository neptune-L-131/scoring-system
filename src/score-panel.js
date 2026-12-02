import { SCORECARD_MAX_ITEMS, SCORECARD_MAX_TERMS } from './constants.js';
import { markModalClean } from './form-contract.js';
import { closeModal, openModal } from './modal-host.js';
import { save } from './persist.js';
import { esc, escAttr, fmt, now } from './pure.js';
import { render } from './render.js';
import {
  SCORE_AGGS, SCORE_AGG_NAMES, SCORE_METRICS,
  activeScorecard, createScorecard, evaluateWeek, recomputeWeeks,
  saveScorecardRev, scorecardHistory, scorecardList, scorecardOf, setActiveScorecard,
} from './score.js';
import { addDays, dayDiff, dayKeyOf, weekStart } from './time.js';
import { toast } from './toast.js';
// score-panel.js —— 记分卡界面（银行页内，不新增页签）
//
// 边界（与经济语义无关）：
// - 只读写 state.ext.scorecards 与内存草稿；不 import ledger、不写 state.scores、不参与结算。
// - 保存前一律调用 score.js 的 validateScorecard（通过 createScorecard / saveScorecardRev 内建），
//   失败时把可读理由放进表单提示与 toast，绝不静默失败。
// - 回溯只读：recomputeWeeks 不写 weeks，冻结值永不覆盖。

let editor = null;
let backfillOpen = false;

function byId(id) {
  return (typeof document !== 'undefined' && document.getElementById) ? document.getElementById(id) : null;
}
function setValue(id, v) {
  const el = byId(id);
  if (el) el.value = v === null || v === undefined ? '' : String(v);
}
function inputValue(id) {
  const el = byId(id);
  return el && el.value !== undefined && el.value !== null ? String(el.value) : '';
}
function setText(id, v) {
  const el = byId(id);
  if (el) el.textContent = v === null || v === undefined ? '' : String(v);
}
function setHint(msg) {
  setText('scorecardFormHint', msg || '');
}
function attrNum(v) {
  const n = Number(v);
  return (v === null || v === undefined || v === '' || !isFinite(n)) ? '' : escAttr(String(v));
}
function capFromDom(minId, maxId) {
  const minRaw = inputValue(minId).trim();
  const maxRaw = inputValue(maxId).trim();
  const cap = {};
  if (minRaw !== '') cap.min = Number(minRaw);
  if (maxRaw !== '') cap.max = Number(maxRaw);
  return Object.keys(cap).length ? cap : null;
}

// ===== 本周账单 =====
function currentWindow() {
  const start = weekStart(now(), 1);
  const end = addDays(start, 7);
  const elapsed = Math.max(1, Math.min(7, dayDiff(now(), start) + 1));
  return { start: start, end: end, elapsed: elapsed };
}

function backfillHTML() {
  const b = recomputeWeeks({ weeks: 8, now: now() });
  const any = b.weeks.some(function (row) { return row.value !== null; });
  let h = '<div class="sc-backfill">';
  h += '<div class="sc-backfill-head">回溯最近 8 个已结束周 · 按当前第 ' + b.card.rev + ' 版公式重算（只读）</div>';
  if (!any) {
    h += '<div class="sc-empty">没有可回溯的历史：最近 8 个已结束周里没有任何日聚合或事件。冻结值不受影响。</div>';
    return h + '</div>';
  }
  h += '<table class="sc-table"><thead><tr><th>周</th><th>冻结值</th><th>按当前公式</th><th>差值</th><th></th></tr></thead><tbody>';
  b.weeks.forEach(function (row) {
    const delta = row.delta === null ? '—' : ((row.delta > 0 ? '+' : '') + fmt(row.delta));
    h += '<tr><td>' + esc(row.week) + '</td>'
      + '<td class="num">' + (row.frozen === null ? '<span class="sc-null">未冻结</span>' : fmt(row.frozen)) + '</td>'
      + '<td class="num">' + (row.value === null ? '<span class="sc-null">null</span>' : fmt(row.value)) + '</td>'
      + '<td class="num">' + delta + '</td>'
      + '<td><span class="sc-badge">backfill</span></td></tr>';
  });
  h += '</tbody></table>';
  h += '<div class="sc-note">回溯值不写入 weeks；冻结记录以当周冻结为准，永不覆盖。</div>';
  return h + '</div>';
}

function renderScorecardPanel() {
  const box = byId('scorecardPanel');
  if (!box) return;
  const list = scorecardList();
  const card = activeScorecard();
  const w = currentWindow();
  const r = evaluateWeek(w.start, w.end, { elapsedDays: w.elapsed });
  const has = r.coverage.daysWithData > 0 && r.value !== null;

  let h = '<div class="sc-head">';
  h += '<select class="sc-card-select" onchange="scorecardSwitch(this.value)">';
  list.forEach(function (c) {
    h += '<option value="' + escAttr(c.id) + '"' + (c.isActive ? ' selected' : '') + '>' + esc(c.name) + ' · 第 ' + c.rev + ' 版</option>';
  });
  h += '</select>';
  h += '<span class="sc-meta">' + esc(dayKeyOf(w.start)) + ' ~ ' + esc(dayKeyOf(w.end)) + ' · ' + list.length + '/' + SCORECARD_MAX_ITEMS + ' 张</span>';
  h += '<button class="btn btn-sm" onclick="openScorecardEditor()">编辑</button>';
  h += '<button class="btn btn-sm" onclick="openScorecardNew()">+ 新建卡</button>';
  h += '<button class="btn btn-sm" onclick="toggleScorecardBackfill()">' + (backfillOpen ? '收起回溯' : '回溯重算') + '</button>';
  h += '</div>';
  h += '<div class="sc-intent">' + esc(card.intent || '（这一版没有写意图）') + '</div>';
  h += '<table class="sc-table"><thead><tr><th>指标</th><th>输入</th><th>权重</th><th>贡献</th></tr></thead><tbody>';
  r.terms.forEach(function (t) {
    h += '<tr><td>' + esc(t.label) + '</td>'
      + '<td class="num">' + (t.input === null ? '<span class="sc-null">null</span>' : fmt(t.input)) + '</td>'
      + '<td class="num">× ' + fmt(t.weight) + '</td>'
      + '<td class="num">' + (t.contribution === null ? '<span class="sc-null">null</span>' : fmt(t.contribution)) + '</td></tr>';
  });
  h += '</tbody></table>';
  h += '<div class="sc-total"><span>合计 ';
  h += has ? '<b>' + fmt(r.value) + '</b>' : '<span class="sc-null">null</span> <span class="sc-badge">no-data</span>';
  h += '</span><span class="sc-meta">数据 ' + r.coverage.daysWithData + '/7 天';
  if (!has) h += ' · 本周还没有材料';
  else if (r.coverage.missingDays.length) h += ' · 缺 ' + r.coverage.missingDays.length + ' 天';
  else h += ' · 无缺失';
  h += '</span></div>';
  h += '<div class="sc-note">得分只用于展示与回顾：不进账户、不进条件、不参与结算。权重是声明口径，不是客观价值。</div>';
  if (backfillOpen) h += backfillHTML();
  box.innerHTML = h;
}

// ===== 编辑弹窗 =====
function termsFromCard(card) {
  return (card.terms || []).map(function (t) {
    const out = { metric: t.metric, weight: t.weight, agg: t.agg || 'sum' };
    if (out.agg === 'days_met') out.atLeast = t.atLeast === undefined ? 1 : t.atLeast;
    if (t.cap) out.cap = { min: t.cap.min, max: t.cap.max };
    return out;
  });
}

function readRowFromDom(i) {
  const prev = (editor && editor.terms[i]) || { metric: 'progress', agg: 'sum', weight: 1 };
  const metric = inputValue('scMetric' + i) || prev.metric || 'progress';
  const agg = inputValue('scAgg' + i) || prev.agg || 'sum';
  const weightRaw = inputValue('scWeight' + i);
  const out = {
    metric: metric,
    weight: weightRaw.trim() === '' ? NaN : Number(weightRaw),
    agg: agg,
  };
  if (agg === 'days_met') {
    const atLeastRaw = inputValue('scAtLeast' + i);
    out.atLeast = atLeastRaw.trim() === '' ? NaN : Number(atLeastRaw);
  }
  const cap = capFromDom('scCapMin' + i, 'scCapMax' + i);
  if (cap) out.cap = cap;
  return out;
}

function readTermsFromDom() {
  const n = editor ? editor.terms.length : 0;
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(readRowFromDom(i));
  return out;
}

function renderEditorRows() {
  const box = byId('scorecardRows');
  if (!box || !editor) return;
  let h = '';
  editor.terms.forEach(function (t, i) {
    const agg = t.agg || 'sum';
    h += '<div class="sc-edit-row">';
    h += '<select id="scMetric' + i + '" onchange="scorecardRowChanged(' + i + ')">';
    Object.keys(SCORE_METRICS).forEach(function (key) {
      h += '<option value="' + key + '"' + (key === t.metric ? ' selected' : '') + '>' + esc(SCORE_METRICS[key].label) + '</option>';
    });
    h += '</select>';
    h += '<input type="number" id="scWeight' + i + '" step="0.01" value="' + attrNum(t.weight) + '" title="权重" onchange="scorecardRowChanged(' + i + ')">';
    h += '<select id="scAgg' + i + '" onchange="scorecardRowChanged(' + i + ')">';
    SCORE_AGGS.forEach(function (a) {
      h += '<option value="' + a + '"' + (a === agg ? ' selected' : '') + '>' + esc(SCORE_AGG_NAMES[a]) + '</option>';
    });
    h += '</select>';
    if (agg === 'days_met') {
      h += '<input type="number" id="scAtLeast' + i + '" step="0.01" value="' + attrNum(t.atLeast === undefined ? 1 : t.atLeast) + '" title="达标线" onchange="scorecardRowChanged(' + i + ')">';
    }
    h += '<input type="number" id="scCapMin' + i + '" step="0.01" placeholder="最低" value="' + attrNum(t.cap && t.cap.min) + '" title="本行最低贡献" onchange="scorecardRowChanged(' + i + ')">';
    h += '<input type="number" id="scCapMax' + i + '" step="0.01" placeholder="最高" value="' + attrNum(t.cap && t.cap.max) + '" title="本行最高贡献" onchange="scorecardRowChanged(' + i + ')">';
    h += '<button type="button" class="btn btn-sm" onclick="scorecardRemoveRow(' + i + ')">删除</button>';
    h += '</div>';
  });
  box.innerHTML = h;
}

function renderEditorHistory() {
  const box = byId('scorecardHistory');
  if (!box) return;
  const rows = (editor && editor.history) || [];
  if (!rows.length) { box.innerHTML = ''; return; }
  let h = '<div class="sc-history-head">版本历史</div>';
  h += rows.map(function (r) {
    return '<span class="sc-rev-chip' + (r.current ? ' current' : '') + '" title="' + escAttr(r.intent || '') + '">v' + r.rev + ' · ' + esc(r.author) + ' · ' + r.terms + ' 行</span>';
  }).join('');
  box.innerHTML = h;
}

function fillEditorForm() {
  setText('scorecardModalTitle', editor.id ? '编辑记分卡' : '新建记分卡');
  setValue('scorecardName', editor.name);
  setValue('scorecardIntent', editor.intent);
  setValue('scorecardCapMin', editor.capMin);
  setValue('scorecardCapMax', editor.capMax);
  renderEditorRows();
  renderEditorHistory();
  setHint('');
}

function openScorecardEditor(cardId) {
  const list = scorecardList();
  const target = cardId || ((list.find(function (c) { return c.isActive; }) || list[0] || {}).id);
  const card = scorecardOf(target);
  if (!card) { toast('记分卡不存在或已被删除', 'err'); return null; }
  const cap = card.cap || null;
  editor = {
    id: card.id,
    baseRev: card.rev,
    name: card.name,
    intent: card.intent,
    terms: termsFromCard(card),
    capMin: cap && cap.min !== undefined ? cap.min : '',
    capMax: cap && cap.max !== undefined ? cap.max : '',
    history: scorecardHistory(card.id),
  };
  fillEditorForm();
  openModal('scorecardModal');
  markModalClean('scorecardModal');
  return { ok: true, card: card };
}

function openScorecardNew() {
  editor = {
    id: null,
    baseRev: null,
    name: '新记分卡',
    intent: '',
    terms: [{ metric: 'progress', weight: 1, agg: 'sum' }, { metric: 'checkins', weight: 1, agg: 'sum' }],
    capMin: '',
    capMax: '',
    history: [],
  };
  fillEditorForm();
  openModal('scorecardModal');
  markModalClean('scorecardModal');
  return { ok: true };
}

function scorecardAddRow() {
  if (!editor) return { ok: false, message: '没有正在编辑的记分卡' };
  if (editor.terms.length >= SCORECARD_MAX_TERMS) {
    const msg = '最多 ' + SCORECARD_MAX_TERMS + ' 行';
    setHint(msg);
    toast(msg, 'warn');
    return { ok: false, message: msg };
  }
  editor.terms = readTermsFromDom();
  editor.terms.push({ metric: 'progress', weight: 1, agg: 'sum' });
  renderEditorRows();
  return { ok: true };
}

function scorecardRemoveRow(i) {
  if (!editor) return { ok: false, message: '没有正在编辑的记分卡' };
  const idx = Math.round(Number(i));
  editor.terms = readTermsFromDom();
  if (!isFinite(idx) || idx < 0 || idx >= editor.terms.length) return { ok: false, message: '没有这一行' };
  editor.terms.splice(idx, 1);
  // 保留至少一行，避免整块输入区消失；保存时校验器仍会要求至少 1 行。
  if (!editor.terms.length) editor.terms.push({ metric: 'progress', weight: 1, agg: 'sum' });
  renderEditorRows();
  return { ok: true };
}

function scorecardRowChanged(i) {
  if (!editor) return { ok: false, message: '没有正在编辑的记分卡' };
  editor.terms = readTermsFromDom();
  // 聚合方式决定是否显示「达标线」输入，必须重绘；其余字段也一并保留。
  renderEditorRows();
  return { ok: true };
}

function saveScorecard() {
  if (!editor) return { ok: false, message: '没有正在编辑的记分卡' };
  const name = inputValue('scorecardName').trim();
  if (!name) {
    const msg = '请填写记分卡名称';
    setHint(msg);
    toast(msg, 'err');
    return { ok: false, message: msg };
  }
  const payload = {
    name: name,
    intent: inputValue('scorecardIntent'),
    terms: readTermsFromDom(),
  };
  const cap = capFromDom('scorecardCapMin', 'scorecardCapMax');
  if (cap) payload.cap = cap;
  const r = editor.id
    ? saveScorecardRev(editor.id, payload, { baseRev: editor.baseRev })
    : createScorecard(payload);
  if (!r.ok) {
    const msg = r.errors && r.errors.length ? r.errors.join('；') : (r.message || '保存失败');
    setHint(msg);
    toast(r.message || '保存失败', 'err');
    return r;
  }
  save();
  render();
  closeModal('scorecardModal');
  toast(r.message);
  return r;
}

// 切换当前卡：只改 active，不动任何历史与冻结值。
function scorecardSwitch(cardId) {
  const r = setActiveScorecard(cardId);
  if (!r.ok) {
    toast(r.message, 'err');
    renderScorecardPanel();
    return r;
  }
  save();
  render();
  toast(r.message);
  return r;
}

function toggleScorecardBackfill() {
  backfillOpen = !backfillOpen;
  renderScorecardPanel();
  return { ok: true, open: backfillOpen };
}

export {
  renderScorecardPanel, openScorecardEditor, openScorecardNew,
  scorecardAddRow, scorecardRemoveRow, scorecardRowChanged,
  saveScorecard, scorecardSwitch, toggleScorecardBackfill,
};
