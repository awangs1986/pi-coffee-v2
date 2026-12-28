import {isAbsolute} from 'node:path';
import {backupPeerFrames} from '../../dist/src/host/backup-peer-client.js';
import {readForge} from './release-forge.mjs';
import {validateRemoteState} from './release-candidate.mjs';
const revision=s=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);

// The network-capable principal never receives a path, URL or command.
export function forgeRequest(site,read=readForge){
 if(!Number.isSafeInteger(site.supervisorUid)||site.supervisorUid<0||!isAbsolute(site.repo)||
    typeof site.forge!=='string')throw Error('invalid_site');
 let busy=false;
 return async(uid,req)=>{
  if(uid!==site.supervisorUid||!req||req.action!=='forge'||Object.keys(req).sort().join(',')!=='action,commit,tree'||
     !revision(req.commit)||!revision(req.tree))return {ok:false};
  if(busy)return {ok:false};
  busy=true;
  try{
   const identity={commit:req.commit,tree:req.tree};
   const result=await read(site.repo,identity,site.forge);
   validateRemoteState(result,identity);
   const {main,tree,required,ciState}=result;
   return {ok:true,main,tree,required,ciState};
  }catch{return {ok:false};}finally{busy=false;}
 };
}

export function forgeReader(config,deadline){
 const witness=config.maintenance?.forgeWitness;
 return async(_repo,{commit,tree},forge)=>{
  if(!witness||witness.forge!==forge||!Number.isSafeInteger(witness.uid)||witness.uid<=0||
    config.agentUids.includes(witness.uid)||config.operators.some(o=>o.uid===witness.uid)||
    Object.values(config.roles).some(role=>role.uid===witness.uid)||Date.now()>=deadline)
   throw Error('forge_unavailable');
  for await(const row of backupPeerFrames({socket:witness.socketPath,serviceUid:witness.uid,
    request:{action:'forge',commit,tree},maxBytes:65536,timeoutMs:Math.min(90000,deadline-Date.now())})){
   if(row?.ok!==true)break;
   validateRemoteState(row,{commit,tree});
   return row;
  }
  throw Error('forge_unavailable');
 };
}
