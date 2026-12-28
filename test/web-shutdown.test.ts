import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {testTls} from './fixtures/test-tls.js';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {WebBusinessController} from '../src/web/business-controller.js';
import {stageWeb} from './web-business-fixture.js';
import {createServer,type RequestListener} from 'node:http';
import {connect,type Socket} from 'node:net';
import {createInterface} from 'node:readline';
import {afterEach,expect,it} from 'vitest';
import {WebSocket,WebSocketServer} from 'ws';
import type {WebShutdownEvent} from '../src/web/drain.js';
import {WebServer} from '../src/web/server.js';

const address='127.0.0.1';
const cleanup:Array<()=>void|Promise<void>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
function pending<T>(){
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}
async function upstream(handle:RequestListener){
  const http=createServer(handle);
  const sockets=new Set<Socket>();
  http.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
  http.listen(0,address);await once(http,'listening');
  const port=(http.address() as {port:number}).port;
  cleanup.push(async()=>{
    for(const socket of sockets)socket.destroy();
    await new Promise<void>(done=>http.close(()=>done()));
  });
  return {http,hostUrl:'ws://'+address+':'+port+'/host',url:'http://'+address+':'+port};
}
async function gateway(hostUrl:string,grace=200,tls=false){
  const events:WebShutdownEvent[]=[];
  const web=new WebServer({hostUrl,port:0,shutdownGraceMs:grace,onShutdown:event=>events.push(event),
    ...(tls?{tls:testTls()}:{})});
  await web.start();cleanup.push(()=>web.close());
  const port=web.address().port;
  return {web,port,events,base:'http://'+address+':'+port};
}
async function raw(port:number){
  const socket=connect({host:address,port});
  socket.on('error',()=>{});
  cleanup.push(()=>{socket.destroy();});
  await once(socket,'connect');
  return socket;
}
const upgrade='GET /ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';

it('finishes accepted HTTP work, retires keep-alives and refuses a pipelined mutation while stopping',async()=>{
  const held=pending<import('node:http').ServerResponse>();let hits=0;
  const host=await upstream((_,res)=>{hits++;held.resolve(res);});
  const {web,port,events}=await gateway(host.hostUrl,2000);
  const idle=await raw(port);
  idle.write('GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n');
  expect(String((await once(idle,'data'))[0])).toContain('200 OK');
  const active=await raw(port);let text='';
  active.on('data',chunk=>{text+=chunk;});
  active.write('GET /api/workspace HTTP/1.1\r\nHost: localhost\r\n\r\n');
  const res=await held.promise;
  const closed=once(active,'close'),idleClosed=once(idle,'close');
  const done=web.close();
  expect(web.close()).toBe(done);
  await idleClosed;
  active.write('POST /api/workspace HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Length: 2\r\n\r\n{}');
  await expect.poll(()=>events[0]?.phase).toBe('drain');
  res.end('{"result":"preserved"}');
  await Promise.all([done,closed]);
  expect(hits).toBe(1);
  expect(text).toContain('preserved');
  expect(events.map(e=>e.phase)).toEqual(['drain','closed']);
  expect(events[0].requests).toBe(1);
  expect(events.at(-1)).toMatchObject({httpClosedMs:expect.any(Number),wsClosedMs:expect.any(Number)});
});

it('cancels an in-flight Host read and a pending upgrade without retrying them or disclosing the URL',async()=>{
  const entered=pending<void>(),aborted=pending<void>();let hits=0,closes=0;
  const host=await upstream((_,res)=>{
    if(++hits===2)entered.resolve();
    res.once('close',()=>{if(++closes===2)aborted.resolve();});
  });
  const {web,port,base,events}=await gateway(host.hostUrl);
  const browser=await raw(port);
  browser.write(upgrade);
  const read=fetch(base+'/api/conversations/hidden-task/native-export?token=redacted-fixture').then(()=>false,()=>true);
  await entered.promise;
  await web.close();
  await aborted.promise;
  expect(await read).toBe(true);
  expect(hits).toBe(2);
  expect(events[0]).toMatchObject({requests:1,upgrades:1});
  expect(events.map(e=>e.phase)).toEqual(['drain','force','closed']);
  expect(JSON.stringify(events)).not.toMatch(/hidden-task|redacted-fixture/);
});

