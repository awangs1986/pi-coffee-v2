import {prepareTask,preparationLabel} from './task-preparation.js';
import {randomId} from './ids.js';

const statuses=['accepted','running','finalizing','completed','failed','cancelled','uncertain'];
const terminal=status=>['completed','failed','cancelled'].includes(status);
const operationId=op=>op.operationId??op.targetId;
const kind=op=>op.mode==='handoff'?'handoff-fork':'native-fork';
const validId=id=>typeof id==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id);
const validMode=mode=>mode==='native'||mode==='handoff';
const bound=(op,next)=>next.sourceId===op.sourceId&&next.targetTaskId===op.targetId&&next.kind===kind(op);

// Older Hosts only returned operationId for some failures. An explicit mismatch
// is never actionable, even if it looks like a successful terminal response.
function validate(op,next){
 const matches=(actual,expected)=>actual===undefined||actual===expected;
 if(!statuses.includes(next?.status)||next.operationId!==operationId(op)||
    (operationId(op)!==op.targetId&&!bound(op,next))||
    !matches(next.targetTaskId,op.targetId)||!matches(next.sourceId,op.sourceId)||
    !matches(next.kind,kind(op))||!matches(next.task?.id,op.targetId)||
    !matches(next.task?.preparationId,operationId(op))||!matches(next.task?.fork?.sourceId,op.sourceId)||
    !matches(next.task?.fork?.mode,op.mode)||!matches(next.scope,op.scope)||
    (next.revision!==undefined&&(!Number.isSafeInteger(next.revision)||next.revision<1))){
  throw Error('Fork 回执与当前操作不一致，请重新核对原 Fork。');
 }
 return next;
}

