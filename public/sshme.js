export const SSHME_COMMAND={name:'sshme',invocation:'/sshme',description:'连接我的电脑并协助完成要求',source:'web'};
export function parseSshme(text){const match=/^\/sshme(?:\s+([\s\S]*))?$/i.exec(text.trim());return match ? (match[1]??'').trim() : null;}

export function initSshme({onOpen,isCurrent,beforeSend,onReady,onResumed,notify=()=>{}}){
 const $=id=>document.getElementById(id),dialog=$('sshme-dialog'),form=$('sshme-form');
 const request=$('sshme-request'),connect=$('sshme-connect'),duration=$('sshme-duration');
 const sessions=new Map();
 const key=({activeId,user})=>JSON.stringify([user,activeId]);
 let displayed;
 const hasSession=value=>sessions.has(key(value));
 function renderSession(value){
  displayed=value;
  const active=sessions.get(key(value));
  $('sshme-session').hidden=!active;
  $('sshme-session-state').textContent=active?(active.ending?'正在结束协助…':active.blocked?'协助结束未确认，请重新核对 /sshme':'SSHME · 连续协助 · '+active.id.slice(0,8)):'';
  $('sshme-end').disabled=!active||active.ending;
 }
 function forgetSession(value){
  sessions.delete(key(value));
  if(displayed)renderSession(displayed);
 }
 function reset(){
  sessions.clear();
  if(displayed)renderSession(displayed);
  if(dialog.open)dialog.close();
 }
 let multiResource=false,saved=null,context=null,conversationId=null,epoch=0,busy=false,available=false,resumeToken=null;
 const status=(message)=>{$('sshme-status').textContent=message;};
 const work=()=>context?.workspaceKind==='project'&&context.activeId===conversationId&&Boolean(conversationId);
 const canResume=()=>!multiResource&&work()&&typeof resumeToken==='string'&&Boolean(resumeToken.trim());
 const reload=document.createElement('button');
 reload.id='sshme-reload';reload.type='button';reload.className='btn small';
 reload.textContent='重新读取连接';reload.hidden=true;
 $('sshme-status').after(reload);
 let edited=false,loading=false;
 for(const name of ['host','username','password','platform','port']){
  const field=$('sshme-'+name);
  for(const event of ['input','change'])field.addEventListener(event,()=>{edited=true;});
 }
 function updateSend(){
  connect.disabled=busy||!available||!request.value.trim();
 }
 request.addEventListener('input',updateSend);
 function controls(){
  // Read failures affect actions only. The dialog must always allow drafting.
  for(const node of form.querySelectorAll('input,select,textarea'))node.disabled=busy;
  reload.hidden=available||loading||busy||!dialog.open;
  $('sshme-forget').disabled=busy||!available;
  $('sshme-forget').hidden=!saved;
  updateSend();
  $('sshme-testing').hidden=!canResume();
  $('sshme-testing').classList.toggle('hidden',!canResume());
  $('sshme-resume-testing').hidden=!canResume();
  $('sshme-resume-testing').disabled=busy||!available||!canResume();
 }
 async function api(body,task=conversationId,user=context?.user){
  const headers={'content-type':'application/json'};
  if(user)headers['x-coffee-expected-scope']=encodeURIComponent(user);
  const signal=AbortSignal.timeout(body.action==='list'?7500:90000);
  const res=await fetch('/api/sshme',{method:'POST',headers,signal,body:JSON.stringify({...body,conversationId:task})});
  if(res.status===401||res.status===403)throw Error('登录或权限已变化，请核对当前账号');
  const data=await res.json();
  if(!res.ok)throw Error(data.error||'连接操作失败');
  return data;
 }
 $('sshme-end').addEventListener('click',async()=>{
  const selected=displayed,active=selected&&sessions.get(key(selected));
  if(!active||active.ending)return;
  active.ending=true;
  renderSession(selected);
  try{
   const result=await api({action:'end_sshme',continuation:active.token},selected.activeId,selected.user);
   if(result?.ok!==true)throw Error('尚未确认结束');
   if(active!==sessions.get(key(selected)))return;
   forgetSession(selected);
   notify(result.inactive?'本页授权已失效。未发送消息，未更改设备。':'已结束连续协助，测试机设置未变。');
  }catch(error){
   if(active!==sessions.get(key(selected)))return;
   active.ending=false;active.blocked=true;
   renderSession(displayed);
   notify('结束结果未确认。'+error.message+'。请先核对 /sshme。');
  }
 });
 async function follow(value){
  const active=sessions.get(key(value));
  if(!active||active.ending||active.busy||active.blocked){
   notify(active?.busy?'正在确认这条消息，请勿重复提交。':'请在 /sshme 中重新确认本对话的协助。');return;
  }
  active.busy=true;
  try{
   const {manifest,images,files}=value.proof;
   if(active.multiResource){
    const text=value.request??value.text;
    let link;
    try{
     link=await api({action:'associate',id:active.id,continuation:active.token,request:text,manifest,images,files},value.activeId,value.user);
    }catch{
     // This was an ordinary prompt. Nothing was submitted to the model.
     // It may proceed once, without the optional personal capability.
    }
    if(active!==sessions.get(key(value))||active.ending||active.blocked||!isCurrent(value))return;
    const associated=typeof link?.requestId==='string'&&/^web-sshme-continue-[a-zA-Z0-9_-]+$/.test(link.requestId);
    if(!associated&&(manifest||files?.length||images?.length)){
     notify('附件未能核实，未发送。请核对附件和本页授权后重新提交。');
     return;
    }
    if(!associated)forgetSession(value);
    if(onReady(text,value,associated?link.requestId:undefined)===false)
     notify('消息尚未提交，草稿已保留。');
    return;
   }
   const prepared=await api({action:'sshme',id:active.id,continuation:active.token,
    request:value.request??value.text,manifest,images,files},value.activeId,value.user);
   if(active!==sessions.get(key(value))||active.ending||active.blocked||!isCurrent(value))return;
   if(typeof prepared?.requestId!=='string'||!/^web-sshme-[a-zA-Z0-9_-]+$/.test(prepared.requestId)||
      prepared.prompt!==(value.request??value.text))throw Error('协助凭据无效');
   if(onReady(prepared.prompt,value,prepared.requestId)===false)notify('消息尚未提交，草稿已保留。');
  }catch(error){
   if(active===sessions.get(key(value))&&isCurrent(value))notify(error.message+'。未发送，请核对 /sshme。');
  }finally{active.busy=false;}
 }
 function passwordHint(){
  const ability=$('sshme-platform').value==='windows'
   ?'请先开启 SSH 服务。确认后，仅本次请求可在这台 Windows 电脑上执行命令、传输文件，并按需通过桌面助手查看和操作应用。'
   :'请先开启 SSH 服务。确认后，仅本次请求可在这台电脑上执行命令、传输文件。';
  const route=multiResource?'项目测试仍使用专用测试机。个人协助仅在需要时调用。':context?.workspaceKind==='project'?'兼容模式，当前 Host 不支持同时使用个人协助和测试机。本对话的测试机将保持暂停，直到你明确切回。':'Chat 对话不能切回测试机。';
  $('sshme-help').textContent=(duration.value==='session'
   ?ability.replace('仅本次请求','本页本对话的连续协助')+' 后续消息仍可操作此电脑。点击输入框上方的「结束协助」可立即撤销，刷新网页后须重新确认 /sshme。'
   :ability+' 本次协助只授权一轮，后续远程操作请重新使用 /sshme。')+route;
  const same=saved && saved.host===$('sshme-host').value.trim() && saved.port===Number($('sshme-port').value) && saved.username===$('sshme-username').value.trim() && saved.platform===$('sshme-platform').value;
  $('sshme-password').placeholder=same&&saved.hasPassword?'已保存，留空保持原密码':'留空使用 VM 的 SSH 密钥';
  return same;
 }
 duration.addEventListener('change',passwordHint);
 for(const id of ['sshme-host','sshme-port','sshme-username','sshme-platform'])$(id).addEventListener('input',passwordHint);
 async function open(value){
  if(dialog.open||busy)return;
  const current=++epoch;multiResource=false;context=value.context;conversationId=value.conversationId;saved=null;resumeToken=null;available=false;form.reset();$('sshme-password').value='';
  $('sshme-borrow-field').hidden=true;
  duration.value='once';$('sshme-duration-field').hidden=true;
  request.value=value.request.trim();
  edited=false;
  onOpen();dialog.showModal();passwordHint();
  const pending=readSettings(current);
  if(!request.value)request.focus();
  return pending;
 }
 reload.addEventListener('click',()=>{
  if(!dialog.open||loading||busy||available)return;
  if(!isCurrent(context)){status('当前账号或对话已改变，请关闭后重新打开 /sshme。');return;}
  void readSettings(++epoch);
 });
 async function readSettings(current){
  loading=true;
  controls();
  status('正在读取连接信息，可以先填写。');
  // A client address is only a hint. It must never hold up a signed request
  // or replace any part of an endpoint the user has begun editing.
  let suggested='';
  const untouched=()=>!edited&&!$('sshme-password').value&&!$('sshme-username').value&&
    !$('sshme-host').value&&$('sshme-port').value==='22'&&$('sshme-platform').value==='linux';
  const suggest=()=>{
   if(epoch!==current||!dialog.open||!available||busy||saved||!suggested||!untouched())return;
   $('sshme-host').value=suggested;
   status('地址根据本次网页连接填写，请核对 SSH 地址和系统。');
  };
  void (async()=>{
   try{
    const response=await fetch('/api/client-address',{signal:AbortSignal.timeout(2500)});
    if(!response.ok)return;
    const data=await response.json();
    if(typeof data?.suggestedHost==='string')suggested=data.suggestedHost;
    suggest();
   }catch{/* A manually entered address remains valid. */}
  })();
  try{
   const data=await api({action:'list'});
   if(epoch!==current||!dialog.open)return;
   if(!Array.isArray(data?.runners)||data.runners.length>1||
      data.runners.length===1&&!data.runners[0]?.id)throw Error('连接配置异常');
   saved=data.runners[0]??null;
   multiResource=data.supportsResources===true&&context?.workspaceKind==='project';
   $('sshme-borrow-field').hidden=!multiResource;
   $('sshme-borrow').checked=false;
   $('sshme-duration-field').hidden=data.supportsContinuous!==true;
   duration.value=data.supportsContinuous===true?'session':'once';
   resumeToken=work()&&(saved?.id||data.pausedWithoutLogin===true)?data.resumeToken:null;
   const fill=untouched();
   if(fill&&saved){
    $('sshme-host').value=saved.host;
    $('sshme-platform').value=saved.platform;
    $('sshme-port').value=saved.port;
    $('sshme-username').value=saved.username;
   }
   passwordHint();
   available=true;
   status(!fill?'已保留你填写的内容，请核对连接后发送。':saved?
    '已加载本对话保存的登录，请核对 SSH 地址、系统和用户名。':'请填写或核对 SSH 地址、系统和用户名。');
   suggest();
  }catch(error){
   if(epoch!==current)return;
   const reason=error.name==='TimeoutError'?'读取连接超时':error.message||'读取连接失败';
   status(reason+'。仍可填写，点击「重新读取连接」后再发送。');
  }finally{
   if(epoch===current){loading=false;controls();}
  }
 }
 $('sshme-resume-testing').addEventListener('click',async()=>{
  if(busy||!available||!canResume())return;
  if(!isCurrent(context)){status('当前对话或输入已改变，请重新打开 /sshme。');return;}
  const current=epoch,token=resumeToken,id=saved?.id??null;
  resumeToken=null;busy=true;controls();status('正在切回测试机…');
  try{
   const result=await api({action:'resume_testing',id,resumeToken:token});
   if(epoch!==current)return;
   if(result?.ok!==true)throw Error(result?.error||'切换未确认');
   if(!isCurrent(context)){status('对话已改变，请回原对话核对切换结果。');return;}
   forgetSession(context);
   onResumed?.(context);
   dialog.close();
  }catch(error){if(epoch===current)status(error.message+'。请重新打开 /sshme 核对状态。');}
  finally{busy=false;controls();}
 });
 $('sshme-forget').addEventListener('click',async()=>{
  if(busy||!available||!saved||!isCurrent(context))return;const current=epoch,id=saved.id;resumeToken=null;busy=true;controls();
  try{
   await api({action:'delete',id});if(epoch!==current)return;
   saved=null;forgetSession(context);
   const draft=request.value;
   const choice=duration.value;form.reset();duration.value=choice;request.value=draft;$('sshme-password').value='';passwordHint();
   status(!multiResource&&work()?'已清除登录。测试机仍已暂停，重新打开 /sshme 可切回。':'已清除本机协助连接。');
  }
  catch(error){if(epoch===current)status(error.message);}
  finally{busy=false;controls();}
 });
 $('sshme-close').addEventListener('click',()=>dialog.close());
 dialog.addEventListener('close',()=>{epoch++;loading=false;reload.hidden=true;$('sshme-password').value='';request.value='';context=null;conversationId=null;resumeToken=null;available=false;});
 form.addEventListener('submit',event=>{
  event.preventDefault();
  const submittedRequest=request.value.trim();
  if(busy||!available||!submittedRequest)return;
  if(submittedRequest.length>65536||submittedRequest.includes('\0')){status('协助要求过长或包含无效字符。');return;}
  if(/^\/[\w-]+(?:\s|$)/u.test(submittedRequest)){status('请直接填写协助要求，不要嵌套命令。');return;}
  if(!isCurrent(context)){status('当前对话或输入已改变，请关闭后重新输入 /sshme。');return;}
  const blocked=beforeSend?.(context,submittedRequest);
  if(blocked){status(blocked);return;}
  const current=epoch,submittedContext=context,same=passwordHint(),continuous=duration.value==='session';
  const temporaryTest=multiResource&&$('sshme-borrow').checked;
  const runner={...(saved?{id:saved.id}:{}),name:saved?.name??'我的电脑',host:$('sshme-host').value.trim(),port:Number($('sshme-port').value),username:$('sshme-username').value.trim(),platform:$('sshme-platform').value,workdir:same?(saved?.workdir??''):'',password:$('sshme-password').value,clearPassword:!same};
  $('sshme-password').value='';resumeToken=null;busy=true;controls();status('正在保存并测试连接…');
  void (async()=>{
   try{
    const result=await api({action:'save',runner,...(continuous?{continuous:true}:{})});if(epoch!==current)return;
    saved=result.runner;passwordHint();forgetSession(submittedContext);
    if(continuous&&!result.sessionRevision)throw Error('当前 Host 尚不支持连续协助，请重新打开 /sshme。');
    if(!isCurrent(submittedContext))throw Error('对话或输入已改变，请重新确认 /sshme。');
    const {manifest,images,files}=submittedContext?.proof??{};
    const desktop=runner.platform==='windows'?{desktopForTurn:true,desktopRevision:result.desktopRevision}:{};
    const prepared=await api({action:'sshme',...(multiResource?{multiResource:true}:{}),...(temporaryTest?{temporaryTest:true}:{}),id:saved.id,request:submittedRequest,manifest,images,files,...desktop,
     ...(continuous?{sessionRevision:result.sessionRevision}:{})});if(epoch!==current)return;
    if(continuous&&(typeof prepared?.continuation!=='string'||!prepared.continuation))throw Error('连续协助未确认，请重新打开 /sshme。');
    if(!isCurrent(submittedContext))throw Error('当前对话的连接已保存，但对话或输入已改变；请重新输入 /sshme。');
    if(typeof prepared?.requestId!=='string'||!/^web-sshme-[a-zA-Z0-9_-]+$/.test(prepared.requestId))throw Error('协助凭据无效，请重新使用 /sshme。');
    const sent=onReady(prepared.prompt,submittedContext,prepared.requestId);
    if(sent===false)throw Error('协助消息未提交。请保留 /sshme 前缀并在就绪后重新确认。');
    if(continuous){
     sessions.set(key({activeId:conversationId,user:submittedContext.user}),{id:saved.id,token:prepared.continuation,multiResource});
     if(displayed)renderSession(displayed);
    }
    dialog.close();
   }catch(error){if(epoch===current)status(error.message);}
   finally{busy=false;controls();}
  })();
 });
 return {open,follow,hasSession,renderSession,reset};
}
