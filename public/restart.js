import {randomId} from './ids.js';
export const RESTART_COMMAND={name:'restart',source:'web',description:'重启 Web 和 Host（会停止运行中的 Agent）'};
export const isRestart=text=>/^\/restart(?:\s|$)/i.test(String(text).trim());
const key='coffee-maintenance-restart';
const messages={
 restart_forbidden:'只有配置的运维账号可以重启服务',
 restart_unconfigured:'管理员尚未配置重启服务',
 restart_busy:'已有重启操作正在执行',
 restart_cooldown:'刚执行过重启，请稍后再试',
 restart_account_changed:'登录账号已变化，请用当前账号重新打开工作台',
 host_maintenance:'正在维护，暂不能重启服务',
 maintenance_unknown:'维护结果尚未核实，暂不能重启服务',
 login_required:'服务需要登录，请重新登录后查看重启结果'
};
export function createRestartController({notify,scope,accepted=()=>{},request=(...args)=>fetch(...args),storage=globalThis.sessionStorage,confirm=message=>globalThis.confirm(message),newId=randomId,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))}){
 let pending=false,work=Promise.resolve(),outstanding=null;
 const remember=id=>{outstanding=id;try{id?storage.setItem(key,id):storage.removeItem(key);}catch{}};
 async function status(options,id){
  const response=await request('/api/restart'+(id?'?id='+encodeURIComponent(id):''),{
   credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(8000),...options
  });
  if(!response.ok){
   const code=response.status===401?'login_required':(await response.json().catch(()=>null))?.error;
   const error=Error(Object.hasOwn(messages,code)?messages[code]:'无法读取或提交重启操作');
   error.code=code;
   error.rejected=[400,401,403,405,409,429].includes(response.status)||
     ['restart_unconfigured','host_maintenance','maintenance_unknown'].includes(code);
   throw error;
  }
  const body=await response.json();
  if(options?.method==='POST'&&response.status!==202)throw Error('未收到受理回执');
  return body;
 }
 async function monitor(id){
  const until=Date.now()+960000;let unavailable=false;
  while(Date.now()<until){
   try{
    const body=await status(undefined,id),op=body.operation;
    if(op?.id===id){
     if(op.phase==='unknown'){notify('重启结果未确认，已保留操作号。请核对服务，不会自动重试。');return;}
     if(op.phase==='succeeded'||op.phase==='failed'){
      remember(null);
      notify(op.phase==='succeeded'?'Web 和 Host 已重启，健康检查通过':op.webReady===true&&op.hostReady===false?'Web 已恢复，Host 未就绪。请核对维护状态。':'重启未完成，请检查运维日志；不会自动重试');
      return;
     }
    }else{
     notify('没有当前账号可查看的重启回执，请检查服务状态，不会自动重发');return;
    }
   }catch(error){
    if(error.rejected){if(error.code==='invalid_restart_request')remember(null);notify(error.message);return;}
    if(!unavailable){notify('暂时查不到重启结果，等待连接恢复…');unavailable=true;}
   }
   await wait(2000);
  }
  notify('尚未收到重启结果，请检查服务状态；不会再次提交');
 }
 async function execute(text){
  try{
   // A lost response or a re-login is never authority to create a second job.
   if(outstanding){await monitor(outstanding);return;}
   const owner=scope?.();
   if(scope&&!owner){notify(messages.login_required);return;}
   const headers=owner?{'x-coffee-expected-scope':encodeURIComponent(owner)}:{};
   const state=await status({headers});
   if(state.available!==true){notify(messages.restart_unconfigured);return;}
   if(typeof state.busy!=='boolean'){notify('无法确认重启状态，未提交');return;}
   if(state.busy){
    if(state.operation?.id){
     remember(state.operation.id);
     notify('正在查询已有重启操作的结果…');await monitor(state.operation.id);
    }else notify(messages.restart_busy);
    return;
   }
   if(owner!==scope?.()){notify(messages.restart_account_changed);return;}
   if(!await confirm('重启 Host + Web 会短暂断开所有网页连接，影响所有账号，并停止所有正在运行的 Agent。历史和文件会保留，未完成指令不会自动重发。确认重启？'))return;
   if(owner!==scope?.()){notify(messages.restart_account_changed);return;}
   const id=newId();remember(id);
   try{
    const receipt=await status({method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({id,confirmed:true})});
    if(receipt.operation?.id!==id||!['scheduled','running','succeeded','failed'].includes(receipt.operation.phase))throw Error('回执不匹配');
    // Menu invocation never consumes the current conversation's draft.
    if(text!==undefined&&owner===scope?.())accepted(text);
    notify('已提交重启，等待 Web 和 Host 恢复…');
   }catch(error){
    if(error.rejected){remember(null);throw error;}
    notify('提交结果未知，正在查询回执；不会自动重发');
   }
   await monitor(id);
  }catch(error){notify(error.message);}finally{pending=false;}
 }
 function start(text){
  if(pending){notify(messages.restart_busy);return;}
  pending=true;work=execute(text);
 }
 return {
  fromMenu(){start();},
  handle(text){
   if(!isRestart(text))return false;
   if(String(text).trim().toLowerCase()!=='/restart'){notify('请只输入 /restart，不需要附加参数');return true;}
   start(text);return true;
  },
  settled:()=>work,
  async restore(){
   if(pending)return;
   try{outstanding=storage.getItem(key)||outstanding;}catch{}
   if(!outstanding)return;
   start();await work;
  },
 };
}