export function initForkControls({task,modes,request,refresh,changed,complete,selection,toast,durable=()=>false,scope=()=>'',storage=globalThis.sessionStorage}){
 const $=id=>document.getElementById(id),dialog=$('fork-dialog');
 let source=null,pending=null,inFlight=null,uncertain=false,view=null,actionPending=false,owner=scope();
 const settled=new Map(),parked=new Map();
 const storageKey=id=>`coffee.fork-receipt.${owner}.${id}`;
 const legacyKey=()=>`coffee.pending-fork.${owner}`;
 const owns=op=>pending===op&&op?.scope===owner&&owner===scope();
 const failed=()=>pending?.durable&&!uncertain&&['failed','cancelled'].includes(view?.status);
 const choices=()=>[...document.querySelectorAll('input[name="fork-mode"]')];

 function currentScope(){
  if(owner===scope())return true;
  owner=scope();inFlight?.abort();inFlight=null;actionPending=false;
  pending=null;source=null;view=null;uncertain=false;settled.clear();parked.clear();
  if(dialog.open)dialog.close();
  $('fork-source').textContent='';$('fork-status').textContent='';
  return false;
 }
 function saved(id){
  for(const key of [storageKey(id),legacyKey()]){
   try{
    const op=JSON.parse(storage?.getItem(key)||'null');
    if(op?.durable===true&&op.scope===owner&&op.sourceId===id&&validId(op.targetId)&&
       op.targetId!==id&&validId(operationId(op))&&validMode(op.mode))return op;
   }catch{/* optional browser storage */}
  }
  return null;
 }
 function save(op){
  if(op.scope!==scope())return;
  try{
   if(pending===op)storage?.setItem(storageKey(op.sourceId),JSON.stringify(op));
   else storage?.removeItem(storageKey(op.sourceId));
   if(JSON.parse(storage?.getItem(legacyKey())||'null')?.sourceId===op.sourceId)storage?.removeItem(legacyKey());
  }catch{/* optional browser storage */}
 }
 // A server projection can recover an in-progress Fork in another tab. A
 // preparation ID can differ from the destination ID. Never guess one.
 function projected(id){
  const f=task(id)?.forking;
  if(f?.status!=='preparing'||!validMode(f.mode)||!validId(f.targetId)||f.targetId===id)return null;
  const t=task(f.targetId);
  if(t?.id!==f.targetId||t.fork?.sourceId!==id||t.fork.mode!==f.mode||!validId(t.preparationId)||
     (f.operationId!==undefined&&f.operationId!==t.preparationId))return null;
  return {sourceId:id,targetId:t.id,operationId:t.preparationId,mode:f.mode,durable:true,scope:owner,selection:selection(),
   minRevision:Number.isSafeInteger(f.revision)?f.revision:0};
 }
 function newerProjection(op,revision){
  const f=task(op.sourceId)?.forking;
  if(f?.status!=='preparing'||f.targetId!==op.targetId||f.mode!==op.mode)return false;
  return (f.operationId!==undefined&&f.operationId!==operationId(op))||
   (Number.isSafeInteger(f.revision)&&f.revision>(revision??0));
 }
 function sourceLocked(id){
  const f=task(id)?.forking;
  if(f?.status!=='preparing')return false;
  const done=settled.get(id);
  if(!done||f.targetId!==done.targetId||f.mode!==done.mode||newerProjection(done,done.revision))return true;
  const target=task(f.targetId);
  return Boolean((target?.preparationId&&target.preparationId!==operationId(done))||
   (target?.fork&&(target.fork.sourceId!==id||target.fork.mode!==done.mode)));
 }
 function busy(id){
  currentScope();
  return Boolean(parked.has(id)||(pending?.sourceId===id&&!failed())||sourceLocked(id)||task(id)?.fork?.status==='preparing');
 }
 function show(op,next){
  const wasBusy=busy(op.sourceId);
  view=next;uncertain=false;
  // A sparse terminal failure ends local monitoring, but cannot overrule a
  // separate server lock. Only the full source/destination receipt can do so.
  if(!terminal(next.status))settled.delete(op.sourceId);
  else if(bound(op,next)&&next.revision){
   settled.set(op.sourceId,{...op,revision:next.revision});
  }
  $('fork-status').textContent=preparationLabel(next);update();
  if(wasBusy!==busy(op.sourceId))changed();
 }
 async function monitor(op,queryOnly=false,initial){
  const watcher=new AbortController();
  const active=()=>owns(op)&&inFlight===watcher;
  const poll=async(value,{signal})=>{
   if(!active())throw Error('Fork 查看已结束');
   const result=await request(value,{signal:AbortSignal.any([signal,watcher.signal])});
   if(!active())throw Error('Fork 查看已结束');
   const next=validate(op,result);
   if((op.minRevision??0)>(next.revision??0)||(terminal(next.status)&&newerProjection(op,next.revision)))
    throw Error('Fork 回执已过期，请重新核对原 Fork。');
   if(view?.revision&&(next.revision===undefined||next.revision<view.revision)){
    if(!uncertain)return view;
    throw Error('Fork 回执已过期，请重新核对原 Fork。');
   }
   return next;
  };
  inFlight=watcher;update();changed();
  const input={operationId:operationId(op),targetTaskId:op.targetId,sourceId:op.sourceId,kind:kind(op),...(op.mode==='handoff'?{acceptDrift:true}:{})};
  try{
   await prepareTask(input,{request:poll,queryOnly,initial,active,changed:next=>show(op,next)});
   if(!active())return;
   pending=null;view=null;save(op);dialog.close();update();changed();
   await refresh().catch(()=>{});
   if(owner!==op.scope||owner!==scope()||inFlight!==watcher)return;
   complete(op.targetId,op.selection);toast('Fork 已创建，原对话保留');
  }catch(error){
   if(!active())return;
   if(!queryOnly&&error.startRejected){pending=null;view=null;uncertain=false;}
   else if(!error.operation&&!failed())uncertain=true;
   $('fork-status').textContent=error.message;save(op);
   void refresh().catch(()=>{});
  }finally{
   if(inFlight===watcher&&owner===scope()){inFlight=null;update();changed();}
  }
 }
 async function act(action){
  if(!currentScope()||actionPending||uncertain||!pending?.durable||!owns(pending)||(failed()&&sourceLocked(pending.sourceId))||
     !view?.revision||newerProjection(pending,view.revision)||!view.allowedActions?.includes(action))return;
  const op=pending,revision=view.revision;
  // Retire the current reader before dispatch. Neither its delayed response
  // nor its finally block can overwrite the action's result or its successor.
  inFlight?.abort();inFlight=null;actionPending=true;uncertain=true;settled.delete(op.sourceId);update();changed();
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000);
  let next;
  try{
   const result=await request({action:'preparation_'+action,operationId:operationId(op),expectedRevision:revision},{signal:controller.signal});
   if(owns(op)&&validate(op,result).revision>=revision&&!newerProjection(op,result.revision))next=result;
  }catch(error){if(owns(op))$('fork-status').textContent=error.message;}
  finally{
   clearTimeout(timer);
   if(owns(op)){actionPending=false;void monitor(op,true,next);}
  }
 }
 for(const action of ['cancel','resume'])$('fork-'+(action==='cancel'?'stop':'resume'))?.addEventListener('click',()=>void act(action));
 function update(){
  for(const [action,id] of [['cancel','fork-stop'],['resume','fork-resume']]){
   const button=$(id);if(!button)continue;
   button.hidden=uncertain||!pending?.durable||!view?.revision||newerProjection(pending,view.revision)||!view.allowedActions?.includes(action)||
    (failed()&&sourceLocked(pending.sourceId));button.disabled=actionPending;
  }
  if(source){
   const available=modes(task(source.id)?.engine??'pi');
   for(const c of choices())c.disabled=!available.includes(c.value)||Boolean(pending&&!failed()&&pending.mode!==c.value);
  }
  const handoff=choices().some(c=>c.checked&&c.value==='handoff');
  $('fork-warning').hidden=!handoff;
  $('fork-confirm').textContent=failed()?'新建另一个 Fork':uncertain?(pending?.durable?'核对原 Fork':'核对并重试原 Fork'):handoff?'接受并创建 Fork':'创建 Fork';
  $('fork-confirm').disabled=Boolean(inFlight||actionPending||(pending&&!uncertain&&!failed())||
   (source&&(!pending||failed())&&busy(source.id))||!choices().some(c=>c.checked&&!c.disabled));
 }
 function sync(){
  if(!currentScope()||!pending)return;
  if(pending.durable){update();return;}
  const target=task(pending.targetId);
  if(!target?.fork||target.fork.status==='preparing'||(target.fork.sourceId&&target.fork.sourceId!==pending.sourceId))return;
  const operation=pending;pending=null;uncertain=false;update();changed();
  if(target.fork.status==='completed'){dialog.close();complete(operation.targetId,operation.selection);toast('Fork 已创建，原对话保留');}
  else {$('fork-status').textContent=target.fork.error||'Fork 失败，原对话保留。副本文件已保留供检查。';toast('Fork 未完成，请检查保留的副本');}
 }
 function open(session){
  currentScope();
  if(pending&&pending.sourceId!==session.id){
   if(!pending.durable||inFlight||actionPending){toast('请先核对正在准备的 Fork');return;}
   // Quarantine belongs to the source, never the whole tab. Retain an
   // in-memory receipt even when sessionStorage is unavailable.
   if(!failed())parked.set(pending.sourceId,{op:pending,view,uncertain});
   pending=null;view=null;uncertain=false;
  }
  const prior=parked.get(session.id);
  if(prior){
   parked.delete(session.id);
   pending=prior.op;view=prior.view;uncertain=prior.uncertain;
  }
  if(durable()){
   const active=projected(session.id);
   if(!pending)pending=active??saved(session.id);
   else if(active&&failed()&&!inFlight&&sourceLocked(session.id)){
    pending=active;view=null;uncertain=false;
   }
  }
  source=session;const available=modes(task(session.id)?.engine??'pi');
  $('fork-source').textContent=session.name||session.preview||'当前对话';
  const previous=task(session.id)?.forking;
  $('fork-status').textContent=view?preparationLabel(view):previous?.status==='failed'?(previous.error||'Fork 失败，原对话及副本已保留。'):previous?.status==='preparing'?'正在准备独立副本…关闭此窗口不会取消操作。':'';
  const selected=pending?.mode??choices().find(c=>available.includes(c.value))?.value;
  for(const c of choices())c.checked=c.value===selected;
  $('fork-native-unavailable').hidden=available.includes('native');update();dialog.showModal();
  if(pending?.durable&&!inFlight&&!actionPending)void monitor(pending,true);
 }
 choices().forEach(c=>c.addEventListener('change',update));$('fork-cancel').addEventListener('click',()=>dialog.close());
 $('fork-confirm').addEventListener('click',()=>{
  if(!currentScope()||!source||inFlight||actionPending||(pending&&!uncertain&&!failed())||((!pending||failed())&&busy(source.id)))return;
  const mode=choices().find(c=>c.checked&&!c.disabled)?.value;if(!mode)return;
  if(failed()){pending=null;view=null;uncertain=false;}
  if(pending?.durable||(!pending&&durable())){
   const existing=Boolean(pending);
   const op=pending??{sourceId:source.id,targetId:randomId(),mode,selection:selection(),durable:true,scope:owner};
   pending=op;save(op);void monitor(op,existing);return;
  }
  const operation=pending??{sourceId:source.id,targetId:randomId(),mode,selection:selection(),scope:owner};
  const watcher=new AbortController();
  pending=operation;inFlight=watcher;const retry=uncertain;uncertain=false;update();changed();$('fork-status').textContent='正在准备独立副本…关闭此窗口不会取消操作。';
  void (async()=>{try{
   if(retry){await refresh();sync();if(!owns(operation))return;}
   await request({action:'fork',id:operation.sourceId,targetId:operation.targetId,mode:operation.mode,...(operation.mode==='handoff'?{acceptDrift:true}:{})});
   if(!owns(operation))return;
   await refresh();sync();
  }catch(error){
   if(!owns(operation))return;
   if(!retry&&error.status>=400&&error.status<500){pending=null;}else uncertain=true;
   $('fork-status').textContent=error.message+'；连接不确定时仅核对或重试原 Fork，不会创建第二份。';await refresh().catch(()=>{});sync();
  }finally{if(inFlight===watcher&&owner===scope()){inFlight=null;update();changed();}}})();
 });
 return {open,busy,sync,recoverable(id){
  currentScope();
  return pending?.sourceId===id?Boolean(uncertain||pending.durable):Boolean(parked.has(id)||(durable()&&(projected(id)||saved(id))));
 }};
}
