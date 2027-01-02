import {acquireFileLease} from '../../dist/src/host/linux-file-lease.js';
// Private operator adapter for a single resident all-role service. No TCP
// management route, no browser-supplied package, no Agent-selected scope.
import {join,dirname,isAbsolute} from 'node:path';
import {lstat} from 'node:fs/promises';
import {WebBusinessController} from '../../dist/src/web/business-controller.js';
import {HostBusinessController} from '../../dist/src/host/business-controller.js';
import {ToolReleases} from '../../dist/src/host/tool-registry/releases.js';
import {DesktopReleases} from '../../dist/src/host/tool-registry/desktop-releases.js';
import {privateDir,readJson,exists,durableJson} from '../../dist/src/host/restore-files.js';
import {MaintenanceGate} from '../../dist/src/shared/maintenance.js';
import {RollingController,matches,materializeGroup,remainingBytes} from './rolling-controller.mjs';
import {qualifyCombination} from './release-combination.mjs';
import {groupIdentity,resolveSplit,splitGroup} from './split-contract.mjs';
import * as members from './release-members.mjs';
import {executorOperator} from './executor-operator.mjs';
export {executorOperator};

export function previewEvidence(qualification){
 const {status,version,commit,combinationSha256,recordSha256,checks}=qualification;
 const group=splitGroup(qualification);
 const joint=group?{commit:group.commit,version:group.version,status:group.status,
  combinationSha256:group.combinationSha256,recordSha256:group.recordSha256}:undefined;
 return {receipt:{status,version,commit,combinationSha256,recordSha256},checks,joint};
}
import {sha256} from './artifacts.mjs';
import {localStartup,stageStartup,stagedIdentity,startupHandoff} from './resident-startup.mjs';

// The operator must explicitly name a verified Host scope. Only a literal
// null selects the legacy default, which requireUser deployments reject.
export async function operatorRevoke(host,input,guard){
 const {action,user,taskId}=input;
 if(!['revoke-tools','revocation-status'].includes(action)||Object.keys(input).length!==3||!Object.hasOwn(input,'user')||
    !(user===null||typeof user==='string'&&user.length>0)||
    typeof taskId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(taskId))throw Error('Invalid revocation');
 const observe=action==='revocation-status';
 const state=observe?await host.ownedToolActivity(user??undefined,taskId):await host.revokeOwnedTools(user??undefined,taskId,guard);
 return {status:state.unknown?'unknown':state.revoking||state.inFlight||state.unresolved?'pending':
   state.revoked?'revoked':observe?'not_revoked':'unknown',
  inFlight:state.inFlight,unresolved:state.unresolved};
}

export async function observeGroup({web,host,tools}){
 if(web){
  const decision=await web.decide({scope:'identity:0',method:'GET',path:'/api/workspace'});
  if(!decision.forward)return false;
 }
 const lease=host.acquire();
 try{await lease.admit({kind:'create',workspace:'chat',engine:'pi',imageCount:0});}
 finally{lease.release();}
 const reader=tools.reader();
 if(reader){
  try{if(!await reader.inspect({purpose:'testing',platform:'windows'}))return false;}
  finally{reader.release();}
 }
 return true;
}

// Reconstruct from the original READY pair. No command or ledger entry can
// provide replacement package paths or introduce a third implementation.
export function restoredSelection(receipt,current){
 if(!current)return {side:'active',rolledBackPlugins:[]};
 const mixed=current.rolledBackPlugins!==undefined;
 if(current.pending||current.status!=='active'||!Number.isSafeInteger(current.generation)||current.generation<1||
    mixed&&(!current.rolledBackPlugins?.length||current.side!=='target'||current.combination!==receipt.combinationSha256))
  throw Error('Existing deployment requires reconciliation');
 const side=mixed||current.view===sha256(JSON.stringify(receipt.scope.target))?'target':'active';
 if(current.group!==undefined&&(!splitGroup(receipt)||current.groupView!==groupIdentity(receipt,side).groupView))
  throw Error('Existing split deployment requires reconciliation');
 const rolledBackPlugins=mixed?current.rolledBackPlugins:[];
 const {view,selection}=materializeGroup(receipt,side,rolledBackPlugins);
 if(!selection||current.commit!==view.commit||current.view!==sha256(JSON.stringify(view))||
    current.sources!==sha256(JSON.stringify(selection)))throw Error('Existing deployment requires reconciliation');
 return {side,rolledBackPlugins};
}

