import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {serveCommands} from '../windows/once.mjs';

// The fixture plays an interactive application. It never connects to Cua.
const key=()=>randomBytes(32).toString('hex');
const nonce=()=>randomBytes(16).toString('hex');
async function command(route,message,session){
 const name=session?createHash('sha256').update(session+route).digest('hex').slice(0,32):route;
 const server=createServer();
 const connected=once(server,'connection',{signal:AbortSignal.timeout(3000)});
 const ready=once(server,'listening');
 server.listen('\\\\.\\pipe\\coffee-r14-'+name);
 try{
  await ready;
  const [socket]=await connected;
  socket.write(JSON.stringify(message)+'\n');
  let line='';
  for await(const chunk of socket.setEncoding('utf8'))line+=chunk;
  return JSON.parse(line);
 }finally{server.close()}
}

test('separate local command pipes share one assistant from open through close',async t=>{
 const session=key(),input=new PassThrough(),first=nonce();
 t.after(()=>input.destroy());
 const opening=command(first,{session,id:1,name:'open'});
 let text='start';
 serveCommands({initial:first,notifications:input,onStop:()=>{},onRequest:({name,id,args},reply)=>{
  if(name==='run')text=args.text;
  reply({id,result:name==='close'?{confirmed:true}:{text}});
 }});
 assert.deepEqual(await opening,{id:1,result:{text:'start'}});
 async function issue(id,name,args){
  const path=nonce();
  const pending=command(path,{session,id,name,args},session);
  input.write(path+'\n');
  return pending;
 }
 assert.deepEqual(await issue(2,'run',{text:'写入 ✓'}),{id:2,result:{text:'写入 ✓'}});
 assert.deepEqual(await issue(3,'inspect'),{id:3,result:{text:'写入 ✓'}});
 assert.deepEqual(await issue(4,'close'),{id:4,result:{confirmed:true}});
});

test('wrong session, repeated id and second open cannot inject an operation',async t=>{
 const session=key(),input=new PassThrough(),first=nonce();
 t.after(()=>input.destroy());
 const opening=command(first,{session,id:1,name:'open'});
 let count=0;
 serveCommands({initial:first,notifications:input,onStop:()=>{},onRequest:({name,id},reply)=>{
  if(name==='run')count++;
  reply({id,result:{count}});
 }});
 await opening;
 async function issue(id,name,secret=session){
  const path=nonce();
  const pending=command(path,{session:secret,id,name},session);
  input.write(path+'\n');
  return pending;
 }
 assert.deepEqual(await issue(2,'run',key()),{id:2,error:'invalid_session'});
 assert.deepEqual(await issue(3,'run'),{id:3,result:{count:1}});
 assert.deepEqual(await issue(3,'run'),{id:3,error:'stale_request'});
 assert.deepEqual(await issue(4,'open'),{id:4,error:'invalid_session'});
 assert.deepEqual(await issue(5,'inspect'),{id:5,result:{count:1}});
});

import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';

const windows=fileURLToPath(new URL('../windows/',import.meta.url));
const ps=['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File'];
function start(script,args=[]){
 const child=spawn('powershell.exe',[...ps,script,...args],{cwd:windows,windowsHide:true});
 const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
 let err='';
 child.stderr.on('data',chunk=>err+=chunk);
 const ended=once(child,'close');
 return {child,ended,async next(){
  const {done,value}=await lines.next();
  assert.equal(done,false,'command closed unexpectedly '+err);
  return JSON.parse(value);
 }};
}

