import {planAllowed} from './supervisor-patch.mjs';
import {safeReleaseCheck} from '../../dist/src/web/release-center.js';
import {releaseCommit,releaseVersion} from '../../dist/src/shared/release.js';
import {releaseObservation} from './release-center.mjs';
import {roleClient} from './supervisor-role.mjs';
import {systemdRecovery} from './supervisor-systemd.mjs';

const key=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(value);
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const count=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const identity=(value,generation)=>({version:releaseVersion(value?.version),commit:releaseCommit(value?.commit),generation});
const paths=['assets','web','business','plugin','executor','maintenance','snapshot','new-session'];
const reasons=['invalid_ready','baseline_mismatch','generation_unavailable','insufficient_space','candidate_unavailable',
 'backup_schedule','backup_scope','backup_coverage','backup_expired','backup_repository','backup_changed','backup_protection','incompatible_data_format'];
const blocked=reason=>({preview:{status:'blocked',reasons:[reason]}});

export function releasePlans(config){
 const plans=config.releasePlans??[];
 if(!Array.isArray(plans)||plans.length>16||new Set(plans.map(p=>p.side+'/'+p.key+'/'+(p.plugin??''))).size!==plans.length||
   plans.some(p=>!key(p.key)||!['host','web','pair'].includes(p.role)||!['target','active'].includes(p.side)||
    p.role==='pair'&&['host','web'].some(name=>!key(p[name]?.key)||!digest(p[name].combinationSha256))||
    p.plugin!==undefined&&(p.role!=='host'||!['runner.inspect','desktop-runner'].includes(p.plugin))||
    p.notBefore!==undefined&&count(p.notBefore)===null||p.expiresAt!==undefined&&
    (count(p.expiresAt)===null||p.expiresAt<=(p.notBefore??0))||
   !digest(p.combinationSha256)))throw Error('invalid_plans');
 return plans;
}

// Older registrations may be permanent. A bounded one cannot be extended
// by a cached preview, using the other client or reusing a prior operation.
export function inReleaseWindow(plan,now=Date.now()){
 return (plan.notBefore===undefined||plan.notBefore<=now)&&(plan.expiresAt===undefined||now<plan.expiresAt);
}
export function checkReleaseWindow(config,action,request){
 const side=action==='deploy'||action.startsWith('upgrade-')?'target':'active';
 for(const plan of releasePlans(config)){
  if(plan.key===request.key&&plan.side===side&&plan.combinationSha256===request.planSha256&&
     (plan.plugin??null)===(request.plugin??null)&&!inReleaseWindow(plan))throw Error('revoked');
 }
}

export function pairResidents(host,web){
 if(!host||!web)return;
 const list=[host.status,web.status];
 return {host,web,status:{instanceId:list.map(row=>row.instanceId),pid:list.map(row=>row.pid),
  current:{generation:list.map(row=>row.current.generation),pending:list.some(row=>row.current.pending)}}};
}

