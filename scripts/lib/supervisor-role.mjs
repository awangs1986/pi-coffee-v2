import {randomUUID} from 'node:crypto';
import {sha256} from './artifacts.mjs';
import {MaintenanceGate} from '../../dist/src/shared/maintenance.js';
import {supervisorRequest,controlSocket} from './supervisor-client.mjs';
import {listen} from './supervisor-transport.mjs';
import {backupPeerFrames} from '../../dist/src/host/backup-peer-client.js';
import {normalizeUsername} from '../../dist/src/shared/identity.js';

const key=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);
const digest=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
function allowed(command){
 const {action,operationId,expectedGeneration,expectedCombination,plan,side}=command;
 const only=(...fields)=>Object.keys(command).every(k=>k==='action'||fields.includes(k));
 if(['status','backup-status','settled-status','maintenance-work','probe-business'].includes(action))return only();
 if(action==='interrupt-managed')return only('operationId','expectedGeneration','expectedQueues','expectedTurns')&&
  key(operationId)&&Number.isSafeInteger(expectedGeneration)&&expectedGeneration>0&&
  digest(command.expectedTurns)&&digest(command.expectedQueues);
 if(action==='probe-plugin')return only('plugin')&&['runner.inspect','desktop-runner'].includes(command.plugin);
 if(action==='revoke-tools'||action==='revocation-status')
  return only('plan','challenge','user','taskId','operationId')&&key(plan)&&key(command.challenge)&&
   (command.user===null||typeof command.user==='string'&&normalizeUsername(command.user)===command.user)&&
   typeof command.taskId==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(command.taskId)&&
   (action==='revoke-tools'?key(operationId):operationId===undefined);
 if(action==='executor-result')return only('operationId')&&key(operationId);
 if(action==='executor-identity')return only('user','taskId');
 if(action==='executor-preflight')return only('user','taskId','owner')&&digest(command.owner);
 if(action==='roll-executor'||action==='executor-profiles'){
  const fields=['engine','plan','profile','fallback','expectedCombination','expectedGeneration'];
  if(!['pi','codex'].includes(command.engine)||!key(plan)||!key(command.profile)||!key(command.fallback)||
     !digest(expectedCombination)||!Number.isSafeInteger(expectedGeneration)||expectedGeneration<=0)return false;
  if(action==='executor-profiles')return only(...fields);
  return only(...fields,'user','taskId','owner','operationId','deadline','expectedProfiles')&&
   digest(command.expectedProfiles)&&digest(command.owner)&&key(operationId)&&Number.isSafeInteger(command.deadline);
 }
 if(action==='upgrade-plugin'&&(!command.plugin||!digest(command.expectedPolicy)))return false;
 if(action==='result')return only('operationId')&&key(operationId);
 if(!['preview','activate','rollback','reconcile','upgrade-plugin'].includes(action)||
   !only('operationId','plan','expectedPolicy','expectedCombination','expectedGeneration','side','plugin','group','expectedGroup')||
   !key(plan)||!digest(expectedCombination)||!Number.isSafeInteger(expectedGeneration)||expectedGeneration<0||
   (action==='preview'?operationId!==undefined:!key(operationId))||
   !['active','target'].includes(side)||action==='activate'&&side!=='target'||action==='rollback'&&side!=='active')
  return false;
 if(command.plugin!==undefined&&!['runner.inspect','desktop-runner'].includes(command.plugin))return false;
 return command.group===undefined?command.expectedGroup===undefined:key(command.group)&&digest(command.expectedGroup);
}

