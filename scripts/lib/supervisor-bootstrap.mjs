import {patchAllowed} from './supervisor-patch.mjs';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {dirname,isAbsolute,join} from 'node:path';
import {lstat,open,rename,realpath} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {readPrivate,replacePrivate} from '../../dist/src/shared/maintenance.js';
import {sha256} from './artifacts.mjs';
import {readAcceptance} from './resident-startup.mjs';

const names=['web','host'];
const hash=value=>sha256(JSON.stringify(value));
const valid=ok=>{if(!ok)throw Error('startup_unverified');};
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const failed=(reason,extra)=>({phase:'failed',reason,...extra});
const bootId=()=>readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
const statePath=config=>join(config.stateDir,'boot-attempts.json');
const online=(actual,expected)=>actual?.state==='active'&&actual.healthy===true&&
 actual.commit===expected.commit&&!!actual.instanceId;
const verified=signals=>signals?.identity===true&&signals.release===true&&signals.workspace===true;

export function checkBootstrap(config){
 const b=config.bootstrap;
 if(!b)return;
 valid(typeof b.enabled==='boolean'&&isAbsolute(b.approval)&&
  Number.isSafeInteger(b.maxCrashes)&&b.maxCrashes>=1&&b.maxCrashes<=10&&
  Number.isSafeInteger(b.intervalMs)&&b.intervalMs>=250&&b.intervalMs<=60000&&
  names.every(name=>['running','stopped','maintenance'].includes(b.desired?.[name]))&&
  config.operators.some(row=>row.uid===b.operatorUid&&row.permissions.includes('status')&&
   row.permissions.includes('recover-local')));
}

function registration(config,actual){
 return hash(names.map(name=>{
  valid(digest(actual[name]?.registration));
  return [name,config.roles[name],actual[name].registration];
 }));
}

async function currentPins(config,service,actual,deadline,offlineWeb){
 const pins={};
 for(const role of names){
  const row=actual[role];
  let pin;
  if(role==='web'&&offlineWeb){
   valid(['inactive','failed'].includes(row?.state)&&row.instanceId===null&&!row.pid);
   pin=offlineWeb;
  }else{
   valid(online(row,config.roles[role]));
   pin=service.startup?await service.startup(config,role,row,deadline):
    (await (await import('./supervisor-releases.mjs')).resident(config,role,row,deadline))?.status?.startup;
  }
  valid(digest(pin?.proof)&&digest(pin.combination)&&Number.isSafeInteger(pin.generation)&&pin.generation>=0&&
   typeof pin.commit==='string'&&/^[a-f0-9]{40}$/.test(pin.commit)&&
   (pin.group===null&&pin.groupView===null||digest(pin.group)&&digest(pin.groupView)));
  valid(pin.backend==null||typeof pin.backend==='string'&&/^[a-f0-9]{40}$/.test(pin.backend));
  valid(patchAllowed(config,role,{...pin,side:'local'}));
  pins[role]={generation:pin.generation,commit:pin.commit,proof:pin.proof,backend:pin.backend??null,
   combination:pin.combination,group:pin.group,groupView:pin.groupView};
 }
 valid(pins.host.group===pins.web.group&&pins.host.groupView===pins.web.groupView);
 return pins;
}

// Root-controlled, read-only to the two resident services. Flush the complete
// pair before publication. The durable job intent precedes this one rename.
async function publish(path,record,authorize){
 const dir=dirname(path),info=await lstat(dir);
 valid(info.isDirectory()&&await realpath(dir)===dir&&info.uid===process.getuid()&&!(info.mode&0o022));
 const temp=join(dir,'.accepted-'+randomUUID()),file=await open(temp,'wx',0o600);
 try{await file.writeFile(JSON.stringify(record));await file.chmod(0o644);await file.sync();}
 finally{await file.close();}
 authorize();
 await rename(temp,path);
 try{
  const parent=await open(dir,'r');
  try{await parent.sync();}finally{await parent.close();}
  valid(isDeepStrictEqual(record,await readAcceptance({approval:path,uid:process.getuid()})));
 }catch{throw Object.assign(Error('acceptance_unknown'),{code:'published'});}
}

// Lost publication acknowledgement: inspect the original approval without
// running another acceptance or replacing the signed startup record.
export async function localRolesAccepted(config,service,actual,deadline){
 const record=await readAcceptance({approval:config.bootstrap.approval,uid:process.getuid()});
 return registration(config,actual)===record.registration&&
  isDeepStrictEqual(record.pins,await currentPins(config,service,actual,deadline));
}

export async function verifyLocalRoles(config,service,deadline,actual){
 const approved=await readAcceptance({approval:config.bootstrap.approval,uid:process.getuid()});
 valid(approved.registration===registration(config,actual)&&
   isDeepStrictEqual(approved.pins,await currentPins(config,service,actual,deadline)));
 return approved.pins;
}

// A stopped Web has no resident socket. Only its registered package and
// approved pin may authorize start. Never use this check to sign a result.
export async function approveOfflineWeb(config,service,deadline,actual){
 const approved=await readAcceptance({approval:config.bootstrap.approval,uid:process.getuid()});
 valid(approved.registration===registration(config,actual)&&
  isDeepStrictEqual(approved.pins,await currentPins(config,service,actual,deadline,approved.pins.web)));
 return approved.pins;
}

