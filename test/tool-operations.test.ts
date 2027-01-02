import {it,expect} from 'vitest';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RunnerManager} from '../src/host/runners.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {requestTool} from '../src/host/tool-registry/client.js';
import type {DesktopProvider} from '../src/host/desktop-provider.js';

async function fixture(provider?:DesktopProvider){
 const root=await mkdtemp(join(tmpdir(),'tool-operations-')),manager=new RunnerManager(join(root,'testing'));
 const {runner}=await manager.handle({action:'save',runner:{name:'fixture',platform:'windows',username:'test',host:'first.invalid',port:22,workdir:''}}) as any;
 const sent:string[]=[];
 manager.run=async(_,op)=>{sent.push(op.kind);return {code:0,stdout:'private output',stderr:''};};
 let tools=new CoffeeTools(provider);
 const host=createServer((req,res)=>{void tools.handle(req,res);});
 host.listen(0,'127.0.0.1');await once(host,'listening');
 const url='http://127.0.0.1:'+(host.address() as any).port+'/coffee-tools';
 const open=async(engine:'pi'|'codex',request='request-1',scope='a')=>{
  const endpoint=tools.open(url,{scope,task:'sample',engine,generation:'1',workspace:root,manager,current:async()=>true});
  await tools.begin(scope,'sample','task',request);
  const send=async(name:string,args:object,id?:number,client?:string)=>{
   const reply=await requestTool(endpoint,name,args,undefined,id,undefined,undefined,client);
   return JSON.parse((reply.content[0] as {text:string}).text);
  };
  return async(query:string,payload:object,id:number,client?:string)=>{
   const {matches}=await send('search',{query});
   const name=engine==='pi'?'call':query.split('.')[1];
   return send(name,{handle:matches[0].handle,arguments:payload},id,client);
  };
 };
 const resume=async(ref:string,scope='a',task='sample',generation='1',engine:'pi'|'codex'='pi')=>{
  const endpoint=tools.open(url,{scope,task,engine,generation,workspace:root,manager,current:async()=>true});
  await tools.begin(scope,task,'next step',crypto.randomUUID());
  const reply=await requestTool(endpoint,'search',{query:'runner.exec',resume:ref});
  return JSON.parse((reply.content[0] as {text:string}).text);
 };
 return {sent,open,resume,runner,manager,root,activity:()=>tools.toolActivity("a","sample",manager.root),read:(scope:string,id:string)=>tools.operation(scope,'sample',id),
  async restart(){await tools.close();tools=new CoffeeTools(provider);},
  async close(){await tools.close();host.closeAllConnections();host.close();await rm(root,{recursive:true,force:true});}
 };
}
const command={environment:'windows',command:'example'};

it('keeps work references scoped to the exact account, task, binding and engine across a Host restart',async()=>{
 const f=await fixture();
 try{
  const result=await (await f.open('pi'))('runner.exec',command,1);
  expect(result.workRef).toBeTruthy();
  await f.restart();
  for(const mismatch of [
   ()=>f.resume(result.workRef,'b'),()=>f.resume(result.workRef,'a','elsewhere'),
   ()=>f.resume(result.workRef,'a','sample','2'),()=>f.resume(result.workRef,'a','sample','1','codex')
  ])expect(await mismatch()).toMatchObject({matches:[],reason:'work_not_found',dispatch:'not_sent'});
  expect(await f.resume(result.workRef)).toMatchObject({matches:[{origin:'testing',intent:'test',workRef:result.workRef}]});
  expect(f.sent).toEqual(['exec']);
 }finally{await f.close();}
});

it('does not issue another write handle for an uncertain command after restart',async()=>{
 const f=await fixture();
 try{
  f.manager.run=async()=>{f.sent.push('accepted');return {code:255,stdout:'',stderr:''};};
  const result=await (await f.open('pi'))('runner.exec',command,1);
  await f.restart();
  expect(await f.resume(result.workRef)).toMatchObject({reason:'reconcile_required',matches:[],canReplay:false});
  expect(await f.resume('auto')).toMatchObject({reason:'reconcile_required',matches:[]});
  await f.manager.handle({action:'save',runner:{...f.runner,host:'replacement.invalid'}});
  expect(await f.resume(result.workRef)).toMatchObject({reason:'reconcile_required',workRef:result.workRef,matches:[],dispatch:'not_sent'});
  expect(f.sent).toEqual(['accepted']);
 }finally{await f.close();}
});

