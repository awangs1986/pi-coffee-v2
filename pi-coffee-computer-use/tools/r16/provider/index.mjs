import {displayOperator} from './display.mjs';
import {openWindows} from './session.mjs';
import {bindDiagnostics} from './diagnostics.mjs';
import {createChannel} from './channel.mjs';
import {commandChannel} from './command.mjs';
import {prepareWindows} from './deploy.mjs';
import {describe,identifier,release} from './contract.mjs';
export {release};
export {openSshScp} from './transfer.mjs';

// Callbacks belong to a single trusted consumer, never to the tool schema.
export function createComputerUse(options){
 const {channel,execute,launch,assets,current,signal,extensions={}}=options;
 const images=extensions.images??true;
 if(typeof images!=='boolean')throw Error('invalid_image_capability');
 if(options.root!==undefined&&(typeof options.root!=='string'||!options.root.trim()))throw Error('invalid_receipt_root');
 const managed=channel===undefined;
 if(managed?typeof execute!=='function'||launch!==undefined&&typeof launch!=='function':
    typeof channel!=='function'||execute!==undefined||launch!==undefined)
  throw Error('invalid_connection');
 if(typeof current!=='function'||!(signal instanceof AbortSignal))
  throw Error('invalid_connection');
 const sessions=new Set();
 let stopped=false,retiring,uncertain;
 const pending=new Set();
 function closed(session,receipt,check){
  sessions.delete(session);
  if(!receipt.confirmed)uncertain='stop_unknown';
  else if(receipt.displayReturned===false)uncertain='display_return_unconfirmed';
  if(check)pending.add(check);
 }
 async function open(input){
  if(stopped)throw Error('provider_retired');
  const {scope,task,generation,target,mode='view'}=input;
  const purpose=target?.domain??'default';
  if(![scope,task,purpose,target?.revision].every(identifier)||
     !(identifier(generation)||Number.isSafeInteger(generation))||
     !['view','background','control'].includes(mode))throw Error('invalid_binding');
  const binding=Object.freeze({scope,task,generation,signal,
    target:Object.freeze({purpose,revision:target.revision}),
    current:async()=>!stopped&&!signal.aborted&&await current(context)===true});
  const context=Object.freeze({scope,task,generation,mode,target:Object.freeze({domain:purpose,revision:target.revision})});
  const allowLaunch=mode==='control'&&extensions.allowLaunch===true;
  const {saveTarget}=extensions;
  const grant={mode,current:()=>true,allowLaunch,images,
   prepareDisplay:extensions.display?displayOperator(extensions.display,context):undefined,
   saveTarget:mode!=='view'&&typeof saveTarget==='function'?(_,id)=>saveTarget(context,id):undefined,
   documentExecutable:allowLaunch?extensions.documentExecutable:undefined};
  const {work,api,resources,closeDiagnostics}=bindDiagnostics({root:options.root,binding,context,extensions});
  const preflight=managed?({valid,signal})=>prepareWindows({assets,signal,context,valid,transfer:options.transfer,
   execute:async(command,input)=>{
    if(!await valid())throw Error('binding_changed');
    let result;
    try{result=await execute(command,input,{context,signal})}
    catch{
     if(!await valid())throw Error('binding_changed');
     throw Error('desktop_ssh_failed');
    }
    if(!await valid())throw Error('binding_changed');
    if(!Number.isInteger(result?.code)||typeof result.stdout!=='string')throw Error('desktop_ssh_failed');
    return result;
   }
  }):undefined;
  const connect=async({valid,authorized,signal,prepared,streamLost})=>{
   if(!await valid())throw Error('binding_changed');
   const once=()=>commandChannel({execute,command:prepared.cliCommand,context,signal,valid,authorized});
   if(managed&&(!launch||streamLost))return once();
   let child;
   try{child=managed?await launch(prepared.command,{context,signal}):await channel({context,signal})}
   catch(e){
    // Only the trusted launcher can attest the stream was unavailable before open.
    if(!managed||e?.message!=='rpc_unavailable'||!await valid())throw e;
    return once();
   }
   if(signal.aborted||!await valid()){child.stdin.destroy();child.kill?.();throw Error('binding_changed')}
   return createChannel(child,{valid,authorized,signal});
  };
  const session=await openWindows({binding,grant,work,resources,preflight,connect,options:{root:options.root},
   onClose:(s,r,check)=>{closeDiagnostics();closed(s,r,check)}});
  if(stopped||signal.aborted){await session.close();throw Error('binding_changed')}
  sessions.add(session);
  const invoke=(name,args={},operationId)=>session.invoke({name:'desktop.'+name,arguments:args,operationId});
  return Object.freeze({
   ...api,
   checkResources:session.checkResources,
   status:()=>invoke('status'),inspect:args=>invoke('inspect',args),
   run:(args,operationId)=>invoke('run',args,operationId),close:()=>{closeDiagnostics();return session.close()},
   reopen:session.reopen,verifyReopenedText:session.verifyReopenedText,
   receipt:session.receipt,reconcile:session.reconcile,resumeReceipt:session.resumeReceipt
  });
 }
 async function shutdown(){stopped=true;return Promise.all([...sessions].map(s=>s.close()))}
 // Report only on leases owned by this provider. Cross-process deployment
 // still requires the caller to drain every producer and inspect prior receipts.
 function retire(){
  return retiring??=(async()=>{
   const receipts=await shutdown();
   let reason=uncertain;
   for(const check of pending){
    try{if(await check())reason??='pending_receipt'}
    catch{reason??='receipt_unavailable'}
   }
   return {ready:!reason,reason,receipts};
  })();
 }
 return Object.freeze({describe:()=>describe(images),open,shutdown,retire});
}
