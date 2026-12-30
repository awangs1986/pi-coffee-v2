import {homedir} from 'node:os';
import {join} from 'node:path';
import {release} from "./contract.mjs";
// R14 Windows branch of the portable Provider. Device-side Work owns the
// dispatch fence and the file witness. Trusted operations are never MCP tools.
import {hostHistory} from './history.mjs';
import {resourceBridge} from './resources.mjs';
import {deliveredFrame,pixel,stripVisual,validRegion} from './visual.mjs';
const refused=reason=>({status:'refused',reason,result:{status:'refused',reason,dispatch:'not_sent',canReplay:false}});
const unknown=()=>({status:'effect_unknown',reason:'receipt_unavailable',
 result:{status:'effect_unknown',dispatch:'unknown',canReplay:false}});
const code=(error,fallback='desktop_unavailable')=>/^[a-z][a-z_0-9]{1,63}$/.test(error?.message)?error.message:fallback;
const fields={
 'desktop.status':[],
 'desktop.inspect':['window','requestControl','image','region','query','offset'],
 'desktop.run':['base','steps']
};
const identity=b=>JSON.stringify([b.scope,b.task,b.generation,
 b.target.purpose,b.target.revision]);
const validId=id=>typeof id==='string'&&id.trim()!==''&&id.length<=256;
// A transport line id says nothing about the completed device operation.
// Do not settle, publish or register side effects of an inconsistent reply.
function matchesOperation(r,id){
 if(!r||r.operationId!==id)return false;
 if(r.status==='verified'||r.status==='delivered')return r.dispatch==='sent';
 if(r.status==='effect_unknown')return r.dispatch==='unknown'||r.dispatch==='sent';
 return ['refused','stopped','needs_decision','error'].includes(r.status)&&r.dispatch==='not_sent';
}
function envelope(raw){
 const {image,_target,_launches,spec,token,...result}=raw;
 const status=['observed','delivered','verified'].includes(result.status)?'ok':result.status;
 return {status,reason:result.reason,result:{...result,canReplay:false},...(image?{image}:{})};
}
function hints(result,mode,last){
 const hint=(route,reason,actions=[])=>({route,reason,actions,canReplay:false});
 if(last?.status==='effect_unknown')return hint('blocked','resolve_previous_outcome');
 if(mode==='view')return hint('observe','view_only',['inspect']);
 if(result.access!=='control')return hint('control','inspect_selected_id_with_request_control',['inspect']);
 if(result.launchRef&&mode==='control')return hint('launch','observed_installation',['launch']);
 if(result.route==='foreground'&&mode==='control')
  return hint('foreground',result.fallbackReason??'background_unavailable',result.commands??[]);
 if(result.route==='blocked'||result.route==='foreground')return hint('blocked','background_unavailable');
 const actions=['set','invoke','select'].filter(name=>result.controls?.some(c=>c.enabled&&c.actions?.includes(name)));
 if(actions.length)return hint('background','semantic_control',actions);
 if(mode==='background')return hint('blocked','background_unavailable');
 return result.commands?.length?hint('foreground','use_observed_commands',result.commands):
  hint('observe','inspect_again',['inspect']);
}

