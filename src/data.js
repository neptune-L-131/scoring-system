import { aiBriefJSON } from './ai-view.js';
import { BudgetEngine } from './budget.js';
import { BACKUP_KEY, SCHEMA_VERSION } from './constants.js';
import { loadIssue, parseState, resolveLoadVerdict, setLoadIssue } from './normalize.js';
import { commit } from './persist.js';
import { setState, state } from './state.js';
import { toast } from './toast.js';
// data.js —— 导出/导入
// 由 app.js 按功能拆分（第五轮可维护性重构），行为不变。

// ===== Export / Import =====
function markBackup(){try{localStorage.setItem(BACKUP_KEY,String(Date.now()));}catch(e){}}
function maybeBackupReminder(){
  let last=0;
  try{last=Number(localStorage.getItem(BACKUP_KEY))||0;}catch(e){}
  if(!last)return;
  const days=(Date.now()-last)/864e5;
  if(days>=7){
    toast('已 '+Math.floor(days)+' 天未备份数据，建议「导出」一份备份','warn');
  }
}
function exportData(){
  const blob=new Blob([JSON.stringify(state,null,2)],{type:'application/json'});
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url;a.download='计分系统_'+new Date().toISOString().slice(0,10)+'.json';
  a.click();URL.revokeObjectURL(url);
  markBackup();
  toast('数据已导出');
}
// AI 摘要导出：与 window.__ai / 未来 MCP 共用 ai-view 的唯一序列化（不在这里另拼一份）。
function exportAIBrief(){
  const text=aiBriefJSON();
  const blob=new Blob([text],{type:'application/json'});
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url;a.download='计分系统_AI_'+new Date().toISOString().slice(0,10)+'.json';
  a.click();URL.revokeObjectURL(url);
  toast('AI 摘要已导出');
}
function importData(ev){
  const f=ev.target.files[0];if(!f)return;
  const r=new FileReader();
  r.onload=function(e){
    const raw=e.target.result;
    try{
      const probe=JSON.parse(raw);
      // 导入闸门：接受 v3（上一代）到当前版本，统一走 parseState 归一，避免两套迁移口径漂移；
      // 高版本（可能来自更新版本）与更老版本一律拒绝。
      const iv=probe&&probe.schema?probe.schema.v:0;
      if(!probe||typeof probe!=='object'||Array.isArray(probe)||!probe.scores||typeof iv!=='number'||iv<3||iv>SCHEMA_VERSION)throw 0;
    }catch(err){toast('导入失败：仅支持 v3～v'+SCHEMA_VERSION+' 导出的数据','err');return;}
    // 统一走 parseState 的迁移口径，避免导入/加载两套迁移规则漂移。
    // probe：导入内容是候选，解析失败不能锁死当前存档的写盘状态。
    setLoadIssue(null);
    const s=parseState(raw,{probe:true});
    if(loadIssue){toast('导入失败：格式不正确','err');return;}
    setState(s);
    // 用户已显式导入：解除读档失败造成的写入暂停
    resolveLoadVerdict();
    const rb=document.getElementById('recoverBar');if(rb)rb.style.display='none';
    // 导入后补一次预算结算：导入的历史周期应立刻结清，不必等下次记账
    BudgetEngine.reconcileAll();
    commit('导入成功');
  };
  r.readAsText(f);ev.target.value='';
}

export { markBackup, maybeBackupReminder, exportData, exportAIBrief, importData };