export async function primeGroup(controllers,receipt,options,side,rolledBackPlugins=[],hostOnly=false,restoring=false){
 const {view,selection,sourceSide}=materializeGroup(receipt,side,rolledBackPlugins);
 for(const kind of hostOnly?['business']:['browser','web-handler','business']){
  if(!Object.values(view.parts).some(part=>part.kind===kind))throw Error('Missing resident release member');
 }
 const prepared=[];
 try{
  for(const key of Object.keys(view.parts))
   prepared.push(await members.prepareMember(controllers,receipt,options,key,sourceSide(key),restoring?'restore':true));
  for(const member of prepared)member.assertReady();
  for(const member of prepared)member.activate();
  if(!matches(controllers,members,view,selection)||!await observeGroup(controllers))throw Error('Initial readback failed');
 }finally{await Promise.allSettled(prepared.map(member=>member.discard()));}
}

export async function readPrivatePlan(path){
 if(!isAbsolute(path))throw Error('Absolute plan path required');
 await privateDir(dirname(path));
 const info=await lstat(path);
 if((info.mode&0o077)||!info.isFile())throw Error('Unsafe release plan');
 const value=await readJson(path),now=await lstat(path);
 if(now.dev!==info.dev||now.ino!==info.ino||now.ctimeMs!==info.ctimeMs)throw Error('Release plan changed');
 return value;
}

export async function claimReleaseOwner(root){
 await privateDir(root,true);
 const lease=acquireFileLease(join(root,'resident.lock'),'exclusive');
 if(!lease)throw Error('Release already owned');
 return lease;
}

export async function loadSealed(plans,key,readRemote){
 if(typeof key!=='string'||!/^[a-zA-Z0-9_-]{1,96}$/.test(key))throw Error('Invalid plan key');
 const options={...await readPrivatePlan(join(plans,key+'.json')),mode:'status'};
 const receipt=await qualifyCombination(options,readRemote);
 if(receipt.status!=='READY')throw Error('Combination not READY');
 return {receipt,options};
}

export async function rollingOwner(config,resolve=(key,group)=>loadSealed(group?config.groups:config.plans,key)){
 const lease=await claimReleaseOwner(config.root);
 try{return await openOwner(config,lease,resolve);}
 catch(error){lease.release();throw error;}
}