// Each resident resolves its local seal and independently binds it to the
// same joint seal. Only a bidirectionally compatible business-only pair
// may enter the two-step path. No unbounded plan crosses the control link.
export async function previewPair(plan,pair){
 if(!pair)return blocked('role_unavailable');
 const maintenance={preview:{status:'maintenance',paths:['maintenance'],reasons:['maintenance_required']}};
 const pins={},targets={};
 let joint,report;
 try{
  for(const name of ['host','web']){
   const local=plan[name],resident=pair[name],generation=resident.status.current.generation;
   if(resident.status.current.pending||count(generation)===null)return blocked('generation_unavailable');
   const result=await resident.client.command({action:'preview',side:plan.side,group:plan.key,
    expectedGroup:plan.combinationSha256,plan:local.key,expectedCombination:local.combinationSha256,
    expectedGeneration:generation});
   const {receipt,businessTarget:target,checks}=result;
   if(result.status!=='eligible'||result.generation!==generation||result.group!==plan.combinationSha256||
     result.combination!==local.combinationSha256||result.joint?.status!=='READY'||
     result.joint.combinationSha256!==plan.combinationSha256||!digest(result.joint.recordSha256)||
     receipt?.status!=='READY'||!digest(receipt.recordSha256)||receipt.combinationSha256!==result.combination||
     result.paths?.length!==2||!['business','web'].every(path=>result.paths.includes(path))||
     target?.id!==name||!digest(target.digest)||target.commit!==result.commit||target.version!==result.version||
     result.changed?.length!==1||target.key!==result.changed[0]||!digest(result.view)||!digest(result.sources)||
     !digest(result.groupView)||releaseVersion(result.version)==='unknown'||releaseCommit(result.commit).length!==40||
     !Array.isArray(checks)||!checks.length||checks.length>64||
     checks.map(safeReleaseCheck).some(item=>item.name==='unknown'||item.status!=='passed'))return maintenance;
   if(joint&&(joint.recordSha256!==result.joint.recordSha256||report.groupView!==result.groupView||
     report.commit!==result.commit||report.version!==result.version))return maintenance;
   joint=result.joint;
   report=result;
   targets[name]={id:name,digest:target.digest,commit:result.commit,version:result.version};
   pins[name]={commit:result.commit,view:result.view,sources:result.sources,groupView:result.groupView};
  }
  return {receipt:joint,checks:report.checks.map(safeReleaseCheck),pins,targets,preview:{
   status:'eligible',paths:['business','web'],generation:pair.host.status.current.generation,
   webGeneration:pair.web.status.current.generation,commit:report.commit,version:report.version,
   combination:plan.combinationSha256}};
 }catch{return maintenance;}
}

export async function preview(plan,role){
 if(plan.role==='pair')return previewPair(plan,role);
 if(!role)return blocked('role_unavailable');
 const expectedGeneration=count(role.status.current.generation);
 if(expectedGeneration===null||role.status.current.pending)return blocked('generation_unavailable');
 try{
  const result=await role.client.command({action:'preview',plan:plan.key,side:plan.side,
   expectedCombination:plan.combinationSha256,expectedGeneration,
   ...(plan.side==='active'&&plan.plugin?{plugin:plan.plugin}:{})});
  if(result.status==='maintenance')return {preview:{status:'maintenance',paths:['maintenance'],
    reasons:[result.reasons?.includes('stable_identity')?'stable_identity':'maintenance_required']}};
  const receipt=result.receipt;
  if(receipt?.status!=='READY'||receipt.combinationSha256!==plan.combinationSha256||!digest(receipt.recordSha256))
   return blocked('invalid_ready');
  const plugin=plan.plugin?result.plugins?.[plan.plugin]:undefined;
  const exactMember=!plan.plugin||plugin?.id===plan.plugin&&digest(plugin.digest)&&releaseVersion(plugin.version)!=='unknown'&&
   result.changed?.length===1&&result.changed[0]===plan.plugin;
  const verified=exactMember&&result.status==='eligible'&&result.generation===expectedGeneration&&
   result.combination===plan.combinationSha256&&Array.isArray(result.paths)&&
   result.paths.length>0&&result.paths.every(p=>paths.includes(p));
  const warning=reasons.find(code=>Array.isArray(result.reasons)&&result.reasons.includes(code));
  return {
   businessTarget:verified&&result.businessTarget?.id===plan.role&&digest(result.businessTarget.digest)&&
    releaseCommit(result.businessTarget.commit).length===40&&releaseVersion(result.businessTarget.version)!=='unknown'?
    {id:plan.role,...identity(result.businessTarget),digest:result.businessTarget.digest}:undefined,
   pluginTarget:verified&&plugin?{id:plan.plugin,digest:plugin.digest,version:plugin.version}:undefined,
   browserTarget:digest(result.browserTarget?.id)?
    {...identity(result.browserTarget),id:result.browserTarget.id}:undefined,
   receipt:{...identity(receipt),status:'READY',combinationSha256:receipt.combinationSha256,recordSha256:receipt.recordSha256},
   preview:{...identity(result,result.generation),status:verified?'eligible':result.status==='maintenance'?'maintenance':'blocked',
    changed:verified&&plan.plugin?[plan.plugin]:undefined,
    combination:verified?result.combination:undefined,paths:verified?result.paths:[],
    reasons:verified?[]:[warning??'candidate_unavailable']},
   checks:Array.isArray(result.checks)&&result.checks.length<=64?result.checks.map(safeReleaseCheck):[],
  };
 }catch{return blocked('candidate_unavailable');}
}

