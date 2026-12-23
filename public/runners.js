// User-scoped metadata only; Host owns SSH, credentials and native instructions.
export function initRunners({onOpen,onDesktop,desktopAvailable=()=>true}) {
 const $=id=>document.getElementById(id),dialog=$('runners-dialog'),form=$('runner-form');
 const desktop=$('runner-desktop'),fields=['name','host','port','username','workdir'];
 let rows=[],editing=null,busy=false,epoch=0,available=false,allowOnSave=false,serviceReady=true;
 const unavailable='当前服务未启用 Windows 桌面助手。SSH 仍可使用，已有授权可撤销。';
 const status=(message,error=false)=>{$('runners-status').textContent=message;$('runners-status').classList.toggle('error',error);};
 const controls=()=>{for(const node of dialog.querySelectorAll('input,select,button'))if(node.id!=='runners-close')node.disabled=busy||!available||node===desktop&&!serviceReady&&!desktop.checked;};
 const request=async (body,signal)=>{const response=await fetch('/api/runners',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal});const data=await response.json();if(!response.ok)throw new Error(response.status===404?'此 VM 尚未启用测试服务器配置，请更新 Host。':data.error||'操作失败');return data;};
 const reportForm=$('runner-report-form'),reportId=$('runner-report-id'),reportOut=$('runner-report-result');
 let reportController;
 function clearReport(){
  reportController?.abort();
  if(reportOut)reportOut.textContent='';
 }
 reportId?.addEventListener('input',clearReport);
 reportForm?.addEventListener('submit',async event=>{
  event.preventDefault();
  if(!dialog.open||!available||busy)return;
  clearReport();
  const eventId=reportId.value.trim().toLowerCase();
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(eventId)){
   reportOut.textContent='请输入完整的事件号。';return;
  }
  reportController=new AbortController();
  const {signal}=reportController;
  reportOut.textContent='查询中…';
  try{
   const {report}=await request({action:'desktopReport',eventId},signal);
   if(signal.aborted||!dialog.open)return;
   reportOut.textContent=report?.eventId===eventId?formatReport(report):'当前已打开的 Work 任务中没有找到该事件。';
  }catch{
   if(!signal.aborted&&dialog.open)reportOut.textContent='暂时无法查询报告。';
  }
 });
 function reset(){editing=null;allowOnSave=false;form.reset();desktop.checked=false;$('runner-password').value='';$('runner-form-title').textContent='Windows 电脑';$('runner-save').textContent='保存';$('runner-password').placeholder='留空使用 VM 的 SSH 密钥';}
 function edit(row){editing=row.id;allowOnSave=false;desktop.checked=row.desktopAllowed===true;for(const key of fields)$('runner-'+key).value=row[key];$('runner-password').value='';$('runner-clear-password').checked=false;$('runner-password').placeholder=row.hasPassword?'已保存，留空保持原密码':'留空使用 VM 的 SSH 密钥';$('runner-form-title').textContent='Windows 电脑';}
 function render(){
  const list=$('runners-list');list.replaceChildren();
  const windows=rows.find(r=>r.platform==='windows');if(windows)edit(windows);
  if(!rows.length){const empty=document.createElement('p');empty.className='runner-help';empty.textContent='尚未配置测试机，远程工具暂不可用。';list.append(empty);}
  for(const row of rows){
   const item=document.createElement('div');item.className='runner-row';
   const info=document.createElement('div'),title=document.createElement('strong'),detail=document.createElement('span');
   title.textContent=row.name;detail.textContent=`${row.username}@${row.host}:${row.port} · ${row.platform==='windows'?'Windows + WSL':'旧配置'} · ${row.hasPassword?'密码':'SSH 密钥'}`;
   info.append(title,detail);item.append(info);
   const actions=document.createElement('div');actions.className='runner-actions';
   for(const [action,label] of [['test','测试连接'],['delete','清除配置']]){
    const button=document.createElement('button');button.type='button';button.className='btn small';button.textContent=label;button.dataset.runnerAction=action;
    button.addEventListener('click',()=>{if(busy)return;void perform(async()=>{
     status(action==='test'?'正在连接…':'正在删除…');const data=await request({action,id:row.id});
     if(action==='test')return ()=>status(data.message,!data.ok);
     const list=await request({action:'list'});return ()=>{rows=list.runners;if(editing===row.id)reset();render();status('已清除测试机，旧连接不能继续使用。');};
    });});actions.append(button);
   }
   if(onDesktop&&desktopAvailable()&&row.platform==='windows'&&!row.desktopAllowed){
    const button=document.createElement('button');button.type='button';button.className='btn small';
    button.textContent='手动关联桌面';button.dataset.runnerAction='desktop';
    button.onclick=()=>{if(!busy&&desktopAvailable()){dialog.close();onDesktop(row.id);}};
    actions.append(button);
   }
   item.append(actions);list.append(item);
  }
 }
 async function perform(work){
  if(busy)return;const current=epoch;busy=true;controls();
  try{const apply=await work();if(current===epoch)apply?.();}
  catch(error){if(current===epoch)status(error.message,true);}
  finally{busy=false;controls();}
 }
 async function open(){
  if(busy)return;onOpen();epoch++;reset();rows=[];render();available=false;
  if(!dialog.open)dialog.showModal();
  await perform(async()=>{const data=await request({action:'list'});return ()=>{rows=data.runners;serviceReady=data.deviceDesktopReady!==false;available=true;render();status(!serviceReady?unavailable:editing?'已保存的电脑可直接开启或撤销桌面授权。':'填写连接信息并保存，桌面授权默认关闭。');};});
 }
 $('runners-btn').addEventListener('click',()=>void open());
 $('runners-close').addEventListener('click',()=>dialog.close());
 dialog.addEventListener('close',()=>{
  epoch++;reset();clearReport();
  if(reportForm){reportForm.reset();$('runner-report').open=false;}
  $('brand-menu-btn').focus();
 });
 const currentRow=()=>rows.find(r=>r.id===editing);
 const changed=row=>fields.some(k=>$('runner-'+k).value.trim()!==String(row[k]))||
  !!$('runner-password').value||$('runner-clear-password').checked;
 form.addEventListener('input',event=>{
  if(!editing||event.target===desktop||!desktop.checked||!changed(currentRow()))return;
  if(currentRow().desktopAllowed&&!allowOnSave){
   status('当前电脑仍已授权。保存连接改动后原授权将失效，取消勾选可立即撤销。');
   return;
  }
  desktop.checked=false;allowOnSave=false;
  status('保存连接改动后，原桌面授权将失效。如需授权新连接，请重新勾选。');
 });
 desktop.addEventListener('change',()=>{
  if(busy||!available)return;
  const row=currentRow(),allowed=desktop.checked;
  allowOnSave=false;
  if(!row||changed(row)&&allowed){
   allowOnSave=allowed;
   status(allowed?'保存连接时将同时开启桌面授权。':'保存连接时不授予桌面操作权限。');
   return;
  }
  if(allowed===!!row.desktopAllowed)return;
  void perform(async()=>{
   status(allowed?'正在开启桌面授权…':'正在撤销桌面授权…');
   try{
    const {runner}=await request({action:'desktop',id:row.id,desktopAllowed:allowed,desktopVersion:row.desktopVersion});
    if(runner?.id!==row.id||runner.desktopAllowed!==allowed)throw Error('未能核对桌面授权，请重新打开设置。');
    return ()=>{
     Object.assign(row,runner);desktop.checked=allowed;
     if(!changed(row))render();
     status(allowed?'已允许 PI Coffee 操作这台电脑。':'已撤销桌面授权，SSH 配置保持不变。');
    };
   }catch(error){
    return ()=>{desktop.checked=!!row.desktopAllowed;status(error.message,true);};
   }
  });
 });
 form.addEventListener('submit',event=>{
  event.preventDefault();if(busy||!available)return;
  const runner={...(editing?{id:editing}:{}),name:$('runner-name').value.trim(),host:$('runner-host').value.trim(),port:Number($('runner-port').value),username:$('runner-username').value.trim(),platform:'windows',workdir:$('runner-workdir').value.trim(),password:$('runner-password').value,clearPassword:$('runner-clear-password').checked};
  const row=currentRow(),authorize=desktop.checked&&allowOnSave;
  const grant=authorize?{desktopAllowed:true,...(row?{desktopVersion:row.desktopVersion}:{})}:{};
  $('runner-password').value='';
  void perform(async()=>{
   status('正在保存…');
   await request({action:'save',runner,...grant});
   const list=await request({action:'list'});
   return ()=>{
    rows=list.runners;reset();render();
    if(authorize&&!desktop.checked)status('已保存 SSH 连接，未能确认桌面授权。请核对当前 Host。',true);
    else status(desktop.checked?'已保存，桌面授权已开启。':'已保存，桌面授权未开启。');
   };
  });
 });
 return {close:()=>{if(dialog.open)dialog.close();}};
}

function formatReport(report){
 const names={at:'时间',tool:'工具',version:'版本',status:'状态',phase:'阶段',code:'错误码',executor:'执行器',source:'能力来源',
  fallbackReason:'降级原因',route:'操作方式',dispatch:'派发',effect:'效果',expected:'预期',actual:'实况',cause:'原因判断',
  confidence:'可信度',evidence:'依据',outcome:'处理结果'};
 const fields=row=>Object.entries(row).filter(([key,value])=>Object.hasOwn(names,key)&&typeof value==='string')
  .map(([key,value])=>names[key]+'  '+value);
 const lines=['系统记录',...fields(report.system)];
 for(const [index,note] of report.notes.entries())lines.push('','Agent 补报 '+(index+1),...fields(note));
 if(!report.notes.length)lines.push('','暂无 Agent 补报。');
 return lines.join('\n');
}
