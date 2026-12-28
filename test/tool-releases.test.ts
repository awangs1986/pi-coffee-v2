import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect} from 'vitest';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {partDigest} from '../scripts/lib/release-combination.mjs';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {ToolReleases} from '../src/host/tool-registry/releases.js';
import {requestTool} from '../src/host/tool-registry/client.js';
import {RunnerManager} from '../src/host/runners.js';
import {PluginPolicy} from '../src/shared/plugin-policy.js';

async function setup(holdFirst?:()=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'tool-releases-'));
 await mkdir(join(root,'dist'));
 const manager=new RunnerManager(join(root,'testing'));
 await manager.handle({action:'save',runner:{name:'remote',username:'test',platform:'windows',host:'example.invalid',port:22,workdir:''}});
 class Readers extends ToolReleases {
  override reader(){
   const reader=super.reader();
   if(!reader||!holdFirst)return reader;
   return {...reader,inspect:async(view:Parameters<typeof reader.inspect>[0])=>{
    const wait=holdFirst;
    holdFirst=undefined;
    if(wait)await wait();
    return reader.inspect(view);
   }};
  }
 }
 const file=join(root,'policy.json'),policy=new PluginPolicy(file);
 await writeFile(file,JSON.stringify({instance:'fixture',generation:1,inspect:true,desktop:true}),{mode:0o600});
 const releases=new Readers(),tools=new CoffeeTools(undefined,releases,policy);
 const host=createServer((req,res)=>{void tools.handle(req,res);});
 host.listen(0,'127.0.0.1');await once(host,'listening');
 const url='http://127.0.0.1:'+(host.address() as any).port+'/coffee-tools';
 async function task(engine:'pi'|'codex',scope:string){
  const endpoint=tools.open(url,{scope,task:'job',engine,generation:'one',workspace:root,manager,current:async()=>true});
  const request=async(tool:string,args:object)=>{
   const reply=await requestTool(endpoint,tool,args);
   return JSON.parse((reply.content[0] as {text:string}).text);
  };
  const begin=()=>tools.begin(scope,'job','inspect',crypto.randomUUID());
  const search=async()=>(await request('search',{query:'runner.inspect'})).matches[0];
  const invoke=(handle:string)=>request(engine==='pi'?'call':'target',{handle,arguments:{}});
  await begin();
  return {begin,search,invoke};
 }
 async function stage(version:string,code=`export function inspect(view){return {summary:'reader-${version}-'+view.platform}}`){
  const entry='dist/reader-'+version+'.js';
  const bytes=`export const id='runner.inspect',version='${version}',api=1;\n${code}`;
  await writeFile(join(root,entry),bytes);
  const digest=partDigest({role:'host',runtime:{[entry.slice(5)]:sha256(bytes)},dependencies:{}},[entry]);
  return {root,id:'runner.inspect',version,entry,digest};
 }
 async function close(){
  await tools.close();host.closeAllConnections();host.close();
  await rm(root,{recursive:true,force:true});
 }
 return {stage,releases,task,close,policy,tools};
}

it('routes Pi and Codex discovery and the next read through the same Host after explicit activation',async()=>{
 const f=await setup();
 try{
  const v1=await f.stage('1.0.0');
  const first=await f.releases.prepare(v1);
  expect(f.releases.current(v1.id)).toBeUndefined();
  f.releases.activate(first,undefined);
  const pi=await f.task('pi','a');
  const old=await pi.search();
  expect(old).toMatchObject({name:v1.id,implementation:'1.0.0'});
  const v2=await f.stage('1.1.0');
  const candidate=await f.releases.prepare(v2);
  expect(f.releases.current(v1.id)).toMatchObject({digest:v1.digest});
  const codex=await f.task('codex','b');
  expect(await codex.invoke((await codex.search()).handle)).toMatchObject({summary:'reader-1.0.0-windows'});
  f.releases.activate(candidate,v1.digest);
  expect(f.releases.current(v1.id)).toMatchObject({version:v2.version,digest:v2.digest});
  expect(await pi.invoke(old.handle)).toMatchObject({implementation:v2.version,summary:'reader-1.1.0-windows'});
  for(const turn of [pi,codex,await f.task('codex','c')]){
   const match=await turn.search();
   expect(match.implementation).toBe('1.1.0');
   expect(await turn.invoke(match.handle)).toMatchObject({
    status:'observed',purpose:'testing',implementation:v2.version,summary:'reader-1.1.0-windows'
   });
  }
 }finally{await f.close();}
});

