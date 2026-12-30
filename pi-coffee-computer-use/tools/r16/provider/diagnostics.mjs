import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createReports} from './reports.mjs';
import {createProcessTracker} from './processes.mjs';

// Diagnostic state follows a single trusted task on one target. It does not
// contain a connection, an input method or a control reference.
export function bindDiagnostics({root=join(homedir(),'.computer-use'),binding,context,extensions}){
 const {scope,task,generation,target}=binding;
 const owner={scope:createHash('sha256').update(JSON.stringify([
  scope,generation,target.purpose,target.revision
 ])).digest('hex'),task,target};
 const reports=createReports(root);
 const {onEvent,onReminder}=extensions;
 const trusted=extensions.allowProcesses===true&&context.mode!=='view';
 const desktop=extensions.allowLaunch===true&&context.mode==='control';
 const tracker=trusted||desktop?createProcessTracker(root):undefined;
 let closed=false;

 async function active(){
  if(binding.signal.aborted||!await binding.current()||binding.signal.aborted)throw Error('binding_changed');
 }
 async function events(filters){
  await active();
  const rows=await reports.list(owner,filters);
  await active();
  return rows;
 }
 async function notify(entry){
  if(entry&&typeof onEvent==='function'){
   try{
    const [event]=await events(entry);
    if(event)await onEvent(context,event);
   }catch{entry.notificationFailed=true}
  }
  return entry;
 }
 async function record(req,reply){
  const logged=await reports.record(owner,req,reply);
  return reply.status==='ok'?logged:notify(logged);
 }
 async function report(input){
  await active();
  const entry=await reports.report(owner,structuredClone(input));
  await active();
  return notify(entry);
 }
 async function registerProcess(input){
  if(!trusted)throw Error('registration_unavailable');
  const row=structuredClone(input);
  if(row?.source==='desktop')throw Error('invalid_launch');
  await active();
  if(closed)throw Error('binding_changed');
  return tracker.register(owner,row);
 }
 async function retainProcess(ref,reason){
  if(!tracker)throw Error('registration_unavailable');
  await active();
  if(closed)throw Error('binding_changed');
  return tracker.retain(owner,ref,reason);
 }
 async function register(row){
  if(!desktop)throw Error('registration_unavailable');
  await active();
  return tracker.register(owner,row);
 }
 async function check({stage,snapshot,unresolved}){
  await active();
  const summary=await tracker.check(owner,{stage,snapshot,unresolved});
  await active();
  if(summary.reminder&&typeof onReminder==='function'){
   try{await onReminder(context,structuredClone(summary),stage)}
   catch{summary.notificationFailed=true}
  }
  return summary;
 }
 const resources=tracker&&{pids:()=>tracker.pids(owner),notifies:typeof onReminder==='function'};
 return {work:{record,register,check},resources,api:{events,report,registerProcess,retainProcess},
  closeDiagnostics:()=>{closed=true}};
}
