import {renderGiteaBackup} from './gitea-backup.js';
import {randomId} from './ids.js';
import {renderPersonalCollections} from './personal-recovery.js';
import {renderBackupRetention} from './backup-retention.js';
import {renderAccountRecoveryControls} from './account-recovery.js';
import {renderRestoreControls} from './restore.js';
/** Scoped protection status. Checkpoints and repository backups are distinct. */
import {renderBackupSchedule} from './backup-schedule.js';
export function initBackupControls({context,onOpen=()=>{},request:send=async(body,signal,owner)=>{
 const response=await fetch('/api/backup',{method:body?'POST':'GET',headers:{'content-type':'application/json',
  'x-coffee-expected-scope':encodeURIComponent(owner??'')},...(body?{body:JSON.stringify(body)}:{}),signal});
 const data=await response.json();if(!response.ok)throw Error(data.error||'备份状态读取失败');return data;
}}){
 let dialog=null,controller=null,scope=null,generation=0;
 let lastManual;
 function close(){generation++;controller?.abort();controller=null;dialog?.remove();dialog=null;}
 async function open(){
  close();onOpen();const owner=context()?.user,epoch=++generation;controller=new AbortController();const active=controller;
  const modal=document.createElement('dialog');dialog=modal;modal.style.cssText='width:min(720px,94vw);max-height:85dvh;overflow:auto';
  const title=document.createElement('h2');title.textContent='任务备份与保护状态';
  const help=document.createElement('p');help.textContent='检查点是封存的任务材料，尚不等于已写入加密备份仓库。运行中的任务沿用旧点，不会因采集被暂停。';
  const account=document.createElement('select');account.setAttribute('aria-label','备份账号');account.hidden=true;
  const refresh=document.createElement('button');refresh.type='button';refresh.textContent='刷新状态';
  const done=document.createElement('button');done.type='button';done.textContent='关闭';done.onclick=close;
  const output=document.createElement('div');output.setAttribute('aria-live','polite');output.textContent='正在读取…';
  modal.append(title,help,account,refresh,done,output);document.body.append(modal);modal.addEventListener('cancel',event=>{event.preventDefault();close();});
  if(typeof modal.showModal==='function')modal.showModal();else modal.setAttribute('open','');
  const current=()=>dialog===modal&&generation===epoch&&context()?.user===owner;
  // The selected backup scope may differ from the administrator's login.
  const request=(body,signal)=>send(body,signal,owner);
  async function read(body){
   refresh.disabled=true;
   try{const data=await request(body,active.signal);if(!current()){if(dialog===modal)close();return;}
    scope=data.scope;output.replaceChildren();
    if(data.plugin){
     account.hidden=true;
     const description=document.createElement('p');
     description.textContent=data.plugin.available?'独立备份插件 · '+data.plugin.version:'独立备份插件不可用，请检查安装、配置和协议版本。';
     output.append(description);
     if(!data.plugin.available||!data.canManage)return;
     const id=document.createElement('input');
     id.setAttribute('aria-label','备份操作号');id.placeholder='备份操作号';
     const remembered=()=>lastManual&&lastManual.owner===owner&&lastManual.scope===data.scope?lastManual:undefined;
     id.value=remembered()?.operationId??'';
     const lookup=document.createElement('button');lookup.textContent='按原号查询';lookup.dataset.backupLookup='';
     const state=document.createElement('p');state.setAttribute('role','status');
     let resumeId,finishedId=remembered()?.pending?undefined:id.value,refreshStart=()=>{};
     const busy=value=>{id.readOnly=lookup.disabled=value;refreshStart();};
     id.oninput=()=>{
      resumeId=undefined;
      state.textContent=id.value.trim()?'请先按原号查询。':'';
      refreshStart();
     };
     const show=(receipt,operationId)=>{
      if(!current()||!state.isConnected||id.value.trim()!==operationId)return;
      resumeId=receipt.operationId===operationId&&receipt.state==='pending'&&
       receipt.dispatch==='not_sent'&&receipt.canResume===true?operationId:undefined;
      finishedId=receipt.operationId===operationId&&['succeeded','failed','cancelled'].includes(receipt.state)?operationId:undefined;
      if(finishedId&&remembered()?.operationId===finishedId)lastManual.pending=false;
      state.textContent=receipt.operationId===operationId
        ?[operationId,receipt.state,receipt.verification,receipt.error?.code,
          resumeId?'确认尚未派发，请选择原备份范围后按原号继续。':null,
          Number.isSafeInteger(receipt.bytesAdded)?'实际新增 '+receipt.bytesAdded+' 字节':null,
          receipt.gitea?'Gitea '+receipt.gitea.state:null,
          receipt.releasePending?'封存待释放':null].filter(Boolean).join(' · ')
        :'回执与原操作号不匹配，结果未知。';
     };
     lookup.onclick=async()=>{
      const operationId=id.value.trim();
      if(!current()||!operationId||lookup.disabled)return;
      resumeId=finishedId=undefined;
      busy(true);state.textContent='正在查询…';
      try{
       const receipt=await request({action:'plugin-status',operationId},active.signal);
       show(receipt,operationId);
      }catch(error){if(current())state.textContent=error.message||'结果未知，请按原号查询。';}
      finally{busy(false);}
     };
     if(data.managedScopes?.length){
      const choice=document.createElement('select');choice.setAttribute('aria-label','手动备份范围');
      const choices=[];
      const add=(value,label)=>{
       const option=document.createElement('option');option.value=String(choices.length);
       choices.push(value);option.textContent=label;choice.append(option);
      };
      for(const name of data.managedScopes)add({kind:'account',scope:name},'账号 · '+name);
      if(data.managedScopes.includes(scope)){
       choice.selectedIndex=data.managedScopes.indexOf(scope);
       for(const task of data.tasks||[])if(['pi','codex'].includes(task.engine)){
        add({kind:'tasks',tasks:[{scope,taskId:task.taskId}]},'任务 · '+task.taskId);
       }
      }
      if(data.plugin.manualAll)add({kind:'all'},'所有受管账号及 Gitea');
      const start=document.createElement('button');start.type='button';start.textContent='开始手动备份';start.dataset.backupRun='';
      refreshStart=()=>{
       const known=remembered(),entered=id.value.trim();
       const matches=known?.selection===JSON.stringify(choices[choice.selectedIndex]);
       start.textContent=resumeId?'按原号继续备份':'开始手动备份';
       if(resumeId){
        const wrongRange=known?.operationId===resumeId&&known.selection!==undefined&&!matches;
        start.disabled=lookup.disabled||entered!==resumeId||wrongRange;
       }else start.disabled=lookup.disabled||Boolean(entered&&entered!==finishedId||matches&&known?.pending);
      };
      choice.onchange=refreshStart;refreshStart();
      start.onclick=async()=>{
       const selection=choices[choice.selectedIndex];
       refreshStart();
       if(!current()||!selection||start.disabled)return;
       if(selection.kind==='all'&&!window.confirm('全体备份会按已配置的维护策略暂停 Gitea 写入。确认当前允许执行吗？'))return;
       const operationId=resumeId??randomId(),known=remembered();
       // A pasted id has no local selection. Only the server can verify it.
       if(!resumeId)lastManual={owner,scope,operationId,pending:true,selection:JSON.stringify(selection)};
       else if(known?.operationId!==operationId)lastManual={owner,scope,operationId,pending:true};
       else known.pending=true;
       resumeId=finishedId=undefined;
       id.value=operationId;
       busy(true);state.textContent='正在提交，后续请按原号查询。';
       try{show(await request({action:'plugin-run',operationId,selection},active.signal),operationId);}
       catch(error){if(current()&&id.value===operationId)state.textContent=error.message==='operation_conflict'?
        '操作号与所选范围不符，请核对原备份范围并按原号查询。':'结果未知，请保留操作号并按原号查询。';}
       finally{busy(false);}
      };
      const daily=document.createElement('button');daily.type='button';daily.textContent='查看每日计划';
      const schedule=document.createElement('div');
      daily.onclick=async()=>{
       const selected=choices[choice.selectedIndex];
       const target=selected.scope??selected.tasks?.[0].scope;
       if(!target){schedule.textContent='请选择一个受管账号查看日程。';return;}
       daily.disabled=true;schedule.textContent='正在读取…';
       try{
        const result=await request({action:'plugin-schedule-status',scope:target},active.signal);
        if(current()&&schedule.isConnected&&selected===choices[choice.selectedIndex]){
         schedule.replaceChildren(renderBackupSchedule({schedule:result,canManage:false},{}));
        }
       }catch{if(current())schedule.textContent='独立备份日程暂不可用。';}
       finally{daily.disabled=false;}
      };
      choice.addEventListener('change',()=>schedule.replaceChildren());
      output.append(choice,start,daily,schedule);
     }
     output.append(id,lookup,state);
     return;
    }
    const retention=renderBackupRetention(data,{request:body=>request(body,active.signal),refresh:()=>read({action:'status',scope}),isCurrent:()=>current()&&scope===data.scope});if(retention)output.append(retention);
    const scheduled=renderBackupSchedule(data,{request:body=>request(body,active.signal),refresh:()=>read({action:'status',scope}),isCurrent:current});if(scheduled)output.append(scheduled);
    if(data.canManage&&data.managedScopes?.length){account.hidden=false;const value=scope;account.replaceChildren();for(const name of data.managedScopes){const option=document.createElement('option');option.value=name;option.textContent=name==='__legacy_default__'?'原有账号范围':name;account.append(option);}account.value=value;}
    else account.hidden=true;
    if(data.repository){
     const repository=data.repository,section=document.createElement('section');
     const heading=document.createElement('h3');heading.textContent=`加密仓库 · Restic ${repository.backend?.version||''}`;
     const enabled=document.createElement('p');enabled.textContent=repository.errorCode==='repository_status_unavailable'?'备份服务暂不可用，无法确认仓库状态':repository.enabled?'已启用 · 已验证离线恢复副本':repository.configured?'待导出并验证离线恢复副本':'尚未配置备份目标';section.append(heading,enabled);
     for(const point of repository.points||[]){const label=document.createElement('p');label.textContent=`${point.taskId} · 加密备份采集于 ${point.captureAt} · 点龄 ${Math.floor(Math.max(0,point.ageMs||0)/3600000)} 小时${point.stale?' · 超过 24 小时':''}`;section.append(label);}
     for(const job of repository.jobs||[]){const label=document.createElement('p');label.textContent=`作业 ${job.id} · ${job.state} · 验证 ${job.verification}${job.retiredAt?' · 已按保留计划回收':''}${job.errorCode?' · '+job.errorCode:''}`;section.append(label);}
     if(repository.activationUnavailable){const reason=document.createElement('p');reason.textContent=repository.activationUnavailable;section.append(reason);}
     if(data.canManage&&!repository.activationUnavailable){
      const operate=async(body)=>{try{const result=await request(body,active.signal);if(current())await read({action:'status',scope});return result;}catch(error){if(current()){const message=document.createElement('p');message.textContent=error.message||'仓库操作失败';section.append(message);}return null;}};
      if(!repository.configured){
       const destination=document.createElement('input');destination.placeholder='已有私有备份目录的绝对路径';destination.setAttribute('aria-label','备份目标目录');
       const managed=data.repositoryConfiguration==='service-managed';
       if(managed){const target=document.createElement('p');target.textContent='使用管理员在独立备份服务中配置的备份目标。';section.append(target);}else section.append(destination);
       const configure=document.createElement('button');configure.type='button';configure.textContent='配置加密仓库';configure.onclick=()=>void operate({action:'repository-configure',scope,...(managed?{}:{destination:destination.value})});section.append(configure);
      }else{
       const exportCopy=document.createElement('button');exportCopy.type='button';exportCopy.textContent='导出离线恢复包';
       exportCopy.onclick=async()=>{exportCopy.disabled=true;try{const result=await request({action:'repository-export'},active.signal);if(!current())return;const url=URL.createObjectURL(new Blob([result.recoveryPackage],{type:'application/json'})),link=document.createElement('a');link.href=url;link.download='pi-coffee-offline-recovery.json';link.click();URL.revokeObjectURL(url);await read({action:'status',scope});}catch(error){if(current()){const message=document.createElement('p');message.textContent=error.message||'导出失败';section.append(message);}}finally{exportCopy.disabled=false;}};
       const recovery=document.createElement('input');recovery.type='file';recovery.accept='.json,application/json';recovery.setAttribute('aria-label','选择已保存的离线恢复包');
       recovery.onchange=async()=>{const file=recovery.files?.[0];if(file&&file.size<=8192)await operate({action:'repository-verify',recoveryPackage:await file.text()});};section.append(exportCopy,recovery);
       if(repository.enabled){const rotate=document.createElement('button');rotate.type='button';rotate.textContent='轮换密钥（须重验新离线副本）';rotate.onclick=()=>void operate({action:'repository-rotate'});section.append(rotate);const run=document.createElement('button');run.type='button';run.textContent='备份当前账号封存点';run.onclick=()=>void operate({action:'repository-backup',scope});section.append(run);}
       const recover=document.createElement('button');recover.type='button';recover.textContent='核对中断作业';recover.onclick=()=>void operate({action:'repository-recover'});section.append(recover);
      }
     }
     output.append(section);
    }
    renderGiteaBackup({data,output,request,signal:active.signal,current,refresh:()=>read({action:'status',scope})});
    renderRestoreControls({data,output,request,signal:active.signal,current,refresh:()=>read(data.canManage?{action:'status',scope}:undefined)});
    renderAccountRecoveryControls({data,output,request,signal:active.signal,current,refresh:()=>read(data.canManage?{action:'status',scope}:undefined)});
    renderPersonalCollections({data,output,request,signal:active.signal,current,refresh:()=>read({action:'status',scope})});
    const excluded=document.createElement('p');excluded.textContent='本期保护 Pi / Codex；Claude / Cursor / Grok / Antigravity 延期，不计入已保护范围。';output.append(excluded);
    if(!data.tasks?.length){const empty=document.createElement('p');empty.textContent='当前账号没有任务。';output.append(empty);}
    for(const task of data.tasks||[]){
     const row=document.createElement('section');row.style.cssText='border-top:1px solid currentColor;padding:10px 0;overflow-wrap:anywhere';
     const label=document.createElement('strong');label.textContent=`${task.taskId} · ${task.engine}`;
     const state=document.createElement('p');const names={protected:'已有封存点',unprotected:'未保护',waiting:'等待安全窗口',unavailable:'尚不支持采集',capturing:'正在采集',failed:'采集失败'};
     state.textContent=`${names[task.state]||task.state} · 覆盖：${task.coverage}`;
     const point=document.createElement('p');point.textContent=task.checkpointId?`检查点 ${task.checkpointId} · 采集于 ${task.captureAt} · 点龄 ${Math.floor(Math.max(0,task.ageMs||0)/3600000)} 小时${task.stale?' · 超过 24 小时':''}`:'尚无可恢复检查点';
     row.append(label,state,point);
     if(task.reason){const reason=document.createElement('p');reason.textContent=task.reason;row.append(reason);}
     if(data.canManage&&task.coverage!=='excluded'){
      const action=document.createElement('button');action.type='button';action.textContent=task.state==='capturing'?'取消采集':'生成检查点';
      action.onclick=async()=>{action.disabled=true;try{await request({action:task.state==='capturing'?'cancel':'capture',scope,taskId:task.taskId},active.signal);if(current())await read({action:'status',scope});}catch(error){if(current()){const message=document.createElement('p');message.textContent=error.message||'采集操作失败';row.append(message);}}finally{action.disabled=false;}};row.append(action);
     }
     output.append(row);
    }
   }catch(error){if(current())output.textContent=error.message||'备份状态读取失败';}
   finally{refresh.disabled=false;}
  }
  refresh.onclick=()=>void read(account.hidden?undefined:{action:'status',scope:account.value});account.onchange=()=>void read({action:'status',scope:account.value});
  await read();
 }
 return {open,close};
}