// The resident owns its own ledger, launch context and services. Losing the
// control channel never closes a resident or permits a blind command replay.
export async function listenRole({owner,role,socketPath,supervisorUid,supervisorSocket=controlSocket}){
 if(!['host','web'].includes(role)||!Number.isSafeInteger(supervisorUid)||supervisorUid<0)
  throw Error('invalid_role_control');
 const gate=new MaintenanceGate(process.env.PI_COFFEE_MAINTENANCE_FILE);
 let pending=Promise.resolve();
 const instanceId=process.env.INVOCATION_ID??randomUUID().replaceAll('-','');
 return listen(socketPath,async(uid,input)=>{
  const {command}=input;
  if(uid!==supervisorUid||input.role!==role||!allowed(command)||role!=='host'&&command.action.includes('executor')||
    (command.action!=='status'||input.instanceId!==undefined)&&input.instanceId!==instanceId)
   throw Error('refused');
  const guard=async()=>{
   if(gate.blocked())return false;
   const {operationId,expectedGeneration,expectedCombination,plan}=command;
   const decision=await supervisorRequest(supervisorSocket,{action:'release-guard',operationId,role,
    expectedGeneration,expectedCombination,plan,instanceId,
    ...(command.action==='roll-executor'?{executorCommand:sha256(JSON.stringify(command))}:{})},supervisorUid);
   return decision.ok===true&&!gate.blocked();
  };
  let value;
  if(command.action==='revoke-tools'||command.action==='revocation-status'){
   if(role!=='host')throw Error('refused');
   const {action,user,taskId,challenge}=command;
   const check=async stage=>{
    if(gate.blocked())return false;
    const result=await supervisorRequest(supervisorSocket,{action:'revocation-guard',instanceId,
     challenge,stage,commandHash:sha256(JSON.stringify(command))},supervisorUid);
    return result.ok===true&&!gate.blocked();
   };
   if(!await check('dispatch'))throw Error('refused');
   // Keep the legacy owner protocol closed. Only the Host may look up the
   // actual task, and it checks authority again immediately before revoking.
   value=await owner.command({action,user,taskId},()=>check('commit'));
   return {ok:true,role,instanceId,pid:process.pid,value};
  }
  if(['maintenance-work','interrupt-managed'].includes(command.action)){
   if(role!=='host')throw Error('refused');
   const prior=gate.read();
   if(!prior)throw Error('missing_gate');
   const work=await owner.command(command);
   const current=gate.read();
   if(!current||prior.generation!==current.generation||prior.operationId!==current.operationId)
    throw Error('gate_changed');
   return {ok:true,role,instanceId,pid:process.pid,value:{...work,generation:current.generation,operationId:current.operationId}};
  }
  if(['status','result','backup-status'].includes(command.action))value=await owner.command(command);
  else{
   const task=pending.then(()=>owner.command(command,guard));
   pending=task.catch(()=>{});
   value=await task;
  }
  if(command.action==='settled-status'&&gate.blocked())throw Error('maintenance');
  if(['status','settled-status'].includes(command.action)&&role==='web'){
   const build=owner.services.browser.current(),{id,commit,version}=build;
   value.browserIdentity={id,commit,version,entrySha256:sha256(build.read('index.html').body),
    appSha256:sha256(build.read('app.js').body)};
  }
  return {ok:true,role,instanceId,pid:process.pid,value};
 },240000);
}

export function roleClient(config,role,deadline,expectedInstanceId,expectedPid){
 const {socketPath:socket,uid:serviceUid}=config.roles[role];
 let instanceId=expectedInstanceId;
 async function command(input){
  if(!instanceId&&input.action!=='status')await command({action:'status'});
  const timeoutMs=deadline-Date.now();
  if(timeoutMs<=0)throw Error('deadline');
  const request={role,instanceId,command:input};
  for await(const row of backupPeerFrames({socket,serviceUid,servicePid:expectedPid,request,timeoutMs,maxBytes:131072})){
   if(!row?.ok||row.role!==role||!key(row.instanceId)||instanceId&&row.instanceId!==instanceId||
    expectedPid!==undefined&&row.pid!==expectedPid)break;
   instanceId=row.instanceId;
   return ['status','settled-status'].includes(input.action)?{...row.value,role,instanceId,pid:row.pid}:row.value;
  }
  throw Error('role_unavailable');
 }
 return {command};
}
