import {planAllowed} from './supervisor-patch.mjs';
import {sha256} from './artifacts.mjs';
import {setTimeout as wait} from 'node:timers/promises';
import {rollbackRequest} from '../../dist/src/shared/release-rollback.js';
import {releasePlans,resident,preview} from './supervisor-releases.mjs';
import {roleClient} from './supervisor-role.mjs';

const failed=reason=>({phase:'failed',reason});
const unknown=reason=>({phase:'unknown',reason});
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const matches=(a,b)=>a?.commit===b.commit&&a.version===b.version;
const sameProcess=(a,b)=>a?.instanceId&&a.instanceId===b?.instanceId&&a.pid===b?.pid&&a.commit===b?.commit;

export function releaseRequest(input){
 const {action,...body}=input;
 if(!rollbackRequest(body))throw Error('invalid_request');
 const {generation,key,plugin,planSha256,version,commit}=body;
 return {generation,key,plugin,planSha256,version,commit};
}

async function observeBrowser({config,service,deadline},settled=false){
 const actual=await service.inspect(config,deadline);
 if(!actual.host?.healthy||!actual.host.instanceId||!actual.host.pid||
    actual.web?.state!=='active'||!actual.web.instanceId||!actual.web.pid||
    config.scheduler&&actual.scheduler?.state!=='active')return;
 const host=config.roles.host.socketPath?await resident(config,'host',actual.host,deadline):undefined;
 if(config.roles.host.socketPath&&(!host?.status.host?.ready||host.status.current.pending))return;
 // A broken public entrypoint must not disable the private recovery route.
 const client=roleClient(config,'web',deadline,actual.web.instanceId,actual.web.pid);
 const status=await client.command({action:settled?'settled-status':'status'});
 if(settled&&host)host.status=await host.client.command({action:'settled-status'});
 const view=status.browserIdentity;
 if(!digest(view?.id)||!digest(view.entrySha256)||!digest(view.appSha256)||
   status.current.pending||host?.status.current.pending||status.web&&!status.web.ready)return;
 return {actual,host:host?.status,web:{client,status}};
}

function unchanged(before,after){
 return after&&['host','web'].every(role=>sameProcess(before.actual[role],after.actual[role]))&&
  before.actual.scheduler?.instanceId===after.actual.scheduler?.instanceId&&
  before.host?.current.generation===after.host?.current.generation&&
  before.host?.host?.activeDigest===after.host?.host?.activeDigest&&
  before.web.status.web?.activeDigest===after.web.status.web?.activeDigest;
}

const browserMember=browser=>({id:'browser',digest:browser.id,version:browser.version});

function actualRoles({actual,host,web}){
 const identity=(row,generation)=>({version:row.version,commit:row.commit,generation});
 return {browser:identity(web.status.browserIdentity,web.status.current.generation),
  web:identity(web.status.web??actual.web,web.status.current.generation),
  host:identity(host?.host??actual.host,host?.current.generation??null),
  ...(actual.scheduler?{scheduler:identity(actual.scheduler,actual.scheduler.generation)}:{})};
}

// Evidence is frozen before dispatch. No private paths, sessions, live
// objects, or operator-supplied reconciliation parameters are retained.
function neighbors({actual,host,web}){
 return sha256(JSON.stringify([actual.host.instanceId,actual.host.pid,actual.host.commit,
  actual.web.instanceId,actual.web.pid,actual.web.commit,actual.scheduler?.instanceId,
  host?.current.generation,host?.host?.activeDigest,web.status.web?.activeDigest]));
}
const stamp=value=>sha256(JSON.stringify(value));
const site=config=>stamp([config.roles,config.scheduler,config.bootstrap,config.workspaceProbe,config.requiredPatch]);

