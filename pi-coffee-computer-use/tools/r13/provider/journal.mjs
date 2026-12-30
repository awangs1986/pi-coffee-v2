import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {once,lookup,refused,unknown} from '../windows/receipts.mjs';
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const validId=id=>typeof id==='string'&&id.trim()&&id.length<=256;
// No request arguments, UI tickets or text in the durable dispatch fence.
// A missing reply stays pending across Host restarts and device reconnects.
export function journal(root,b){
 const dir=join(root,'posix-intents');
 const device=hash([b.scope,b.target.purpose,b.target.revision]);
 const file=join(dir,device);
 const token=id=>hash([b.scope,b.task,b.generation,b.target.revision,id]);
 async function pending(){
  return readFile(file,'utf8').catch(e=>e.code==='ENOENT'?null:'unknown');
 }
 async function release(id){
  if(!validId(id)||await pending()!==token(id))return false;
  return unlink(file).then(()=>true,()=>false);
 }
 async function write(req,send){
  if(!validId(req.operationId))return refused('invalid_operation_id');
  const existing=await pending();
  if(existing!==null){
   if(existing===token(req.operationId))return lookup(root,b,req.operationId);
   return unknown();
  }
  let ours=false;
  const reply=await once(root,b,req,async()=>{
   try{
    await mkdir(dir,{recursive:true,mode:0o700});
    await writeFile(file,token(req.operationId),{mode:0o600,flag:'wx',flush:true});
    ours=true;
   }catch{return refused('receipt_unavailable')}
   return send();
  });
  if(ours&&reply.status!=='effect_unknown'&&reply.result?.dispatch!=='unknown'&&
    !(reply.status==='error'&&reply.result?.dispatch!=='not_sent'))await release(req.operationId);
  return reply;
 }
 async function resolve(id,proof){
  // Host-only attestation. Keep the immutable uncertain receipt and make
  // reconciliation single-writer even across a provider restart.
  if(!validId(id)||!['verified','not_sent'].includes(proof?.outcome)||
     !/^[a-f0-9-]{36}$/i.test(proof?.evidenceId)||await pending()!==token(id)||
     (await lookup(root,b,id)).status!=='effect_unknown')return false;
  const entry=join(dir,token(id)+'.settled');
  const record=hash([proof.outcome,proof.evidenceId]);
  try{await writeFile(entry,record,{flag:'wx',mode:0o600,flush:true})}
  catch{return false}
  return release(id);
 }
 return {write,pending,resolve,lookup:id=>lookup(root,b,id)};
}
