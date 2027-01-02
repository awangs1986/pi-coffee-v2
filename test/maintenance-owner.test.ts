import {once} from 'node:events';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {expect,it} from 'vitest';
import {WebSocket} from 'ws';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {sha} from '../src/host/restore-files.js';
import {MaintenanceGate} from '../src/shared/maintenance.js';

async function fixture(fault?:'lost'|'replace'|'write'|'pending'|'delayed'){
 const root=await mkdtemp(join(tmpdir(),'managed-turn-'));
 const gate=new MaintenanceGate(join(root,'gate'));
 const operationId='deployment',generation=2;
 const phase=(phase:'ready'|'interrupting')=>gate.publish({operationId:phase==='ready'?'init':operationId,
  generation:phase==='ready'?1:generation,scope:'host',phase,observedAt:Date.now(),deadline:Date.now()+20000});
 phase('ready');
 const workspaces=new Workspaces(join(root,'alice/projects'),{taskRoot:join(root,'alice/tasks')});
 const task=await workspaces.createChatConversation('running-task','pi');
 let send:(event:object)=>void,stops=0,nativeId=task.id,streaming=false;
 const adapter={
  executionIdentity:()=>({engine:'pi',nativeId,state:'connected'}),
  getState:async()=>({isStreaming:streaming,messageCount:1,pendingMessageCount:fault==='pending'&&streaming?1:0}),
  onEvent:(emit:(event:object)=>void)=>{send=emit;return ()=>{};},
  getHistory:async()=>{
   if(streaming&&fault==='write')throw Error('unavailable');
   if(streaming&&fault==='replace')nativeId='other';
   return {entries:streaming?[{id:'entry',kind:'user',text:'private input'}]:[],leafId:streaming?'entry':null};
  },
  backgroundState:async()=>({known:true,active:0}),
  prompt:async()=>{streaming=true;send({type:'agent_start'});},
  abort:async()=>{
   stops++;
   const record=JSON.parse(await readFile(join(task.taskRoot!,'history/conversation.json'),'utf8'));
   if(record.leafId!=='entry')throw Error('native input not saved');
   if(fault==='lost')throw Error('stop unconfirmed');
   streaming=false;
   if(fault!=='delayed')send({type:'agent_settled',aborted:true});
  },
  stop:async()=>{},
 };
 const factory={create:async()=>adapter,list:async()=>[],delete:async()=>false} as any;
 const host=new HostServer({port:0,host:'127.0.0.1',token:'fixture',requireUser:true,factory,
  scopeForUser:()=>({factory,workspaces}),maintenanceFile:join(root,'gate'),
  maintenanceRoots:{workdir:root,projectRoot:join(root,'projects'),runnerRoot:join(root,'runners'),desktopRoots:[]}});
 await host.start();
 const ws=new WebSocket('ws://127.0.0.1:'+host.address().port+'/host',
  {headers:{authorization:'Bearer fixture','x-pi-coffee-user':'alice'}});
 const frames:any[]=[];
 ws.on('message',bytes=>frames.push(JSON.parse(String(bytes))));
 await once(ws,'open');
 ws.send(JSON.stringify({v:1,type:'open',sessionId:task.id}));
 await expect.poll(()=>frames.some(frame=>frame.type==='history')).toBe(true);
 ws.send(JSON.stringify({v:1,type:'prompt',requestId:'request-one',text:'private input'}));
 await expect.poll(()=>frames.some(frame=>frame.type==='ack')).toBe(true);
 await expect.poll(async()=>host.maintenanceWork(),{timeout:4000}).toMatchObject({interruptible:true,busy:1,forceScopes:[sha('alice')]});
 const journal=join(workspaces.root,'.coffee','command-journal',sha('alice\0'+task.id)+'.sqlite');
 return {gate,host,task,workspaces,count:()=>stops,emit:(e:object)=>send(e),journal,freeze:()=>phase('interrupting'),
  interrupt:(preview:any)=>host.maintenanceWork({operationId,generation,turns:preview.turns,queues:preview.queues.digest}),
  close:async()=>{ws.terminate();await host.close();await rm(root,{recursive:true,force:true});}};
}

