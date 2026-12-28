import {setTimeout as sleep} from 'node:timers/promises';
import {sha256} from './artifacts.mjs';
import {resident} from './supervisor-releases.mjs';
import {patchAllowed} from './supervisor-patch.mjs';
import {releaseVersion} from './release-version.mjs';

const name=s=>typeof s==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(s);
const digest=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const commit=s=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);
const hash=value=>sha256(JSON.stringify(value));
const check=value=>{if(!value)throw Error('invalid_executor');};
const exact=(value,fields)=>check(Object.keys(value).sort().join(',')===fields);
const safeReason=code=>typeof code==='string'&&/^[a-z_]{1,64}$/.test(code)?code:undefined;

// Each private registration pins one account, task and engine. Neither the
// Web caller nor the CLI may choose a user, a task ID or an executable.
export function executorPlans(config){
 const plans=config.executorPlans??[];
 check(Array.isArray(plans)&&plans.length<=128&&new Set(plans.map(p=>p.key)).size===plans.length);
 for(const p of plans){
  check(name(p.key)&&name(p.profile)&&name(p.fallback)&&p.profile!==p.fallback&&
   ['pi','codex'].includes(p.engine)&&(p.user===null||typeof p.user==='string'&&/^[a-z0-9_.-]{1,64}$/.test(p.user))&&
   typeof p.taskId==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(p.taskId)&&digest(p.combinationSha256)&&
   typeof p.version==='string'&&releaseVersion(p.version)!=='unknown'&&Array.isArray(p.actors)&&
   p.actors.length&&p.actors.every(actor=>config.operators.some(op=>op.actor===actor)));
 }
 return plans;
}

function registered({config,request,actor}){
 const plan=executorPlans(config).find(p=>p.key===request.key&&p.actors.includes(actor));
 check(plan&&config.operators.find(op=>op.actor===actor)?.permissions.includes('executor-preview'));
 return plan;
}
const policy=(ctx,plan)=>hash([ctx.actor,ctx.config.operators.find(op=>op.actor===ctx.actor),
 ctx.config.roles.host,ctx.config.requiredPatch,plan]);

async function live(service,config,deadline,plan){
 const actual=(await service.inspect(config,deadline)).host;
 const host=await resident(config,'host',actual,deadline);
 const current=host?.status.current;
 check(commit(actual?.commit)&&digest(host?.status.writer)&&current?.status==='active'&&!current.pending&&
   current.generation>0&&current.combination===plan.combinationSha256);
 return {...host,backend:actual.commit};
}
async function preview(service,ctx){
 const plan=registered(ctx),{config,deadline}=ctx;
 const {client,status,backend}=await live(service,config,deadline,plan);
 const {taskId,user,engine,version,profile,fallback,combinationSha256:combination}=plan;
 const {generation}=status.current;
 const pair=await client.command({action:'executor-profiles',plan:plan.key,profile,fallback,engine,
  expectedGeneration:generation,expectedCombination:combination});
 check(pair?.engine===engine&&pair.version===version&&digest(pair.digest)&&commit(pair.commit)&&
  pair.commit===status.current.commit&&commit(pair.counterpart)&&pair.counterpart!==pair.commit);
 if(!patchAllowed(config,'host',{commit:pair.commit,combination,side:'target',backend})||
    !patchAllowed(config,'host',{commit:pair.counterpart,combination,side:'active',backend}))throw Error('patch_required');
 const identity=await client.command({action:'executor-identity',taskId,user});
 check(identity?.engine===engine&&digest(identity.owner));
 const result=await client.command({action:'executor-preflight',taskId,user,owner:identity.owner});
 check(result?.engine===engine&&['ready','blocked'].includes(result.status));
 const proof={instance:status.instanceId,pid:status.pid,current:hash(status.current),backend,writer:status.writer,
  policy:policy(ctx,plan),profiles:pair.digest};
 return {plan,client,status,proof,owner:identity.owner,executor:{engine,version,generation,preview:hash([proof,identity.owner]),
  ready:result.status==='ready',reason:safeReason(result.reason)}};
}
export function executorPreview(service){
 return {web:true,parse(input){
  exact(input,'action,key');check(name(input.key));return {key:input.key};
 },async read(ctx){
  const {executor}=await preview(service,{...ctx,deadline:Date.now()+7000});
  return {executor};
 }};
}

// Reconnect by operation ID only. An unobserved transfer never authorizes
// another launch. In particular a selected default is not an exit proof.
async function observe(service,ctx,proof){
 const plan=registered(ctx),{config,deadline,request}=ctx;
 check(proof?.policy===policy(ctx,plan)&&digest(proof.profiles));
 const {client,status,backend}=await live(service,config,deadline,plan);
 check(proof.backend===backend&&proof.writer===status.writer&&proof.instance===status.instanceId&&
  proof.pid===status.pid&&proof.current===hash(status.current));
 const row=await client.command({action:'executor-result',operationId:request.operationId});
 if(!row||row.profiles!==proof.profiles||row.engine!==plan.engine||row.candidateVersion!==plan.version||row.admitting!==true||
    ![row.current,row.previous,row.busy,row.generations,row.freeMemory,row.freeDisk].every(n=>Number.isSafeInteger(n)&&n>=0))
  return {phase:'unknown',reason:'executor_unconfirmed'};
 const executor={engine:plan.engine,admitting:true,current:row.current,previous:row.previous,busy:row.busy,
  generations:row.generations,freeMemory:row.freeMemory,freeDisk:row.freeDisk,
  allRetired:row.previous===0,reason:safeReason(row.reason)};
 if(row.status==='draining')return {phase:'running',step:'drain',executor};
 if(row.status==='retired'&&row.version===plan.version&&row.current>0&&row.selectedTask===true)
  return {phase:'succeeded',step:'verified',intent:null,executor,effective:true,version:row.version};
 if(['cancelled','blocked','rolled_back'].includes(row.status))
  return {phase:'failed',step:'retained',intent:null,reason:executor.reason??row.status,executor};
 return {phase:'unknown',reason:'executor_unconfirmed',executor};
}

export function upgradeExecutor(service){
 return {web:true,intentRequired:true,parse(input){
  exact(input,'action,confirmed,key,operationId,preview');
  check(name(input.key)&&digest(input.preview)&&input.confirmed===true);
  return {scope:'executor',key:input.key,preview:input.preview};
 },async run(ctx){
  const {authorize,checkpoint,request,deadline}=ctx;
  const {plan,client,status,owner,executor,proof}=await preview(service,ctx);
  if(request.preview!==executor.preview)return {phase:'failed',reason:'preview_changed'};
  const {taskId,user,engine,profile,fallback,combinationSha256:combination}=plan;
  const {generation}=status.current;
  const command={action:'roll-executor',plan:plan.key,profile,fallback,taskId,user,owner,engine,
   operationId:request.operationId,deadline,expectedGeneration:generation,expectedCombination:combination,
   expectedProfiles:proof.profiles};
  authorize();
  checkpoint({step:'admission',intent:'host',rolePid:status.pid,instanceId:status.instanceId,
   generation,combination,executor},{executor:{...proof,command:hash(command)}});
  authorize();
  await client.command(command).catch(()=>undefined);
  for(;;){
   authorize();
   const result=await observe(service,ctx,proof);
   if(result.phase!=='running')return result;
   checkpoint(result);
   await sleep(Math.min(1000,Math.max(1,deadline-Date.now())));
  }
 },reconcile:ctx=>observe(service,ctx,ctx.privateLink?.executor)};
}
