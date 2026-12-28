import {it,expect} from 'vitest';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RunnerManager} from '../src/host/runners.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {HostServer} from '../src/host/server.js';
import type {DesktopProvider} from '../src/host/desktop-provider.js';

async function fixture(provider?:DesktopProvider){
 const root=await mkdtemp(join(tmpdir(),'tool-revoke-')),manager=new RunnerManager(join(root,'testing'));
 await manager.handleWeb({action:'save',runner:{name:'fixture',platform:'windows',username:'test',host:'mock.invalid',port:22,workdir:''},desktopAllowed:true});
 const tools=new CoffeeTools(provider);
 const server=createServer((req,res)=>{void tools.handle(req,res);});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const url='http://127.0.0.1:'+(server.address() as any).port+'/coffee-tools';
 const open=async(scope='a',engine:'pi'|'codex'='pi')=>{
  const endpoint=tools.open(url,{scope,task:'job',engine,generation:'1',workspace:root,manager,current:async()=>true});
  await tools.begin(scope,'job','task',crypto.randomUUID());
  const send=async(tool:string,args:object)=>await (await fetch(url,{method:'POST',
   headers:{authorization:'Bearer '+endpoint.token},body:JSON.stringify({tool,args})})).json() as any;
  const search=async(query:string)=>(await send('search',{query})).matches?.[0]?.handle;
  const call=(name:string,handle:string,args:object)=>send(engine==='pi'?'call':name,{handle,arguments:args});
  return {search,call};
 };
 return {root,tools,open,manager,async close(){await tools.close();server.closeAllConnections();server.close();await rm(root,{recursive:true,force:true});}};
}

it.each(['pi','codex'] as const)('immediately revokes cached %s handles and keeps another account usable',async engine=>{
 const f=await fixture();
 try{
  const received:string[]=[];
  f.manager.run=async(_,op)=>{received.push(op.kind);return {code:0,stdout:'ok',stderr:''};};
  const a=await f.open('a',engine),b=await f.open('b',engine);
  const old=await a.search('runner.exec'),other=await b.search('runner.exec');
  const before=await f.tools.toolActivity('a','job');
  const done=f.tools.revokeTools('a','job');
  const args={environment:'windows',command:'example'};
  expect(await a.call('exec',old,args)).toMatchObject({dispatch:'not_sent',reason:'permission_revoked'});
  await done;
  expect((await f.tools.toolActivity('a','job')).revision).toBeGreaterThan(before.revision);
  expect(await (await f.open('a',engine)).search('runner.exec')).toBeUndefined();
  expect(await b.call('exec',other,args)).toMatchObject({status:'verified'});
  expect(received).toEqual(['exec']);
 }finally{await f.close();}
});

it('keeps the private Host revocation across controllers and never opens another testing grant for the task',async()=>{
 const f=await fixture();
 const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('No agent expected');}};
 const sshme=new RunnerManager(join(f.root,'personal'),'sshme');
 const host=()=>new HostServer({factory,runners:f.manager,sshme,port:0});
 const before=host(),after=host();
 try{
  await before.revokeTools('a','job');
  expect(await after.toolActivity('a','job')).toMatchObject({revoked:true,unknown:false});
  expect(await after.toolActivity('b','job')).toMatchObject({revoked:false,unknown:false});
  expect(await f.tools.toolActivity('a','job',sshme.root)).toMatchObject({revoked:true,unknown:false});
  expect(await (await f.open()).search('runner.exec')).toBeUndefined();
  expect(await (await f.open('b')).search('runner.exec')).toBeTruthy();
 }finally{await before.close();await after.close();await f.close();}
});

it('reports a running command, blocks subsequent steps and retains its unknown receipt across a Host replacement',async()=>{
 const f=await fixture();
 let start!:()=>void,finish!:()=>void;
 const sent=new Promise<void>(r=>{start=r;}),ack=new Promise<void>(r=>{finish=r;});
 const received:string[]=[];
 try{
  f.manager.run=async(_,op)=>{
   received.push(op.kind);start();await ack;
   if(!op.signal?.aborted)received.push('next');
   return {code:255,stdout:'',stderr:''};
  };
  const a=await f.open();
  const handle=await a.search('runner.exec');
  const waiting=a.call('exec',handle,{environment:'windows',command:'batch'});
  await sent;
  const before=await f.tools.toolActivity('a','job');
  expect(before).toMatchObject({inFlight:1,unknown:false,revoking:false});
  await f.tools.revokeTools('a','job');
  expect(await f.tools.toolActivity('a','job')).toMatchObject({inFlight:1,revoked:true});
  finish();await waiting;
  await expect.poll(()=>f.tools.toolActivity('a','job')).toMatchObject({inFlight:0,revoked:true,unresolved:1});
  expect(received).toEqual(['exec']);
  const fresh=new CoffeeTools();
  try{
   expect(await fresh.toolActivity('a','job',f.manager.root)).toMatchObject({unresolved:1,revoked:true});
   expect(await fresh.toolActivity('b','job',f.manager.root)).toMatchObject({unresolved:0,revoked:false});
  }finally{await fresh.close();}
 }finally{finish();await f.close();}
});

