import {planAllowed} from './supervisor-patch.mjs';
import {sha256} from './artifacts.mjs';
import {releaseRequest} from './supervisor-deploy.mjs';
import {preview,releasePlans,resident} from './supervisor-releases.mjs';
import {acceptLocalRoles,localRolesAccepted} from './supervisor-bootstrap.mjs';

const hash=value=>sha256(JSON.stringify(value));
const failed=reason=>({phase:'failed',reason});
const unknown=reason=>({phase:'unknown',reason});
const validDigest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const toolIds=['runner.inspect','desktop-runner'];
const site=config=>hash([config.roles,config.scheduler,config.bootstrap,config.requiredPatch]);

// Bind the unchanged listeners and implementations as well as the selected
// member. Reference counts may change while operations are in flight.
async function snapshot(context,profile,settled=false){
 const {service,config,deadline,request}=context;
 const actual=await service.inspect(config,deadline),roles={},pins={};
 const facts={};
 for(const name of ['host','web']){
  const row=actual[name];
  if(!row?.healthy||!row.instanceId||!row.pid||row.state!=='active')return;
  const role=config.roles[name].socketPath?await resident(config,name,row,deadline):undefined;
  if(!role&&(config.roles[name].socketPath||profile.role===name))return;
  if(settled&&role)role.status=await role.client.command({action:'settled-status'});
  const status=role?.status,part=status?.[name];
  if(status?.current.pending||part&&!part.ready)return;
  roles[name]=role;
  pins[name]=[row.instanceId,row.pid,row.commit,profile.role===name?null:status?.current.generation,
   profile.scope===name?null:part?.activeDigest,status?.browserIdentity?.id];
  facts[name]={commit:part?.commit??row.commit,version:part?.version??row.version,
   generation:status?.current.generation??null};
  if(status?.browserIdentity)facts.browser={commit:status.browserIdentity.commit,
   version:status.browserIdentity.version,generation:status.current.generation};
 }
 if(config.scheduler){
  if(actual.scheduler?.state!=='active'||!actual.scheduler.instanceId)return;
  pins.scheduler=actual.scheduler.instanceId;
  const {version,commit,generation}=actual.scheduler;
  facts.scheduler={version,commit,generation};
 }
 const plugins=roles.host?.status.plugins;
 if(roles.host&&(!validDigest(plugins?.policy)||!validDigest(roles.host.status.writer)))return;
 pins.writer=roles.host?.status.writer;
 if(plugins){
  pins.policy=plugins.policy;
  pins.others=toolIds.filter(key=>key!==request.plugin).map(key=>plugins.values[key]);
 }
 const target=roles[profile.role],current=target.status.current;
 return {target,current,neighbors:hash(pins),actual,actualRoles:facts,plugins};
}

function installed(member){
 return member?.ready===true&&validDigest(member.digest)&&typeof member.version==='string';
}
const same=(left,right)=>left?.id===right.id&&left?.digest===right.digest&&left?.version===right.version&&left?.commit===right.commit;

const toolProfile={
 role:'host',path:'plugin',scope:'plugin',side:'target',action:'upgrade-plugin',
 accepts:request=>toolIds.includes(request.plugin),
 selection:(view,request)=>view.plugins.values[request.plugin],
 expected:(assessment)=>assessment.pluginTarget,
 extra:(before,request)=>({plugin:request.plugin,expectedPolicy:before.plugins.policy}),
 async probe(after,proof){
  const result=await after.target.client.command({action:'probe-plugin',plugin:proof.target.id});
  return installed(result)&&same(result,proof.target);
 },
};

export function webBusinessAction(service,side,role='web'){
 return memberAction(service,{
  role,path:role==='web'?'web':'business',scope:role,side,action:side==='target'?'activate':'rollback',
  accepts:request=>request.plugin===null,extra:()=>({}),
  selection(view){
   const business=view.target.status[role];
   return business&&{id:role,digest:business.activeDigest,version:business.version,
    commit:business.commit,ready:business.ready};
  },
  expected:assessment=>assessment.businessTarget,
  async probe(after,proof,context){
   if(role==='host'){
    const observed=await after.target.client.command({action:'probe-business'});
    if(observed.owner!==after.target.status.writer||observed.digest!==proof.target.digest)return false;
   }
   return service.verifyBusiness(context.config,context.deadline,proof.target);
  },
 });
}

export function rollbackPluginAction(service){
 return memberAction(service,{...toolProfile,side:'active',action:'rollback'});
}

function registered(config,request,profile){
 return releasePlans(config).find(p=>p.key===request.key&&p.side===profile.side&&p.role===profile.role&&
  p.combinationSha256===request.planSha256&&(p.plugin??null)===request.plugin);
}

