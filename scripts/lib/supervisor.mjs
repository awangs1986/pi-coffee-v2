import {patchRoles} from './supervisor-patch.mjs';
import {coldActions,selectInstalledHost} from './supervisor-cold.mjs';
import {sha256} from './artifacts.mjs';
import {splitAction} from './supervisor-split.mjs';
import {executorPlans,executorPreview,upgradeExecutor} from './supervisor-executor.mjs';
import {revocationActions,revocationPlans,visibleRevocation} from './supervisor-revocation.mjs';
import {memberAction,rollbackPluginAction,webBusinessAction} from './supervisor-member.mjs';
import {deployAction} from './supervisor-deploy.mjs';
import {listen} from './supervisor-transport.mjs';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {acquireFileLease} from '../../dist/src/host/linux-file-lease.js';
import {readPrivate,replacePrivate} from '../../dist/src/shared/maintenance.js';
import {privateDir} from '../../dist/src/host/restore-files.js';
import {checkReleaseWindow,releasePlans,releasesAction} from './supervisor-releases.mjs';
import {summarize} from './supervisor-summary.mjs';
import {restartAction} from './supervisor-recovery.mjs';
import {systemdRecovery} from './supervisor-systemd.mjs';
import {bootstrapActions,checkBootstrap,watchBootstrap} from './supervisor-bootstrap.mjs';

const uid=value=>Number.isSafeInteger(value)&&value>=0&&value<4294967295;
const actorPattern=/^(?:id:[1-9][0-9]{0,18}|login:[a-z0-9_.-]{1,64})$/;
const idPattern=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const error=code=>({ok:false,error:code});
const exact=(input,keys)=>Object.keys(input).sort().join(',')===keys;
const absolute=file=>typeof file==='string'&&isAbsolute(file)&&resolve(file)===file;

// Only the protected site policy records the operator's migration decision.
// Missing, ambiguous and partially completed installations are observation-only.
function control(config){
 const gate=config.handover;
 if(gate?.mode==='retiring')return 'retiring';
 if(gate?.mode!=='managed')return 'observe';
 return canTransfer(gate)?'managed':'blocked';
}
function canTransfer(gate){
 return gate?.legacyJobs===0&&gate.legacyDisabled===true&&
   gate.writerOwners===1&&gate.archivesReadable===true;
}

function policy(file,actions){
 const config=JSON.parse(readPrivate(file,65536));
 selectInstalledHost(config);
 const {socketPath,stateDir,extensionRoot,operators,agentUids,deadlineMs,roles}=config;
 if(!absolute(socketPath)||Buffer.byteLength(socketPath)>107||!absolute(stateDir)||
   extensionRoot!==undefined&&!absolute(extensionRoot)||
   !Number.isSafeInteger(deadlineMs)||deadlineMs<100||deadlineMs>900000||
   !Array.isArray(agentUids)||!agentUids.length||!agentUids.every(uid)||agentUids.includes(process.getuid())||
   !Array.isArray(operators)||!operators.length||new Set(operators.map(row=>row.uid)).size!==operators.length||
   new Set(operators.map(row=>row.actor)).size!==operators.length)throw Error('unsafe_policy');
 for(const operator of operators){
  if(!uid(operator.uid)||agentUids.includes(operator.uid)||typeof operator.actor!=='string'||
    !actorPattern.test(operator.actor)||!Array.isArray(operator.permissions)||
    operator.webPermissions!==undefined&&(!Array.isArray(operator.webPermissions)||
      !operator.webPermissions.every(action=>(actions[action]?.web===true||action==='force'&&operator.webPermissions.includes('maintenance')&&operator.webPermissions.includes('maintenance-preview'))&&operator.permissions.includes(action)))||
    !operator.permissions.every(action=>action==='status'||action==='backup-status'||action==='force'||Object.hasOwn(actions,action)))
   throw Error('unsafe_operator');
 }
 if(!roles||!exact(roles,'host,web')||roles.host.unit===roles.web.unit||roles.host.port===roles.web.port)
  throw Error('invalid_roles');
 for(const {unit,commit,port} of Object.values(roles)){
  if(typeof unit!=='string'||!/^pi-coffee-[a-z0-9-]{1,60}\.service$/.test(unit)||
   ['pi-coffee-supervisor.service','pi-coffee-restart.service'].includes(unit)||
   typeof commit!=='string'||!/^[0-9a-f]{40}$/.test(commit)||
   !Number.isSafeInteger(port)||port<1||port>65535)throw Error('invalid_role');
 }
 if(config.webUid!==undefined&&(!uid(config.webUid)||config.webUid!==roles.web.uid||
   agentUids.includes(config.webUid)||operators.some(row=>row.uid===config.webUid)))throw Error('unsafe_web_uid');
 for(const role of Object.values(roles)){
  if(role.socketPath!==undefined&&(!absolute(role.socketPath)||!uid(role.uid)||agentUids.includes(role.uid)||
    operators.some(row=>row.uid===role.uid)))throw Error('unsafe_role_peer');
 }
 if(config.scheduler&&(!/^pi-coffee-[a-z0-9-]{1,60}\.service$/.test(config.scheduler.unit)||
   [roles.web.unit,roles.host.unit].includes(config.scheduler.unit)))throw Error('invalid_scheduler');
 releasePlans(config);
 executorPlans(config);
 revocationPlans(config);
 checkBootstrap(config);
 if(config.maintenance&&!absolute(config.maintenance.file))throw Error('unsafe_maintenance');
 patchRoles(config);
 return config;
}