it.each(['pi','codex'] as const)('looks up a dispatched %s command after channel replacement, even if the transport ID changes',async engine=>{
 const f=await fixture();
 try{
  const first=await (await f.open(engine))('runner.exec',command,1);
  expect(first).toMatchObject({status:'verified',stdout:'private output'});
  await f.restart();
  const next=await f.open(engine);
  const replay=await next('runner.exec',{command:'example',environment:'windows'},2);
  expect(replay).toMatchObject({operationId:first.operationId,status:'verified',replay:true,canReplay:false});
  expect(replay).not.toHaveProperty('stdout');
  expect(f.sent).toEqual(['exec']);
  expect(await next('runner.exec',{...command,command:'another'},3)).toMatchObject({status:'verified',stdout:'private output'});
  expect(await (await f.open(engine,'request-2'))('runner.exec',command,1)).toMatchObject({status:'verified',stdout:'private output'});
  expect(await (await f.open(engine,'request-1','b'))('runner.exec',command,1)).toMatchObject({status:'verified',stdout:'private output'});
  expect(f.sent).toHaveLength(4);
 }finally{await f.close();}
});

it('queries a transfer interrupted after upload and does not submit it to the original or a replacement target',async()=>{
 const f=await fixture();
 try{
  await writeFile(join(f.root,'sample.txt'),'synthetic');
  f.manager.run=async(id,op)=>{
   f.sent.push(id+':'+op.kind);
   if(op.kind==='upload')throw Error('lost acknowledgement');
   return {code:0,stdout:JSON.stringify({root:'C:/fixture'}),stderr:''};
  };
  const args={direction:'upload',local:'sample.txt',remote:'file.txt'};
  const original=await (await f.open('pi'))('runner.transfer',args,10);
  expect(original).toMatchObject({status:'error',stage:'upload'});
  const first=[...f.sent];
  expect(first.some(name=>name.endsWith(':upload'))).toBe(true);
  await f.restart();
  const receipt=await (await f.open('pi'))('runner.transfer',args,11);
  expect(receipt).toMatchObject({status:'effect_unknown',operationId:original.operationId,replay:true,canReplay:false});
  await f.manager.handle({action:'save',runner:{...f.runner,host:'replacement.invalid'}});
  expect(await (await f.open('pi'))('runner.transfer',args,12)).toMatchObject({reason:'operation_conflict',dispatch:'not_sent'});
  expect(f.sent).toEqual(first);
 }finally{await f.close();}
});

it('retains an unconfirmed device input when a provider without its own journal is replaced',async()=>{
 const accepted:string[]=[];
 const f=await fixture({
  id:'desktop-runner',version:'0.13.2',
  capabilities:[
   {name:'desktop.inspect',description:'Observe',effect:'observe',inputSchema:{type:'object',properties:{},additionalProperties:false}},
   {name:'desktop.run',description:'Send',effect:'write',inputSchema:{type:'object',properties:{base:{type:'string'}},additionalProperties:false}}
  ],
  async open(){return {async close(){},async invoke({name,operationId}){
   if(name==='desktop.inspect')return {status:'ok',result:{status:'observed',view:'test',access:'control'}};
   accepted.push(operationId);
   return {status:'effect_unknown',result:{dispatch:'unknown'}};
  }};}
 });
 try{
  const [row]=(await f.manager.handleWeb({action:'list'}) as any).runners;
  await f.manager.handleWeb({action:'desktop',id:row.id,desktopVersion:row.desktopVersion,desktopAllowed:true});
  const call=await f.open('codex');
  await call('desktop.inspect',{},1);
  expect(await call('desktop.run',{base:'test'},2)).toMatchObject({status:'effect_unknown'});
  await f.restart();
  const retry=await f.open('codex');
  await retry('desktop.inspect',{},3);
  expect(await retry('desktop.run',{base:'test'},4)).toMatchObject({status:'effect_unknown',operationId:accepted[0],replay:true});
  expect(accepted).toHaveLength(1);
 }finally{await f.close();}
});

it('allows a fresh Codex MCP connection to reuse a sequence number for a distinct command but not replay the previous one',async()=>{
 const f=await fixture();
 try{
  const invoke=await f.open('codex');
  const one=crypto.randomUUID(),two=crypto.randomUUID();
  const original=await invoke('runner.exec',command,5,one);
  const other={...command,command:'distinct'};
  expect(await invoke('runner.exec',other,5,one)).toMatchObject({reason:'operation_conflict'});
  expect(await invoke('runner.exec',other,5,two)).toMatchObject({status:'verified',stdout:'private output'});
  expect(await invoke('runner.exec',command,6,two)).toMatchObject({operationId:original.operationId,replay:true});
  expect(f.sent).toHaveLength(2);
 }finally{await f.close();}
});