export async function openWindows({binding,grant,options={},work,onClose,preflight,connect,resources}){
 const {mode,grantId,documentExecutable}=grant;
 const images=grant.images!==false;
 let frame;
 if(release.profile==='read'&&mode!=='view')throw Error('read_only_candidate');
 const allowLaunch=mode==='control'&&grant.allowLaunch===true;
 if(documentExecutable!=null&&(typeof documentExecutable!=='string'||
    !/^[a-z]:[\\/][^:*?"<>|\x00-\x1f]+\.exe$/i.test(documentExecutable)||
    documentExecutable.slice(3).split(/[\\/]/).some(part=>!part||/[. ]$/.test(part))))
  throw Error('invalid_document_executable');
 const snapshot=Object.freeze({...binding,target:Object.freeze({...binding.target})});
 const {scope,task,generation,target:{purpose,revision},signal}=snapshot;
 if(!scope||!task||generation==null||!purpose||!revision||!(signal instanceof AbortSignal)||
    !['control','view','background'].includes(mode)||(grant.platform??'windows')!=='windows')
  throw Error('invalid_binding');
 const signature=identity(snapshot),lifetime=new AbortController();
 const historyRoot=options.root??join(homedir(),'.computer-use');
 const history=mode==='view'?undefined:hostHistory(historyRoot,snapshot,{envelope,unknown,refused});
 const bridge=resourceBridge({work,binding:snapshot,resources,options,authorized});
 let seat,client,connecting,returning,status,busy=false,closing,last;
 let originalInstance,workerId,previousWorker,interrupted,fatal,lastCheck=0;
 let readerStopUnknown=false;
 const transient=new Set(['desktop_session_changed','desktop_locked','desktop_session_locked',
  'driver_disconnected','driver_timeout','transport_closed','guard_unavailable']);
 async function authorized(){
  try{
   return !signal.aborted&&signal===binding.signal&&identity(binding)===signature&&
    grant.mode===mode&&grant.grantId===grantId&&grant.documentExecutable===documentExecutable&&await binding.current()===true&&
    await grant.current()===true&&!signal.aborted&&identity(binding)===signature;
  }catch{return false}
 }
 // A seat calls its binding.current internally, so it must get the authorization
 // check alone, never the check that probes the seat itself.
 const valid=async()=>!closing&&await authorized()&&!closing;
 async function displayValid(){
  try{return !closing&&!signal.aborted&&(!seat?.current||await seat.current()===true)&&await valid()}
  catch{return false}
 }
 // A save policy, reconciliation or ledger flush can outlive the seat that
 // supplied the view. A stale seat cannot authorize the next request.
 async function readyToSend(){
  if(await displayValid()&&!closing&&!signal.aborted)return true;
  frame=undefined;
  interrupted='desktop_session_changed';
  return false;
 }
 let startPhase;
 async function start(){
  const abort=lifetime.signal;
  // Artifacts and session probes must exist even when no interactive desktop
  // is currently available. Only launch the worker after preparing the seat.
  startPhase='install';
  const prepared=await preflight?.({valid,signal:abort});
  if(!await valid())throw Error('binding_changed');
  startPhase='display';
  if(grant.prepareDisplay){
   seat=await grant.prepareDisplay({...snapshot,current:authorized},abort,originalInstance);
   if(seat?.ready!==true||typeof seat.release!=='function')
    throw Error(code({message:seat?.reason},'display_unavailable'));
  }
  if(!await displayValid())throw Error('desktop_session_changed');
  startPhase='ssh';
  client=await connect({grant,signal:abort,valid,authorized,prepared,assets:options.assets,
   streamLost:interrupted==='transport_closed'});
  startPhase='handshake';
  if(!await valid())throw Error('binding_changed');
  if(originalInstance&&seat?.newLogin)throw Error('login_changed');
  const hello=await client.request('open',{mode,binding:{scope,task,generation,target:{purpose,revision}},
   ...(originalInstance?{expectedInstance:originalInstance}:{}),...(previousWorker?{previousWorker}:{}),
   ...(allowLaunch?{allowLaunch:true,documentExecutable}:{})},abort);
  if(hello?.platform!=='windows'||hello.assistantVersion!==release.assistant||hello.driverVersion!==release.driver||hello.executor!=='cua')
   throw Error('driver_version_mismatch');
  if(release.profile!=='development'&&(hello.profile!==release.profile||hello.buildId!==release.buildId||
     hello.scheduler?.engine!=='rust'||hello.scheduler.protocol!==release.protocol||
     hello.scheduler.version!==release.assistant))throw Error('release_mismatch');
  if(!validId(hello.workerId)||!validId(hello.instance)||!hello.capabilities||
     Array.isArray(hello.capabilities)||typeof hello.capabilities!=='object')throw Error('incompatible_handshake');
  if(!hello.instance||seat?.instance&&hello.instance!==seat.instance||originalInstance&&hello.instance!==originalInstance)throw Error('login_changed');
  originalInstance=hello.instance;workerId=hello.workerId;previousWorker=undefined;
  status={platform:'windows',transport:client.transport??'rpc',assistantVersion:hello.assistantVersion,driverVersion:hello.driverVersion,
   ...(prepared?.deployment?{deployment:prepared.deployment}:{}),
   displayStarted:seat?.started===true,newLogin:seat?.newLogin===true,
   executor:'cua',capabilities:hello.capabilities,profile:hello.profile,buildId:hello.buildId,
   scheduler:hello.scheduler?.engine==='rust'?{engine:'rust',version:hello.scheduler.version,protocol:hello.scheduler.protocol}:undefined};
  startPhase=undefined;
 }
 // Keep both acknowledgements available to close() until a new connection
 // actually starts. A disconnected stream alone never proves a release.
 async function returnPrevious(old,display){
  const receipt={confirmed:false};
  try{receipt.confirmed=(await old.request('close',{}))?.confirmed===true}catch{}
  try{old?.destroy()}catch{receipt.confirmed=false}
  if(display?.ready){
   try{receipt.displayReturned=await display.release()===true}catch{receipt.displayReturned=false}
  }
  return receipt;
 }
 async function restart(){
  if(!await valid()||closing)throw Error('binding_changed');
  if(!originalInstance)throw Error('login_changed');
  returning=returnPrevious(client,seat);
  client=seat=connecting=status=undefined;
  const retired=await returning;
  // A read-only worker has no persistent stop file to reconcile on restart.
  if(!retired.confirmed&&mode==='view')readerStopUnknown=true;
  if(retired.displayReturned===false)throw Error('display_return_unconfirmed');
  if(!retired.confirmed&&mode!=='view'){
   if(!workerId)throw Error('stop_unknown');
   previousWorker=workerId;
  }
  if(!await valid()||closing)throw Error('binding_changed');
  returning=undefined;
  connecting=start();
  await connecting;
  interrupted=undefined;
 }
 async function recover(id){
  if(!history||mode==='view')return;
  const op=await history.pendingOperation(id);
  if(!op||op.blocked)return op;
  const spec=await target(op.id);
  const ask=ack=>client.request('reconcile',{id:op.id,kind:op.kind,spec,ack});
  const evidence=await history.settle(op,ask,displayValid);
  if(!evidence)return {blocked:true,id:op.id};
  last={id:op.id,status:evidence.status,progress:evidence.progress};
  return {...last,settled:true,dispatch:evidence.dispatch};
 }
 async function collect(raw){
  if(raw?._launches?.length)try{await bridge.collect(raw._launches)}catch{raw.resourceWarning='registration_failed'}
  return raw;
 }
 async function target(id){
  const spec=await grant.saveTarget?.(binding,id);
  if(!spec||typeof spec.path!=='string'||!spec.path)return;
  const {path,sha256,expectedText}=spec;
  return {path,...(sha256!==undefined?{sha256}:{}),...(expectedText!==undefined?{expectedText}:{})};
 }
 async function perform({name,operationId,arguments:args={},signal:requestSignal}){
  const priorFrame=frame;
  if(name==='desktop.inspect'||name==='desktop.run')frame=undefined;
  if(!Object.hasOwn(fields,name))return refused('unsupported_tool');
  if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).some(key=>!fields[name].includes(key)))
   return refused('invalid_arguments');
  const a=structuredClone(args);
  const live=async()=>!requestSignal?.aborted&&await valid()&&!requestSignal?.aborted;
  if(!await live())return refused('binding_changed');
  if(name==='desktop.status')return {status:'ok',result:{status:'observed',state:status?'connected':'unverified',
    ...structuredClone(status),access:mode,lastOperation:structuredClone(last),...(fatal||interrupted?{state:'interrupted',reason:fatal??interrupted}:{})}};
  if(fatal)return refused(fatal);
  const write=name==='desktop.run';
  if(!write){
   if(typeof a.window!=='string'||!a.window.normalize('NFKC').trim()||a.window.length>512)return refused('window_required');
   if(a.requestControl!==undefined&&typeof a.requestControl!=='boolean'||
      a.image!==undefined&&typeof a.image!=='boolean'||
      a.query!==undefined&&typeof a.query!=='string'||
      a.offset!==undefined&&(!Number.isSafeInteger(a.offset)||a.offset<0))return refused('invalid_arguments');
   if(a.region!==undefined&&!validRegion(a.region))return refused('invalid_region');
  }
  if(mode==='view'&&(write||a.requestControl))return refused('view_only');
  if(!status&&(write||a.requestControl))return refused('inspect_first');
  if(write&&last?.status==='effect_unknown')return refused('pending_receipt');
  if(write&&(!validId(operationId)||!Array.isArray(a.steps)||!a.steps.length))return refused('invalid_arguments');
  if(write&&a.steps.some(s=>s?.op==='launch')){
   if(!allowLaunch)return refused('launch_not_authorized');
   const [step]=a.steps;
   if(a.steps.length!==1||!validId(step.ref)||Object.keys(step).some(k=>k!=='op'&&k!=='ref'))
    return refused('invalid_launch');
  }
  if(write&&mode==='background'&&a.steps.some(s=>!['set','invoke','select','wait','check'].includes(s?.op)))
   return refused('background_only');
  if(!images){
   if(write&&a.steps.some(s=>pixel(s?.op)))return refused('images_disabled');
   delete a.image;
   delete a.region;
  }
  if(write&&a.steps.some(s=>pixel(s?.op))&&
     (!priorFrame||priorFrame.base!==a.base||priorFrame.frame!==a.steps[0]?.frame))
   return refused('fresh_frame_required');
  let restarted=false;
  if(!status){
   try{await (connecting??=start())}
   catch(e){
    const phase=code(e)==='desktop_ssh_failed'?'ssh':
     /^desktop_(session|display|locked|login|shell)/.test(code(e))?'display':startPhase;
    await close().catch(()=>{});
    return {...refused(code(e)),phase,...(seat?{displayStarted:seat.started===true}:{})};
   }
  }
  if(!await displayValid())interrupted='desktop_session_changed';
  if(interrupted){
   if(write||a.requestControl)return refused('inspect_first');
   try{await restart();restarted=true}catch(e){return refused(fatal=code(e))}
  }
  if(write)a.operationId=operationId;
  const spec=await target(operationId);
  if(spec)a.spec=spec;
  let reconciliation;
  if(!write&&!a.requestControl&&history){
   try{reconciliation=await recover()}catch(e){
    if(transient.has(e.message))interrupted=e.message;
    reconciliation={blocked:true};
   }
   if(reconciliation?.blocked){
    const id=reconciliation.id??(last?.status==='effect_unknown'?last.id:undefined);
    last={status:'effect_unknown',...(id?{id}:{})};
   }
  }
  if(a.requestControl&&last?.status==='effect_unknown')return refused('pending_receipt');
  if(!await live())return refused('binding_changed');
  const send=async()=>{
   if(!await readyToSend()||requestSignal?.aborted)return refused('binding_changed');
   try{
    let raw;
    try{
     raw=await client.request(write?'run':'inspect',a,requestSignal);
     if(write&&transient.has(raw.reason))interrupted=raw.reason;
     if(!write&&transient.has(raw.reason))throw Error(raw.reason);
    }catch(e){
     if(!transient.has(e.message)||!await live())throw e;
     interrupted=e.message;
     if(write||a.requestControl||restarted)throw e;
     try{await restart();restarted=true}catch(error){fatal=code(error);throw error}
     if(!await readyToSend()||requestSignal?.aborted)return refused('binding_changed');
     raw=await client.request('inspect',a,requestSignal);
    }
    if(write&&!matchesOperation(raw,operationId))return unknown();
    await collect(raw);
    if(!await live())return write?unknown():refused('binding_changed');
    if(!raw||!['observed','verified','delivered','refused','stopped','needs_decision','effect_unknown','error'].includes(raw.status)||
       (write&&raw.status==='observed')||(!write&&['delivered','verified'].includes(raw.status)))
     return write?unknown():refused('invalid_device_result');
    const reply=envelope(raw);
    if(!images)stripVisual(reply,args.image||args.region?'images_disabled':undefined);
    else if(!write)frame=deliveredFrame(reply,a,mode);
    if(!write){
     if(raw.status==='observed')reply.result.guidance=hints(reply.result,mode,last);
     if(restarted)reply.result.reconnected=true;
     if(reconciliation)reply.result.reconciliation=reconciliation;
    }
    return reply;
   }catch(e){return write?unknown():refused(code(e))}
  };
  return write&&history?history.write(operationId,a,send):send();
 }
 const sample=async(stage='finish')=>{
  if(!['finish','before_batch','pressure','verify'].includes(stage))throw Error('invalid_stage');
  const pending=last?.status==='effect_unknown'||!!await history?.pendingOperation();
  return bridge.sample(client,stage,pending);
 };
 async function host(name,id,{openedPath,ref,stage}={}){
  const verify=name==='verifyReopenedText';
  const fail=reason=>verify?false:refused(reason);
  if(busy)return fail('desktop_busy');
  if(name!=='resources'&&!validId(id))return fail('invalid_operation_id');
  if(!status&&name==='receipt'&&history){
   if(!await valid())return fail('binding_changed');
   const summary=await history.lookup(id);
   return await valid()?summary:fail('binding_changed');
  }
  if(!status)return fail('inspect_first');
  if((fatal||interrupted)&&name!=='receipt')return fail(fatal??'inspect_first');
  if(name==='reopen'&&mode!=='control')return fail('foreground_required');
  if(name==='reopen'&&!allowLaunch)return fail('launch_not_authorized');
  if(name==='reopen'&&last?.status==='effect_unknown')return fail('pending_receipt');
  if(name==='reopen')frame=undefined;
  busy=true;
  try{
   if(!await valid())return fail('binding_changed');
   if(name==='resources'){
    if(!resources)return fail('resources_unavailable');
    const summary=await sample(stage);
    return await valid()?summary:fail('binding_changed');
   }
   if(name==='reconcile')return await recover(id)??{settled:false};
   const args={id};
   if(name!=='receipt'){
    args.spec=await target(id);
    if(!await displayValid())return fail('desktop_session_changed');
    if(verify){
     if(mode!=='control'||!allowLaunch||!validId(ref)||!openedPath||args.spec?.path!==openedPath)return false;
     args.ref=ref;
    }
   }
   if(name==='reopen'&&history)return await history.write(id,args,async()=>{
    if(!await readyToSend())return refused('binding_changed');
    const raw=await client.request(name,args);
    if(!matchesOperation(raw,id))return unknown();
    await collect(raw);
    return await valid()?envelope(raw):unknown();
   },'reopen');
   const raw=await client.request(name,args);
   if(name==='receipt'&&!matchesOperation(raw,id))return unknown();
   if(!await valid())return name==='reopen'?unknown():fail('binding_changed');
   if(verify){
    const confirmed=raw===true||raw?.verified===true;
    if(confirmed&&history)await history.reopened(id);
    return confirmed;
   }
   if(name==='receipt'&&!await history?.pendingOperation(id)&&last?.id===id&&raw?.operationId===id&&
      (raw.dispatch==='not_sent'||raw.status==='verified'&&raw.dispatch==='sent'))
    last={id,status:raw.status,progress:raw.progress};
   return envelope(raw);
  }catch{
   if(name==='receipt'&&history&&await valid())return history.lookup(id);
   return verify?false:name==='resources'?refused('probe_unavailable'):unknown();
  }
  finally{busy=false}
 }
 const abort=()=>{void close().catch(()=>{})};
 function close(){
  return closing??=Promise.resolve().then(async()=>{
   signal.removeEventListener('abort',abort);
   const receipt={confirmed:!client&&!previousWorker,lastOperation:last};
   try{
    if(returning)Object.assign(receipt,await returning);
    if(!client)lifetime.abort();
    if(status&&!busy&&!signal.aborted&&(resources||options.onReminder)&&await authorized())
     receipt.resources=await sample().catch(()=>{receipt.reportUnavailable=true});
    const stop=async()=>{
     if(client.workerNotStarted?.()===true)return true;
     try{return (await client.request('close',{}))?.confirmed===true}catch{return false}
    };
    const early=client&&!status?stop():null;
    await connecting?.catch(()=>{});
    if(client)receipt.confirmed=await (early??stop())&&!previousWorker;
    if(fatal==='stop_unknown'||readerStopUnknown)receipt.confirmed=false;
    if(fatal==='display_return_unconfirmed')receipt.displayReturned=false;
   }finally{
    lifetime.abort();
    try{client?.destroy()}catch{receipt.confirmed=false}
    if(seat?.ready){
     try{receipt.displayReturned=await seat.release()===true}catch{receipt.displayReturned=false}
    }else if(seat?.reason==='display_return_unconfirmed')receipt.displayReturned=false;
    if(!receipt.confirmed||receipt.displayReturned===false){
     try{
      const logged=await work.record({name:'desktop.close'},{status:'error',phase:'cleanup',
       reason:!receipt.confirmed?'stop_unknown':'display_return_unconfirmed'});
      if(logged)receipt.eventId=logged.eventId;
     }catch{receipt.reportUnavailable=true}
    }
    try{onClose?.(session,receipt,history?.pendingOperation);grant.stopped?.()}finally{await options.onStop?.(binding,receipt)}
   }
   return receipt;
  });
 }
 const session={
  async invoke(req){
   if(busy)return refused('desktop_busy');
   if(closing)return refused('binding_changed');
   busy=true;
   try{
    let reply;
    try{reply=await perform(req)}catch(e){reply=refused(code(e))}
    reply.phase??=req.name==='desktop.run'?
      (reply.result.reason==='save_unconfirmed'?'verification':'dispatch'):
      req.name==='desktop.inspect'?(req.arguments?.requestControl?'control':'inspect'):'status';
    if(req.name==='desktop.run'&&last?.status!=='effect_unknown')
     last={id:req.operationId,status:reply.result.status,progress:reply.result.progress};
    if(resources&&status&&!interrupted&&!fatal&&req.name!=='desktop.status'&&Date.now()-lastCheck>30000&&await valid()){
     lastCheck=Date.now();
     const summary=await sample('pressure').catch(()=>{reply.result.resourceWarning='probe_unavailable'});
     if(summary?.reminder&&(!resources.notifies||summary.notificationFailed))
      reply.result.reminder=summary.reminder;
    }
    try{
     const logged=await work.record({name:req.name,operationId:req.operationId},reply);
     if(logged)reply.result.eventId=logged.eventId;
    }catch{reply.result.reportUnavailable=true}
    if(req.name==='desktop.inspect'&&reply.status==='ok'&&
      (!await readyToSend()||req.signal?.aborted))return refused('binding_changed');
    return reply;
   }finally{busy=false}
  },
  close,
  receipt:id=>host('receipt',id),
  reconcile:id=>host('reconcile',id),
  async resumeReceipt(id){
   const last=history&&validId(id)&&await valid()?await history.lookup(id):unknown();
   const ready=!busy&&last.status==='ok'&&last.result.status==='verified'&&last.result.dispatch==='sent'&&
    await history.current(id);
   if(!await valid())return {last:refused('binding_changed'),next:'verify_only'};
   return {last,next:ready?'inspect':'verify_only'};
  },
  async reopen(id){
   const reply=await host('reopen',id);
   if(reply.status!=='ok'){
    // The same operation ID already identifies a save. Give a failed
    // reactivation its own event without revising that original receipt.
    try{
     const entry=await work.record({name:'desktop.reopen'},{...reply,phase:'reopen'});
     if(entry)reply.result.eventId=entry.eventId;
    }catch{reply.result.reportUnavailable=true}
   }
   return reply;
  },
  verifyReopenedText:(id,args)=>host('verifyReopenedText',id,args),
  confirmReopen:async()=>false,
  checkResources:stage=>host('resources',undefined,{stage})
 };
 if(!await valid())throw Error('binding_changed');
 signal.addEventListener('abort',abort,{once:true});
 if(signal.aborted)abort();
 return session;
}
