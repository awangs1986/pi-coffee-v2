import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {expect,it} from 'vitest';
import {sha256} from '../scripts/lib/artifacts.mjs';
import * as owner from '../scripts/lib/rolling-owner.mjs';

async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'trusted-executor-'));
 const state={epoch:'old',generation:3,status:'draining',restores:0,starts:0,fallback:'',combination:sha256('plan'),admitting:false,selected:false};
 const host={
  prepareExecutorAdmission:async()=>()=>{state.admitting=true;},
  executorActivity:async(_user:string,_release:any,id?:string)=>({admitting:state.admitting,current:state.admitting?1:0,
   selectedTask:id==='job'&&state.selected,previous:state.epoch==='old'?1:0,busy:0,generations:1}),
  handoffTask:async(target:any)=>({status:target.expectedOwnerEpoch==='old'?'blocked':'ready',reason:'queue'}),
  async restoreExecutorRelease(user:string,taskId:string,release:any){
   state.restores++;
   return user==='alice'&&taskId==='job'&&release.cli.sha256===sha256('cli');
  },
  executorIdentity:async(user:string,taskId:string)=>({user,taskId,engine:'pi',expectedNativeId:'private-native',expectedOwnerEpoch:state.epoch}),
  drainRelease:async(target:any,release:any,options?:any)=>{
   state.fallback=options?.fallback?.cli.sha256??'';
   expect(target.user).toBe('alice');expect(target.taskId).toBe('job');expect(release.cli.sha256).toBe(sha256('cli'));
   state.starts++;
   return {observe:()=>({engine:'pi',status:state.status,candidateVersion:'2.0.5',version:state.status==='retired'?'2.0.5':undefined,reason:'queue',internal:'secret'}),
    cancel:()=>{state.status='cancelled';}};
  }
 };
 const create=()=>owner.executorOperator({root,host,assertHeld(){},control:{
  status:async()=>({generation:state.generation,status:'active',combination:state.combination,commit:'b'.repeat(40)}),
  lock:async(fn:Function)=>fn({assertHeld(){}})
 },resolve:async(plan:string,profile:string)=>{
  if(profile==='pi204'||profile==='elsewhere')return {side:'active',combination:sha256('plan'),commit:(profile==='pi204'?'a':'c').repeat(40),counterpart:profile==='pi204'?'b'.repeat(40):undefined,
    release:{engine:'pi',version:'2.0.4',cli:{sha256:sha256('old')}}};
  expect([plan,profile]).toEqual(['pair','pi205']);
  return {side:'target',combination:sha256('plan'),commit:'b'.repeat(40),counterpart:'a'.repeat(40),release:{engine:'pi',version:'2.0.5',cli:{sha256:sha256('cli')}}};
 }});
 const run=create();
 const target={user:'alice',taskId:'job'};
 const identity=await run({action:'executor-identity',...target});
 const cmd={action:'drain-executor',...target,owner:identity.owner,plan:'pair',profile:'pi205',expectedGeneration:3,operationId:'item-2'};
 return {cmd,identity,create,state,run,close:()=>rm(root,{recursive:true,force:true})};
}

it('requires live supervisor approval and distinguishes admission from the observed Pi handoff',async()=>{
 const f=await fixture();
 try{
  const {operationId}=f.cmd;
  const pair={plan:'pair',profile:'pi205',expectedGeneration:3,engine:'pi',fallback:'pi204',expectedCombination:f.state.combination};
  const profiles=await f.run({action:'executor-profiles',...pair});
  expect(profiles).toEqual({commit:'b'.repeat(40),counterpart:'a'.repeat(40),engine:'pi',version:'2.0.5',digest:expect.stringMatching(/^[a-f0-9]{64}$/)});
  const command={...f.cmd,...pair,action:'roll-executor',expectedProfiles:profiles.digest,deadline:Date.now()+15000};
  await expect(f.run({...command,expectedProfiles:sha256('tampered')},async()=>true)).rejects.toThrow();
  await expect(f.run(command,async()=>false)).rejects.toThrow();
  expect(f.state.starts).toBe(0);
  expect(await f.run(command,async()=>true)).toMatchObject({status:'draining',admitting:true,current:1,previous:1});
  expect(await f.run(command,async()=>true)).toMatchObject({status:'draining'});
  f.state.epoch='replacement';f.state.status='retired';
  // A different task on the candidate must never attest to this owner.
  await expect(f.run({action:'executor-result',operationId})).rejects.toThrow();
  f.state.selected=true;
  expect(await f.run({action:'executor-result',operationId})).toMatchObject({status:'retired',current:1,previous:0,version:'2.0.5'});
  expect(await f.create()({action:'executor-result',operationId})).toMatchObject({status:'retired'});
  expect(f.state.starts).toBe(1);
 }finally{await f.close();}
});

