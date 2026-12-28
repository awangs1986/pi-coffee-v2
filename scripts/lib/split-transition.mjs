import {sha256} from './artifacts.mjs';
import {bindSplit,groupIdentity} from './split-contract.mjs';
import {qualifiedViews} from './rolling-controller.mjs';
import {durableJson,readJson,exists,privateDir} from '../../dist/src/host/restore-files.js';
import {acquireFileLease} from '../../dist/src/host/linux-file-lease.js';
import {join} from 'node:path';
import {loadSealed} from './split-web.mjs';

const roles=['host','web'];
const valid=x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(x);

// Only combinations independently safe in BOTH mixed states may be applied
// serially. A dependency on simultaneous activation requires maintenance.
export async function splitTransition(owners,plans,request,decide){
 const {operationId,side}=request;
 if(!valid(operationId)||!/^[a-zA-Z0-9]/.test(operationId)||!['target','active'].includes(side))
  throw Error('Invalid operation');
 if(!valid(request.group)||!plans.group?.receipt)throw Error('Missing group plan');
 const expectedGroup=plans.group.receipt.combinationSha256;
 const pins={};
 for(const role of roles){
  if(!valid(request[role])||plans[role]?.options?.group!==request.group)
   throw Error('Unverified component');
  const local=bindSplit(plans[role].receipt,role,plans.group.receipt);
  const {after,afterSelection}=qualifiedViews(local,side);
  pins[role]={commit:after.commit,view:sha256(JSON.stringify(after)),sources:sha256(JSON.stringify(afterSelection)),
   groupView:groupIdentity(local,side).groupView};
 }
 const calls={};
 for(const role of roles){
  const pin=plans[role].receipt.combinationSha256;
  const expectedGeneration=request[role+'Generation'];
  const command={plan:request[role],expectedGeneration,side,expectedCombination:pin,group:request.group,expectedGroup};
  const preview=await owners[role].command({...command,action:'preview'});
  if(preview.status!=='eligible'||preview.generation!==expectedGeneration||preview.combination!==pin||preview.group!==expectedGroup||
    preview.groupView!==pins[role].groupView||preview.commit!==pins[role].commit)
   throw Error('Participant refused');
  calls[role]={...command,action:side==='target'?'activate':'rollback',operationId:operationId+'-'+role};
 }
 await decide({operationId,status:'pending',calls,pins});
 return applySplitIntent(owners,calls,pins,side);
}

// Only a fresh, durable decision reaches this path. Recovery uses
// readSplitResult directly and cannot enter the mutation loop.
export async function applySplitIntent(owners,calls,pins,side,before){
 for(const role of side==='target'?roles:[...roles].reverse()){
  if(before)await before(role);
  const result=await owners[role].command(calls[role]);
  if(!confirmed(result,calls[role],pins[role]))break;
 }
 return readSplitResult(owners,calls,pins);
}

function confirmed(result,call,pin){
 return typeof call.expectedGroup==='string'&&result?.status==='active'&&
  result.operationId===call.operationId&&result.combination===call.expectedCombination&&
  result.group===call.expectedGroup&&typeof pin?.commit==='string'&&pin.commit===result.commit&&
  ['view','sources','groupView'].every(k=>typeof pin[k]==='string'&&pin[k]===result[k])&&
  result.generation===call.expectedGeneration+1&&result.side===call.side&&!result.pending;
}

export async function readSplitResult(owners,calls,pins){
 const states={};
 for(const role of roles){
  const call=calls[role];
  const result=await owners[role].command({action:'result',operationId:call.operationId});
  const {current}=await owners[role].command({action:'status'});
  states[role]=confirmed(result,call,pins?.[role])&&confirmed(current,call,pins?.[role])?'confirmed':'review';
 }
 return {status:roles.every(role=>states[role]==='confirmed')?'confirmed':'review',states};
}

// Run in the trusted supervisor owning both private channels. A reopened
// decision is evidence for readback only, never permission to resend.
export async function coordinateSplit({root,owners,plans},request,resolve=loadSealed){
 if(!valid(request.operationId))throw Error('Invalid operation');
 await privateDir(root,true);
 const lock=acquireFileLease(join(root,'pair.lock'),'exclusive');
 if(!lock)throw Error('Pair update busy');
 try{
  const path=join(root,'pair-'+request.operationId+'.json');
  const digest=sha256(JSON.stringify(request));
  if(await exists(path)){
   const state=await readJson(path);
   if(state.digest!==digest)throw Error('Pair operation conflict');
   if(state.operationId!==request.operationId||!roles.every(role=>{
    const call=state.calls?.[role];
    return call?.operationId===request.operationId+'-'+role&&call.plan===request[role]&&
     call.side===request.side&&call.group===request.group&&call.expectedGeneration===request[role+'Generation'];
   }))throw Error('Pair operation conflict');
   // Older decisions lack the intended role digests. Read back only; they
   // cannot establish a confirmed pair, even if both generation numbers match.
   return await readSplitResult(owners,state.calls,state.pins);
  }
  const qualified={};
  if(!valid(request.group)||!plans.group)throw Error('Missing group plan');
  for(const role of [...roles,'group'])qualified[role]=await resolve(plans[role],request[role]);
  return await splitTransition(owners,qualified,request,async intent=>{
   lock.assertHeld();await durableJson(path,{...intent,digest});
  });
 }finally{lock.release();}
}