async function reconcileBrowser({config,service,deadline,request,operation,privateLink},side){
 const {operationId,generation,planSha256}=request;
 const proof=privateLink?.browser;
 if(!proof||proof.site!==site(config)||proof.side!==side||operation.combination!==planSha256||
   !releasePlans(config).some(p=>p.role==='web'&&p.key===request.key&&p.side===side&&p.combinationSha256===planSha256))
  return;
 const client=roleClient(config,'web',deadline,operation.instanceId,operation.rolePid);
 const first=await client.command({action:'settled-status'});
 let result=await client.command({action:'result',operationId});
 if(first.current.pending){
  const pending=first.current.pending;
  if(result.status!=='pending'||pending.operationId!==operationId||pending.side!==side||
     pending.combination!==planSha256||pending.expectedGeneration!==generation)return;
  // Rebind only the pending owner's decision. RollingController.reconcile
  // compares loaded members against the sealed pair and never reactivates.
  result=await client.command({action:'reconcile',plan:request.key,operationId,
   expectedGeneration:generation,expectedCombination:planSha256,side});
 }
 const live=await observeBrowser({config,service,deadline},true);
 if(!live||neighbors(live)!==proof.neighbors)return;
 const {current,browserIdentity:browser}=live.web.status;
 if(['not_found','aborted'].includes(result.status)){
  if(operation.effective||stamp(current)!==proof.baseline||stamp(browser)!==stamp(proof.prior)||
    result.status==='aborted'&&(result.operationId!==operationId||result.generation!==generation||
     result.combination!==planSha256))return;
  return {...failed('not_applied'),actualRoles:actualRoles(live)};
 }
 if(result.status!=='active'||result.operationId!==operationId||result.side!==side||
   result.generation!==generation+1||result.commit!==request.commit||result.combination!==planSha256||
   stamp(current)!==stamp(result)||browser.id!==proof.target.id||!matches(browser,proof.target)||
   !await service.verifyBrowser(config,deadline,proof.prior,browser))return;
 const final=await observeBrowser({config,service,deadline},true);
 if(!final||!final.actual.web.healthy||neighbors(final)!==proof.neighbors||
   stamp(final.web.status.current)!==stamp(result)||stamp(final.web.status.browserIdentity)!==stamp(browser))return;
 if(config.bootstrap){
  const {localRolesAccepted}=await import('./supervisor-bootstrap.mjs');
  if(!await localRolesAccepted(config,service,final.actual,deadline))return;
 }
 return {phase:'succeeded',step:'signed',member:browserMember(browser),effective:true,generation:current.generation,actualRoles:actualRoles(final),
  version:browser.version,commit:browser.commit,...(side==='active'?{rollback:'verified'}:{})};
}

