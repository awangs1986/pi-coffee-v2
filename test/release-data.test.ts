import {it,expect} from 'vitest';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BackupCoordinator,WriterAdmissionFence} from '../src/host/backup.js';
import {BackupJobRunner} from '../src/host/backup-job-runner.js';
import {acquireFileLease} from '../src/host/linux-file-lease.js';
import {releaseDataWindow} from '../src/host/release-data.js';

const schema={write:1,read:[1,2],repositoryGuard:true};
const request=()=>({from:schema,to:schema,rollback:schema});
const facts=()=>({format:1,checkpoint:'idle',recovery:'idle',mount:'fixture',rollbackProtected:false,ownerEpoch:'test',writer:'held'});
it.runIf(process.platform==='linux')('shares the actual schedule lock, preserves new tasks and refuses an unsafe rollback',async()=>{
 const root=await mkdtemp(join(tmpdir(),'release-data-'));
 try{
  const schedule=join(root,'schedule');await mkdir(schedule,{mode:0o700});
  const runner=new BackupJobRunner({root:schedule,coordinator:new BackupCoordinator({root:join(root,'points')})});
  await runner.configure({revision:'daily',scopes:['alice']});
  const fence=new WriterAdmissionFence({writerClasses:['native'],uncoveredWriters:[],probe:async()=>({known:true,active:false})});
  const state=facts(),source={observe:()=>state,assertHeld(){},schedule,fences:[fence]};
  const incoming={...request(),to:{...schema,write:2}};
  const locked=acquireFileLease(join(schedule,'runner.lock'),'exclusive');
  try{await expect(releaseDataWindow(source,incoming)).rejects.toThrow('schedule');}finally{locked?.release();}
  const task=join(root,'task');await writeFile(task,'after checkpoint');
  const window=await releaseDataWindow(source,incoming);
  try{
   await expect(runner.tick()).rejects.toMatchObject({code:'schedule_busy'});
   window.assertHeld();
   state.recovery='running';expect(()=>window.assertHeld()).toThrow('recovery');
  }finally{window.release();}
  state.recovery='idle';
  await expect(releaseDataWindow(source,{...incoming,rollback:{...schema,read:[1,1]}})).rejects.toThrow('format');
  state.rollbackProtected=true;
  await expect(releaseDataWindow(source,{...incoming,rollback:{...schema,repositoryGuard:false}})).rejects.toThrow('protection');
  expect(await readFile(task,'utf8')).toBe('after checkpoint');
 }finally{await rm(root,{recursive:true,force:true});}
});
it('rejects unknown custody, pending durable recovery or changed mount without publishing',async()=>{
 const state=facts(),source={observe:()=>state,assertHeld(){}};
 for(const [field,value,reason] of [['checkpoint','running','checkpoint'],['writer','unknown','writer'],['recovery','pending','recovery']]){
  await expect(releaseDataWindow({...source,observe:()=>({...state,[field]:value})},request())).rejects.toThrow(reason);
 }
 await expect(releaseDataWindow({...source,restore:{pendingPublications:async()=>[{}]}},request())).rejects.toThrow('recovery');
 const guard=await releaseDataWindow(source,request());
 state.mount='other';expect(()=>guard.assertHeld()).toThrow('authority');guard.release();
 expect(()=>guard.assertHeld()).toThrow('authority');
});

it('never borrows a scheduled backup to authorize a different live data format',async()=>{
 const state=facts(),source={observe:()=>state,assertHeld(){}};
 const next={...schema,write:2};
 await expect(releaseDataWindow(source,{from:next,to:next,rollback:schema})).rejects.toThrow('format');
});