// Save this private witness no earlier than the final start intent.
// A later registration cannot sign an earlier job.
export function recoveryWitness(config,operationId,changed,pins){
 const site=hash([operationId,changed,config.roles,config.bootstrap,config.maintenance,
  config.workspaceProbe,config.scheduler,config.requiredPatch,pins]);
 return {recovery:{site,changed}};
}

export async function reconcileRecovery(service,{config,request,operation,privateLink,deadline}){
 const proof=privateLink?.recovery,before=operation.before;
 if(!Array.isArray(proof?.changed)||!proof.changed.length||!names.every(role=>before?.[role]))return;
 const matches=actual=>names.every(role=>{
  const current=actual[role],old=before[role];
  return online(current,config.roles[role])&&old.registration===current.registration&&
   (proof.changed.includes(role)?current.instanceId!==old.instanceId:current.instanceId===old.instanceId)&&
   (!operation.actualRoles||operation.actualRoles[role]?.instanceId===current.instanceId);
 });
 const pins=config.bootstrap?(await readAcceptance({approval:config.bootstrap.approval,uid:process.getuid()})).pins:undefined;
 if(recoveryWitness(config,request.operationId,proof.changed,pins).recovery.site!==proof.site)return;
 const actual=await service.inspect(config,deadline);
 if(!matches(actual))return;
 if(pins&&!isDeepStrictEqual(pins,await verifyLocalRoles(config,service,deadline,actual)))return;
 const signals=await service.verify(config,deadline,pins);
 if(!verified(signals))return;
 const after=await service.inspect(config,deadline);
 if(!matches(after)||!names.every(role=>actual[role].instanceId===after[role].instanceId&&
    actual[role].pid===after[role].pid))return;
 if(pins&&!isDeepStrictEqual(pins,await verifyLocalRoles(config,service,deadline,after)))return;
 return {phase:'succeeded',actualRoles:after,signals,
  ...(pins?{generations:Object.fromEntries(names.map(role=>[role,pins[role].generation]))}:{})};
}

export async function acceptLocalRoles(config,service,deadline,authorize){
 const before=await service.inspect(config,deadline);
 const pins=await currentPins(config,service,before,deadline);
 const signals=await service.verify(config,deadline,pins);
 valid(verified(signals));
 const after=await service.inspect(config,deadline);
 const identity=registration(config,before);
 valid(names.every(role=>before[role].instanceId===after[role]?.instanceId)&&
  identity===registration(config,after)&&isDeepStrictEqual(pins,await currentPins(config,service,after,deadline)));
 const record={schema:1,registration:identity,pins,acceptedAt:Date.now()};
 await publish(config.bootstrap.approval,record,authorize);
 return {actualRoles:after,signals,generations:Object.fromEntries(names.map(name=>[name,pins[name].generation]))};
}

function attempts(config){
 let saved;
 try{saved=JSON.parse(readPrivate(statePath(config),4096));}
 catch(e){if(e.code!=='ENOENT')throw e;}
 const boot=bootId();
 valid(/^[a-f0-9-]{36}$/.test(boot));
 if(saved!==undefined)valid(typeof saved?.boot==='string'&&/^[a-f0-9-]{36}$/.test(saved.boot));
 if(!saved||saved.boot!==boot)return {boot,trigger:'boot',crashes:0,blocked:false};
 valid(Number.isSafeInteger(saved.crashes)&&saved.crashes>=0&&typeof saved.blocked==='boolean');
 return {...saved,trigger:'crash'};
}

