import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {afterEach,expect,it,vi} from 'vitest';
import {WebSocket} from 'ws';
import {HostServer} from '../src/host/server.js';
import {RecentHistoryPager} from '../src/host/recent-history.js';
import {HostSessionRegistry} from '../src/host/session.js';
import type {AgentSession,HistoryDisplayPage} from '../src/host/agent-adapter.js';

const page=(text:string):HistoryDisplayPage=>({entries:[{id:'same',kind:'assistant',text}],leafId:'same',olderCursor:null,coverage:'recent'});
const displayed=(text:string)=>[{...page(text).entries[0],contentDigest:createHash('sha256').update(text).digest('hex')}];
function gate(){
 let release!:()=>void;
 const ready=new Promise<void>(resolve=>{release=resolve;});
 return {ready,release};
}
const pagers:RecentHistoryPager[]=[];
function pager(scope:symbol,read:NonNullable<AgentSession['getHistoryPage']>,binding=()=> 'native'){
 const recent=new RecentHistoryPager({getHistoryPage:read,getHistoryBinding:binding} as AgentSession,scope);
 pagers.push(recent);
 return recent;
}
afterEach(()=>{for(const p of pagers.splice(0))p.close();vi.useRealTimers();});

it('does not close the shared native session if the first tab fails before a second tab attaches',async()=>{
 const slow=gate(),start=gate(),stop=vi.fn(async()=>{});let calls=0;
 const create=vi.fn(async()=>({
  onEvent:()=>()=>{},stop,getState:async()=>({isStreaming:false,messageCount:0}),
  getHistoryBinding:()=> 'bound',getHistoryPage:async()=>{
   if(++calls===1){await start.ready;throw Error('first tab failed');}
   start.release();await slow.ready;return page('other tab');
  }
 }));
 const registry=new HostSessionRegistry({factory:{create,list:async()=>[],delete:async()=>false} as any});
 try{
  const first=registry.open('task',undefined,'compact');
  const second=registry.open('task',undefined,'detailed');
  await expect(first).rejects.toThrow('first tab failed');
  expect(stop).not.toHaveBeenCalled();
  slow.release();expect((await second).history.entries).toEqual(displayed('other tab'));
  expect(create).toHaveBeenCalledTimes(1);
 }finally{start.release();slow.release();await registry.close();}
});

it('serves ten authenticated WS opens and HTTP reads of the same id without cross-user coalescing or an unbounded native burst',async()=>{
 const users=Array.from({length:10},(_,i)=>'user'+i),sockets:WebSocket[]=[],views:any[][]=[];
 const full=vi.fn(async()=>{throw Error('no full scan');});
 let active=0,peak=0,reads=0,wait=gate();
 const factory=(user:string):any=>({list:async()=>[],create:async()=>({
  onEvent:()=>()=>{},stop:async()=>{},getState:async()=>({isStreaming:false,messageCount:0}),
  getHistory:full,getHistoryBinding:()=> 'same-native-id',getHistoryPage:async()=>{
   reads++;active++;peak=Math.max(peak,active);
   try{await wait.ready;return page(user);}finally{active--;}
  }
 })});
 const host=new HostServer({port:0,token:'private',requireUser:true,factory:factory('unused'),scopeForUser:async user=>({factory:factory(user)})});
 await host.start();
 const base='http://127.0.0.1:'+host.address().port;
 const headers=(user:string)=>({authorization:'Bearer private','x-pi-coffee-user':user});
 try{
  await Promise.all(users.map(async(user,i)=>{
   const ws=new WebSocket(base.replace('http:','ws:')+'/host',{headers:headers(user)});
   sockets.push(ws);views[i]=[];ws.on('message',data=>views[i].push(JSON.parse(String(data))));
   await once(ws,'open');ws.send(JSON.stringify({v:1,type:'open',recentHistory:true,sessionId:'same',displayMode:'compact'}));
  }));
  await vi.waitFor(()=>expect(active).toBe(4),{timeout:4000});
  wait.release();
  await vi.waitFor(()=>expect(views.every(frames=>frames.some(f=>f.type==='history'))).toBe(true),{timeout:4000});
  expect(views.map(fs=>fs.find(f=>f.type==='history').entries[0].text)).toEqual(users);
  expect(views.flat().filter(f=>f.type==='error')).toEqual([]);
  wait=gate();
  const responses=Promise.all(users.map(async user=>{
   const r=await fetch(base+'/api/conversations/same/recent-page?displayMode=compact',{headers:headers(user)});
   return [r.status,(await r.json()).entries?.[0].text];
  }));
  await vi.waitFor(()=>expect(active).toBe(4),{timeout:4000});
  wait.release();
  expect(await responses).toEqual(users.map(u=>[200,u]));
  expect(peak).toBe(4);expect(reads).toBe(20);expect(full).not.toHaveBeenCalled();
 }finally{wait.release();for(const ws of sockets)ws.close();await host.close();}
},15000);

