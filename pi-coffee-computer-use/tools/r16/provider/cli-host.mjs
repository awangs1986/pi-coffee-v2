import {createServer} from 'node:net';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readFrames} from '../windows/framing.mjs';

const refused=reason=>({status:'refused',reason,phase:'cli',
 result:{status:'refused',reason,dispatch:'not_sent',canReplay:false}});

// A local, per-task capability. The host keeps its session, SSH credentials
// and cancellation callbacks in-process; only the CLI child gets this env.
export async function bindCli(session,{signal,receiptId,idleMs=300000}){
 if(!(signal instanceof AbortSignal)||!Number.isSafeInteger(idleMs)||idleMs<=0||idleMs>2147483647)
  throw Error('invalid_cli_binding');
 signal.throwIfAborted();
 const name='cu-'+randomBytes(16).toString('hex');
 const path=process.platform==='win32'?'\\\\.\\pipe\\'+name:join(tmpdir(),name);
 const token=randomBytes(32).toString('hex');
 const server=createServer(socket=>{
  socket.on('error',()=>socket.destroy());
  socket.setTimeout(5000,()=>socket.destroy());
  const stop=readFrames(socket,2*1024*1024,line=>{
   stop();
   socket.setTimeout(150000);
   serve(line).then(reply=>socket.end(JSON.stringify(reply)+'\n'),()=>socket.destroy());
  },()=>socket.destroy());
 });
 server.maxConnections=8;
 let closing,selected,view,timer;
 function expire(){void close().catch(()=>{})}
 function close(){
  if(!closing){
   clearTimeout(timer);
   signal.removeEventListener('abort',expire);
   server.close();
   closing=session.close();
  }
  return closing;
 }
 async function serve(line){
  const request=JSON.parse(line);
  if(request?.token!==token)return refused('invalid_session');
  if(closing||signal.aborted)return refused('binding_changed');
  timer.refresh();
  const {name,args}=request;
  if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(request).length!==3||
     (name!=='inspect'&&name!=='run'&&Object.keys(args).length))return refused('invalid_arguments');
  switch(name){
   case 'status':return session.status();
   case 'inspect':{
    view=undefined;
    if(args.requestControl&&(!selected||args.window!==selected))return refused('inspect_first');
    selected=undefined;
    const reply=await session.inspect(args);
    if(reply.status==='ok'){
     selected=reply.result.windowId;
     if(args.requestControl&&args.window===selected&&reply.result.access==='control')
      view=reply.result.view;
    }
    return reply;
   }
   case 'run':{
    // Consume a CLI grant before any await, including on a dropped client.
    if(!view||args.base!==view)return refused('control_required');
    view=undefined;
    const reply=await session.run(args,randomUUID());
    if(reply.result.dispatch!=='not_sent')receiptId=undefined;
    return reply;
   }
   case 'receipt':
   case 'reconcile':{
    // A rejected retry must not replace the original unresolved operation.
    const status=await session.status();
    if(status.status!=='ok')return status;
    const id=receiptId??status.result.lastOperation?.id;
    if(!id)return refused('no_operation');
    if(name==='receipt')return session.receipt(id);
    const reconciliation=await session.reconcile(id);
    if(reconciliation?.result)return reconciliation;
    const reply=await session.receipt(id);
    return {...reply,result:{...reply.result,reconciliation}};
   }
   case 'stop':{
    const result=await close();
    const reason=result.confirmed!==true?'stop_unknown':
     result.displayReturned===false?'display_return_unconfirmed':undefined;
    return {status:reason?'error':'ok',phase:'cleanup',reason,result};
   }
   default:return refused('unsupported_tool');
  }
 }
 server.listen(path);
 await once(server,'listening');
 timer=setTimeout(expire,idleMs);
 signal.addEventListener('abort',expire,{once:true});
 if(signal.aborted){await close();signal.throwIfAborted()}
 return {
  env:{CU_CLI_PATH:path,CU_CLI_TOKEN:token},
  close
 };
}