it.each(['pi','codex'] as const)('keeps only a dispatched %s read on its original release across activation and rollback',async engine=>{
 let start!:()=>void,finish!:()=>void;
 const started=new Promise<void>(r=>{start=r;}),pending=new Promise<void>(r=>{finish=r;});
 const f=await setup(async()=>{start();await pending;});
 try{
  const old=await f.releases.prepare(await f.stage('1.0.0'));
  f.releases.activate(old,undefined);
  const turn=await f.task(engine,'user');
  const {handle}=await turn.search();
  const next=await f.releases.prepare(await f.stage('1.1.0'));
  const waiting=turn.invoke(handle);
  await started;
  f.releases.activate(next,old.digest);
  expect(f.releases.observe(old).state).toBe('draining');
  expect(await turn.invoke(handle)).toMatchObject({implementation:'1.1.0',summary:'reader-1.1.0-windows'});
  const fresh=await turn.search();
  expect(fresh.implementation).toBe('1.1.0');
  finish();
  expect(await waiting).toMatchObject({implementation:'1.0.0',summary:'reader-1.0.0-windows'});
  await expect.poll(()=>f.releases.observe(old).state).toBe('retired');
  await f.releases.rollback(next);
  expect(await turn.invoke(fresh.handle)).toMatchObject({implementation:'1.0.0'});
  f.policy.change({instance:'fixture',expected:1,plugin:'runner.inspect',enabled:false,confirmed:true});
  expect(await turn.invoke(handle)).toMatchObject({status:'refused',reason:'provider_unavailable',dispatch:'not_sent'});
  expect(await turn.search()).toBeUndefined();
  f.policy.change({instance:'fixture',expected:2,plugin:'runner.inspect',enabled:true,confirmed:true});
  expect(await turn.invoke(fresh.handle)).toMatchObject({status:'refused',dispatch:'not_sent'});
  await turn.begin();
  expect(await turn.invoke((await turn.search()).handle)).toMatchObject({implementation:'1.0.0'});
  await f.tools.revokeTools('user','job');
  expect(await turn.invoke(handle)).toMatchObject({reason:'permission_revoked'});
 }finally{finish();await f.close();}
});

it('never selects a disabled, altered, stale, unprobed or incompatible implementation',async()=>{
 const f=await setup();
 try{
  const v1=await f.stage('1.0.0'),initial=await f.releases.prepare(v1);
  f.releases.activate(initial,undefined);
  const next=await f.stage('1.1.0');
  await expect(f.releases.prepare({...next,id:'unlisted',root:'/missing'})).rejects.toThrow('Unsupported tool');
  await expect(f.releases.prepare({...next,digest:v1.digest})).rejects.toThrow('Tool digest mismatch');
  expect(()=>f.releases.activate(next,v1.digest)).toThrow('Tool release changed');
  const staged=await f.releases.prepare(next);
  expect(()=>f.releases.activate(staged,undefined)).toThrow('Tool release changed');
  for(const code of [
   "import fs from 'node:fs';export function inspect(){return {summary:'unreachable'}}",
   "export function inspect(){return {summary:process.env.HOME}}",
   "export function inspect(view){return {summary:view.platform==='windows'?'':'ok'}}",
   "export function inspect(){return {summary:'ok',purpose:'sshme'}}"
  ]){
   await expect(f.releases.prepare(await f.stage('1.2.0',code))).rejects.toThrow('Incompatible tool');
  }
  expect(f.releases.current(v1.id)).toBe(initial);
  const pi=await f.task('pi','a');
  expect(await pi.invoke((await pi.search()).handle)).toMatchObject({implementation:'1.0.0',purpose:'testing'});
 }finally{await f.close();}
});

it('runs the reviewed snapshot even if the staged module path changes after preparation',async()=>{
 const f=await setup();
 try{
  const staged=await f.stage('1.0.0');
  const bytes=await readFile('src/host/tool-registry/inspection.mjs');
  staged.digest=partDigest({role:'host',runtime:{[staged.entry.slice(5)]:sha256(bytes)},dependencies:{}},[staged.entry]);
  await writeFile(join(staged.root,staged.entry),bytes);
  const prepared=await f.releases.prepare(staged);
  await writeFile(join(staged.root,staged.entry),"throw Error('changed')");
  f.releases.activate(prepared,undefined);
  const pi=await f.task('pi','a');
  expect(await pi.invoke((await pi.search()).handle)).toMatchObject({
   implementation:'1.0.0',summary:'Configured testing target (windows). Connection not checked.'
  });
 }finally{await f.close();}
});

