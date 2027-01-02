import {checkBrowserReaders,retainBrowser} from './browser-retention.mjs';
import {statfs} from 'node:fs/promises';
import {join} from 'node:path';
import {acquireFileLease} from '../../dist/src/host/linux-file-lease.js';
import {durableJson,exists,privateDir,readJson} from '../../dist/src/host/restore-files.js';
import {releaseDataWindow} from '../../dist/src/host/release-data.js';
import {planImpact} from './release-impact.mjs';
import {groupIdentity,splitGroup} from './split-contract.mjs';
import {sha256} from './artifacts.mjs';
import {stageStartup} from './resident-startup.mjs';

export const remainingBytes=async dir=>{
 const info=await statfs(dir,{bigint:true});
 return Number(info.bavail*info.bsize);
};
const rollbackPlugins=new Set(['runner.inspect','desktop-runner']);
const keyPattern=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
function reader(view){
 // The original format remains the only implicit contract. New formats
 // must be explicit and supported by the incumbent owner's live fences.
 const contract=view.data??{write:1,read:[1,1],repositoryGuard:true};
 for(const part of Object.values(view.parts)){
  const range=part.dataReadRange;
  if(range===undefined&&part.dataWriteFormat===undefined)continue;
  if(part.dataWriteFormat!==contract.write||!Array.isArray(range)||!Array.isArray(contract.read)||
     range[0]>contract.read[0]||range[1]<contract.read[1])throw Error('Inconsistent release data format');
 }
 return contract;
}
// Only the assessment gets this annotation. Keep both the signed view and
// the bytes used for its ledger digest untouched. Distinct source commits
// can publish exactly the same handler bytes.
function withSources(view,selection){
 if(!selection||!view?.parts)return view;
 const parts=Object.fromEntries(Object.entries(view.parts).map(([key,part])=>{
  if(!['browser','web-handler','business'].includes(part?.kind)&&!rollbackPlugins.has(key))return [key,part];
  return [key,{...part,selectedCommit:selection[key]?.commit}];
 }));
 return {...view,parts};
}
function assessment(receipt,side){
 const scope=splitGroup(receipt)?.scope??receipt.scope;
 const prior=side==='target'?'active':'target';
 return planImpact(withSources(scope[prior],scope.selection?.[prior]),withSources(scope[side],scope.selection?.[side]));
}
export function qualifiedViews(receipt,side){
 const {scope}=receipt;
 if(receipt.status!=='READY'||!scope||sha256(JSON.stringify(scope))!==receipt.combinationSha256)throw Error('Missing combination READY');
 if(side!=='target'&&side!=='active')throw Error('Invalid direction');
 const priorSide=side==='target'?'active':'target';
 const before=scope[priorSide],after=scope[side];
 const beforeSelection=scope.selection?.[priorSide],afterSelection=scope.selection?.[side];
 const impact=assessment(receipt,side);
 if(impact.status!=='eligible'||splitGroup(receipt)&&assessment(receipt,priorSide).status!=='eligible')
  throw Error('Incompatible or maintenance-only release');
 const changed=impact.changed.filter(key=>Object.hasOwn(after.parts,key));
 const keys=Object.keys(after.parts);
 for(const kind of ['web-handler','business','browser']){
  if(keys.filter(k=>after.parts[k].kind===kind).length>1)throw Error('Ambiguous release member');
 }
 return {before,after,changed,beforeSelection,afterSelection};
}
export function matches(controllers,members,view,selection,allowFailed=false){
 return Object.entries(view.parts).every(([key,part])=>{
  if(selection&&!selection[key])return false;
  return members.readMember(controllers,key,part,selection?.[key],allowFailed)===part.digest;
 });
}
const sourceStamp=selection=>selection&&sha256(JSON.stringify(selection));