it('rotates accounts before servicing another queued read from a busy account, with per-account FIFO',async()=>{
 const a=Symbol(),b=Symbol(),c=Symbol(),started:string[]=[],first=gate(),others=gate();
 const block=(scope:symbol,name:string,pause=others)=>pager(scope,async()=>{started.push(name);await pause.ready;return page(name);}).page('compact');
 const jobs=[block(a,'a1',first),block(a,'a2'),block(a,'a3'),block(a,'a4'),block(b,'b1'),block(b,'b2'),block(c,'c1')];
 try{
  await vi.waitFor(()=>expect(started).toEqual(['a1','a2','b1','b2']));
  first.release();
  await vi.waitFor(()=>expect(started.at(-1)).toBe('c1'));
 }finally{first.release();others.release();await Promise.all(jobs);}
 expect(started.slice(-2)).toEqual(['a3','a4']);
});

it('coalesces queued work, releases failures and ignores detached, closed or rebound views before native dispatch',async()=>{
 const scope=Symbol(),pause=gate(),read=vi.fn(async()=>page('long'.repeat(8000)));
 let binding='initial';
 const held=[1,2].map(()=>pager(scope,async()=>{await pause.ready;return page('held');}).page('compact'));
 const shared=pager(scope,read),aborted=new AbortController(),detached=new AbortController();
 const first=shared.page('compact',undefined,aborted.signal);
 const second=shared.page('compact');
 aborted.abort();
 const stale=pager(scope,read,()=>binding).page('compact').catch(error=>error.message);
 const closed=pager(scope,read);
 const old=closed.page('compact').catch(error=>error.message);
 const dropped=pager(scope,read).page('compact',undefined,detached.signal).catch(error=>error.message);
 const failure=pager(scope,async()=>{throw Error('upstream');}).page('compact').catch(error=>error.message);
 const next=pager(scope,async()=>page('next')).page('compact');
 try{
  closed.close();binding='replacement';detached.abort();
  expect(await old).toBe('history_page_expired');
  expect(await dropped).toBe('history_page_expired');
  expect(read).not.toHaveBeenCalled();
 }finally{pause.release();await Promise.all(held);}
 expect(await stale).toBe('history_page_expired');
 expect(await failure).toBe('upstream');
 expect((await next).entries).toEqual(displayed('next'));
 const token=((await second).entries[0] as {contentToken?:string}).contentToken!;
 expect(await first).toEqual(await second);
 expect(shared.content(token).entry.text).toBe('long'.repeat(8000));
 expect(read).toHaveBeenCalledTimes(1);
});

it('bounds the waiting room, times out queued work only, then serves a fresh read',async()=>{
 vi.useFakeTimers();
 const scope=Symbol(),pause=gate(),read=vi.fn(async()=>page('ok'));
 const held=[1,2].map(()=>pager(scope,async()=>{await pause.ready;return page('held');}).page('compact'));
 const pending=Array.from({length:12},()=>pager(scope,read));
 const queued=Promise.allSettled(pending.map(p=>p.page('compact')));
 try{
  await expect(pager(scope,read).page('compact')).rejects.toThrow('history_read_busy');
  await vi.advanceTimersByTimeAsync(5100);
  expect((await queued).every(v=>v.status==='rejected'&&v.reason.message==='history_read_busy'&&v.reason.pressure==='queue_timeout')).toBe(true);
  expect(read).not.toHaveBeenCalled();
 }finally{pause.release();await Promise.all(held);}
 expect((await pending[0].page('compact')).entries).toEqual(displayed('ok'));
 expect(read).toHaveBeenCalledTimes(1);
});

