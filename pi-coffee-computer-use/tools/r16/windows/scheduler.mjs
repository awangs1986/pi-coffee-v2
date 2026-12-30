import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

const norm=x=>String(x??'').normalize('NFKC').trim().toLowerCase();
export async function openScheduler({signal,mode="view",command=join(import.meta.dirname,'cu-scheduler.exe')}={}){
 signal?.throwIfAborted();
 const child=spawn(command,[],{windowsHide:true,stdio:['pipe','pipe','ignore']});
 let seq=0,pending,stopped=false,closing;
 const exited=new Promise(resolve=>{
  child.once('error',()=>{retire();resolve(false)});
  child.once('close',()=>{retire();resolve(true)});
 });
 function retire(){
  if(stopped)return;
  stopped=true;
  pending?.reject(Error('scheduler_unavailable'));
  child.stdin.destroy();
 }
 function close(){
  return closing??=(async()=>{
   signal?.removeEventListener('abort',close);
   retire();
   const wait=()=>Promise.race([exited,sleep(1100,false,{ref:false})]);
   if(await wait())return true;
   child.kill();return wait();
  })();
 }
 for(const stream of [child.stdout,child.stdin])stream.on('error',retire);
 signal?.addEventListener('abort',close,{once:true});
 createInterface({input:child.stdout}).on('line',line=>{
  let msg;
  try{msg=JSON.parse(line)}catch{return retire()}
  if(!pending||msg?.id!==pending.id||!msg.result&&!msg.error)return retire();
  if(msg.error)pending.reject(Error(/^[a-z_]+$/.test(msg.error)?msg.error:'scheduler_error'));
  else pending.resolve(msg.result);
 });
 async function ask(name,args={}){
  if(stopped||pending||signal?.aborted)throw Error('scheduler_unavailable');
  const id=++seq,line=JSON.stringify({id,name,args})+'\n';
  if(Buffer.byteLength(line)>2097152)throw Error('scheduler_limit');
  const timeout=setTimeout(retire,6000);
  try{return await new Promise((resolve,reject)=>{
   pending={id,resolve,reject};child.stdin.write(line);
  })}finally{clearTimeout(timeout);pending=undefined}
 }
 try{
  const identity=await ask('open',{mode});
  if(identity.engine!=='rust'||identity.protocol!==1||identity.version!=='0.16.0-rc.1')
   throw Error('scheduler_mismatch');
  async function select(rows,query){
   const {indices}=await ask('select',{query:norm(query),
    rows:rows.map(w=>({title:norm(w.title),app:norm(w.app_name)}))});
   if(!Array.isArray(indices)||new Set(indices).size!==indices.length||
      indices.some(i=>!Number.isSafeInteger(i)||i<0||i>=rows.length))throw Error('invalid_selection');
   return indices.map(i=>rows[i]);
  }
  return {identity,select,dispatch:args=>ask('dispatch',args),current:()=>!stopped,close};
 }catch(error){await close();throw error}
}