export async function openSupervisor({configPath,service=systemdRecovery(),actions={}}){
 if(!absolute(configPath))throw Error('unsafe_configuration');
 await privateDir(dirname(configPath));
 actions={...actions,restart:{...restartAction(service),web:true},releases:releasesAction(service)};
 actions['upgrade-pair']=splitAction(service,'target');
 actions['rollback-pair']=splitAction(service,'active');
 actions['upgrade-host']=webBusinessAction(service,'target','host');
 actions['rollback-host']=webBusinessAction(service,'active','host');
 actions['upgrade-web']=webBusinessAction(service,'target');
 actions['rollback-web']=webBusinessAction(service,'active');
 actions['upgrade-plugin']=memberAction(service);
 actions['executor-preview']=executorPreview(service);
 actions['upgrade-executor']=upgradeExecutor(service);
 actions['rollback-plugin']=rollbackPluginAction(service);
 actions.deploy=deployAction(service);
 actions.rollback=deployAction(service,'active');

 Object.assign(actions,bootstrapActions(service));
 Object.assign(actions,coldActions(service));
 Object.assign(actions,revocationActions(service));
 const initial=policy(configPath,actions);
 service.checkIdentities?.(initial);
 await privateDir(initial.stateDir);
 if(initial.extensionRoot)await privateDir(initial.extensionRoot);
 const lease=acquireFileLease(join(initial.stateDir,'supervisor.lock'),'exclusive');
 if(!lease)throw Error('already_running');
 try{
  function configuration(){
   lease.assertHeld();
   const value=policy(configPath,actions);
   service.checkIdentities?.(value);
   if(initial.stateDir!==value.stateDir||initial.socketPath!==value.socketPath||
     initial.extensionRoot!==value.extensionRoot)throw Error('site_changed');
   return value;
  }
  const queue=jobs(initial.stateDir,configuration,actions,service);
  const server=await listen(initial.socketPath,queue.dispatch);
  const stopWatch=watchBootstrap(configuration,queue,service);
  function refresh(){
   if(!queue.busy())void Promise.resolve().then(()=>{
    const site=configuration();
    return Promise.all([actions.releases.refresh(site),actions['maintenance-preview'].refresh(site)]);
   }).catch(()=>{});
  }
  if(!initial.bootstrap?.enabled)refresh();
  const timer=setInterval(refresh,60000);
  return {async close(){
   clearInterval(timer);
   await stopWatch();
   await new Promise(done=>server.close(done));
   await queue.settle();
   lease.release();
  }};
 }catch(e){lease.release();throw e;}
}

function binding({actor,uid,source,request,operation}){
 const {operationId,action,createdAt,deadline}=operation;
 return sha256(JSON.stringify([operationId,action,actor,uid,source,request,createdAt,deadline]));
}