it('closing a pager detaches a stalled display request without cancelling a live turn',async()=>{
 const scope=Symbol(),pause=gate(),begin=gate();
 const stalled=pager(scope,async(_cursor,signal)=>new Promise((_resolve,reject)=>{
  signal!.addEventListener('abort',()=>reject(signal!.reason),{once:true});begin.release();
 }));
 const active=stalled.page('compact').catch(error=>error.message);
 const held=pager(scope,async()=>{await pause.ready;return page('held');}).page('compact');
 const following=pager(scope,async()=>page('next')).page('compact');
 try{
  await begin.ready;
  stalled.close();
  expect(await active).toBe('history_page_expired');
  expect((await following).entries).toEqual(displayed('next'));
 }finally{pause.release();await held;}
});

it('keeps a long original and local slices readable under load, but rechecks expiry before a queued native cursor',async()=>{
 const scope=Symbol(),pause=gate(),text='对话内容🌱'.repeat(20000);
 const entries=Array.from({length:42},(_,i)=>({kind:'assistant' as const,id:String(i),text:i===41?text:'line '+i}));
 const read=vi.fn(async()=>({entries,leafId:'41',olderCursor:'native-old',coverage:'recent' as const}));
 const reader=pager(scope,read);
 const latest=await reader.page('compact');
 const token=(latest.entries.at(-1) as {contentToken?:string}).contentToken!;
 const held=[1,2].map(()=>pager(scope,async()=>{await pause.ready;return page('held');}).page('compact'));
 let queued:Promise<HistoryDisplayPage|string>;
 try{
  const earlier=await reader.page('compact',latest.olderCursor!);
  expect([...earlier.entries,...latest.entries].map(entry=>entry.id)).toEqual(entries.map(entry=>entry.id));
  expect(reader.content(token).entry.text).toBe(text);
  queued=reader.page('compact',earlier.olderCursor!).catch(error=>error.message);
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(Date.now()+600001);
 }finally{pause.release();await Promise.all(held);}
 expect(await queued).toBe('history_page_expired');
 expect(read).toHaveBeenCalledTimes(1);
});

it('bounds aggregate queued readers across registries and reuses freed slots',async()=>{
 const pause=gate(),read=vi.fn(async()=>page('loaded'));
 const running=Array.from({length:4},()=>pager(Symbol(),async()=>{await pause.ready;return page('held');}).page('compact'));
 const waiting=Array.from({length:64},()=>pager(Symbol(),read));
 const queued=Promise.allSettled(waiting.map(p=>p.page('compact')));
 try{
  await expect(pager(Symbol(),read).page('compact')).rejects.toThrow('history_read_busy');
  for(const reader of waiting)reader.close();
  expect((await queued).every(v=>v.status==='rejected'&&v.reason.message==='history_page_expired')).toBe(true);
  expect(read).not.toHaveBeenCalled();
 }finally{pause.release();await Promise.all(running);}
 expect((await pager(Symbol(),read).page('compact')).entries).toEqual(displayed('loaded'));
});