it('closes both sides of the browser bridge, even with a second upgraded peer that ignores close',async()=>{
  const host=await upstream((_,res)=>res.end('{"protocolVersion":1}'));
  const peers=new WebSocketServer({server:host.http});
  const frames:string[]=[],detached=pending<void>();
  peers.on('connection',socket=>{
    socket.on('message',frame=>{frames.push(String(frame));socket.send('accepted');});
    socket.on('close',()=>detached.resolve());
  });
  const {web,port,events}=await gateway(host.hostUrl,400);
  const client=new WebSocket('ws://'+address+':'+port+'/ws');
  cleanup.push(()=>{client.terminate();});
  await once(client,'open');
  client.send('one prompt');
  await once(client,'message');
  const stalled=await raw(port);
  stalled.write(upgrade);
  expect(String((await once(stalled,'data'))[0])).toContain('101 Switching Protocols');
  const peerClosed=once(client,'close');
  await web.close();
  await detached.promise;
  expect((await peerClosed)[0]).toBe(1001);
  expect(events[0].websockets).toBe(2);
  expect(events.find(event=>event.phase==='force')?.websockets).toBeGreaterThan(0);
  expect(frames).toEqual(['one prompt']);
  expect(host.http.listening).toBe(true);
  expect(peers.clients.size).toBe(0);
});

it('releases a stalled LocalSend stream and its upstream after the grace period',async()=>{
  const stopped=pending<void>();
  const transfer=await upstream((_,res)=>{res.write('first chunk');res.once('close',()=>stopped.resolve());});
  const host=await upstream((_,res)=>res.end(JSON.stringify({scope:'sample',url:transfer.url})));
  const {web,base,events}=await gateway(host.hostUrl);
  await (await fetch(base+'/api/workspace')).json();
  const response=await fetch(base+'/api/localsend/v2/download?scope=sample');
  const reader=response.body!.getReader();
  expect((await reader.read()).done).toBe(false);
  const interrupted=reader.read().then(()=>false,()=>true);
  await web.close();
  await stopped.promise;
  expect(await interrupted).toBe(true);
  expect(events.find(event=>event.phase==='force')).toMatchObject({transfers:1,requests:1});
});

it('bounds an incomplete TLS handshake and permits the listening port to be reused',async()=>{
  const {web,port}=await gateway('ws://127.0.0.1:1/host',150,true);
  const partial=await raw(port);
  partial.write(Buffer.from([0x16,0x03]));
  await web.close();
  const next=createServer();
  next.listen(port,address);await once(next,'listening');
  await new Promise<void>(resolve=>next.close(()=>resolve()));
});

