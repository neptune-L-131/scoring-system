// affair-axes.js —— 项目进度轴的指针手势层（从 render-work.js 原样抽出，第四步只搬不改）
//
// 职责一句话：把进度轴上的指针手势翻译成一次进度推进，松手时按「一次手势一笔」补记现实预算。
// 本文件不含任何渲染模板：轴的外观在 affair-panel.js 的 affairAxisHTML，这里只绑事件。
// 依赖方向：axes → core（affairApplyProgress / affairPushUndo / affairUndoAction / affairPlanBudget），
// core 不反向依赖本文件，因此不构成环。
//
// 迁移说明（本批约束：行为零变化）：
// 1) 拖拽期间只结算虚拟收益（affairApplyProgress 带本次手势的快照 dragSnap）；
//    现实账目在 pointerup 时用一笔 Ledger.txn 补记，并把 budgetRef 回填到同一份快照上。
//    这是全项目唯一合法的 Ledger.txn 直调点（dragSnap 与 budgetRef 必须原子写）。
// 2) 渲染注册动作（affairAxes 这一项）仍留在 render-work.js，
//    与 chore-render / stage-bars 的做法一致，避免模块顶层副作用。
// 3) 公开表面不变：render-work.js 继续 import 并再导出 initAffairAxes。
import { affairApplyProgress, affairPlanBudget, affairPushUndo, affairUndoAction } from './affair-core.js';
import { budgetRefOf, commitActionBudget, openBudgetAmountDialog, rememberBudgetDraft } from './budget-binding.js';
import { Ledger } from './ledger.js';
import { commit } from './persist.js';
import { stageCellFromRatio } from './stage-bars.js';
import { state } from './state.js';
import { toast } from './toast.js';

// ===== 无步骤事务：进度轴拖拽推进 =====
function initAffairAxes(){
  const THRESH=8;
  document.querySelectorAll('.affair-axis.draggable').forEach(function(axis){
    const track=axis.querySelector('.stage-track');
    if(!track||track._affairBound)return;
    track._affairBound=true;
    const id=axis.dataset.affairId;
    let startX=0,startY=0,startCell=0,pid=null;
    let dragging=false,pushed=false,dragSnap=null,lastCell=0;
    // 拖进度轴后，浏览器仍可能补发一次 click；吞掉它，避免顺手打开项目弹窗
    let suppressClick=false;
    function setCellFromX(clientX){
      const a=state.affairs.find(function(x){return x.id===id;});
      if(!a||a.doneAt)return;
      const rect=track.getBoundingClientRect();
      if(!rect.width)return;
      let p=(clientX-rect.left)/rect.width;
      p=Math.max(0,Math.min(1,p));
      const cell=stageCellFromRatio(p);
      // 设计意图：事务进度轴只允许向后推进，向前拖动不生效。
      if(cell<=startCell)return;
      if(!pushed){dragSnap=affairPushUndo(a);pushed=true;}
      lastCell=cell;
      // 拖拽期间只结算虚拟收益；现实账目在松手时按“一次手势一笔”补记。
      // 带上本次手势的快照：拖到第 9 格时会自动判定委派杂事，撤销要能一起回退。
      affairApplyProgress(a,cell,{snap:dragSnap});
      const thumb=track.querySelector('.stage-thumb');if(thumb)thumb.style.left=(cell*10+5)+'%';
    }
    function finishDragBudget(a,snap,resolved){
      const amount=(resolved&&resolved.amount!==undefined&&resolved.amount!==null)?resolved.amount:undefined;
      const plan=affairPlanBudget(a,{amount:amount});
      // 第四个 UI 调用点：需要金额时弹框，确认后带金额重调；取消则回退整段拖拽
      if(plan.status==='need-amount'){
        openBudgetAmountDialog({
          kind:'affair',id:a.id,entity:a,title:plan.request.title,
          onConfirm:function(v){finishDragBudget(a,snap,{amount:v});},
          onCancel:function(){
            toast('已取消，本次拖拽进度已回退','warn');
            affairUndoAction(a.id);
          }
        });
        return;
      }
      if(plan.status==='skip')toast(plan.reason,'warn');
      if(!plan.plan){commit();return;}
      const txr=Ledger.txn(function(tx){
        const got=commitActionBudget(tx,plan.plan,{affairId:a.id,affairAdvanceId:''});
        snap.budgetRef=budgetRefOf(got.entry,plan.plan);
        if(a.budget&&a.budget.mode==='prompt')a.budget.lastAmount=plan.plan.amount;
      },{label:'affair-drag-budget',save:'none',render:false});
      if(!txr.ok){rememberBudgetDraft('affair',a.id,plan.plan.amount);return;}
      commit();
    }
    track.addEventListener('pointerdown',function(e){
      const a=state.affairs.find(function(x){return x.id===id;});
      if(!a||a.doneAt)return;
      startX=e.clientX;startY=e.clientY;pid=e.pointerId;
      startCell=a.currentCell||0;
      dragging=false;pushed=false;dragSnap=null;lastCell=startCell;
      suppressClick=false;
      // 与任务阶段条一致：按下即捕获指针，离开窄带后继续跟手
      if(track.setPointerCapture){try{track.setPointerCapture(pid);}catch(err){}}
    });
    track.addEventListener('pointermove',function(e){
      if(pid===null||e.pointerId!==pid)return;
      const dx=e.clientX-startX,dy=e.clientY-startY;
      if(!dragging){
        if(Math.abs(dx)<THRESH&&Math.abs(dy)<THRESH)return;
        // 方向判定只表示“开始拖动”，不终止整个手势
        if(Math.abs(dx)<=Math.abs(dy))return;
        dragging=true;
        suppressClick=true;
      }
      e.preventDefault();
      setCellFromX(e.clientX);
    });
    function end(e){
      if(pid===null||e.pointerId!==pid)return;
      if(track.releasePointerCapture){try{track.releasePointerCapture(pid);}catch(err){}}
      pid=null;
      const a=state.affairs.find(function(x){return x.id===id;});
      const snap=dragSnap;
      dragging=false;pushed=false;dragSnap=null;
      if(!a||!snap){return;}
      if(lastCell>startCell)finishDragBudget(a,snap,undefined);
      else commit();
      lastCell=startCell;
    }
    track.addEventListener('pointerup',end);
    track.addEventListener('pointercancel',end);
    // 捕获阶段拦下拖拽后补发的 click，行为与排序把手一致
    track.addEventListener('click',function(e){
      if(!suppressClick)return;
      suppressClick=false;
      e.preventDefault();
      e.stopPropagation();
    },true);
  });
}

export { initAffairAxes };