it('previews only the current task at a round boundary without starting a replacement',async()=>{
 const f=await fixture();
 try{
  const {owner,taskId,user}=f.cmd;
  const check={action:'executor-preflight',owner,taskId,user};
  expect(await f.run(check)).toEqual({status:'blocked',engine:'pi',reason:'queue'});
  f.state.epoch='changed';
  await expect(f.run(check)).rejects.toThrow();
  expect(f.state.starts).toBe(0);
 }finally{await f.close();}
});

it('checks the actual open executor, pinned generation and plan before draining, and never takes paths or proofs',async()=>{
 const f=await fixture();
 try{
  expect(f.identity).toEqual({owner:expect.stringMatching(/^[a-f0-9]{64}$/),engine:'pi'});
  for(const invalid of [{user:undefined},{user:'bob'},{user:'../alice'},{taskId:'other'},{profile:'../anything'},
      {cli:'/arbitrary'},{writers:'quiescent'},{expectedGeneration:2},{owner:'x'}])
   await expect(f.run({...f.cmd,...invalid})).rejects.toThrow();
  f.state.combination=sha256('unrelated');
  await expect(f.run(f.cmd)).rejects.toThrow();
  f.state.combination=sha256('plan');f.state.epoch='reopened';
  await expect(f.run(f.cmd)).rejects.toThrow();
  expect(f.state.starts).toBe(0);
 }finally{await f.close();}
});

it('never redispatches a drain on lost responses and cancels only a waiting drain',async()=>{
 const f=await fixture();
 try{
  const receipt={engine:'pi',status:'draining',candidateVersion:'2.0.5',reason:'queue'};
  expect(await f.run(f.cmd)).toEqual(receipt);
  expect(await f.run(f.cmd)).toEqual(receipt);
  await expect(f.run({...f.cmd,user:'bob'})).rejects.toThrow();
  expect(await f.create()(f.cmd)).toEqual({status:'unknown'});
  const operationId=f.cmd.operationId;
  expect(await f.run({action:'cancel-drain',operationId})).toMatchObject({status:'cancelled'});
  expect(await f.create()({action:'executor-result',operationId})).toMatchObject({status:'cancelled'});
  expect(f.state.starts).toBe(1);
 }finally{await f.close();}
});

it('reinstates a cold task only after the Host confirms the exact current artifact, without opening it',async()=>{
 const f=await fixture();
 try{
  const restore={action:'restore-executor',user:'alice',taskId:'job',expectedGeneration:3,plan:'pair',profile:'pi205'};
  for(const invalid of [{user:undefined},{user:'../a'},{taskId:''},{expectedGeneration:4},{owner:'override'},{cli:'x'}]){
   await expect(f.run({...restore,...invalid})).rejects.toThrow();
  }
  expect(f.state.restores).toBe(0);
  await expect(f.run({...restore,user:'bob'})).rejects.toThrow();
  await expect(f.run({...restore,profile:'elsewhere'})).rejects.toThrow();
  await expect(f.run({...restore,profile:'pi204'})).rejects.toThrow();
  expect(await f.run(restore)).toEqual({status:'restored',engine:'pi',version:'2.0.5'});
  expect(f.state.starts).toBe(0);
 }finally{await f.close();}
});

it('pins the approved predecessor alongside the candidate, refusing a different source and changed retries',async()=>{
 const f=await fixture();
 try{
  for(const fallback of ['elsewhere','pi205','../pi204',{}])
    await expect(f.run({...f.cmd,fallback})).rejects.toThrow();
  expect(f.state.starts).toBe(0);
  expect(await f.run({...f.cmd,fallback:'pi204'})).toMatchObject({status:'draining'});
  expect(f.state.fallback).toBe(sha256('old'));
  await expect(f.run(f.cmd)).rejects.toThrow();
  expect(f.state.starts).toBe(1);
 }finally{await f.close();}
});