it('updates only the original receipt on a late device confirmation and keeps lookup account scoped',async()=>{
 let accept!:(id:string)=>void,release!:()=>void;
 const dispatched=new Promise<string>(r=>{accept=r;}),reply=new Promise<void>(r=>{release=r;});
 const accepted:string[]=[];
 const f=await fixture({
  id:'desktop-runner',version:'0.13.2',
  capabilities:[
   {name:'desktop.inspect',description:'Observe',effect:'observe',inputSchema:{type:'object',properties:{},additionalProperties:false}},
   {name:'desktop.run',description:'Send',effect:'write',inputSchema:{type:'object',properties:{base:{type:'string'}},additionalProperties:false}}
  ],
  async open(){return {async close(){},async invoke({name,operationId}){
   if(name==='desktop.inspect')return {status:'ok',result:{status:'observed',view:'test',access:'control'}};
   accepted.push(operationId);
   accept(operationId);await reply;
   return {status:'ok',result:{status:'delivered',dispatch:'sent'}};
  }};}
 });
 try{
  const [row]=(await f.manager.handleWeb({action:'list'}) as any).runners;
  await f.manager.handleWeb({action:'desktop',id:row.id,desktopVersion:row.desktopVersion,desktopAllowed:true});
  const call=await f.open('pi');
  await call('desktop.inspect',{},1);
  const waiting=call('desktop.run',{base:'test'},2);
  const id=await dispatched;
  await f.open('pi');
  await waiting;
  expect(await f.read('a',id)).toMatchObject({status:'effect_unknown',operationId:id,canReplay:false});
  await f.open('pi','request-1','b');
  expect(await f.read('b',id)).toBeUndefined();
  release();
  await expect.poll(()=>f.read('a',id)).toMatchObject({status:'delivered',dispatch:'sent',operationId:id});
  expect(accepted).toEqual([id]);
 }finally{release();await f.close();}
});

it('does not send an interrupted command again after changing its timeout or destination',async()=>{
 const f=await fixture();
 try{
  f.manager.run=async()=>{f.sent.push('first');return {code:255,stdout:'',stderr:''};};
  const original=await (await f.open('pi'))('runner.exec',command,1);
  expect(original).toMatchObject({dispatch:'unknown',reason:'remote_command_interrupted'});
  await f.restart();
  expect(await (await f.open('pi'))('runner.exec',{...command,timeoutMs:500},2)).toMatchObject({
   status:'effect_unknown',dispatch:'unknown',operationId:original.operationId,replay:true
  });
  await f.manager.handle({action:'save',runner:{...f.runner,host:'replacement.invalid'}});
  f.manager.run=async()=>{f.sent.push('other');return {code:0,stdout:'',stderr:''};};
  expect(await (await f.open('pi'))('runner.exec',command,3)).toMatchObject({reason:'operation_conflict',dispatch:'not_sent'});
  expect(f.sent).toEqual(['first']);
 }finally{await f.close();}
});
it('settles an unknown desktop effect in the original tool receipt and drain gate without sending it twice',async()=>{
 const {DesktopJournal}=await import('../src/host/desktop-journal.js');
 const accepted:string[]=[];
 let confirm=false;
 const storage=await mkdtemp(join(tmpdir(),'reconcile-'));
 const journal=await DesktopJournal.open(storage);
 const f=await fixture({
  id:'desktop-runner',version:'0.13.2',journal,
  capabilities:['inspect','run','status'].map(name=>({name:'desktop.'+name,description:name,
   effect:name==='run'?'write':name==='inspect'?'observe':'read',
   inputSchema:{type:'object',properties:{base:{type:'string'}},additionalProperties:false}})),
  async open(binding){
   journal.opened(binding);
   return {
    async close(){journal.stopped(binding,{confirmed:true});},
    async receipt(id){return {status:'ok',result:{operationId:confirm?id:'wrong',status:'delivered',dispatch:'sent',id:'one'}};},
    async invoke({name,operationId}){
     if(name==='desktop.inspect')return {status:'ok',result:{status:'observed',view:'test',access:'control'}};
     accepted.push(operationId);
     return {status:'effect_unknown',result:{dispatch:'unknown'}};
    },
   };
  },
 } as any);
 try{
  const [row]=(await f.manager.handleWeb({action:'list'}) as any).runners;
  await f.manager.handleWeb({action:'desktop',id:row.id,desktopVersion:row.desktopVersion,desktopAllowed:true});
  const call=await f.open('pi');
  await call('desktop.inspect',{},1);
  expect(await call('desktop.run',{base:'test'},2)).toMatchObject({status:'effect_unknown'});
  expect(await call('desktop.run',{base:'other'},5)).toMatchObject({operationId:accepted[0],status:'effect_unknown'});
  await call('desktop.status',{},3);
  expect(await f.activity()).toMatchObject({unresolved:1});
  confirm=true;
  expect(await call('desktop.status',{},4)).toMatchObject({operation:{operationId:accepted[0],status:'delivered'}});
  expect(await f.read('a',accepted[0])).toMatchObject({status:'delivered',dispatch:'sent',canReplay:false});
  expect(await f.activity()).toMatchObject({unresolved:0});
  expect(accepted).toHaveLength(1);
 }finally{await f.close();journal.close();await rm(storage,{recursive:true,force:true});}
});

