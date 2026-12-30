import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cp,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {binding,fixture,hello} from '../examples/standalone.mjs';
import {release} from '../provider/index.mjs';

// Present the installed Provider with a cached package and a command-only SSH peer.
// The peer has no duplex streams. Each execute receives exactly one request.
async function installed(t,{launch,respond,mode='background',current=()=>true}={}){
 const dir=await mkdtemp(join(tmpdir(),'cu-oneshot-'));
 t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}));
 await cp(new URL('../provider',import.meta.url),join(dir,'provider'),{recursive:true});
 await cp(new URL('../package.json',import.meta.url),join(dir,'package.json'));
 await cp(new URL('../windows/framing.mjs',import.meta.url),join(dir,'windows/framing.mjs'));
 await writeFile(join(dir,'provider/pins.json'),JSON.stringify({
  file:'computer-use-'+release.assistant+'.zip',version:release.assistant,
  hash:'1'.repeat(64),manifest:'2'.repeat(64)
 }));
 const {createComputerUse}=await import(pathToFileURL(join(dir,'provider/index.mjs')).href);
 const calls=[],packets=[];
 let login,held=false,note='initial';
 const life=new AbortController();
 const provider=createComputerUse({root:dir,launch,current,signal:life.signal,
  async execute(command,bytes,{context,signal}){
   calls.push(command);
   if(command.startsWith('where.exe '))return {code:0,stdout:''};
   if(!bytes)return {code:0,stdout:'ready'};
   const m=JSON.parse(bytes.toString());
   packets.push(m);
   if(context.target.revision!=='local-v1'||signal.aborted||
     !Buffer.from(command.split(' ').at(-1),'base64').toString('utf16le').includes('-Once'))
    return {code:1,stdout:''};
   const custom=await respond?.(m,signal);
   if(custom)return custom;
   const reply=result=>({code:0,stdout:JSON.stringify({id:m.id,result})+'\n'});
   if(m.name==='open'&&m.id===1&&!login){
    login=m.session;
    return reply(hello);
   }
   if(!login||m.session!==login)return {code:1,stdout:''};
   if(m.name==='inspect'){
    held=m.args.requestControl===true&&m.args.window==='w1';
    return reply({status:'observed',access:held?'control':'view',windowId:'w1',view:held?'edit':'read',note});
   }
   if(m.name==='run'&&held&&m.args.base==='edit'){
    note=m.args.steps[0].value;
    return reply({status:'verified',dispatch:'sent',operationId:m.args.operationId});
   }
   if(m.name==='close'){login=null;return reply({confirmed:true})}
   return {code:1,stdout:''};
  }
 });
 t.after(()=>provider.shutdown());
 return {session:await provider.open(binding(mode)),calls,packets,life};
}

test('P3-2: a command-only host edits and verifies one window across independent SSH requests',async t=>{
 const {session,calls,packets}=await installed(t);
 assert.equal((await session.status()).result.state,'unverified');
 assert.deepEqual(calls,[]);
 const read=await session.inspect({window:'Review'});
 assert.equal(read.result.note,'initial',JSON.stringify(read));
 const access=await session.inspect({window:read.result.windowId,requestControl:true});
 const value='校对 "ABC" ✓';
 const result=await session.run({base:access.result.view,steps:[{op:'set',value}]},'one');
 assert.equal(result.result.status,'verified');
 assert.equal((await session.inspect({window:'w1'})).result.note,value);
 assert.equal((await session.status()).result.transport,'cli');
 assert.equal((await session.close()).confirmed,true);
 assert.deepEqual(packets.map(p=>p.name),['open','inspect','inspect','run','inspect','close']);
 assert.match(packets[0].session,/^[a-f0-9]{64}$/);
 assert.ok(calls.every(cmd=>!cmd.includes(value)&&!cmd.includes(packets[0].session)));
});

test('P3: unavailable stream establishment falls back before open, an authorization failure does not',async t=>{
 for(const reason of ['rpc_unavailable','permission_denied']){
  const {session,packets}=await installed(t,{async launch(){throw Error(reason)}});
  const observed=await session.inspect({window:'Review'});
  if(reason==='rpc_unavailable'){
   assert.equal(observed.result.note,'initial',JSON.stringify(observed));
   assert.equal((await session.status()).result.transport,'cli');
  }else{
   assert.equal(observed.status,'refused');
   assert.equal(observed.reason,reason);
   assert.deepEqual(packets,[]);
  }
  await session.close();
 }
});