// Only the two original READY selections can contribute bytes. Project the
// recorded exceptions onto the target without altering or re-signing it.
export function materializeGroup(receipt,side,rolledBackPlugins=[]){
 const {after,afterSelection}=qualifiedViews(receipt,side);
 if(!Array.isArray(rolledBackPlugins)||new Set(rolledBackPlugins).size!==rolledBackPlugins.length||
   rolledBackPlugins.length&&(side!=='target'||splitGroup(receipt)))throw Error('Invalid plugin rollback record');
 const restored=new Set(rolledBackPlugins);
 const sourceSide=key=>restored.has(key)?'active':side;
 if(!restored.size)return {view:after,selection:afterSelection,sourceSide};
 const {scope}=receipt;
 const view={...after,parts:{...after.parts}},selection={...afterSelection};
 for(const key of restored){
  if(!rollbackPlugins.has(key))throw Error('Unsupported plugin rollback');
  for(const origin of ['active','target']){
   const part=scope[origin].parts[key],source=scope.selection?.[origin]?.[key];
   if(part?.kind!=='plugin'||source?.role!=='host'||!Array.isArray(source.files)||!source.files.length||
      !/^[a-f0-9]{40}$/.test(source.commit)||!scope.releases?.[source.commit]?.manifests?.[source.commit+'-host/release.json'])
    throw Error('Missing qualified plugin source');
  }
  view.parts[key]=scope.active.parts[key];
  selection[key]=scope.selection.active[key];
 }
 const impact=planImpact(withSources(after,afterSelection),withSources(view,selection));
 if(impact.status!=='eligible'||impact.changed.length!==restored.size||impact.changed.some(key=>!restored.has(key)))
  throw Error('Incompatible plugin selection');
 return {view,selection,sourceSide};
}

function transition(receipt,side,plugin,current){
 const pair=qualifiedViews(receipt,side);
 const prior=current.rolledBackPlugins;
 if(plugin===undefined&&prior===undefined)return pair;
 if(side!=='active'||current.side!=='target'||current.combination!==receipt.combinationSha256||
    !['active','review'].includes(current.status))throw Error('Unrecorded plugin rollback');
 const {view:before,selection:beforeSelection}=materializeGroup(receipt,'target',prior);
 if(current.commit!==before.commit||current.view!==sha256(JSON.stringify(before))||current.sources!==sourceStamp(beforeSelection))
  throw Error('Plugin baseline mismatch');
 const rolledBackPlugins=plugin===undefined?[]:[...(prior??[]),plugin].sort();
 const {view:after,selection:afterSelection}=materializeGroup(receipt,rolledBackPlugins.length?'target':'active',rolledBackPlugins);
 const impact=planImpact(withSources(before,beforeSelection),withSources(after,afterSelection));
 if(impact.status!=='eligible'||plugin!==undefined&&(impact.changed.length!==1||impact.changed[0]!==plugin))
  throw Error('Incompatible plugin transition');
 // The final changed member has restored the entire baseline. Record
 // that fact now rather than leaving a mixed view with no remaining step.
 if(plugin&&planImpact(withSources(after,afterSelection),withSources(pair.after,pair.afterSelection)).status==='unchanged')
  return {...pair,before,beforeSelection,changed:impact.changed};
 return {before,after,changed:impact.changed,beforeSelection,afterSelection,rolledBackPlugins};
}