// One synchronous write per decision. The active row remains authoritative
// until its terminal receipt is archived, even across a torn handover.
function jobs(root,configuration,actions,service){
 const activePath=join(root,'active.json');
 const receipt=id=>join(root,id+'.json');
 function load(path){
  try{
   const row=JSON.parse(readPrivate(path,65536));
   if(!idPattern.test(row.operation?.operationId)||!actorPattern.test(row.actor)||
     row.binding!==undefined&&row.binding!==binding(row)||
     !['accepted','running','succeeded','failed','unknown'].includes(row.operation.phase))
    throw Error('invalid_receipt');
   return row;
  }catch(e){if(e.code!=='ENOENT')throw e;}
 }
 function save(row){
  const text=JSON.stringify(row);
  if(Buffer.byteLength(text)>60000)throw Error('receipt_limit');
  replacePrivate(activePath,text);
  active=row;
 }
 let active,work,retirement,guard,readOnly=false;
 try{active=load(activePath);}catch{readOnly=true;}
 // An interrupted observation cannot have dispatched a service command.
 // Keep the fence after every intent, including the gap between two starts.
 const op=active?.operation;
 const unstarted=op&&!op.intent&&!op.effective&&active.binding===binding(active)&&
  actions[op.action]?.beforeDispatch?.includes(op.step);
 if(op&&(['accepted','running'].includes(op.phase)||
    op.phase==='unknown'&&op.reason==='interrupted_attempt'&&unstarted)){
  const operation={...active.operation,updatedAt:Date.now(),elapsedMs:null,
   phase:unstarted||active.operation.phase==='accepted'||(actions[active.operation.action]?.intentRequired&&
     !active.operation.intent&&!active.operation.effective)?'failed':'unknown',reason:'interrupted_attempt'};
  save({...active,operation});
 }
 const busy=()=>readOnly||!!work||['unknown','accepted','running'].includes(active?.operation.phase);
 function find(id,actor){
  const row=active?.operation.operationId===id?active:load(receipt(id));
  return row?.actor===actor&&row.operation.operationId===id?row:undefined;
 }
 async function execute(row,config,handler){
  const start=performance.now();
  const {actor,uid,request}=row;
  const {operationId,action,deadline}=row.operation;
  let recovery;
  function authorize(){
   const current=configuration();
   if(!current.operators.some(o=>o.uid===uid&&o.actor===actor&&o.permissions.includes(action)&&
     o.permissions.includes('status'))||JSON.stringify(config)!==JSON.stringify(current))
    throw Error('revoked');
   if(/^(?:deploy|rollback|(?:upgrade|rollback)-(?:plugin|web|host|pair))$/.test(action))
    checkReleaseWindow(current,action,request);
   if(recovery){
    if(Date.now()>=recovery.until||performance.now()-recovery.start>=60000)throw Error('deadline');
   }else if(Date.now()>=deadline||performance.now()-start>=config.deadlineMs)throw Error('deadline');
  }
  function beginRecovery(until){
   if(recovery||action!=='maintenance'||!Number.isSafeInteger(until)||until>Date.now()+60000||
     !config.operators.some(o=>o.actor===actor&&o.uid===uid&&o.permissions.includes('rollback')))throw Error('revoked');
   recovery={start:performance.now(),until};
   authorize();
  }
  function checkpoint(update,privateLink){
   if(privateLink)row.privateLink={...row.privateLink,...privateLink};
   const elapsed=Math.round(performance.now()-start);
   const prior=active.operation;
   const durations={...prior.durations};
   if(prior.step&&/^[a-z0-9_-]{1,64}$/.test(prior.step))
    durations[prior.step]=(durations[prior.step]??0)+Math.max(0,elapsed-(prior.elapsedMs??0));
   const operation={...active.operation,...update,action,operationId,deadline,
    updatedAt:Date.now(),elapsedMs:elapsed,durations};
   save({...row,operation});
  }
  try{
   authorize();
   checkpoint({phase:'running',step:'inspect'});
   guard=authorize;
   const armRetirement=verify=>{authorize();retirement=verify;};
   const isForced=()=>{authorize();return active.operation.forceAuthorized===true;};
   const result=await handler.run({request:{...request,operationId,action},config,actor,deadline,authorize,checkpoint,armRetirement,isForced,beginRecovery,
    find:id=>typeof id==='string'&&idPattern.test(id)?find(id,actor):undefined});
   if(!['succeeded','failed','unknown'].includes(result?.phase))throw Error('unverified');
   checkpoint(result);
  }catch(e){
   const reason=e.message==='revoked'?'authorization_changed':
    e.message==='deadline'||Date.now()>=deadline?'deadline':'observation_failed';
   // A timed-out systemctl may already have queued a job in systemd.
   checkpoint({phase:active.operation.intent?'unknown':'failed',reason});
  }
 }
 // One bounded readback per explicit result query. The original executor
 // is never invoked here. A late response cannot affect a later operation.
 function reconcile(row,config){
  if(row!==active||work||readOnly||row.operation.phase!=='unknown')return;
  const {operation,privateLink,actor,uid,request}=row;
  const {operationId,action}=operation;
  const handler=actions[action];
  if(!handler?.reconcile||row.binding!==binding(row)||
    !config.operators.some(o=>o.uid===uid&&o.actor===actor&&o.permissions.includes(action)&&
      (row.source!=='web'||o.webPermissions?.includes(action))))return;
  const deadline=Date.now()+7000;
  work=Promise.resolve().then(async()=>{
   const outcome=await handler.reconcile({request:{...request,operationId,action},config,actor,
    operation:structuredClone(operation),privateLink:structuredClone(privateLink),deadline});
   if(active!==row||Date.now()>deadline||JSON.stringify(configuration())!==JSON.stringify(config)||
     !outcome)return;
   if(action==='maintenance'&&outcome.phase==='unknown'&&outcome.cancelStatus==='reconciled'){
    save({...row,operation:{...operation,cancelStatus:'reconciled',saved:outcome.saved,
     exitConfirmed:false,updatedAt:Date.now()}});
    return;
   }
   if(!['succeeded','failed'].includes(outcome.phase))return;
   save({...row,operation:{...operation,reason:undefined,...outcome,operationId,action,
    intent:null,reconciled:true,updatedAt:Date.now()}});
  }).catch(()=>{/* Missing evidence retains the original safe stage and fence. */})
   .finally(()=>{work=undefined;});
  return work;
 }
 async function dispatch(uid,input,internal=false){
  const config=configuration();
  if(input.action==='revocation-guard')
   return actions['revocation-status'].guard(config,uid,internal?.pid,input)?{ok:true}:error('forbidden');
  if(input.action==='host-retirement'){
   if(!retirement||uid!==config.roles.host.uid||!Number.isSafeInteger(internal?.pid)||
      !exact(input,'action,challenge,instanceId,pin'))return error('forbidden');
   const verify=retirement;
   retirement=undefined;
   return verify(internal.pid,input);
  }
  if(input.action==='release-guard'){
   const op=active?.operation;
   if(op?.action==='upgrade-executor'){
    if(input.role!=='host'||!active.privateLink?.executor?.command||
       input.executorCommand!==active.privateLink.executor.command)return error('forbidden');
   }else if(input.executorCommand!==undefined)return error('forbidden');
   const call=op?.scope==='pair'?active.privateLink?.split?.calls?.[input.role]:undefined;
   if(!guard||!['host','web'].includes(input.role)||config.roles[input.role].uid!==uid||
    op?.phase!=='running'||op.intent!==input.role||op.rolePid!==internal?.pid||op.instanceId!==input.instanceId||
    (call?.operationId??op.operationId)!==input.operationId||(call?.expectedCombination??op.combination)!==input.expectedCombination||
    (call?.expectedGeneration??op.generation)!==input.expectedGeneration||(call?.plan??active.request.key)!==input.plan)return error('forbidden');
   guard();
   return {ok:true};
  }
  let operator;
  const delegated=uid===config.webUid;
  if(delegated){
   if(!exact(input,'action,actor,request')||input.action!=='web'||typeof input.request?.action!=='string')
    return error('forbidden');
   operator=config.operators.find(row=>row.actor===input.actor);
   input=input.request;
  }else operator=config.operators.find(row=>row.uid===uid);
  if(!operator?.permissions.includes('status'))return error('forbidden');
  const {actor}=operator;
  const {action,operationId}=input;
  const visible=row=>row?.actor===actor&&visibleRevocation(config,operator,row)&&
   !(delegated&&row.operation.action==='revoke-tools');
  if(delegated&&action==='restart-status'&&exact(input,'action')){
   if(!operator.webPermissions?.includes('restart'))return error('forbidden');
   const op=active?.actor===actor&&active.operation.action==='restart'&&active.operation.scope==='both'?active.operation:null;
   return {ok:true,busy:busy()||control(config)!=='managed',operation:op};
  }
  if(delegated&&action==='restart'&&input.scope!=='both')return error('forbidden');
  if(delegated&&!['releases','result','force'].includes(action)&&
    !(Object.hasOwn(actions,action)&&actions[action].web===true&&operator.webPermissions?.includes(action)))
   return error('forbidden');

  if(action==='maintenance'&&input.mode==='force'&&(!operator.permissions.includes('force')||
    !operator.permissions.includes('maintenance-preview')||delegated&&!operator.webPermissions?.includes('force')))return error('forbidden');
  if(action==='recover-local'&&internal!==true)return error('forbidden');
  if(action==='force'){
   if(!operator.permissions.includes('force')||input.confirmed!==true||
      active?.uid!==operator.uid||active.actor!==actor||active.operation.operationId!==operationId||
      !guard||active.operation.phase!=='running'||active.operation.step!=='task-wait')return error('forbidden');
   const maintenance=active.operation.action==='maintenance';
   if(maintenance){
    if(!active.operation.forceAvailable||!operator.permissions.includes('maintenance')||
       delegated&&(!operator.webPermissions?.includes('force')||!operator.webPermissions.includes('maintenance')||
         !exact(input,'action,confirmed,fingerprint,operationId')||input.fingerprint!==active.operation.fingerprint)||
       !delegated&&!exact(input,'action,confirmed,operationId'))return error('forbidden');
   }else if(delegated||active.operation.action!=='restart'||!exact(input,'action,confirmed,operationId'))return error('forbidden');
   guard();
   if(!active.operation.forceAuthorized)save({...active,operation:{...active.operation,
     ...(maintenance?{mode:'force'}:{}),forceAuthorized:true,forceAuthorizedAt:Date.now(),forceChannel:delegated?'web':'cli'}});
   return {ok:true,operation:active.operation};
  }
  if(action==='status'&&exact(input,'action')){
   const actualRoles=await service.inspect(config,Date.now()+5000);
   if(JSON.stringify(configuration())!==JSON.stringify(config))return error('forbidden');
   const mode=control(config);
   return {ok:true,busy:busy(),control:mode,canRelease:mode==='retiring'&&canTransfer(config.handover)&&!busy(),
    readOnly:readOnly||mode!=='managed',patchRequired:patchRoles(config),actualRoles,operation:visible(active)?active.operation:null};
  }
  if(action==='diagnose'&&!delegated&&exact(input,'action,operationId')&&typeof operationId==='string'&&idPattern.test(operationId)){
   const row=find(operationId,actor);
   return visible(row)?{ok:true,summary:summarize(root,row.operation)}:error('not_found');
  }
  if(action==='result'&&exact(input,'action,operationId')&&typeof operationId==='string'&&idPattern.test(operationId)){
   const row=find(operationId,actor);
   if(delegated&&(actions[row?.operation.action]?.web!==true||!operator.webPermissions?.includes(row?.operation.action)))return error('not_found');
   if(!visible(row))return error('not_found');
   await reconcile(row,config);
   if(JSON.stringify(configuration())!==JSON.stringify(config))return error('forbidden');
   return {ok:true,operation:find(operationId,actor).operation};
  }
  if(typeof action!=='string'||!Object.hasOwn(actions,action))return error('invalid_request');
  if(!operator.permissions.includes(action))return error('forbidden');
  const handler=actions[action];
  let request;
  try{request=handler.parse(input,{config,actor,delegated});}catch{return error('invalid_request');}
  if(handler.read){
   const view=await handler.read({request,config,actor,busy:busy()||control(config)!=='managed',operation:visible(active)?active.operation:null});
   if(JSON.stringify(configuration())!==JSON.stringify(config))return error('forbidden');
   return {ok:true,...view,...(delegated?{webPermissions:operator.webPermissions??[]}: {})};
  }
  if(typeof operationId!=='string'||!idPattern.test(operationId))return error('invalid_request');
  const prior=active?.operation.operationId===operationId?active:load(receipt(operationId));
  if(prior){
   if(!visible(prior)||prior.operation.action!==action||JSON.stringify(prior.request)!==JSON.stringify(request))
    return error('conflict');
   return {ok:true,operation:prior.operation};
  }
  if(control(config)!=='managed')return error('handover_required');
  if(busy())return error('busy');
  if(delegated&&action==='restart'&&active?.operation.action==='restart'&&
    Date.now()-active.operation.updatedAt<60000)return error('cooldown');
  if(active)replacePrivate(receipt(active.operation.operationId),JSON.stringify(active));
  const createdAt=Date.now(),operation={operationId,action,channel:internal===true?'local':delegated?'web':'cli',scope:request.scope,phase:'accepted',step:'admission',
   createdAt,updatedAt:createdAt,deadline:createdAt+config.deadlineMs,elapsedMs:null,
   downtimeMs:null,rollback:null,duplicateWork:null,modelCalls:null,fullBackups:null};
  const row={uid:operator.uid,actor,source:delegated?'web':'cli',request,operation};
  row.binding=binding(row);
  save(row);
  work=Promise.resolve().then(()=>execute(row,config,handler)).catch(()=>{
   // Durable progress is mandatory. The nonterminal active row fences changes.
  }).finally(()=>{guard=undefined;retirement=undefined;work=undefined;});
  return {ok:true,operation};
 }
 return {dispatch,settle:()=>work,busy};
}