it('interrupts once under the frozen grant, retaining the original task without a completion',async()=>{
 const f=await fixture();
 try{
  const preview=await f.host.maintenanceWork();
  expect(JSON.stringify(preview)).not.toMatch(/alice|private input|running-task|request-one/);
  await expect(f.interrupt(preview)).rejects.toThrow();
  expect(f.count()).toBe(0);
  f.freeze();
  expect(await f.interrupt(preview)).toMatchObject({saved:expect.stringMatching(/^[0-9a-f]{64}$/)});
  await expect(f.interrupt(preview)).rejects.toThrow();
  expect(f.count()).toBe(1);
  await expect.poll(async()=>f.host.maintenanceWork()).toMatchObject({busy:0,writes:false,queues:{unknown:0}});
  expect(await f.workspaces.lookup(f.task.id)).toMatchObject({cwd:f.task.cwd,lastRunStatus:'interrupted'});
  expect((await f.workspaces.lookup(f.task.id))?.completionId).toBeUndefined();
 }finally{await f.close();}
});

it.each(['write','replace','pending'] as const)('does not dispatch if the frozen preparation encounters %s',async fault=>{
 const f=await fixture(fault);
 try{
  const preview=await f.host.maintenanceWork();
  f.freeze();
  await expect(f.interrupt(preview)).rejects.toThrow();
  expect(f.count()).toBe(0);
 }finally{await f.close();}
});

it('does not exempt a stale running command under the live task or an unowned child',async()=>{
 const f=await fixture();
 try{
  const preview=await f.host.maintenanceWork();
  f.emit({type:'subagent_count',count:1});
  expect(await f.host.maintenanceWork()).toMatchObject({interruptible:false});
  f.emit({type:'subagent_count',count:0});
  const db=new DatabaseSync(f.journal);
  try{
   db.prepare('INSERT INTO receipts (id,generation,body) VALUES(?,?,?)')
    .run('another','',JSON.stringify({requestId:'another',state:'running'}));
  }finally{db.close();}
  expect(await f.host.maintenanceWork()).toMatchObject({interruptible:false,queues:{unknown:1}});
  f.freeze();
  await expect(f.interrupt(preview)).rejects.toThrow();
  expect(f.count()).toBe(0);
 }finally{await f.close();}
});

it('retains an unconfirmed Stop and blocks a duplicate when the native reply is lost',async()=>{
 const f=await fixture('lost');
 try{
  const preview=await f.host.maintenanceWork();
  f.freeze();
  await expect(f.interrupt(preview)).rejects.toThrow('stop unconfirmed');
  await expect(f.interrupt(preview)).rejects.toThrow();
  expect(await f.host.maintenanceWork()).toMatchObject({busy:1,interruptible:false,writes:true,
   interruptReceipt:{operationId:'deployment',generation:2,phase:'issued',turns:preview.turns,queues:preview.queues.digest}});
  expect(f.count()).toBe(1);
 }finally{await f.close();}
});

it('waits for the exact native terminal and durable cancellation even after the RPC reply',async()=>{
 const f=await fixture('delayed');
 try{
  const preview=await f.host.maintenanceWork();
  f.freeze();
  let finished=false;
  const result=f.interrupt(preview).finally(()=>{finished=true;});
  await expect.poll(f.count).toBe(1);
  const issued=await f.host.maintenanceWork();
  expect(issued).toMatchObject({busy:1,interruptible:false,interruptReceipt:{phase:'issued',saved:expect.stringMatching(/^[a-f0-9]{64}$/)}});
  expect(finished).toBe(false);
  f.emit({type:'agent_settled',aborted:true});
  expect(await result).toMatchObject({busy:0,interruptible:false,saved:issued.interruptReceipt!.saved});
  const acknowledged={...issued.interruptReceipt,phase:'acknowledged'};
  expect((await f.host.maintenanceWork()).interruptReceipt).toEqual(acknowledged);
  const original=f.gate.read()!;
  f.gate.publish({...original,generation:3,phase:'blocked'});
  expect((await f.host.maintenanceWork()).interruptReceipt).toEqual(acknowledged);
  f.gate.publish({...original,generation:4,operationId:'new-job',phase:'preflight'});
  expect((await f.host.maintenanceWork()).interruptReceipt).toBeUndefined();
  const db=new DatabaseSync(f.journal,{readOnly:true});
  try{
   const entry=db.prepare('SELECT body FROM receipts WHERE id=?').get('request-one');
   expect(JSON.parse(String(entry?.body))).toMatchObject({state:'cancelled',requestId:'request-one'});
  }finally{db.close();}
 }finally{await f.close();}
});