// Opening the control channel binds both OS identity and service instance.
// An offline or legacy role may still be visible but cannot qualify a plan.
export async function resident(config,name,actual,deadline){
 if(actual?.state!=='active'||!actual.healthy||!actual.instanceId||!actual.pid||!config.roles[name].socketPath)return;
 const client=roleClient(config,name,deadline,actual.instanceId,actual.pid);
 try{
  const status=await client.command({action:'status'});
  if(count(status.current?.generation)===null)return;
  return {client,status};
 }catch{return;}
}

// The authenticated Host is the only source of capture eligibility. Do
// not consult a scheduler journal for another user or infer restorability.
async function backupView(host,scheduler){
 const state=scheduler?.state;
 const registered=state==='active'&&scheduler.instanceId&&count(scheduler.generation)!==null;
 const result={scheduler:registered?'active':['inactive','failed'].includes(state)?state:'unknown',
  source:'unknown',generation:null,changed:null};
 if(!host||host.status.current.pending)return result;
 try{
  const sample=await host.client.command({action:'backup-status'});
  const after=await host.client.command({action:'status'});
  if(after.current?.generation!==host.status.current.generation||after.current.pending||
     !['frozen','eligible'].includes(sample?.source))return result;
  const generation=count(sample.generation);
  return {...result,source:sample.source,generation,
   changed:generation!==null&&typeof sample.changed==='boolean'?sample.changed:null};
 }catch{return result;}
}