it('cancels an old device grant between steps and never considers an unconfirmed stop safe',async()=>{
 let dispatched!:()=>void,allow!:()=>void,stop!:()=>void;
 const accepted=new Promise<void>(r=>{dispatched=r;}),pause=new Promise<void>(r=>{allow=r;}),closing=new Promise<void>(r=>{stop=r;});
 const steps:string[]=[];
 const f=await fixture({id:'desktop-runner',version:'0.13.2',capabilities:[
  {name:'desktop.inspect',effect:'observe',description:'Read',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'desktop.run',effect:'write',description:'Step',inputSchema:{type:'object',properties:{base:{type:'string'}},additionalProperties:false}}
 ],async open(binding){
  return {async close(){await closing;throw Error('unconfirmed');},
   async invoke({name,signal}){
    if(name==='desktop.inspect')return {status:'ok',result:{status:'observed',view:'private',access:'control'}};
    steps.push('accepted');dispatched();await pause;
    if(await binding.current()&&!signal.aborted)steps.push('next');
    return {status:'effect_unknown',result:{dispatch:'unknown'}};
   }};
 }});
 try{
  const a=await f.open('a','codex');
  await a.call('inspect',await a.search('desktop.inspect'),{});
  const handle=await a.search('desktop.run');
  const request=a.call('run',handle,{base:'private'});
  await accepted;
  const done=f.tools.revokeTools('a','job');
  const stopping=await f.tools.toolActivity('a','job');
  expect(stopping).toMatchObject({revoked:true,revoking:true});
  allow();stop();await Promise.all([request,done]);
  expect(steps).toEqual(['accepted']);
  const after=await f.tools.toolActivity('a','job');
  expect(after).toMatchObject({unknown:true,revoked:true,revoking:false,unresolved:1});
  expect(after.revision).toBeGreaterThan(stopping.revision);
  expect(await new CoffeeTools().toolActivity('a','job',f.manager.root)).toMatchObject({unknown:true,unresolved:1});
  expect(await a.call('run',handle,{base:'private'})).toMatchObject({reason:'permission_revoked',dispatch:'not_sent'});
 }finally{allow();stop();await f.close();}
});

it('atomically fences the observed task tools for handoff and refuses stale observations', async () => {
 const f=await fixture();
 try {
  await f.open('a');
  const before=await f.tools.toolActivity('a','job');
  f.tools.end('a','job');
  expect(()=>f.tools.holdHandoff('a','job',before.revision)).toThrow();
  const current=await f.tools.toolActivity('a','job');
  const held=f.tools.holdHandoff('a','job',current.revision);
  try {
   await expect(f.tools.begin('a','job','blocked','bid')).rejects.toThrow();
   expect(await (await f.open('b')).search('runner.inspect')).toBeTruthy();
   held.assertHeld();
   await f.tools.revokeTools('a','job');
   expect(()=>held.assertHeld()).toThrow();
  } finally {held.release();}
 }finally{await f.close();}
});

it('targets only an explicit existing scope and task from the private owner command and returns a minimal receipt',async()=>{
 const f=await fixture();
 const {operatorRevoke}=await import('../scripts/lib/rolling-owner.mjs');
 const host=new HostServer({port:0,requireUser:true,factory:{} as any,scopeForUser:async user=>({
  factory:{} as any,workspaces:{root:join(f.root,'work-'+user),lookup:async(id:string)=>user==='a'&&id==='job'?{id}:undefined} as any,
  runners:f.manager
 })});
 const command={action:'revoke-tools',user:'a',taskId:'job'};
 try{
  for(const invalid of [{user:undefined},{user:null},{user:'../a'},{taskId:'other'},{user:'b'},{engine:'pi'},{taskId:''}]){
   await expect(operatorRevoke(host,{...command,...invalid})).rejects.toThrow();
  }
  expect(await f.tools.toolActivity('a','job',f.manager.root)).toMatchObject({revoked:false});
  const read={...command,action:'revocation-status'};
  expect(await operatorRevoke(host,read)).toEqual({status:'not_revoked',inFlight:0,unresolved:0});
  await expect(operatorRevoke(host,{...read,user:'b'})).rejects.toThrow('Unknown tool task');
  expect(await operatorRevoke(host,command)).toEqual({status:'revoked',inFlight:0,unresolved:0});
  expect(await operatorRevoke(host,read)).toEqual({status:'revoked',inFlight:0,unresolved:0});
  expect(await f.tools.toolActivity('a','job',f.manager.root)).toMatchObject({revoked:true});
  expect(await f.tools.toolActivity('b','job',f.manager.root)).toMatchObject({revoked:false});
 }finally{await host.close();await f.close();}
});