it.each(['pi','codex'] as const)('keeps the selected remote login for %s cwd fallback and preserves the original receipt',async engine=>{
 const f=await fixture();
 try{
  const seen:string[]=[];
  f.manager.run=async(id,op)=>{
   if(op.kind!=='exec'||id!==f.runner.id)throw Error('unexpected route');
   seen.push(op.workdir??'configured');
   return op.workdir==='login'
    ?{code:0,stdout:'isolated folder',stderr:'',execution:{phase:'command',businessStarted:'started',directory:'login'}}
    :{code:73,stdout:'',stderr:'',execution:{phase:'workdir',businessStarted:'not_started',directory:'failed',reason:'access_denied'}};
  };
  const invoke=await f.open(engine);
  const first=await invoke('runner.exec',command,1);
  expect(first).toMatchObject({status:'error',dispatch:'sent',phase:'workdir',businessStarted:'not_started',testStarted:false});
  expect(first.next).toContain('workdir=login');
  await f.restart();
  const resumed=await f.open(engine);
  const discover=await resumed('runner.exec',{...command,workdir:'login'},2);
  expect(discover).toMatchObject({status:'verified',phase:'command',businessStarted:'started',testStarted:false});
  expect(seen).toEqual(['configured','login']);
  await f.restart();await f.open(engine);
  expect(await f.read('a',first.operationId)).toMatchObject({operationId:first.operationId,phase:'workdir',reason:'access_denied',
   businessStarted:'not_started',dispatch:'sent',testStarted:false,canReplay:false});
  expect(await f.read('a',discover.operationId)).toMatchObject({directory:'login',businessStarted:'started',testStarted:false});
  expect(seen).toHaveLength(2);
 }finally{await f.close();}
});

it('keeps a confirmed launch on the original unknown receipt across restart and blocks a cwd retry',async()=>{
 const f=await fixture();
 try{
  f.manager.run=async()=>{
   f.sent.push('exec');
   return {code:255,stdout:'',stderr:'',execution:{phase:'command',businessStarted:'started',directory:'prepared'}};
  };
  const first=await (await f.open('pi'))('runner.exec',command,1);
  expect(first).toMatchObject({businessStarted:'started',dispatch:'unknown',canReplay:false});
  await f.restart();
  const invoke=await f.open('pi');
  expect(await f.read('a',first.operationId)).toMatchObject({status:'effect_unknown',dispatch:'unknown',
   businessStarted:'started',phase:'command',directory:'prepared',canReplay:false});
  expect(await invoke('runner.exec',{...command,workdir:'login'},2)).toMatchObject({status:'refused',canReplay:false});
  expect(await f.activity()).toMatchObject({unresolved:1});
  expect(f.sent).toEqual(['exec']);
 }finally{await f.close();}
});

it('forwards an explicit directory and only reports its failure',async()=>{
 const f=await fixture();
 try{
  const seen:(string|undefined)[]=[];
  f.manager.run=async(_,op)=>{
   if(op.kind!=='exec')throw Error('unexpected route');
   seen.push(op.workdir);
   return {code:73,stdout:'',stderr:'',execution:{phase:'workdir',businessStarted:'not_started',
    directory:'failed',reason:'access_denied'}};
  };
  const invoke=await f.open('codex');
  expect(await invoke('runner.exec',{...command,workdir:'relative'},1)).toMatchObject({status:'refused',reason:'invalid_arguments'});
  const failed=await invoke('runner.exec',{...command,workdir:'D:/requested'},2);
  expect(failed).toMatchObject({status:'error',directoryPolicy:'explicit',businessStarted:'not_started',
   next:expect.stringContaining('requested directory')});
  expect(failed.next).not.toContain('workdir=login');
  expect(seen).toEqual(['D:/requested']);
 }finally{await f.close();}
});