it.skipIf(process.platform==='win32')('the production Web entrypoint exits within 10s under SIGTERM despite an unfinished HTTP upload',async()=>{
  const child=spawn(process.execPath,['dist/src/main.js','web'],{
    env:{PATH:process.env.PATH,HOME:process.env.TMPDIR,PI_COFFEE_WEB_PORT:'0',PI_COFFEE_WEB_BIND:address,
      PI_COFFEE_ALLOW_UNAUTHENTICATED:'1',PI_COFFEE_DEFAULT_USER:'fixture',PI_COFFEE_MISHU:'off'},
    stdio:['ignore','pipe','pipe']
  });
  // Wait for stdio to drain too, otherwise the last event can arrive after 'exit'.
  const exit=once(child,'close');
  const lines=createInterface({input:child.stdout});
  const started=pending<number>(),events:WebShutdownEvent[]=[];
  const timings: Array<{role:string; stage:string; status:string; unknown:string[]}> = [];
  lines.on('line',line=>{
    const m=/Web http:\/\/127\.0\.0\.1:(\d+)/.exec(line);
    if(m)started.resolve(Number(m[1]));
    if(line.includes('"event":"web_shutdown"'))events.push(JSON.parse(line));
    if(line.includes('"event":"service_timing"'))timings.push(JSON.parse(line));
  });
  cleanup.push(async()=>{if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL');await exit;lines.close();});
  const port=await Promise.race([started.promise,exit.then(()=>{throw Error('Web exited before opening');})]);
  const socket=await raw(port);
  socket.write('POST /api/workspace HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Length: 500\r\nExpect: 100-continue\r\n\r\n{');
  expect(String((await once(socket,'data'))[0])).toContain('100 Continue');
  const begin=performance.now();
  child.kill('SIGTERM');
  expect(await exit).toEqual([0,null]);
  expect(performance.now()-begin).toBeLessThan(10000);
  expect(events.map(event=>event.phase)).toEqual(['drain','force','closed']);
  expect(events[1].requests).toBe(1);
  expect(timings.filter(event => event.status === 'completed').map(event => event.stage)).toEqual(['listen', 'close']);
  expect(timings.at(-1)).toMatchObject({role:'web', unknown:['businessReady']});
},20000);

it('releases a departed recent-page viewer without cancelling or repeating an accepted workspace write',async()=>{
  const readArrived=pending<void>(),readClosed=pending<void>(),writeArrived=pending<import('node:http').ServerResponse>();
  const hits:string[]=[];
  const host=await upstream((req,res)=>{
    hits.push(req.method!);
    if(req.method==='POST'){req.resume();writeArrived.resolve(res);return;}
    res.once('close',()=>readClosed.resolve());
    readArrived.resolve();
  });
  const {base,port}=await gateway(host.hostUrl);
  const writer=await raw(port),reader=await raw(port);
  writer.write('POST /api/workspace HTTP/1.1\r\nHost: 127.0.0.1:'+port+'\r\nOrigin: '+base+'\r\nContent-Length: 2\r\n\r\n{}');
  const pendingWrite=await writeArrived.promise;
  writer.destroy();
  reader.write('GET /api/conversations/source/recent-page HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await readArrived.promise;
  reader.destroy();
  await readClosed.promise;
  expect(pendingWrite.destroyed).toBe(false);
  pendingWrite.end('{}');
  expect(hits).toEqual(['POST','GET']);
},5000);

it('pins downloads and prepared streams to the original grant across switch, lost commit ACK and rollback',async()=>{
 const log:string[]=[];
 const done=pending<void>();
 const receiver=async(name:string)=>upstream(async(req,res)=>{
  const route=req.url?.split('?')[0].split('/').at(-1);
  log.push(name+':'+route);
  if(route==='download'){res.write(name);await done.promise;res.end('original');return;}
  if(route==='prepare-upload'){res.end(JSON.stringify({sessionId:'shared',files:{f:'file-'+name,remaining:'pending-'+name}}));return;}
  let bytes='';for await(const chunk of req)bytes+=chunk;log.push(name+':'+bytes);res.destroy();
 });
 const a=await receiver('a'),b=await receiver('b');
 let selected=a,user='alice';
 const host=await upstream((req,res)=>res.end(JSON.stringify(req.url==='/healthz'?{protocolVersion:1}:
   {scope:'project',url:selected.url,token:selected===a?'one':'two'})));
 const peers=new WebSocketServer({server:host.http});
 const detached=pending<void>();
 peers.on('connection',peer=>{
   peer.on('message',data=>peer.send('received '+String(data)));
   peer.once('close',()=>detached.resolve());
 });
 const root=await mkdtemp(join(tmpdir(),'coffee-web-download-'));
 const business=new WebBusinessController();
 cleanup.push(async()=>{await business.close();await rm(root,{recursive:true,force:true});});
 const source='export const webProtocol=1; export class WebBusiness { decide(){return {forward:true}} }';
 const old=await stageWeb(root,1,source),next=await stageWeb(root,2,source+'\n');
 (await business.prepare(old)).activate(null);
 const originalPid=business.observe().activePid!;
 const auth={principalOf:()=>({user}),handle:async()=>false,originAllowed:()=>true} as any;
 const web=new WebServer({hostUrl:host.hostUrl,port:0,auth,business});
 await web.start();cleanup.push(()=>web.close());
 const base='http://127.0.0.1:'+web.address().port;
 const socket=new WebSocket(base.replace('http:','ws:')+'/ws',{headers:{origin:base}});
 cleanup.push(()=>{done.resolve();socket.terminate();});
 const handshake=once(socket,'upgrade');
 await once(socket,'open');
 expect((await handshake)[0].headers['x-pi-coffee-web-handler']).toBe(old.digest);
 const reply=once(socket,'message');
 socket.send('probe');
 expect(String((await reply)[0])).toBe('received probe');
 const grant=async(digest:string)=>{
   const response=await fetch(base+'/api/workspace');
   expect(response.status).toBe(200);
   expect(response.headers.get('x-pi-coffee-web-handler')).toBe(digest);
   expect((await response.json()).url).toBe(selected.url);
 };
 const send=(route:string,body?:string)=>fetch(base+'/api/localsend/v2/'+route,body?{method:'POST',body}:undefined);
 await grant(old.digest);
 const download=await send('download?scope=project&token=one');
 expect(download.status).toBe(200);
 const reader=download.body!.getReader();
 const first=await reader.read();
 expect(Buffer.from(first.value!).toString()).toBe('a');
 const prep=await send('prepare-upload?scope=project&token=one','{}');
 expect(prep.status).toBe(200);
 expect(await prep.json()).toEqual({sessionId:'shared',files:{f:'file-a',remaining:'pending-a'}});
 (await business.prepare(next)).activate(old.digest);
 selected=b;await grant(next.digest);
 expect(business.draining()).toMatchObject([{pid:originalPid,bridge:1,transfer:1,closing:false}]);
 const closed=once(socket,'close');
 socket.close();
 await Promise.all([closed,detached.promise]);
 const retiring=()=>business.draining().find(worker=>worker.pid===originalPid);
 await expect.poll(retiring).toMatchObject({bridge:0,transfer:1,request:0,closing:false});
 expect(process.kill(originalPid,0)).toBe(true);
 const path='upload?sessionId=shared&fileId=f&token=file-a';
 user='bob';expect((await send(path,'bytes')).status).toBe(403);user='alice';
 expect((await send(path+'&scope=project','bytes')).status).toBe(403);
 expect((await send(path,'bytes')).status).toBe(502);
 (await business.prepare(old)).activate(next.digest);
 await grant(old.digest);
 expect(business.observe().activePid).not.toBe(originalPid);
 expect((await send(path,'bytes')).status).toBe(409);
 expect(retiring()).toMatchObject({bridge:0,transfer:1,request:0,closing:false});
 expect(process.kill(originalPid,0)).toBe(true);
 done.resolve();
 let received=Buffer.from(first.value!).toString();
 for(;;){
   const chunk=await reader.read();
   if(chunk.done)break;
   received+=Buffer.from(chunk.value).toString();
 }
 expect(received).toBe('aoriginal');
 await expect.poll(retiring).toBeUndefined();
 expect(()=>process.kill(originalPid,0)).toThrow(expect.objectContaining({code:'ESRCH'}));
 expect(await (await send('download?scope=project&token=one')).text()).toBe('aoriginal');
 expect(await (await send('download?scope=project&token=two')).text()).toBe('boriginal');
 expect(log).toEqual(['a:download','a:prepare-upload','a:upload','a:bytes','a:download','b:download']);
},20000);
