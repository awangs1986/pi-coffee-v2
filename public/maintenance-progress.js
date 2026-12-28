const phases={
  preflight:'正在检查发布条件',draining:'等待任务收尾',interrupting:'正在中断已授权的任务',
  stopping:'正在关闭 Host',switching:'正在切换版本',verifying:'正在核验 Host',
  rollback:'正在回退',blocked:'维护受阻，等待核实',
};
const outcomes={
  success:'发布成功',rolled_back:'已回退到原版本',cancelled:'已取消发布',
  unknown:'发布结果等待核实',failed:'发布失败，等待核实',
};
const blockers={
  active_tasks:'有活动任务',pending_queue:'队列中有待投递项',pending_writes:'有未完成写入',
  unknown_delivery:'投递结果未确认',pending_device:'设备操作未确认',backup:'备份未就绪',
  owner:'写入所有权未确认',health:'健康检查未通过',rollback:'回退条件未满足',
  authorization:'授权未确认',lock:'作业锁不可用',deadline:'维护窗口已超时',verification:'验收未完成',other:'其他阻塞原因',
};
const duration=ms=>Math.floor(ms/1000)+' 秒';
function describe(row){
  const label=row.stale?'进度已过期，等待核实'
    :row.phase==='complete'?outcomes[row.outcome]:phases[row.phase];
  const blocker=row.reasonCode?blockers[row.reasonCode]:null;
  return [label||'维护状态等待核实',blocker,'总计 '+duration(row.elapsedMs),
    row.phase==='complete'?null:'本阶段 '+duration(row.phaseElapsedMs)].filter(Boolean).join(' · ');
}

/** Newest server generation wins. Background tabs can receive a previous
 * operation after waking. A retired operation never changes the current view. */
export function createMaintenanceProgress(root){
  let latest,hidden,projectionId;
  const retired=new Set();
  function clear(){
    root.replaceChildren();root.classList.add('hidden');
    retired.clear();latest=hidden=projectionId=undefined;
  }
  function update({progress,history,historyUnavailable,blocked,projection}){
    if(!progress){
      root.replaceChildren();root.classList.add('hidden');
      return true;
    }
    if(!Number.isSafeInteger(progress.generation)||typeof progress.operationId!=='string')return false;
    // Account and request order have already been checked by readMaintenance.
    // Only aliases may change within a generation, never the decision itself.
    const changed=typeof projection==='string'&&projection!==projectionId;
    if(!changed&&retired.has(progress.operationId))return false;
    if(latest){
      if(progress.generation<latest.generation)return false;
      if(progress.generation===latest.generation&&
        ((!changed&&progress.operationId!==latest.operationId)||progress.phase!==latest.phase||
          progress.outcome!==latest.outcome||latest.stale&&!progress.stale))return false;
      if(!changed&&progress.operationId!==latest.operationId){
        retired.add(latest.operationId);
        if(retired.size>64)retired.delete(retired.values().next().value);
      }
    }
    if(changed){retired.clear();hidden=undefined;projectionId=projection;}
    latest=progress;
    const expanded=root.querySelector('details')?.open;
    root.classList.toggle('hidden',hidden===progress.generation);
    root.dataset.blocked=String(blocked);
    const summary=document.createElement('span');
    summary.textContent=describe(progress);
    root.replaceChildren(summary);
    if(Array.isArray(history)){
      const details=document.createElement('details'),heading=document.createElement('summary');
      heading.textContent='作业 '+progress.operationId+' · 阶段记录';
      details.open=Boolean(expanded);
      details.append(heading);
      for(const row of history.slice().reverse()){
        const item=document.createElement('div');
        item.textContent=row.operationId+' · '+describe(row);
        details.append(item);
      }
      if(historyUnavailable)details.append('历史记录暂不可用');
      root.append(details);
    }
    if(!blocked&&progress.phase==='complete'){
      const dismiss=document.createElement('button');
      dismiss.type='button';dismiss.className='btn small';dismiss.textContent='收起';
      dismiss.onclick=()=>{hidden=progress.generation;root.classList.add('hidden');};
      root.append(dismiss);
    }
    return true;
  }
  return {clear,update};
}
