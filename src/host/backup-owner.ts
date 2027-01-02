import type {HostHandoff} from './host-handoff.js';
import {assertNoPublication} from './personal-reclaim.js';
import {randomUUID} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {BackupError} from './backup.js';
import {acquireFileLease} from './linux-file-lease.js';
import {durableFile,exists,privateDir,readJson,syncDir} from './restore-files.js';

type Decision={schema:1;owner:'rust'|'legacy';revision:string};
const external=()=>new BackupError('external_scheduler_selected','Legacy backup writes are disabled');

// The source control directory survives removal of the plugin and its media.
// An incomplete or damaged decision must never mean "not migrated".
async function decision(root:string):Promise<Decision|undefined>{
 const dir=join(root,'backup-owner');
 if(!await exists(dir)){
  // Older P1 candidates already wrote private export receipts here.
  if(await exists(join(root,'exports-v1')))return {schema:1,owner:'rust',revision:'imported'};
  return;
 }
 await privateDir(dir);
 const d=await readJson(join(dir,'decision.json'));
 const revision=(id:unknown)=>typeof id==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
 if(d?.schema!==1||!['rust','legacy'].includes(d.owner)||!revision(d.revision)||
    d.owner==='legacy'&&d.previous!=='imported'&&!revision(d.previous))throw external();
 return d;
}

async function claim(root:string,mode:'shared'|'exclusive'){
 const dir=join(root,'backup-access');
 await privateDir(dir,true);
 const lock=acquireFileLease(join(dir,'owner.lock'),mode);
 if(!lock)throw new BackupError('backup_owner_busy','Drain competing backup writers before handover');
 return lock;
}

// Hold through the whole process, including an already-running legacy daemon.
// Migration cannot race a tick or an admitted write.
export async function admitLegacyWriter(root:string){
 const lock=await claim(resolve(root),'shared');
 try{
  const state=await decision(root);
  if(state&&state.owner!=='legacy')throw external();
  return lock;
 }catch{lock.release();throw external();}
}

async function save(root:string,d:Decision&{previous?:string},verify:()=>void){
 const dir=join(root,'backup-owner');
 await mkdir(dir,{recursive:true,mode:0o700});
 await privateDir(dir);
 await syncDir(root);
 await durableFile(join(dir,'decision.json'),JSON.stringify(d),verify);
}

// Only the running Host data owner can change the selection.
export async function selectBackupOwner(root:string,requested:boolean,assertHeld:()=>void){
 if(!requested)return (await decision(root))?.owner??'legacy';
 const lock=await claim(resolve(root),'exclusive');
 try{
  const current=await decision(root);
  if(current?.owner!=='rust'||current.revision==='imported'){
   await save(root,{schema:1,owner:'rust',revision:randomUUID()},()=>{assertHeld();lock.assertHeld();});
  }
  return 'rust' as const;
 }finally{lock.release();}
}

// The maintenance worker confirms this direction separately from a Host
// restart. A refusal, changed decision or lost channel leaves Rust selected.
export async function confirmLegacyBackup(root:string,channel:HostHandoff,instance:string,assertHeld:()=>void){
 const lock=await claim(resolve(root),'exclusive');
 try{
  const prior=await decision(root);
  if(prior?.owner!=='rust')throw external();
  const proof=JSON.stringify({root:resolve(root),prior,to:'legacy'});
  await assertNoPublication(root);
  await channel.confirm(proof);
  await assertNoPublication(root);
  if(JSON.stringify(await decision(root))!==JSON.stringify(prior))throw external();
  await save(root,{schema:1,owner:'legacy',revision:instance,previous:prior.revision},
   ()=>{assertHeld();lock.assertHeld();channel.assertConnected();});
 }finally{lock.release();}
}
