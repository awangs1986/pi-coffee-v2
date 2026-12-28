import {dirname,isAbsolute,join} from 'node:path';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {durableJson,readJson} from '../../dist/src/host/restore-files.js';
import {sha256} from './artifacts.mjs';
import {bindSplit,splitGroup} from './split-contract.mjs';

const valid=ok=>{if(!ok)throw Error('Unverified local startup');};
const hash=value=>sha256(JSON.stringify(value));
const pathFor=(root,n)=>join(root,'startup-'+n+'.json');
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
function ledger(row){
 const {history,...current}=row??{generation:0,status:'baseline'};
 valid(!current.pending&&(current.generation===0&&current.status==='baseline'||
   Number.isSafeInteger(current.generation)&&current.generation>0&&current.status==='active'));
 return current;
}

// A role can stage a description of a successfully loaded READY selection.
// It cannot authorize that description. Never copy forge credentials, source
// checkout paths or a deployable command from the original operator plan.
export async function stageStartup(root,role,receipt,options,current){
 if(!digest(receipt?.recordSha256)||!['host','web'].includes(role))return;
 const group=splitGroup(receipt);
 if(group&&!digest(group.recordSha256))return;
 const state=ledger(current);
 const record={schema:1,role,node:process.version,current:state,receipt,group,
  options:{packages:options.packages,archive:options.archive}};
 await durableJson(pathFor(root,state.generation),record);
}

function startupPin(record,role,current){
 const {receipt,group,options}=record;
 const state=ledger(current);
 valid(record.schema===1&&record.node===process.version&&record.role===role&&
  isDeepStrictEqual(record.current,state)&&receipt.status==='READY'&&digest(receipt.recordSha256)&&
  receipt.combinationSha256===hash(receipt.scope)&&receipt.commit===receipt.scope.target.commit&&
  isAbsolute(options.packages)&&isAbsolute(options.archive));
 if(group)valid(digest(group.recordSha256)&&bindSplit(receipt,role,group));
 const commit=state.commit??receipt.scope.active.commit;
 valid(/^[a-f0-9]{40}$/.test(commit));
 const side=state.side??'active';
 const code=Object.keys(receipt.scope[side].parts).find(name=>
  receipt.scope[side].parts[name].kind===(role==='host'?'business':'web-handler'));
 const backend=code?receipt.scope.selection[side][code].commit:null;
 return {generation:state.generation,commit,proof:hash(record),combination:receipt.combinationSha256,
  backend,group:group?.combinationSha256??null,groupView:state.groupView??(group?hash([group.scope.active,group.scope.selection.active]):null)};
}

export async function stagedIdentity(root,role,current){
 try{
  const record=await readJson(pathFor(root,ledger(current).generation));
  return startupPin(record,role,current);
 }catch{return null;}
}

// Public to installed services, writable only by the registered management
// principal. Contains opaque digests and versions, never private plans.
export async function readAcceptance({approval,uid}){
 valid(Number.isSafeInteger(uid)&&uid>=0&&isAbsolute(approval)&&await realpath(approval)===approval);
 for(let dir=dirname(approval);;dir=dirname(dir)){
  const info=await lstat(dir);
  valid(info.isDirectory()&&[0,uid].includes(info.uid)&&(!(info.mode&0o022)||
   dir!==dirname(approval)&&info.uid===0&&(info.mode&0o1000)));
  if(dir==='/')break;
 }
 const info=await lstat(approval);
 valid(info.isFile()&&info.nlink===1&&info.uid===uid&&!(info.mode&0o022)&&info.size<=8192);
 const accepted=JSON.parse(await readFile(approval,'utf8'));
 valid(accepted.schema===1&&Number.isSafeInteger(accepted.acceptedAt)&&digest(accepted.registration)&&
  ['host','web'].every(role=>{
   const p=accepted.pins?.[role];
   return digest(p?.proof)&&digest(p.combination)&&Number.isSafeInteger(p.generation)&&p.generation>=0&&
    typeof p.commit==='string'&&/^[0-9a-f]{40}$/.test(p.commit);
  }));
 return accepted;
}

// Boot only. Pairing, ledger state, selected artifacts and member digests
// are rechecked by the same owners used in a normal startup.
export async function localStartup(root,role,bootstrap,current){
 const {pins}=await readAcceptance(bootstrap);
 const record=await readJson(pathFor(root,ledger(current).generation));
 valid(isDeepStrictEqual(pins[role],startupPin(record,role,current)));
 const {receipt,group,options}=record;
 return {receipt:group?bindSplit(receipt,role,group):receipt,options};
}

// Only the systemd Host that is currently being recovered can consume an
// in-flight challenge. Losing the supervisor or the deadline fails closed.
export function startupHandoff(bootstrap){
 if(!bootstrap?.handoffSocket)return;
 let deadline=Infinity;
 function assertConnected(){valid(Date.now()<deadline);}
 return {
  automatic:true,assertConnected,
  async confirm(proof){
   const {supervisorRequest}=await import('./supervisor-client.mjs');
   const challenge=hash([proof,process.pid,process.env.INVOCATION_ID,Date.now()]);
   const {pins}=await readAcceptance(bootstrap);
   const reply=await supervisorRequest(bootstrap.handoffSocket,{action:'host-retirement',
    instanceId:process.env.INVOCATION_ID,challenge,pin:pins.host.proof},bootstrap.uid);
   valid(reply.ok&&reply.challenge===challenge&&Number.isSafeInteger(reply.deadline));
   deadline=reply.deadline;
   assertConnected();
  },
  done:assertConnected,
  abort(){deadline=0;},
 };
}