export async function observeReleases({config,actor,service=systemdRecovery(),operation,busy=false,deadline=Date.now()+8000,readPreview=preview}){
 const observedAt=Date.now(),actual=await service.inspect(config,deadline);
 const [host,web]=await Promise.all(['host','web'].map(name=>resident(config,name,actual[name],deadline)));
 const residents={host,web},candidates=[],rollbacks=[];
 const generations=[web?.status.current.generation,host?.status.current.generation,actual.scheduler?.generation]
  .filter(value=>count(value)!==null);
 const generation=generations.length?Math.max(...generations):null;
 const roles={};
 for(const [name,resident] of Object.entries(residents)){
  const component=resident?.status[name];
  const observed=component?component.ready===true?component:null:actual[name]?.healthy?actual[name]:null;
  roles[name]=identity(observed,count(resident?.status.current.generation));
 }
 roles.browser=identity(web?.status.browserIdentity,count(web?.status.current.generation));
 roles.scheduler=identity(actual.scheduler,count(actual.scheduler?.generation));
 for(const plan of releasePlans(config)){
  if(!inReleaseWindow(plan))continue;
  const candidate=await readPreview(plan,plan.role==='pair'?pairResidents(host,web):residents[plan.role]);
  const details=candidate.preview?.commit&&!planAllowed(config,plan,candidate.preview.commit)
    ?{...candidate,preview:{...candidate.preview,status:'blocked',paths:[],reasons:['patch_required']}}:candidate;
  (plan.side==='target'?candidates:rollbacks).push({key:plan.key,role:plan.role,plugin:plan.plugin,...details});
 }
 const current=async resident=>{
  if(!resident||resident.status.current.pending)return false;
  const latest=await resident.client.command({action:'status'}).catch(()=>null);
  return latest?.current?.generation===resident.status.current.generation&&!latest.current.pending;
 };
 const stable=(await Promise.all([current(host),current(web)])).every(Boolean);
 const status={current:{generation:generation??0},executors:host?.status.executors,tools:host?.status.tools,
  desktop:host?.status.desktop,webDraining:web?.status.webDraining};
 const attempts=operation&&['accepted','running'].includes(operation.phase)?[{operationId:operation.operationId,generation,
  status:'pending'}]:[];
 const observation=releaseObservation({owner:actor,observedAt,status,roles,candidates,rollbacks,attempts});
 if(config.operators?.some(row=>row.actor===actor&&row.permissions?.includes('backup-status')))
  observation.backup=await backupView(host,actual.scheduler);
 const members=[];
 if(host&&!host.status.current.pending){
  for(const id of ['runner.inspect','desktop-runner']){
   const member=host.status.plugins?.values[id];
   if(member?.id!==id||!digest(member.digest)||releaseVersion(member.version)==='unknown')continue;
   members.push({id,version:member.version,digest:member.digest,generation:host.status.current.generation,
    ready:member.ready===true,rolledBack:host.status.current.rolledBackPlugins?.includes(id)===true});
  }
 }
 const sampleTimes=[...candidates,...rollbacks].map(row=>row.sampledAt).filter(Number.isSafeInteger);
 const maintenanceKeys=config.operators?.find(o=>o.actor===actor)?.permissions?.includes('maintenance-preview')?
  (config.maintenance?.candidates??[]).filter(p=>inReleaseWindow(p)&&p.commit!==roles.host.commit).map(p=>p.key):[];
 return {...observation,members,maintenanceKeys,
  lastMaintenance:operation?.action==='maintenance'?operation.operationId:undefined,
  lastDeployment:['deploy','upgrade-plugin','upgrade-web','upgrade-host','upgrade-pair'].includes(operation?.action)?operation.operationId:undefined,
  lastRollback:['rollback','rollback-plugin','rollback-web','rollback-host','rollback-pair'].includes(operation?.action)?operation.operationId:undefined,
  observedAt:Math.min(observedAt,...sampleTimes),generation,remote:'unknown',blocked:busy||!stable};
}

// Only the daemon refreshes qualification. A browser GET reads live status
// and a projection bound to the role instance, generation and pinned plan.
// No browser request can launch a preparation or repeat its checks.
export function releasesAction(service){
 let cache=new Map(),refreshing=false;
 const key=(plan,status)=>JSON.stringify([plan,status.instanceId,status.pid,status.current.generation]);
 async function refresh(config){
  const plans=releasePlans(config);
  if(!plans.length||refreshing||!config.operators.some(o=>o.permissions.includes('releases')))return;
  refreshing=true;
  try{
   const deadline=Date.now()+240000;
   const actual=await service.inspect(config,deadline),next=new Map();
   for(const plan of plans){
    const role=plan.role==='pair'?pairResidents(
     await resident(config,'host',actual.host,deadline),await resident(config,'web',actual.web,deadline)):
     await resident(config,plan.role,actual[plan.role],deadline);
    if(!role)continue;
    const sampledAt=Date.now();
    const details=await preview(plan,role);
    next.set(key(plan,role.status),{...details,sampledAt});
   }
   cache=next;
  }finally{refreshing=false;}
 }
 function readPreview(plan,role){
  if(!role)return blocked('role_unavailable');
  if(role.status.current.pending)return blocked('generation_unavailable');
  const row=cache.get(key(plan,role.status));
  if(!row||Date.now()<row.sampledAt||Date.now()-row.sampledAt>=300000)return blocked('preview_pending');
  return row;
 }
 return {
  refresh,
  parse(input){if(Object.keys(input).length!==1)throw Error('invalid_request');return {};},
  async read(context){return {observation:await observeReleases({...context,service,readPreview})};},
 };
}