export async function switchBrowser(context,plan){
 const {service,config,request,deadline,checkpoint,authorize}=context;
 const {operationId,generation,planSha256}=request;
 const before=await observeBrowser(context);
 if(!before)return failed('role_unavailable');
 const {client,status}=before.web;
 if(status.current.generation!==generation)return failed('generation_changed');
 if(plan.side==='active'){
  // Resolve the original publication from the incumbent controller. Never
  // accept a browser-supplied source ID or disclose another operator's job.
  const originalOperationId=status.current.operationId;
  if(!originalOperationId||originalOperationId===operationId)return failed('rollback_source');
  const original=await client.command({action:'result',operationId:originalOperationId});
  if(![original,status.current].every(row=>row?.status==='active'&&row.side==='target'&&
    row.operationId===originalOperationId&&row.combination===planSha256&&row.generation===generation&&
    row.commit===status.browserIdentity.commit&&row.view===status.current.view&&row.sources===status.current.sources&&
    !row.pending&&!row.rolledBackPlugins))return failed('rollback_source');
  const previous=context.find(originalOperationId);
  checkpoint({step:'reverse-preview',...(previous?{originalOperationId}:{})},{originalOperationId});
 }
 const {receipt,preview:assessment,checks,browserTarget}=await preview(plan,before.web);
 if(assessment.status!=='eligible'||!matches(assessment,request)||!browserTarget||
   browserTarget.commit.length!==40||browserTarget.version==='unknown'||
   assessment.paths.length!==1||assessment.paths[0]!=='assets'||
   !checks.length||checks.some(check=>check.status!=='passed'||check.name==='unknown'))
  return failed('preview_changed');
 const latest=await observeBrowser(context);
 if(!unchanged(before,latest)||latest.web.status.current.generation!==generation||
   latest.web.status.browserIdentity.id!==status.browserIdentity.id)return failed('role_changed');
 const command={action:plan.side==='target'?'activate':'rollback',plan:plan.key,operationId,
  side:plan.side,expectedGeneration:generation,expectedCombination:planSha256};
 authorize();
 checkpoint({step:'switch',intent:'web',before:actualRoles(before),generation,combination:planSha256,
  instanceId:status.instanceId,rolePid:status.pid,recordSha256:receipt.recordSha256},
  {browser:{site:site(config),prior:status.browserIdentity,target:browserTarget,baseline:stamp(status.current),
    neighbors:neighbors(before),side:plan.side}});
 authorize();
 // A dropped acknowledgement is not permission to publish a second time.
 await client.command(command).catch(()=>undefined);
 const result=await client.command({action:'result',operationId});
 const effective=await observeBrowser(context);
 if(!unchanged(before,effective))return unknown('role_changed');
 const current=effective.web.status.current;
 if(![result,current].every(row=>row?.operationId===operationId&&row.status==='active'&&
    row.generation===generation+1&&row.combination===planSha256&&row.side===plan.side&&
    row.commit===request.commit&&!row.pending))return unknown('switch_unconfirmed');
 const browser=effective.web.status.browserIdentity;
 if(!matches(browser,browserTarget)||browser.id!==browserTarget.id||browser.id===status.browserIdentity.id)return unknown('browser_changed');
 checkpoint({step:'verify',intent:'readback',actualRoles:actualRoles(effective),generation:current.generation,
  commit:browser.commit,version:browser.version,effective:true});
 if(!await service.verifyBrowser(config,deadline,status.browserIdentity,browser))return unknown('entry_unverified');
 const final=await observeBrowser(context);
 if(!unchanged(effective,final)||!final.actual.web.healthy||final.web.status.browserIdentity.id!==browser.id||
   final.web.status.current.operationId!==operationId)return unknown('role_changed');
 if(config.bootstrap){
  checkpoint({step:'acceptance',intent:'acceptance'});
  const {acceptLocalRoles}=await import('./supervisor-bootstrap.mjs');
  await acceptLocalRoles(config,service,deadline,authorize);
 }
 return {phase:'succeeded',intent:null,step:'signed',member:browserMember(browser),actualRoles:actualRoles(final),
  ...(plan.side==='active'?{rollback:'verified'}:{})};
}

const targetHandlers={assets:switchBrowser};
export function deployAction(service,side='target'){
 return {
  web:true,intentRequired:true,
  reconcile:context=>reconcileBrowser({...context,service},side),
  parse(input){
   const request=releaseRequest(input);
   if(request.plugin!==null)throw Error('invalid_request');
   return {...request,scope:'browser'};
  },
  async run(context){
   const {config,request,deadline,authorize,checkpoint}=context;
   const plan=releasePlans(config).find(p=>p.key===request.key&&p.side===side&&
    p.combinationSha256===request.planSha256);
   if(!plan||plan.role!=='web')return failed('not_registered');
   if(!planAllowed(config,plan,request.commit))return failed('patch_required');
   const handler=targetHandlers.assets;
   // Wait only before an intent is recorded. Never retry a switching command.
   while(Date.now()<deadline){
    authorize();
    const result=await handler({...context,service},plan);
    if(result.reason!=='role_unavailable')return result;
    checkpoint({step:'await_role',reason:'role_unavailable'});
    await wait(Math.max(0,Math.min(500,deadline-Date.now())));
   }
   return failed('deadline');
  },
 };
}