it('refuses a mismatched running baseline before opening candidates or switching a tool',async()=>{
 const {prepareToolActivation}=await import('../scripts/lib/tool-activation.mjs');
 const releases=new ToolReleases();
 const id='runner.inspect';
 const active={version:'2.0.5',commit:'a'.repeat(40),parts:{[id]:{kind:'plugin',version:'1.0.0',digest:'a'.repeat(64)}}};
 const target={version:'2.0.6',commit:'b'.repeat(40),parts:{[id]:{kind:'plugin',version:'1.1.0',digest:'b'.repeat(64)}}};
 await expect(prepareToolActivation(releases,{active,target})).rejects.toThrow('Running tool differs from baseline');
 expect(releases.current(id)).toBeUndefined();
});
it('retires the old child only after overlapping calls, turn pins and unresolved effects settle',async()=>{
 const f=await setup();
 try{
  const a=await f.releases.prepare(await f.stage('1.0.0'));
  f.releases.activate(a,undefined);
  const before=f.releases.observe(a);
  const old=f.releases.reader()!;
  const second=f.releases.reader()!;
  const b=await f.releases.prepare(await f.stage('1.1.0'));
  const sent=f.releases.hold(a,'unconfirmed');
  const locked=f.releases.hold(a,'device');
  const calls=[old,second].map(reader=>reader.inspect({purpose:'testing',platform:'windows'}));
  f.releases.activate(b,a.digest);
  expect(f.releases.observe(a)).toMatchObject({turn:2,call:2,device:1,unconfirmed:1,state:'draining'});
  old.release();old.release();second.release();
  expect(await Promise.all(calls)).toEqual(['reader-1.0.0-windows','reader-1.0.0-windows']);
  locked();
  expect(f.releases.observe(a)).toMatchObject({state:'draining',turn:0,call:0,device:0,unconfirmed:1});
  expect(()=>process.kill(before.pid,0)).not.toThrow();
  sent();
  await expect.poll(()=>f.releases.observe(a).state).toBe('retired');
  expect(()=>process.kill(before.pid,0)).toThrow();
  expect(f.releases.current(a.id)).toBe(b);
  await expect(old.inspect({purpose:'testing',platform:'windows'})).rejects.toThrow();
 }finally{await f.close();}
});
it('rolls back one broken reader without replaying any in-flight call',async()=>{
 const f=await setup();
 try{
  const a=await f.releases.prepare(await f.stage('1.0.0'));
  f.releases.activate(a,undefined);
  const b=await f.releases.prepare(await f.stage('1.1.0',"let n=0;export function inspect(){if(++n>4)throw Error();return {summary:'new'}}"));
  f.releases.activate(b,a.digest);
  await expect.poll(()=>f.releases.observe(a).state).toBe('retired');
  const turn=f.releases.reader()!;
  await expect(turn.inspect({purpose:'testing',platform:'windows'})).rejects.toThrow();
  const result=await f.releases.rollback(b);
  expect(result.digest).toBe(a.digest);
  expect(f.releases.current(a.id)).not.toBe(a);
  expect(f.releases.observe(b).state).toBe('draining');
  await expect(f.releases.rollback(b)).rejects.toThrow('changed');
  turn.release();
  const pi=await f.task('pi','p');
  expect(await pi.invoke((await pi.search()).handle)).toMatchObject({implementation:'1.0.0'});
 }finally{await f.close();}
});
it('disables an unrecoverable reader rather than returning the built-in success',async()=>{
 const f=await setup();
 try{
  const a=await f.releases.prepare(await f.stage('1.0.0'));
  f.releases.activate(a,undefined);
  await expect(f.releases.rollback(a)).rejects.toThrow('rollback unavailable');
  expect(f.releases.current(a.id)).toBeUndefined();
  const codex=await f.task('codex','e');
  expect(await codex.invoke((await codex.search()).handle)).toMatchObject({status:'refused',reason:'provider_unavailable'});
 }finally{await f.close();}
});
