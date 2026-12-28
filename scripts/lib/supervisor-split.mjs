import {sha256} from './artifacts.mjs';
import {releaseRequest} from './supervisor-deploy.mjs';
import {planAllowed} from './supervisor-patch.mjs';
import {pairResidents,previewPair,releasePlans,resident} from './supervisor-releases.mjs';
import {acceptLocalRoles,localRolesAccepted} from './supervisor-bootstrap.mjs';
import {applySplitIntent,readSplitResult} from './split-transition.mjs';

const names=['host','web'];
const stamp=value=>sha256(JSON.stringify(value));
const failed=reason=>({phase:'failed',reason});
const unknown=reason=>({phase:'unknown',reason});
const registered=(config,request,side)=>releasePlans(config).find(plan=>plan.role==='pair'&&plan.side===side&&
 plan.key===request.key&&plan.combinationSha256===request.planSha256);

async function observe({config,service,deadline}){
 const actual=await service.inspect(config,deadline),rows={};
 for(const name of names){
  const role=await resident(config,name,actual[name],deadline);
  if(!role)return;
  const status=await role.client.command({action:'settled-status'});
  if(status.current.pending||!status[name]?.ready)return;
  rows[name]={client:role.client,status};
 }
 const {host,web}=rows;
 if(!host.status.writer||!host.status.plugins?.policy||!web.status.browserIdentity?.id||
   config.scheduler&&actual.scheduler?.state!=='active')return;
 const owners={host:host.client,web:web.client};
 const stable=stamp([config.roles,config.bootstrap,config.requiredPatch,config.scheduler,actual.scheduler?.instanceId,
  ...names.map(name=>[actual[name].instanceId,actual[name].pid,actual[name].commit]),
  host.status.writer,host.status.plugins,web.status.browserIdentity.id]);
 return {actual,stable,owners,pair:pairResidents(host,web),rows};
}

function liveMember(row,name,target){
 const part=row.status[name];
 return part.ready===true&&part.activeDigest===target.digest&&part.version===target.version&&part.commit===target.commit;
}
async function check(context,decision,recovering){
 const {service,config,deadline,request,authorize,checkpoint}=context;
 const plan=registered(config,request,decision?.side);
 if(!decision||!plan||stamp(plan)!==decision.registration||!planAllowed(config,plan,request.commit))
  return unknown('registration_changed');
 const now=await observe(context);
 if(!now||now.stable!==decision.stable)return unknown('role_changed');
 const {calls,pins,targets}=decision;
 const result=await readSplitResult(now.owners,calls,pins);
 if(result.status!=='confirmed'){
  // Both original generations must be proved intact under the resident
  // locks. Any mixed state keeps the operation fence, even on reconnect.
  for(const name of names){
   const row=now.rows[name];
   if(stamp(row.status.current)!==decision.before[name])return unknown('mixed_roles');
   const status=await row.client.command({action:'result',operationId:calls[name].operationId});
   if(status.status!=='not_found')return unknown('mixed_roles');
  }
  return {...failed('not_applied'),intent:null};
 }
 const actualRoles={},generations={};
 for(const name of names){
  const row=now.rows[name];
  if(!liveMember(row,name,targets[name]))return unknown('member_unconfirmed');
  const {version,commit}=row.status[name];
  const generation=generations[name]=row.status.current.generation;
  actualRoles[name]={version,commit,generation};
 }
 const browser=now.rows.web.status.browserIdentity;
 actualRoles.browser={version:browser.version,commit:browser.commit,generation:generations.web};
 const facts={effective:true,actualRoles,generations,commit:request.commit,version:request.version,
  generation:Math.max(generations.host,generations.web),combination:request.planSha256};
 if(!recovering)checkpoint({...facts,step:'verify',intent:'readback'});
 const probe=await now.owners.host.command({action:'probe-business'});
 if(probe.owner!==now.rows.host.status.writer||probe.digest!==targets.host.digest)return unknown('writer_changed');
 for(const name of names)if(!await service.verifyBusiness(config,deadline,targets[name]))return unknown('member_probe');
 const after=await observe(context);
 if(!after||after.stable!==decision.stable||!names.every(name=>liveMember(after.rows[name],name,targets[name]))||
   (await readSplitResult(after.owners,calls,pins)).status!=='confirmed')return unknown('role_changed');
 if(config.bootstrap){
  if(recovering){
   if(!await localRolesAccepted(config,service,after.actual,deadline))return unknown('acceptance_unverified');
  }else{
   checkpoint({step:'acceptance',intent:'acceptance'});
   await acceptLocalRoles(config,service,deadline,authorize);
  }
 }
 return {...facts,phase:'succeeded',step:'signed',intent:null,...(decision.side==='active'?{rollback:'verified'}:{})};
}

export function splitAction(service,side){
 return {
  web:true,intentRequired:true,
  parse(input){
   const {webGeneration,...rest}=input,request=releaseRequest(rest);
   if(request.plugin!==null||!Number.isSafeInteger(webGeneration)||webGeneration<0||webGeneration>=Number.MAX_SAFE_INTEGER)
    throw Error('invalid_request');
   return {...request,webGeneration,scope:'pair'};
  },
  reconcile:context=>check({...context,service},context.privateLink?.split,true),
  async run(ctx){
   const context={...ctx,service};
   const {config,request,authorize,checkpoint}=context;
   const plan=registered(config,request,side);
   if(!plan||!planAllowed(config,plan,request.commit))return failed('not_registered');
   const observed=await observe(context);
   if(!observed)return failed('role_unavailable');
   const expected={host:request.generation,web:request.webGeneration};
   const calls={},before={};
   for(const name of names){
    const row=observed.rows[name],current=row.status.current;
    if(current.generation!==expected[name])return failed('generation_changed');
    if(side==='active'&&(current.group!==request.planSha256||current.side!=='target'||
      !current.operationId||stamp(await row.client.command({action:'result',operationId:current.operationId}))!==stamp(current)))
     return failed('rollback_source');
    before[name]=stamp(current);
    calls[name]={action:side==='target'?'activate':'rollback',side,plan:plan[name].key,
     operationId:request.operationId+'-'+name,expectedGeneration:expected[name],
     group:plan.key,expectedGroup:request.planSha256,expectedCombination:plan[name].combinationSha256};
   }
   const {preview,pins,targets}=await previewPair(plan,observed.pair);
   if(preview.status!=='eligible'||preview.commit!==request.commit||preview.version!==request.version)
    return failed('incompatible_pair');
   const split={side,registration:stamp(plan),stable:observed.stable,before,calls,pins,targets};
   authorize();
   checkpoint({intent:'pair',step:'decision',combination:request.planSha256},{split});
   await applySplitIntent(observed.owners,calls,pins,side,async name=>{
    const live=await observe(context);
    if(!live||live.stable!==split.stable||stamp(live.rows[name].status.current)!==before[name])
     throw Error('role_changed');
    const {pid,instanceId}=live.rows[name].status;
    authorize();
    checkpoint({step:'switch-'+name,intent:name,rolePid:pid,instanceId,generation:expected[name]});
    authorize();
   }).catch(()=>undefined);
   return check(context,split,false);
  },
 };
}