async function openOwner({root,minimumBytes,initial,plans,desktop,role='all',mishu,bootstrap},lease,resolve){
 const hostOnly=role==='host';
 await privateDir(root,true);
 if(!bootstrap)await privateDir(plans);
 if(!Number.isSafeInteger(minimumBytes)||minimumBytes<1||await remainingBytes(root)<minimumBytes)
  throw Error('Insufficient deployment space');
 async function readyPlan(key,input){
  const plan=await resolve(key);
  return validate(await resolveSplit(plan,role,resolve,input));
 }
 function validate({receipt,options}){
  if(hostOnly)for(const view of [receipt.scope.active,receipt.scope.target]){
   const parts=Object.values(view.parts);
   if(parts.filter(p=>p.kind==='business').length!==1||parts.some(p=>!['business','plugin'].includes(p.kind)))
    throw Error('Unsupported independent Host member');
  }
  return {receipt,options:{...options,desktop}};
 }
 const file=join(root,'active.json');
 let current=await exists(file)?await readJson(file):undefined;
 // A new, separately installed unit may prime its exact READY target only
 // during the protected cold selection. A normal boot cannot take this path.
 const gate=hostOnly&&bootstrap?.coldCommit&&process.env.PI_COFFEE_SUPERVISOR_GATE==='1'?
  new MaintenanceGate(process.env.PI_COFFEE_MAINTENANCE_FILE,true).read():undefined;
 const cold=gate?.phase==='switching'&&gate.old!==gate.target&&gate.target===bootstrap.coldCommit&&gate.deadline>Date.now();
 const {receipt,options}=bootstrap&&!cold?validate(await localStartup(root,role,bootstrap,current)):await readyPlan(initial);
 if(cold){
  if(receipt.commit!==gate.target||receipt.combinationSha256!==bootstrap.coldCombination||
     current&&(current.pending||current.status!=='active'||current.commit!==gate.target))
   throw Error('Unauthorized cold selection');
  const {view,selection}=materializeGroup(receipt,'target');
  current??={status:'active',generation:1,side:'target',commit:view.commit,
   combination:receipt.combinationSha256,view:sha256(JSON.stringify(view)),
   sources:sha256(JSON.stringify(selection)),...groupIdentity(receipt,'target')};
 }
 const {side,rolledBackPlugins}=restoredSelection(receipt,current);
 const controllers={web:hostOnly?undefined:new WebBusinessController(['pi','codex']),host:new HostBusinessController(),tools:new ToolReleases()};
 if(receipt.scope[side].parts['desktop-runner'])controllers.desktop=new DesktopReleases();
 let closing;
 const close=async()=>closing??=Promise.all([controllers.web?.close(),controllers.host.close(),controllers.tools.close(),controllers.desktop?.shutdown()]).finally(()=>lease.release());
 const {retainBrowser,restoreBrowsers}=await import('./browser-retention.mjs');
 try{
  // Only an accepted local startup proof (including generation zero) or
  // the exact active ledger can restore a selection. A cold switch cannot.
  const restoring=!cold&&!!(bootstrap||current);
  await primeGroup(controllers,receipt,options,side,rolledBackPlugins,hostOnly,restoring);
  if(cold&&!await exists(file))await durableJson(file,current);
  if(hostOnly&&(!bootstrap||cold))await stageStartup(root,role,receipt,options,current);
  const live=materializeGroup(receipt,side,rolledBackPlugins).view;
  if(!hostOnly){
   await restoreBrowsers(root,controllers.browser,live);
   await retainBrowser(root,controllers.browser,live);
  }
  lease.assertHeld();
 }
 catch(error){await close();throw error;}
 let control,hostOwner,executor,coreRelease,readBackup;
 function writerIdentity(){
  if(!control)return null;
  control.data.assertHeld();
  const value=control.data.observe();
  if(value.writer!=='held'||value.recovery!=='idle'||!value.ownerEpoch||!value.mount)return null;
  return sha256(JSON.stringify([value.ownerEpoch,value.mount,value.format]));
 }
 function pluginSelection(){
  const values={};
  for(const [id,source] of [['runner.inspect',controllers.tools],['desktop-runner',controllers.desktop]]){
   const current=source?.current(id);
   if(!current)continue;
   const {version,digest}=current;
   values[id]={id,version,digest,ready:source.observe(current)?.state==='active'};
  }
  let policy;
  try{policy=hostOwner?.managedPluginPolicy?.();}catch{/* Unavailable masks prevent publication. */}
  return {values,policy:policy?sha256(JSON.stringify(policy)):null};
 }
 async function probePlugin(id){
  const before=pluginSelection(),selected=before.values[id];
  if(!before.policy||!selected?.ready)throw Error('Unavailable plugin');
  if(id==='runner.inspect'){
   const reader=controllers.tools.reader();
   try{
    if(reader?.digest!==selected.digest||!await reader.inspect({purpose:'testing',platform:'windows'}))
     throw Error('Reader not available');
   }finally{reader?.release();}
  }else if(id!=='desktop-runner')throw Error('Unsupported plugin');
  // The desktop adapter has already verified the loaded provider contract.
  // No desktop command, device operation or assignment is generated here.
  if(JSON.stringify(before)!==JSON.stringify(pluginSelection()))throw Error('Plugin changed');
  return selected;
 }
 return {
  services:{...controllers,role,close,desktopRoot:desktop?.root,automaticHandoff:hostOnly?startupHandoff(bootstrap):undefined,
   verifyPersonalVolume:hostOnly&&bootstrap?.personalVolume===true,async ready({data,host,backupStatus}){
   readBackup=backupStatus;
   hostOwner=host;
   data.assertHeld();
   const incumbent={...data,assertHeld(){lease.assertHeld();data.assertHeld();}};
   control=new RollingController({root,controllers,data:incumbent,members,minimumBytes,
    initialGroup:groupIdentity(receipt,side),probe:()=>observeGroup(controllers)});
   if(mishu){
    const {mishuRelease}=await import('./mishu-release.mjs');
    try{coreRelease=await mishuRelease({root,pair:mishu,host,control});}
    catch{console.error('MISHU release requires reconciliation');host.suspendMishuCore();}
   }
   executor=executorOperator({root,host,control,assertHeld:()=>incumbent.assertHeld(),async resolve(plan,profile){
    const {receipt,options}=await readyPlan(plan);
    const spec=await readPrivatePlan(join(plans,profile+'.executor.json'));
    const {qualifiedExecutor}=await import('./executor-artifact.mjs');
    const release=await qualifiedExecutor(receipt,options,spec);
    const {active,target}=receipt.scope;
    if(spec.commit!==active.commit&&spec.commit!==target.commit)throw Error('Unexpected executor source');
    const counterpart=spec.commit===active.commit?target.commit:active.commit;
    return {release,combination:receipt.combinationSha256,commit:spec.commit,counterpart,
     side:spec.commit===active.commit?'active':'target'};
   }});
  }},
  // Trusted in-process only. Neither the operator JSON command schema nor
  // an Agent can construct a replacement, credentials, or a writer proof.
  async consumeRollback({directory,operationId,operators,authorize,inspect,verify}){
   lease.assertHeld();
   if(!control||closing)throw Error('Owner unavailable');
   const {consumeRollback}=await import('./release-rollback.mjs');
   return consumeRollback({directory,operationId,operators,authorize,inspect,verify,
    controller:control,resolve:async key=>{
     const plan=await readyPlan(key);
     if(splitGroup(plan.receipt))throw Error('Use split rollback');
     return plan;
    }});
  },
  drainExecutor(target,replacement){
   lease.assertHeld();
   if(!hostOwner||closing)throw Error('Owner unavailable');
   return hostOwner.drainExecutor(target,replacement);
  },
  async command(input,guard){
   lease.assertHeld();
   if(!control||closing)throw Error('Owner unavailable');
   if(input.action?.startsWith('mishu-')&&coreRelease)return coreRelease(input);
   if(input.action==='probe-business'&&hostOnly){
    const owner=writerIdentity();
    if(!owner)throw Error('Missing writer');
    const reader=controllers.host.acquire();
    try{
     for(const engine of ['pi','codex'])
      await reader.admit({kind:'create',workspace:'chat',engine,imageCount:0});
     if(owner!==writerIdentity())throw Error('Writer changed');
     return {owner,digest:reader.digest};
    }finally{reader.release();}
   }
   if(input.action==='probe-plugin'&&hostOnly)return probePlugin(input.plugin);
   if(input.action==='backup-status'&&hostOnly)return await readBackup?.()??{source:'unknown'};
   if(['maintenance-work','interrupt-managed'].includes(input.action)){
    const work=await hostOwner.maintenanceWork(input.action==='interrupt-managed'?{
     operationId:input.operationId,generation:input.expectedGeneration,turns:input.expectedTurns,queues:input.expectedQueues}:undefined);
    const data=control.data.observe();
    return {...work,format:data.format,writes:work.writes||data.writer!=='held'||data.recovery!=='idle'||data.checkpoint!=='idle'};
   }
   if(['executor-identity','executor-profiles','executor-preflight','drain-executor','executor-result','cancel-drain','restore-executor','roll-executor'].includes(input.action))return executor(input,guard);
   if(input.action==='revoke-tools'&&guard){
    const writer=writerIdentity();
    if(!writer)throw Error('Missing writer');
    return operatorRevoke(hostOwner,input,async()=>await guard()&&!closing&&writerIdentity()===writer);
   }
   if(input.action==='revoke-tools'||input.action==='revocation-status')return operatorRevoke(hostOwner,input);
   if(input.action==='settled-status')return control.lock(async lock=>{
    const status=await this.command({action:'status'});
    lock.assertHeld();
    return status;
   });
   if(input.action==='status')return {writer:writerIdentity(),plugins:pluginSelection(),current:await control.status(),startup:await stagedIdentity(root,role,await control.status()),web:controllers.web?.observe(),
    webDraining:controllers.web?.draining(),executors:hostOwner.retiringExecutors(),
    tools:controllers.tools.draining(),desktop:controllers.desktop?.draining(),host:controllers.host.observe(),browser:controllers.browser?.current().id};
   if(input.action==='result')return await control.result(input.operationId)??{status:'not_found'};
   if(!['preview','activate','upgrade-plugin','rollback','reconcile'].includes(input.action))throw Error('Unknown release action');
   const plan=await readyPlan(input.plan,input);
   if(input.action==='preview'){
    const {scope}=plan.receipt;
    const view=scope[input.side??'target'];
    const plugins={};
    for(const id of ['runner.inspect','desktop-runner']){
     const part=view.parts[id];
     if(part?.kind==='plugin')plugins[id]={id,version:part.version,digest:part.digest};
    }
    const key=Object.keys(view.parts).find(name=>view.parts[name].kind==='business');
    const source=key&&scope.selection[input.side??'target'][key];
    if(hostOnly&&(!source||source.files?.length!==1||source.files[0]!=='dist/src/host/business.js'))
     return {status:'maintenance',reasons:['maintenance_required']};
    const businessTarget=source?{id:'host',key,commit:source.commit,version:scope.releases[source.commit].version,
     digest:view.parts[key].digest}:undefined;
    return {...await control.preview({...plan,expectedGeneration:input.expectedGeneration,side:input.side,plugin:input.plugin}),
     ...previewEvidence(plan.receipt),plugins,businessTarget};
   }
   if(input.action==='rollback'&&input.plugin&&guard){
    const before=pluginSelection().policy;
    return control.applyRollback({...plan,operationId:input.operationId,expectedGeneration:input.expectedGeneration,
     side:'active',plugin:input.plugin},async()=>before&&before===input.expectedPolicy&&await guard()&&pluginSelection().policy===before);
   }
   if(input.action==='upgrade-plugin'){
    if(input.expectedCombination!==plan.receipt.combinationSha256)throw Error('Preview the plugin upgrade first');
    const before=pluginSelection().policy;
    const authorized=guard?async()=>before&&before===input.expectedPolicy&&await guard()&&pluginSelection().policy===before:undefined;
    return control.upgradePlugin({...plan,operationId:input.operationId,expectedGeneration:input.expectedGeneration},input.plugin,authorized);
   }
   if(input.action==='reconcile')return control.reconcile({...plan,operationId:input.operationId,
    expectedGeneration:input.expectedGeneration,side:input.side,plugin:input.plugin});
   return control.apply({...plan,operationId:input.operationId,expectedGeneration:input.expectedGeneration,
    side:input.action==='activate'?'target':'active',plugin:input.plugin},guard);
  },
 };
}
