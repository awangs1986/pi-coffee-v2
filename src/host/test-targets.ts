import {createHash,randomUUID} from 'node:crypto';
import {connectionEpoch,isSavedKey,isNativeTarget,type ConnectionEpoch,type ConnectionStore,type TestChoices,type TestPlatform} from './work-connections.js';
import {object,refused,type Definition,type Params} from './tool-registry/registry.js';

export const selectTestTarget:Definition={
 name:'runner.select',version:1,scopes:['work'],effect:'write',priority:1,providerId:'host',entrypointId:'runner.select',
 aliases:[],tags:[],timeoutMs:5000,
 description:'Save an explicit test choice without executing. Use target for a connections ID, testing or continuous sshme. For an independent SSH host set native={host,port?,username?} instead (conversation only, no credentials). Use broader scopes only on explicit request. Restore defaults in conversation. For one explicit job use borrow (target sshme) then finish, both with job and platform.',
 inputSchema:{type:'object',additionalProperties:false,required:['action','scope'],properties:{
  action:{type:'string',enum:['set','clear','restore','borrow','finish']},scope:{type:'string',enum:['conversation','project','account']},
  native:{type:'object',additionalProperties:false,required:['host'],properties:{
   host:{type:'string',minLength:1,maxLength:253},port:{type:'integer',minimum:1,maximum:65535},username:{type:'string',minLength:1,maxLength:64}}},
  job:{type:'string',minLength:1,maxLength:48},
  platform:{type:'string',enum:['windows','linux']},target:{type:'string',maxLength:17}
 }}
};
type Entry=ConnectionStore&TestChoices;
export async function readTargets(stores:ConnectionStore[]){
 return Promise.all(stores.map(async store=>({...store,...await store.store.testChoices(store.project)})));
}
export const choiceBinding=(identity:string)=>createHash('sha256').update(identity).digest('hex');
export const choiceVersion=(entries:Entry[])=>choiceBinding(JSON.stringify(entries.map(e=>[e.scope,e.project,e.revision])));
export function summarizeTargets(entries:Entry[]){
 return {version:choiceVersion(entries),choices:entries.flatMap(({scope,choices})=>
  choices.map(({target,native,platform,after,job})=>({scope,platform,target,native,job,...(after?{restored:true}:{})})))};
}
export async function editTarget(stores:ConnectionStore[],input:Params,generation:string,current:()=>boolean){
 const {choice,editToken,version}=input;
 if(Object.keys(input).some(k=>!['action','conversationId','choice','editToken','version'].includes(k))||
    !object(choice)||Object.keys(choice).some(k=>!['action','scope','target','platform'].includes(k)))
  return refused('invalid_selection');
 stores[0].store.claimEdit(editToken,generation);
 const pins=connectionEpoch(stores);
 const entries=await readTargets(stores);
 if(choiceVersion(entries)!==version||!current())return refused('selection_changed');
 return changeTarget(entries,pins,choice,current);
}
export function chosenTest(entries:Entry[],platform?:TestPlatform,job?:string){
 const loan=job&&entries[0].choices.find(c=>c.job===job&&c.platform===platform);
 const [local,...shared]=entries.map(({scope,choices})=>{
  const choice=choices.find(c=>!c.job&&c.platform===platform)??choices.find(c=>!c.platform);
  return {...choice,scope};
 });
 return {locked:loan?{...loan,scope:local.scope}:local.target||local.native?local:undefined,borrowed:!!loan,
  after:local.after,fallback:shared.find(c=>c.target)};
}
export function independentChoice({locked}:ReturnType<typeof chosenTest>){
 if(locked?.native)return {status:'observed',selectedBy:'conversation',locked:true,platform:locked.platform,
  native:locked.native,dispatch:'not_sent',canReplay:false,matches:[],gui:false,
  next:'Use the selected host with your own authorized SSH login. Ask only for missing login details. Never test on the production Host.'};
}
// A conversation lock for every platform shadows broader defaults but
// cannot hide a platform-specific override within the same conversation.
export function needsTestPlatform(entries:Entry[],selected?:ReturnType<typeof chosenTest>,job?:string){
 return entries.some(entry=>(entry.scope==='conversation'||!selected?.locked)&&
  entry.choices.some(c=>c.platform&&(!c.job||!job||job===c.job)));
}
export async function changeTarget(entries:Entry[],pins:ConnectionEpoch,args:Params,current:()=>boolean,
 bound?:{target:'testing'|'sshme';platform:string;binding:string}){
 const {target,native,scope,action,job}=args,platform=args.platform as TestPlatform|undefined;
 const entry=entries.find(row=>row.scope===scope);
 if(!entry||platform!==undefined&&platform!=='windows'&&platform!=='linux')return refused('invalid_selection');
 if(native!==undefined&&(action!=='set'||scope!=='conversation'||target!==undefined||!isNativeTarget(native)))
  return refused('invalid_selection');
 if(action==='borrow'||action==='finish'){
  if(scope!=='conversation'||!platform||typeof job!=='string'||!/^[a-zA-Z0-9_.-]{1,48}$/.test(job))
   return refused('invalid_selection');
  const choices=entry.choices.filter(c=>c.job!==job||c.platform!==platform);
  if(action==='borrow'){
   if(target!=='sshme'||bound?.target!=='sshme')return refused('intent_not_authorized');
   if(platform!==bound.platform&&!(platform==='linux'&&bound.platform==='windows'))return refused('unsupported_environment');
   choices.push({job,platform,target,binding:bound.binding,borrowId:randomUUID()});
  }else if(target!==undefined||choices.length===entry.choices.length)return refused('invalid_selection');
  const revision=await entry.store.updateTestChoices(entry.project,entry.revision,choices,current);
  return {status:'verified',dispatch:'not_sent',action,scope,job,platform,target,revision,canReplay:false};
 }
 if(job!==undefined||
    action!=='set'&&action!=='clear'&&action!=='restore'||action==='restore'&&scope!=='conversation'||
    action!=='set'&&target!==undefined)return refused('invalid_selection');
 const choices=entry.choices.filter(c=>c.job||platform&&c.platform!==platform);
 if(isNativeTarget(native)){
  choices.push({native,platform});
 }else if(action==='set'&&(target==='testing'||target==='sshme')){
  if(target==='sshme'&&scope!=='conversation')return refused('login_scope_required');
  if(!bound||bound.target!==target)return refused('target_changed');
  if(platform==='windows'&&bound.platform!=='windows'||platform==='linux'&&bound.platform==='macos')return refused('unsupported_environment');
  choices.push({target,platform,binding:bound.binding});
 }else if(action==='set'){
  if(!isSavedKey(target))return refused('invalid_selection');
  const logins=await Promise.all(entries.map(async source=>{
   const {rows}=await source.store.snapshot(source.project);
   const row=rows.find(r=>r.target===target);
   if(row&&source.store.visible(row,pins[source.scope]))return {source,row};
  }));
  const found=logins.find(login=>login);
  if(!found)return refused('target_changed');
  // A project can use an account login. A project or account cannot
  // publish a narrower login as its default.
  if(entries.indexOf(found.source)<entries.indexOf(entry))return {...refused('login_scope_required'),
   next:'Save a private SSH login in the requested scope before selecting it. Never copy a chat password.'};
  if(platform==='windows'&&found.row.platform!=='windows'||platform==='linux'&&found.row.platform==='macos')
   return refused('unsupported_environment');
  choices.push({target,platform});
 }else if(action==='restore')choices.push({platform,after:Date.now()});
 else if(platform&&choices.some(c=>!c.platform))choices.push({platform});
 const revision=await entry.store.updateTestChoices(entry.project,entry.revision,choices,current);
 return {status:'verified',dispatch:'not_sent',action,scope,platform,target,native,revision,canReplay:false};
}