it('reports anonymous wait, coalescing and capacity counters without opening another account',async()=>{
 const hold=gate(),scopes:string[]=[];
 let nativeReads=0;
 const factory={list:async()=>[],delete:async()=>false,create:async()=>({
  getState:async()=>({isStreaming:false,messageCount:0}),onEvent:()=>()=>{},stop:async()=>{},
  getHistoryBinding:()=> 'synthetic-private-binding',getHistoryPage:async()=>{
   nativeReads++;await hold.ready;return page('synthetic-secret-message');
  }
 })} as any;
 const host=new HostServer({port:0,token:'fixture',factory,requireUser:true,scopeForUser:user=>{
   scopes.push(user);return {factory};
 }});
 await host.start();
 const base='http://127.0.0.1:'+host.address().port;
 const headers=(user:string)=>({authorization:'Bearer fixture','x-pi-coffee-user':user});
 const inspect=async()=>{
  const reply=await fetch(base+'/api/history-pressure',{headers:headers('operator')});
  expect(reply.status).toBe(200);
  const snapshot=await reply.json();
  expect(JSON.stringify(snapshot)).not.toMatch(/synthetic-|alice|operator/);
  return snapshot;
 };
 const sockets:WebSocket[]=[];
 try{
  expect((await fetch(base+'/api/history-pressure')).status).toBe(401);
  const before=await inspect();
  expect(scopes).toEqual([]);
  const request=async(id:string)=>{
   const ws=new WebSocket(base.replace('http:','ws:')+'/host',{headers:headers('alice')});
   sockets.push(ws);await once(ws,'open');
   ws.send(JSON.stringify({v:1,type:'open',recentHistory:true,sessionId:id,displayMode:'compact'}));
   return ws;
  };
  const one=await request('synthetic-task');
  const two=await request('synthetic-task');
  await vi.waitFor(async()=>expect((await inspect()).shared).toBe(before.shared+1));
  one.close();await once(one,'close');
  for(let i=0;i<13;i++)await request('synthetic-task-'+i);
  await vi.waitFor(async()=>expect((await inspect()).waiting).toBe(12));
  const denied=await fetch(base+'/api/conversations/synthetic-task/recent-page?displayMode=detailed',{headers:headers('alice')});
  expect(denied.status).toBe(503);
  expect(await denied.json()).toMatchObject({error:'history_read_busy',pressure:'capacity',retryAfterMs:1000});
  const snapshot=await inspect();
  expect(snapshot.capacity).toBe(before.capacity+1);
  expect(snapshot.active).toBe(2);
  expect(nativeReads).toBe(2);
  const received:any[]=[];two.on('message',raw=>received.push(JSON.parse(String(raw))));
  hold.release();
  await vi.waitFor(()=>expect(received.some(f=>f.type==='history'&&f.entries[0].text==='synthetic-secret-message')).toBe(true));
  await vi.waitFor(async()=>expect((await inspect()).active).toBe(0));
  expect(nativeReads).toBe(14);
  expect((await inspect()).waitMs).toMatchObject({p50:expect.any(Number),p95:expect.any(Number)});
 }finally{hold.release();for(const socket of sockets)socket.close();await host.close();}
},15000);

it('distinguishes a slow display RPC from waiting for a permit and frees the settled slot',async()=>{
 vi.useFakeTimers();
 const scope=Symbol();
 const stuck=pager(scope,async(_cursor,signal)=>new Promise((_resolve,reject)=>{
   signal!.addEventListener('abort',()=>reject(signal!.reason),{once:true});
 }));
 const result=stuck.page('compact').catch(error=>error);
 await vi.advanceTimersByTimeAsync(8100);
 expect(await result).toMatchObject({message:'history_read_busy',pressure:'slow_read',retryAfterMs:1000});
 expect((await pager(scope,async()=>page('next')).page('compact')).entries).toEqual(displayed('next'));
});

it('pins the window across an in-flight read and a native continuation but coalesces like readers',async()=>{
 const wait=gate(),entries=Array.from({length:4},(_,i)=>({id:'m'+i,kind:'assistant' as const,text:String(i)}));
 let size=4;
 const getHistoryPage=vi.fn(async(cursor?:string)=>{
  if(!cursor)await wait.ready;
  return {entries,leafId:'m3',coverage:'recent' as const,olderCursor:cursor?null:'before'};
 });
 const reader=new RecentHistoryPager({getHistoryPage,getHistoryBinding:()=> 'one'} as unknown as AgentSession,
  Symbol(),()=>0,()=>size);
 pagers.push(reader);
 const old=reader.page('compact');
 size=2;
 const next=reader.page('compact'),twin=reader.page('compact');
 wait.release();
 const [a,b,c]=await Promise.all([old,next,twin]);
 expect(a.entries).toHaveLength(4);
 expect(b.entries).toHaveLength(2);
 expect(b).toEqual(c);
 expect(getHistoryPage).toHaveBeenCalledTimes(2);
 expect((await reader.page('compact',a.olderCursor!)).entries).toHaveLength(4);
 expect(getHistoryPage).toHaveBeenCalledTimes(3);
});
