import { dayDiff } from './time.js';
// ai-common.js —— AI 透明层三层（L0/L1/why）共用的序列化基础
//
// 为什么单独一层：单位表、口径声明、时间三重标注、状态指纹必须「三处同字」。
// 一旦各层自己拼，外部模型就会读到三套解释，透明层反而增加误读。
// 本文件只做纯格式化，不读 state、不碰 DOM。

const AI_SCHEMA = 'ai.layer/1';
// 停滞阈值：系统自定，不是用户设置。只表示「一段时间没有写入」，不代表放弃。
const AI_STALL_DAYS = 7;

const UNITS = {
  vitality: { name: '活力点', meaning: '打卡/项目发放，可消费', caveat: '非现金' },
  achievement: { name: '成果点', meaning: '里程碑/完成发放', caveat: '不按周重置' },
  progress: { name: '进度值', meaning: '按领域分账', caveat: '不是完成百分比' },
  money: { name: '金额', meaning: '预算实际花费', caveat: '分币种，不跨币种求和' },
  count: { name: '次/个/步', meaning: '计数' },
  day: { name: '天', meaning: '自然日差（本地时区）' },
  percent: { name: '%', meaning: '比例，分母见字段说明' },
};

// 口径声明：这些字段名最容易让外部模型自信地读错。
const CAVEATS = [
  'cell（currentCell）是「推进几格」，不是完成百分比；3 格可能已实质完成',
  'rewardTotal（totalReward）单位不一致：有领域→该领域进度值，无领域→活力点',
  'progress.paid / payableAtCell 是「已发 / 当前格应付」，不是完成度',
];

// 阻塞代码的人话解释：focus.blocked[].kinds 里出现的就是这些键。
const BLOCKER_KINDS = {
  'need-budget-amount': '推进需先填金额',
  'budget-category-missing': '预算分类已删',
  'budget-category-disabled': '预算分类停用',
};

function p2(n) { return String(n).padStart(2, '0'); }

// 本地 ISO 时间（带偏移），避免外部模型把 UTC 当本地时间。
function isoOf(ts) {
  const d = new Date(ts);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
    + 'T' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds())
    + sign + p2(Math.floor(abs / 60)) + ':' + p2(abs % 60);
}

function relOf(ts, ref) {
  const ago = -dayDiff(ts, ref);
  if (ago === 0) return '今天';
  if (ago === 1) return '昨天';
  if (ago > 1) return ago + ' 天前';
  if (ago === -1) return '明天';
  return (-ago) + ' 天后';
}

// 时间三重标注：epoch / 本地 ISO / 相对天数。null 原样返回（不知道就不是 0）。
function triple(ts, ref) {
  const n = Number(ts) || 0;
  if (!n) return null;
  return { ts: n, iso: isoOf(n), rel: relOf(n, ref) };
}

function tzName() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'; } catch (e) { return 'local'; }
}

// 轻量变更指纹：同一份 state 两次调用相同；有写入则不同。
// 不是加密哈希，只用于判断「两次读取之间状态有没有变」。
function digestOf(obj) {
  let s = '';
  try { s = JSON.stringify(obj); } catch (e) { s = String(obj); }
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x1000193 >>> 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c; h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c + i) & 0xffff; h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return 'fnv1a:' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

// UTF-8 字节数：体积上限必须按字节算，不能按字符算（中文 3 字节）。
function bytesOf(s) {
  const str = String(s);
  try { return new TextEncoder().encode(str).length; } catch (e) { return str.length * 2; }
}

export {
  AI_SCHEMA, AI_STALL_DAYS, UNITS, CAVEATS, BLOCKER_KINDS,
  isoOf, relOf, triple, tzName, digestOf, bytesOf,
};