export class RollingController {
 constructor({root,controllers,members,data,minimumBytes,remaining=remainingBytes,probe,webOnly=false,initialGroup}){
  if(!Number.isSafeInteger(minimumBytes)||minimumBytes<1||!data||!members||typeof probe!=='function')throw Error('Invalid release owner');
  Object.assign(this,{root,controllers,members,data,minimumBytes,remaining,probe,webOnly,initialGroup});
 }
 async lock(run){
  await privateDir(this.root,true);
  const lock=acquireFileLease(join(this.root,'deploy.lock'),'exclusive');
  if(!lock)throw Error('Deployment locked');
  try{return await run(lock);}finally{lock.release();}
 }
 async ledger(){
  const path=join(this.root,'active.json');
  const current=await exists(path)?await readJson(path):{generation:0,status:'baseline'};
  if(!Number.isSafeInteger(current.generation)||current.generation<0)throw Error('Invalid release generation');
  if(!['baseline','active','review'].includes(current.status))throw Error('Invalid release ledger');
  return current;
 }
 async status(){
  const {history,...current}=await this.ledger();
  return current;
 }
 async result(id){
  if(typeof id!=='string'||!keyPattern.test(id))throw Error('Invalid operation');
  const state=await this.ledger();
  return state.history?.[sha256(id)]?.result??(state.pending?.operationId===id?{status:'pending',operationId:id}:undefined);
 }
 request(receipt,operationId,expectedGeneration,side,plugin){
  const group=splitGroup(receipt)?.combinationSha256;
  if(plugin!==undefined&&(group||side!=='active'||!rollbackPlugins.has(plugin)))throw Error('Invalid plugin rollback');
  if(typeof operationId!=='string'||!keyPattern.test(operationId)||!Number.isSafeInteger(expectedGeneration)||
    expectedGeneration<0||expectedGeneration>=Number.MAX_SAFE_INTEGER)throw Error('Invalid deployment identity');
  const key=sha256(operationId);
  const requestHash=sha256(JSON.stringify([operationId,expectedGeneration,side,receipt.combinationSha256,...(plugin?[plugin]:[]),...(group?[group]:[])]));
  return {operationId,expectedGeneration,side,key,requestHash,...(plugin?{plugin}:{}),...(group?{group}:{})};
 }
 prior(current,request){
  const previous=current.history?.[request.key];
  if(previous&&previous.requestHash!==request.requestHash)throw Error('Deployment id conflict');
  return previous?.result;
 }
 async save(lock,state){
  lock.assertHeld();
  await durableJson(join(this.root,'active.json'),state);
 }
 async settle(lock,state,receipt,after,selection,aborted=false,rolledBackPlugins=[],options){
  const {pending,history,...previous}=state;
  const {key,requestHash,operationId,side,combination,expectedGeneration,owner,plugin}=pending;
  const observedSide=aborted?(side==='active'?'target':'active'):side;
  const epoch=()=>sha256(JSON.stringify(this.data.observe().ownerEpoch));
  // An identified but dead worker means the published release needs
  // review. An unrecognised origin instead keeps the intent unresolved.
  const exact=allowFailed=>matches(this.controllers,this.members,after,selection,allowFailed);
  const check=()=>{
   this.data.assertHeld();
   if(epoch()!==owner||!exact(true))throw Error('Owner or mixed deployment requires review');
  };
  check();
  if(this.controllers.browser?.current){
   await checkBrowserReaders(this.root,splitGroup(receipt)?.scope[observedSide]??after);
   await retainBrowser(this.root,this.controllers.browser,after);
   check();
  }
  const tested=!aborted&&exact(false)&&await Promise.resolve().then(()=>this.probe(after)).catch(()=>false)===true;
  check();
  const verified=tested&&exact(false);
  const result={operationId,...(pending.protection?{protection:pending.protection}:{}),generation:expectedGeneration+(aborted?0:1),status:aborted?'aborted':verified?'active':'review',
   side:rolledBackPlugins.length?'target':side,combination,view:sha256(JSON.stringify(after)),commit:after.commit,
   ...groupIdentity(receipt,observedSide),
   ...(plugin?{plugin}:{}),...(rolledBackPlugins.length?{rolledBackPlugins}:{}),
   ...(selection?{sources:sourceStamp(selection)}:{})};
  if(verified&&options)await stageStartup(this.root,this.webOnly?'web':'host',receipt,options,result);
  await this.save(lock,{...(aborted?previous:result),history:{...history,[key]:{requestHash,result}}});
  return result;
 }
 async reconcile({receipt,options,operationId,expectedGeneration,side='target',plugin}){
  qualifiedViews(receipt,side);
  const request=this.request(receipt,operationId,expectedGeneration,side,plugin);
  return this.lock(async lock=>{
   const state=await this.ledger();
   const previous=this.prior(state,request);
   if(previous)return previous;
   if(state.pending?.requestHash!==request.requestHash||state.generation!==expectedGeneration)
    throw Error('No matching pending release');
   const {before,after,beforeSelection,afterSelection,rolledBackPlugins}=transition(receipt,side,plugin,state);
   if(matches(this.controllers,this.members,after,afterSelection,true))return this.settle(lock,state,receipt,after,afterSelection,false,rolledBackPlugins,options);
   if(matches(this.controllers,this.members,before,beforeSelection,true))return this.settle(lock,state,receipt,before,beforeSelection,true,state.rolledBackPlugins);
   throw Error('Unresolved mixed deployment');
  });
 }
 async space(){
  const free=await this.remaining(this.root);
  if(!Number.isFinite(free)||free<this.minimumBytes)throw Error('Insufficient deployment space');
 }
 // This interface is private to the operator process. The public launcher
 // constructs the receipt from qualifyCombination, never from a command body.
 async preview({receipt,options,expectedGeneration,side='target',plugin}){
  try{
   const scope=receipt?.scope;
   if(receipt?.status!=='READY'||!scope||receipt.combinationSha256!==sha256(JSON.stringify(scope)))
    return {status:'blocked',reasons:['invalid_ready']};
   const impact=assessment(receipt,'target');
   if(impact.status!=='eligible')return impact;
   return await this.#transition({receipt,options,operationId:'preview',expectedGeneration,side,plugin},true);
  }catch(error){
   const reason=/^backup_(schedule|scope|expired|coverage|repository|changed)$/.test(error.releaseCode)?error.releaseCode:
    /data format|format change/i.test(error.message)?'incompatible_data_format':
    /backup protection/i.test(error.message)?'backup_protection':/baseline/i.test(error.message)?'baseline_mismatch':/generation|pending/i.test(error.message)?'generation_unavailable':
    /space/i.test(error.message)?'insufficient_space':'candidate_unavailable';
   return {status:'blocked',reasons:[reason]};
  }
 }
 // The operator can opt into narrower semantics than a group activation:
 // do not accidentally upgrade another member even if the plan was replaced.
 async upgradePlugin({receipt,options,operationId,expectedGeneration},plugin,guard){
  const {changed,after}=qualifiedViews(receipt,'target');
  if(splitGroup(receipt)||!rollbackPlugins.has(plugin)||changed.length!==1||changed[0]!==plugin||
     after.parts[plugin]?.kind!=='plugin')throw Error('Expected a standalone plugin change');
  return this.apply({receipt,options,operationId,expectedGeneration,side:'target'},guard);
 }
 async apply(request,guard){return this.#transition(request,false,guard);}
 async applyRollback(request,guard){
  if(request.side!=='active'||typeof guard!=='function')throw Error('Rollback authority required');
  return this.#transition(request,false,guard);
 }
 async #transition({receipt,options,operationId,expectedGeneration,side='target',plugin},preview,guard){
  const request=this.request(receipt,operationId,expectedGeneration,side,plugin);
  qualifiedViews(receipt,side);
  return this.lock(async lock=>{
   const current=await this.ledger();
   const previous=preview?undefined:this.prior(current,request);
   if(previous)return previous;
   if(current.pending)throw Error('Deployment pending reconciliation');
   const group=splitGroup(receipt),priorSide=side==='target'?'active':'target';
   const recorded=current.group===undefined?this.initialGroup:current;
   if(recorded?.group!==undefined&&(!group||recorded.groupView!==groupIdentity(receipt,priorSide).groupView||
     side==='active'&&recorded.group!==group.combinationSha256))throw Error('Split baseline mismatch');
   const {before,after,changed,beforeSelection,afterSelection,rolledBackPlugins}=transition(receipt,side,plugin,current);
   const view=sha256(JSON.stringify(before)),sources=sourceStamp(beforeSelection);
   const reverse=side==='active'&&current.side==='target'&&current.combination===receipt.combinationSha256&&
    current.commit===before.commit&&current.view===view&&current.sources===sources;
   if(current.generation!==expectedGeneration||current.status==='review'&&!reverse)throw Error('Stale or frozen generation');
   if(Buffer.byteLength(JSON.stringify(current))>30*1024*1024)throw Error('Deployment ledger requires archival');
   const baseline=()=>matches(this.controllers,this.members,before,beforeSelection,reverse&&!plugin);
   if(!baseline()||current.view&&current.view!==view||current.sources&&current.sources!==sources)
    throw Error('Running baseline mismatch');
   // A qualified combination may retain the same worker on both sides.
   // If that exact worker failed, reload it from its recorded archive too.
   if(reverse&&!plugin)for(const [key,part] of Object.entries(before.parts)){
    if(!['web-handler','business'].includes(part.kind)||changed.includes(key))continue;
    if(this.members.readMember(this.controllers,key,part,beforeSelection?.[key])===part.digest)continue;
    if(part.privileged||part.irreversible)throw Error('Maintenance-only release member');
    changed.push(key);
   }
   await this.space();
   if(this.controllers.browser?.current){
    await checkBrowserReaders(this.root,group?.scope[priorSide]??before);
    if(!preview)await retainBrowser(this.root,this.controllers.browser,before);
    await checkBrowserReaders(this.root,group?.scope[side]??after);
   }
   const pending=[];
   let window,committed=0;
   try{
    for(const key of changed)pending.push(await this.members.prepareMember(this.controllers,receipt,options,key,side,false,reverse));
    await this.space();
    if(this.webOnly){
     // The split Web owner has no storage authority. Only stateless
     // handler/asset selections with no data contract are admissible.
     for(const view of [before,after]){
      if(view.data!==undefined||Object.values(view.parts).some(p=>
       !['browser','web-handler'].includes(p.kind)||p.dataWriteFormat!==undefined||p.dataReadRange!==undefined))
       throw Error('Web cannot own a data transition');
     }
    }else if(changed.some(key=>after.parts[key].kind!=='browser')){
     window=await releaseDataWindow(this.data,{from:reader(before),to:reader(after),rollback:reader(before)});
    }
    this.data.assertHeld();
    const owner=sha256(JSON.stringify(this.data.observe().ownerEpoch));
    const proof=window?.protection?{protection:window.protection}:{};
    const journal={...current,pending:{...request,owner,...proof,combination:receipt.combinationSha256}};
    for(const member of pending)member.assertReady();
    if(preview){
     lock.assertHeld();
     window?.assertHeld();
     if(!baseline())throw Error('Running baseline changed');
     const impact=group?assessment(receipt,side):planImpact(withSources(before,beforeSelection),withSources(after,afterSelection));
     return {...impact,...proof,...groupIdentity(receipt,side),
      ...(group?{view:sha256(JSON.stringify(after)),sources:sourceStamp(afterSelection)}:{}),
      generation:current.generation,commit:after.commit,version:after.version,changed,combination:receipt.combinationSha256};
    }
    if(guard&&await guard({version:after.version,commit:after.commit})!==true)throw Error('Rollback blocked');
    window?.assertHeld();
    await this.save(lock,journal);
    // No await from the final observation through publication. Admission and
    // all four routing pointers live on the same JS event loop.
    lock.assertHeld();
    this.data.assertHeld();
    window?.assertHeld();
    if(owner!==sha256(JSON.stringify(this.data.observe().ownerEpoch))||!baseline())throw Error('Running baseline changed');
    for(const member of pending)member.assertReady();
    for(const member of pending){member.activate();committed++;}
    window?.release();
    return await this.settle(lock,journal,receipt,after,afterSelection,false,rolledBackPlugins,options);
   }finally{
    window?.release();
    await Promise.allSettled(pending.slice(committed).map(member=>member.discard()));
   }
  });
 }
}