test('relay -Once processes use a single interactive endpoint and preserve exact Unicode', {skip:process.platform!=='win32'},async t=>{
 const tmp=await mkdtemp(join(tmpdir(),'cu-test-'));
 t.after(()=>rm(tmp,{recursive:true,force:true,maxRetries:5}));
 const worker=join(tmp,'sample.mjs');
 // This is the external desktop stand-in. No scheduled task, Cua or GUI.
 await writeFile(worker,`
 import {serveCommands} from '${new URL('../windows/once.mjs',import.meta.url)}';
 let text='';
 serveCommands({initial:process.argv[2],notifications:process.stdin,onStop:()=>process.exit(),
  onRequest:({id,name,args},reply)=>{
   if(name==='run')text=args.text;
   reply({id,result:name==='close'?{confirmed:true}:{text}});
   if(name==='close')process.stdin.destroy();
  }});
 `);
 const script=join(tmp,'endpoint.ps1');
 await writeFile(script,`
 param($node,$route,$hash)
 $ErrorActionPreference='Stop'
 Add-Type -Path './ssh-pipe.cs'
 $listener=[CoffeePipe]::Listen('cu-once-'+$hash)
 $opening=[CoffeePipe]::Listen('coffee-r14-'+$route)
 $start=New-Object Diagnostics.ProcessStartInfo
 $start.FileName=$node
 $start.Arguments='"'+$PSScriptRoot+'\\sample.mjs" '+$route
 $start.UseShellExecute=$false
 $start.RedirectStandardInput=$true
 $worker=[Diagnostics.Process]::Start($start)
 try{
  [CoffeePipe]::Validate($opening,[Diagnostics.Process]::GetCurrentProcess().SessionId,3500)
  [CoffeePipe]::Exchange($opening,[CoffeePipe]::ReadCommand())
  [CoffeePipe]::Forward($listener,$worker)
 }finally{
  $opening.Dispose()
  $listener.Dispose()
  $worker.StandardInput.Close()
  $worker.Dispose()
 }`);
 const session=key();
 const hash=createHash('sha256').update(session).digest('hex');
 const endpoint=start(script,[process.execPath,nonce(),hash]);
 t.after(()=>endpoint.child.kill());
 endpoint.child.stdin.end(JSON.stringify({session,id:1,name:'open'})+'\n');
 assert.deepEqual(await endpoint.next(),{id:1,result:{text:''}});
 async function issue(id,name,args){
  const cli=start('relay.ps1',['-Once']);
  cli.child.stdin.end(JSON.stringify({session,id,name,args})+'\n');
  const result=await cli.next();
  assert.equal((await cli.ended)[0],0);
  return result;
 }
 const text='空格 \n \u{1f3bc} ✓';
 assert.deepEqual(await issue(2,'run',{text}),{id:2,result:{text}});
 assert.deepEqual(await issue(3,'inspect'),{id:3,result:{text}});
 assert.deepEqual(await issue(4,'close'),{id:4,result:{confirmed:true}});
 assert.equal((await endpoint.ended)[0],0);
});

test('real read worker refuses control and still acknowledges CLI heartbeat and release', {skip:process.platform!=='win32'},async t=>{
 const session=key(),first=nonce();
 const opening=command(first,{session,id:1,name:'open',args:{mode:'control'}});
 const worker=spawn(process.execPath,['worker.mjs','\\\\.\\pipe\\coffee-r14-'+first,key(),'--once'],
  {cwd:windows,windowsHide:true});
 t.after(()=>worker.kill());
 const ended=once(worker,'close');
 assert.deepEqual(await opening,{id:1,error:'read_only_candidate'});
 async function issue(id,name){
  const path=nonce();
  const result=command(path,{session,id,name},session);
  worker.stdin.write(path+'\n');
  return result;
 }
 assert.deepEqual(await issue(2,'ping'),{id:2,result:{}});
 assert.deepEqual(await issue(3,'close'),{id:3,result:{confirmed:true}});
 assert.equal((await ended)[0],0);
});

test('invalid single command fails without echoing the private session', {skip:process.platform!=='win32'},async()=>{
 const secret=key();
 const cli=spawn('powershell.exe',[...ps,'relay.ps1','-Once'],{cwd:windows,windowsHide:true});
 const ended=once(cli,'close');
 let data='';
 for(const stream of [cli.stdout,cli.stderr])stream.on('data',chunk=>data+=chunk);
 cli.stdin.end('{"session":"'+secret+'","name":"run","args":not-json}\n');
 assert.notEqual((await ended)[0],0);
 assert.equal(data.includes(secret),false);
 assert.equal(data.trim(),'invalid_command');
});

test('loss of an in-flight CLI client stops the assistant before another dispatch',async t=>{
 const session=key(),initial=nonce(),input=new PassThrough();
 t.after(()=>input.destroy());
 const opening=command(initial,{session,id:1,name:'open'});
 const active=Promise.withResolvers(),stopped=Promise.withResolvers();
 serveCommands({initial,notifications:input,onStop:stopped.resolve,onRequest:({name,id},reply)=>{
  if(name==='open')return reply({id,result:{}});
  active.resolve();
 }});
 await opening;
 const path=nonce();
 const server=createServer();
 t.after(()=>server.close());
 const connected=once(server,'connection');
 const name=createHash('sha256').update(session+path).digest('hex').slice(0,32);
 server.listen('\\\\.\\pipe\\coffee-r14-'+name);
 input.write(path+'\n');
 const [socket]=await connected;
 socket.write(JSON.stringify({session,id:2,name:'run'})+'\n');
 await active.promise;
 socket.destroy();
 await Promise.race([stopped.promise,new Promise((_,reject)=>
   setTimeout(()=>reject(Error('unobserved client disconnect')),1000).unref())]);
});