export function bootstrapActions(service){
 return {
  'accept-local':{
   parse(input){
    valid(input.confirmed===true&&Object.keys(input).sort().join(',')==='action,confirmed,operationId');
    return {scope:'both'};
   },
   async run({config,deadline,authorize,checkpoint}){
    if(!config.bootstrap)return failed('startup_disabled');
    await checkpoint({step:'accept-local',intent:'acceptance'});
    try{return {phase:'succeeded',intent:null,...await acceptLocalRoles(config,service,deadline,authorize)};}
    catch(e){
     if(e.code==='published')throw e;
     return failed('acceptance_unverified',{intent:null});
    }
   },
  },
  'recover-local':{
   beforeDispatch:['inspect','startup-proof'],
   reconcile:context=>reconcileRecovery(service,context),
   parse:()=>({scope:'both'}),
   async run({config,request,deadline,authorize,checkpoint,armRetirement}){
    const b=config.bootstrap;
    if(!b?.enabled)return failed('startup_disabled');
    let state;
    try{state=attempts(config);}catch{return failed('startup_state_invalid');}
    const {trigger}=state;
    const before=await service.inspect(config,deadline);
    const missing=names.filter(role=>b.desired[role]==='running'&&
     (before[role]?.state==='failed'||trigger==='boot'&&before[role]?.state==='inactive'));
    const limit=trigger==='crash'&&state.crashes>=b.maxCrashes;
    const persist=blocked=>replacePrivate(statePath(config),JSON.stringify({...state,blocked}));
    authorize();
    await checkpoint({trigger,step:'startup-proof',before});
    if(limit||state.blocked){persist(true);return failed('crash_limit');}
    if(trigger==='crash')state.crashes++;
    const maintenance=names.some(name=>b.desired[name]==='maintenance');
    if(trigger==='crash'||!missing.length||maintenance)persist(false);
    if(maintenance)return failed('maintenance');
    let accepted;
    try{
     accepted=await readAcceptance({approval:b.approval,uid:process.getuid()});
     valid(accepted.registration===registration(config,before));
    }catch{persist(true);return failed('startup_proof_missing');}
    const started=[];
    for(const role of missing){
     if(!patchAllowed(config,role,{...accepted.pins[role],side:'local'})){
      persist(true);
      return failed('patch_required',{affected:role,started});
     }
     try{
      const now=await service.inspect(config,deadline);
      if(now[role]?.state!==before[role].state||registration(config,now)!==accepted.registration||
         !isDeepStrictEqual(accepted,await readAcceptance({approval:b.approval,uid:process.getuid()})))
       return failed('startup_changed',{actualRoles:now});
      if(role==='host'&&b.localWriters===true){
       if(!await service.retiredHost(config,deadline))return failed('host_group_unverified',{actualRoles:now});
       armRetirement(async(pid,input)=>{
        authorize();
        valid(/^[a-f0-9]{32}$/.test(input.instanceId)&&digest(input.challenge)&&input.pin===accepted.pins.host.proof&&
         (!config.scheduler||['inactive','failed'].includes((await service.inspect(config,deadline)).scheduler?.state))&&
         await service.confirmStart(config,pid,input.instanceId,deadline));
        authorize();
        return {ok:true,challenge:input.challenge,deadline};
       });
      }
      authorize();
      await checkpoint({step:'start-'+role,intent:role,started},
       role===missing.at(-1)?recoveryWitness(config,request.operationId,missing,accepted.pins):undefined);
     }finally{
      // Keep the boot available across process loss before the first intent.
      // A normal refusal still spends the attempt. After intent, the durable
      // job itself fences a crash even before this boot marker is flushed.
      if(trigger==='boot'&&!started.length)persist(false);
     }
     authorize();
     await service.change(role,'start',config,deadline);
     started.push(role);
     await checkpoint({step:'check-'+role,intent:null,started});
     // Type=simple returns before the owner has acquired the data leases.
     // Preserve the one-use handoff until the service can answer or fails.
     while(Date.now()<deadline){
      const check=(await service.inspect(config,deadline))[role];
      if(online(check,config.roles[role])||check?.state==='failed')break;
      await sleep(Math.min(250,Math.max(0,deadline-Date.now())));
     }
    }
    const actualRoles=await service.inspect(config,deadline);
    if(!names.every(role=>online(actualRoles[role],config.roles[role])))
     return failed('partial_recovery',{actualRoles});
    const signals=await service.verify(config,deadline,accepted.pins);
    const after=await service.inspect(config,deadline);
    if(!names.every(role=>actualRoles[role].instanceId===after[role]?.instanceId)||
       accepted.registration!==registration(config,after)||
       !isDeepStrictEqual(accepted.pins,await currentPins(config,service,after,deadline)))
     return failed('startup_changed',{actualRoles:after});
    if(!verified(signals))return failed('workspace_unverified',{signals,actualRoles:after});
    return {phase:'succeeded',actualRoles:after,signals,
     generations:Object.fromEntries(names.map(role=>[role,accepted.pins[role].generation]))};
   },
  },
 };
}

// A boot can start an inactive unit exactly once. Thereafter only systemd's
// failed state qualifies. Clean stops and maintenance never imply a restart.
export function watchBootstrap(configuration,queue,service){
 let stopped=false,timer,poll,invalid=false;
 async function check(){
  const config=configuration(),b=config.bootstrap;
  if(!b?.enabled||queue.busy())return;
  let state;
  try{state=attempts(config);invalid=false;}catch{
   if(!invalid)await queue.dispatch(b.operatorUid,{action:'recover-local',operationId:randomUUID()},true);
   invalid=true;return;
  }
  if(state.blocked)return;
  if(state.trigger==='crash'){
   if(names.some(name=>b.desired[name]==='maintenance'))return;
   const actual=await service.inspect(config,Date.now()+5000);
   if(!names.some(name=>b.desired[name]==='running'&&actual[name]?.state==='failed'))return;
  }
  if(!stopped&&!queue.busy())await queue.dispatch(b.operatorUid,{action:'recover-local',operationId:randomUUID()},true);
 }
 function tick(){
  poll=check().catch(()=>{}).finally(()=>{
   if(!stopped){
    let interval=5000;
    try{interval=configuration().bootstrap?.intervalMs??interval;}catch{/* A changed policy cannot authorize work. */}
    timer=setTimeout(tick,interval);
    timer.unref();
   }
  });
 }
 tick();
 return async()=>{stopped=true;clearTimeout(timer);await poll;};
}