test('P3: RPC loss after writing switches the next observation to CLI, verifying the original operation once',async t=>{
 let saved;
 const rpc=fixture(({name,args},child)=>{
  if(name==='run'){
   saved=args.operationId;
   child.stdout.end();
   return null;
  }
 });
 const {session,packets}=await installed(t,{
  launch:(_,request)=>rpc.options.channel(request),
  respond({id,name,args}){
   if(name==='reconcile'||name==='receipt'){
    if(args.id!==saved)return {code:1,stdout:''};
    const result={operationId:saved,status:'verified',dispatch:'sent',token:'original-proof',settled:args.ack==='original-proof'};
    return {code:0,stdout:JSON.stringify({id,result})};
   }
  }
 });
 const first=await session.inspect({window:'Review'});
 assert.equal((await session.status()).result.transport,'rpc');
 const edit=await session.inspect({window:first.result.windowId,requestControl:true});
 const draft={base:edit.result.view,steps:[{op:'set',value:'once'}]};
 assert.equal((await session.run(draft,'op42')).status,'effect_unknown');
 assert.equal((await session.run(draft,'different')).status,'refused');
 const after=await session.inspect({window:'Review'});
 assert.equal((await session.status()).result.transport,'cli');
 assert.equal(packets[0].args.previousWorker,hello.workerId);
 assert.equal(packets[0].args.expectedInstance,hello.instance);
 assert.equal(after.result.reconciliation?.settled,true);
 assert.equal((await session.receipt('op42')).result.status,'verified');
 assert.equal((await session.close()).confirmed,true);
 assert.deepEqual([...rpc.sent,...packets].filter(m=>m.name==='run').map(m=>m.args.operationId),['op42']);
});

test('P3: the CLI session retains a live worker between commands and ends its lease on cancellation',async t=>{
 const {session,packets,life}=await installed(t,{respond({name,id}){
  if(name==='ping')return {code:0,stdout:JSON.stringify({id,result:{}})};
 }});
 t.mock.timers.enable({apis:['setInterval']});
 assert.equal((await session.inspect({window:'Review'})).status,'ok');
 t.mock.timers.tick(10000);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(packets.at(-1).name,'ping');
 life.abort();
 assert.equal((await session.close()).confirmed,true);
 t.mock.timers.tick(30000);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(packets.at(-1).name,'close');
});

test('P2: the public status distinguishes a verified cache hit from a fresh upload and an unverified launch',async t=>{
 const {session}=await installed(t);
 assert.equal((await session.status()).result.deployment,undefined);
 await session.inspect({window:'Review'});
 const {result}=await session.status();
 assert.deepEqual(result.deployment,{cached:true,deviceHash:'1'.repeat(64),bytes:0});
 result.deployment.cached=false;
 assert.equal((await session.status()).result.deployment.cached,true);
 await session.close();
});

test('P3: losing a heartbeat still allows one acknowledged stop on the same CLI session',async t=>{
 const {session,packets}=await installed(t,{respond({name}){
  if(name==='ping')throw Error('lost response');
 }});
 t.mock.timers.enable({apis:['setInterval']});
 assert.equal((await session.inspect({window:'Review'})).status,'ok');
 t.mock.timers.tick(10000);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal((await session.close()).confirmed,true);
 assert.deepEqual(packets.map(p=>p.name),['open','inspect','ping','close']);
});

test('P3: stop cancels an in-flight command before waiting on the independent close receipt',async t=>{
 const runStarted=Promise.withResolvers(),closeStarted=Promise.withResolvers(),ack=Promise.withResolvers();
 const {session,life}=await installed(t,{async respond({name},signal){
  if(name==='run'){
   runStarted.resolve(signal);
   await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
   throw Error('aborted');
  }
  if(name==='close'){
   closeStarted.resolve(signal);
   await ack.promise;
  }
 }});
 await session.inspect({window:'Review'});
 const grant=await session.inspect({window:'w1',requestControl:true});
 const op=session.run({base:grant.result.view,steps:[{op:'set',value:'cancelled'}]},'test-stop');
 const inFlight=await runStarted.promise;
 life.abort();
 const closeSignal=await closeStarted.promise;
 try{
  assert.equal(inFlight.aborted,true);
  assert.equal(closeSignal.aborted,false);
 }finally{ack.resolve()}
 assert.equal((await op).status,'effect_unknown');
 assert.equal((await session.close()).confirmed,true);
});