async function readback(context,profile,proof,recovering){
 const {config,service,request,deadline,authorize,checkpoint}=context;
 const {operationId,generation,planSha256}=request;
 if(!proof||proof.site!==site(config)||!registered(config,request,profile))return unknown('registration_changed');
 const after=await snapshot(context,profile,true);
 if(!after||after.neighbors!==proof.neighbors)return unknown('role_changed');
 const result=await after.target.client.command({action:'result',operationId});
 const selected=profile.selection(after,request);
 if(['aborted','not_found'].includes(result.status)&&hash(after.current)===proof.baseline&&
   installed(selected)&&same(selected,proof.prior)&&!context.operation?.effective)
  return {...failed('not_applied'),intent:null};
 const partial=profile.side==='active'&&profile.path==='plugin'&&result.side==='target'&&
   Array.isArray(result.rolledBackPlugins)&&result.rolledBackPlugins.includes(request.plugin)&&
   hash(result.rolledBackPlugins)===hash(proof.restored);
 if(result.status!=='active'||result.operationId!==operationId||!partial&&result.side!==profile.side||
    profile.side==='active'&&profile.path==='plugin'&&result.plugin!==request.plugin||
    result.commit!==request.commit||result.combination!==planSha256||result.generation!==generation+1||
    hash(after.current)!==hash(result)||!installed(selected)||!same(selected,proof.target))
  return unknown('member_unconfirmed');
 const facts={generation:result.generation,commit:result.commit,version:request.version,effective:true,
  actualRoles:after.actualRoles,member:{id:selected.id,version:selected.version,digest:selected.digest}};
 if(!recovering)checkpoint({...facts,step:'verify',intent:'readback'});
 if(!await profile.probe(after,proof,context))return unknown('member_probe');
 const final=await snapshot(context,profile,true);
 if(!final||final.neighbors!==proof.neighbors||hash(final.current)!==hash(result)||
    !same(profile.selection(final,request),proof.target))return unknown('role_changed');
 if(config.bootstrap){
  if(recovering){
   if(!await localRolesAccepted(config,service,final.actual,deadline))return unknown('acceptance_unverified');
  }else{
   checkpoint({step:'acceptance',intent:'acceptance'});
   await acceptLocalRoles(config,service,deadline,authorize);
  }
 }
 return {...facts,phase:'succeeded',intent:null,step:'signed',
  ...(profile.side==='active'?{rollback:partial?'partial':'verified'}:{})};
}

// Profiles are trusted code, never supplied by a CLI or an HTTP payload.
// Publication and reconnect use the same member, generation and readback.
export function memberAction(service,profile=toolProfile){
 return {
  web:true,intentRequired:true,
  parse(input){
   const request=releaseRequest(input);
   if(!profile.accepts(request))throw Error('invalid_request');
   return {...request,scope:profile.scope};
  },
  reconcile:ctx=>readback({...ctx,service},profile,ctx.privateLink?.member,true),
  async run(ctx){
   const context={...ctx,service};
   const {request,config,checkpoint,authorize}=context;
   const {operationId,generation,planSha256}=request;
   const plan=registered(config,request,profile);
   if(!plan)return failed('not_registered');
   if(!planAllowed(config,plan,request.commit))return failed('patch_required');
   const before=await snapshot(context,profile,true);
   if(!before||before.current.generation!==generation)return failed('generation_changed');
   const prior=profile.selection(before,request);
   if(!installed(prior))return failed('member_unavailable');
   if(profile.side==='active'){
    const {current}=before,originalOperationId=current.operationId;
    if(!originalOperationId||current.side!=='target'||current.group||current.combination!==planSha256||
      current.rolledBackPlugins?.includes(request.plugin))return failed('rollback_source');
    const original=await before.target.client.command({action:'result',operationId:originalOperationId});
    if(hash(original)!==hash(current))return failed('rollback_source');
    checkpoint({step:'reverse-preview',...(context.find(originalOperationId)?{originalOperationId}:{})},
     {originalOperationId});
   }
   const assessment=await preview(plan,before.target);
   const {preview:change,receipt,checks}=assessment;
   const target=profile.expected(assessment);
   if(change.status!=='eligible'||change.commit!==request.commit||change.version!==request.version||
     change.paths.length!==1||change.paths[0]!==profile.path||!target||target.id!==prior.id||
     !validDigest(target.digest)||target.digest===prior.digest||!checks.length||
     checks.some(check=>check.name==='unknown'||check.status!=='passed'))return failed('preview_changed');
   const latest=await snapshot(context,profile,true);
   if(!latest||latest.neighbors!==before.neighbors||hash(latest.current)!==hash(before.current)||
      !same(profile.selection(latest,request),prior))return failed('role_changed');
   const proof={site:site(config),baseline:hash(before.current),neighbors:before.neighbors,target,prior};
   if(profile.side==='active'&&request.plugin)
    proof.restored=[...(before.current.rolledBackPlugins??[]),request.plugin].sort();
   const {client,status}=before.target;
   const command={action:profile.action,plan:plan.key,operationId,side:profile.side,
    expectedGeneration:generation,expectedCombination:planSha256,...profile.extra(before,request)};
   authorize();
   checkpoint({step:'switch',intent:profile.role,rolePid:status.pid,instanceId:status.instanceId,
    generation,combination:planSha256,before:before.actualRoles,recordSha256:receipt.recordSha256},{member:proof});
   authorize();
   await client.command(command).catch(()=>undefined);
   return readback(context,profile,proof,false);
  },
 };
}
