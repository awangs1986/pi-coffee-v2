// Host half of the operation ledger. A pending reservation belongs to exactly
// one task, device revision, operation and kind. It outlives the transport.
import {createHash} from 'node:crypto';
import {mkdir,readFile,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const summary=({id,status,progress,dispatch,effect,executor,source,phase,fallbackReason,reason})=>
 ({id,status,progress,dispatch,effect,executor,source,phase,fallbackReason,reason});
const verified=r=>r?.status==='verified'&&r.dispatch==='sent'||r?.status==='refused'&&r.dispatch==='not_sent';
const validId=id=>typeof id==='string'&&id.trim()!==''&&id.length<=256;
const read=file=>readFile(file,'utf8').catch(e=>{if(e.code!=='ENOENT')throw e});
const append=(path,data)=>writeFile(path,data,{mode:0o600,flag:'wx',flush:true});
async function ensure(file,value){
 try{await append(file,value)}
 catch(e){if(e.code!=='EEXIST'||await read(file)!==value)throw e}
}
const settling=new Map();

export function hostHistory(root,{scope,task,generation,target},{envelope,unknown,refused}){
 const dir=join(root,'cua-receipts',hash([scope,target.purpose,target.revision]));
 const pending=join(dir,'pending'),latest=join(dir,hash([scope,task])+'.latest');
 const key=(id,kind='run')=>hash([task,generation,id,kind]);
 async function lookup(id){
  try{
   const file=join(dir,key(id));
   const result=JSON.parse(await read(file+'.settled')??await read(file));
   if(result.progress==='waiting_reopen'&&await read(file+'.reopened')==='verified')result.progress='reopened';
   return envelope(summary(result));
  }catch{return unknown()}
 }
 async function current(id){
  try{return await read(latest)===key(id)&&await read(pending)===undefined}catch{return false}
 }
 async function pendingOperation(id){
  const token=await read(pending);
  if(token===undefined)return;
  if(!/^[0-9a-f]{64}$/.test(token))return {blocked:true};
  // RC2 stored only a digest. An authenticated caller can supply the original
  // ID for reconciliation. Never claim another task's reservation.
  const recovered=id??await read(join(dir,token+'.operation'));
  if(validId(recovered)){
   for(const kind of ['run','reopen'])if(token===key(recovered,kind))return {id:recovered,kind,token};
  }
  return {blocked:true};
 }
 async function release(token){
  if(await read(pending)!==token)throw Error('reservation_changed');
  await unlink(pending);
 }
 async function write(id,args,send,kind='run'){
  const token=key(id,kind),file=join(dir,token),digest=hash(args);
  try{
   await mkdir(dir,{recursive:true,mode:0o700});
   await ensure(file+'.operation',id);
   await append(pending,token);
  }catch(e){return refused(e.code==='EEXIST'?'pending_receipt':'receipt_unavailable')}
  try{
   const prior=await read(file+'.intent');
   if(prior){
    const reply=prior===digest&&kind==='run'?await lookup(id):refused('operation_conflict');
    await release(token);
    return reply;
   }
   await append(file+'.intent',digest);
   await writeFile(latest,token,{mode:0o600,flush:true});
   const reply=await send();
   const row=summary(reply.result);
   await append(file,JSON.stringify({...row,id:row.id??id}));
   if(row.dispatch==='not_sent'||row.dispatch==='sent'&&['verified','delivered'].includes(row.status))await release(token);
   return reply;
  }catch{return unknown()}
 }
 async function settle(op,ask,valid){
  if(!op||op.blocked||op.token!==key(op.id,op.kind)||settling.has(pending))return;
  settling.set(pending,true);
  try{
   const file=join(dir,op.token);
   if(await read(pending)!==op.token||!await read(file+'.intent')||!await valid())return;
   const candidate=await ask();
   if(!verified(candidate)||candidate.operationId!==op.id||!validId(candidate.token)||!await valid())return;
   const witness=JSON.stringify({token:candidate.token,result:summary(candidate)});
   await ensure(file+'.prepared',witness);
   if(await read(pending)!==op.token||!await valid())return;
   // Device settlement is idempotent, including recovery from a lost ACK.
   const final=await ask(candidate.token);
   if(!final?.settled||final.operationId!==op.id||final.token!==candidate.token||
      JSON.stringify(summary(final))!==JSON.stringify(summary(candidate))||!await valid())return;
   await ensure(file+'.settled',JSON.stringify({...summary(final),id:op.id}));
   await release(op.token);
   return {...summary(final),id:op.id,settled:true};
  }finally{settling.delete(pending)}
 }
 return {lookup,write,current,pendingOperation,settle,reopened:id=>ensure(join(dir,key(id)+'.reopened'),'verified')};
}
