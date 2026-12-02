// persist-state.js —— 读档完整性与写盘门闩
// 从 normalize.js 抽出，供 normalize 与 persist 共用，避免二者互相依赖。
//
// 两层门闩（缺一不可）：
// 1) _persistBlocked：读超时 / 读失败 / 高版本等硬阻塞（历史机制，保持原语义）。
// 2) _loadVerdict：本次启动读档的结论（null = 干净）。非空即禁止落盘。
//    它只能由用户显式决定清除（恢复 / 导入 / 新建空库 / 彻底重置）；
//    单纯调用 setPersistBlocked(false) 不再能解除它 ——
//    否则一个无关的解锁调用就会把空白默认库写回真实存档（2026-12-01 事故链）。
let _persistBlocked = false;
let _loadVerdict = null;

function setPersistBlocked(v){_persistBlocked = !!v;}
function setLoadVerdict(issue){_loadVerdict = issue ? Object.assign({}, issue, {at: Date.now()}) : null;}
function getLoadVerdict(){return _loadVerdict;}
function persistBlocked(){return _persistBlocked || _loadVerdict !== null;}
// 用户显式做出选择（恢复成功 / 导入成功 / 新建空库 / 彻底重置）后才允许恢复写盘
function resolveLoadVerdict(){
  _loadVerdict = null;
  _persistBlocked = false;
}

export { _persistBlocked, setPersistBlocked, setLoadVerdict, getLoadVerdict, persistBlocked, resolveLoadVerdict };
