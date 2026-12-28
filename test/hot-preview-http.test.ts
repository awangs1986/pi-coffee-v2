import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import {WebSocket} from 'ws';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';

const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const action of cleanup.splice(0).reverse())await action();});

async function fixture(engine:'codex'|'pi',mode:'off'|'preview'|'indexed'='preview'){
  const root=await mkdtemp(join(tmpdir(),'hot-preview-'));
  cleanup.push(()=>rm(root,{recursive:true,force:true}));
  const createScope=async(user:string)=>{
    const workspaces=new Workspaces(join(root,user,'projects'));
    await workspaces.createChatConversation('same-task',engine);
    if(engine==='codex')await workspaces.setNativeBinding('same-task',{state:'bound',id:user+'-binding'});
    const history={entries:[
      {id:'a',kind:'user',text:'question'},
      {id:'private',kind:'tool',name:'bash',args:{private:true},result:'raw output'},
      {id:'b',kind:'assistant',text:user+' reply'},
    ],leafId:'b'};
    const session={
      getState:async()=>({isStreaming:false,messageCount:3}),
      getHistory:vi.fn(async()=>history),
      ...(engine==='codex'?{
        getHistoryBinding:()=>user+'-binding',
        getHistoryPage:vi.fn(async()=>({...history,olderCursor:'opaque-secret',coverage:'recent'})),
      }:{}),
      onEvent:()=>()=>{},stop:vi.fn(async()=>{}),abort:vi.fn(async()=>{}),prompt:vi.fn(async()=>{}),
      backgroundState:async()=>({known:true,active:0}),
    };
    const source=vi.fn(async()=>({history,binding:'verified',sourceGeneration:'generation',
      sourceFreshness:'current',checkedAt:new Date().toISOString()}));
    const factory:any={create:vi.fn(async()=>session),list:async()=>[],delete:async()=>true,
      capabilities:async()=>({followUp:true}),...(mode==='indexed'?{readHistory:source}:{})};
    return {workspaces,factory,source,session};
  };
  const alice=await createScope('alice'),bob=await createScope('bob');
  const scopeForUser=vi.fn((user:string)=>user==='alice'?alice:bob);
  const host=new HostServer({port:0,token:'synthetic-token',hotCacheMode:mode,
    requireUser:true,scopeForUser,factory:alice.factory});
  await host.start();cleanup.push(()=>host.close());
  const url='127.0.0.1:'+host.address().port;
  const headers=(user:string)=>({authorization:'Bearer synthetic-token','x-pi-coffee-user':user});
  const get=(path:string,user='alice')=>fetch('http://'+url+path,{headers:headers(user)});
  const read=(user='alice',displayMode='compact')=>get('/api/conversations/same-task/hot-preview?displayMode='+displayMode+'&projection=1',user);
  const open=async(user='alice',modern=true)=>{
    const ws=new WebSocket('ws://'+url+'/host',{headers:headers(user)});
    const frames:any[]=[];ws.on('message',data=>frames.push(JSON.parse(data.toString())));
    await once(ws,'open');
    try{
      ws.send(JSON.stringify({v:1,type:'open',sessionId:'same-task',nativeProtocol:1,displayMode:'compact',
        ...(modern?{recentHistory:true,syncProtocol:2}:{})}));
      await expect.poll(()=>frames.find(frame=>frame.type==='history')?.sessionId).toBe('same-task');
      return frames.find(frame=>frame.type==='history');
    } finally {if(ws.readyState!==WebSocket.CLOSED){ws.close();await once(ws,'close');}}
  };
  return {url,alice,bob,scopeForUser,get,open,read};
}

it.each(['pi','codex'] as const)('uses an inert %s preview even when native reads would now fail',async engine=>{
  const {get,read,open,alice,bob,scopeForUser}=await fixture(engine);
  expect(await (await read()).json()).toEqual({hit:false});
  expect(scopeForUser).not.toHaveBeenCalled();
  const state=await (await get('/api/workspace')).json();
  expect(state.capabilities.hotPreview).toBe(1);
  const key=state.conversations[0].viewKey;
  expect(key).toMatch(/^[0-9a-f]{64}$/);
  expect(await (await read()).json()).toEqual({hit:false});
  expect(alice.factory.create).not.toHaveBeenCalled();
  await open();
  const before=alice.session.getHistory.mock.calls.length;
  const native=alice.session.getHistoryPage?.mock.calls.length;
  alice.session.getHistory.mockRejectedValue(Error('offline'));
  alice.session.getHistoryPage?.mockRejectedValue(Error('offline'));
  const response=await read();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const value=await response.json();
  expect(value).toMatchObject({viewKey:key,hit:true,projection:1,conversationId:'same-task',
    source:engine==='codex'?'recent':'legacy',coverage:'preview',displayMode:'compact',
    entries:[{kind:'user',text:'question'},{kind:'assistant',text:'alice reply'}]});
  expect(JSON.stringify(value)).not.toMatch(/raw output|opaque-secret|cursor|binding|pending|token/i);
  expect(await (await read('alice','detailed')).json()).toEqual({hit:false});
  expect(await (await read('bob')).json()).toEqual({hit:false});
  expect(bob.factory.create).not.toHaveBeenCalled();
  await open('bob');
  const other=await (await read('bob')).json();
  expect(other.viewKey).not.toEqual(key);
  expect(other.entries.at(-1)).toEqual({kind:'assistant',text:'bob reply'});
  expect(alice.session.getHistory.mock.calls.length).toBe(before);
  expect(alice.session.getHistoryPage?.mock.calls.length).toBe(native);
  expect(alice.factory.create).toHaveBeenCalledTimes(1);
  expect(alice.session.prompt).not.toHaveBeenCalled();
  expect(alice.session.abort).not.toHaveBeenCalled();
},15000);

it('takes an authorized index projection only after an explicit open; previews do not trigger an audit',async()=>{
  const {get,read,open,alice}=await fixture('pi','indexed');
  await expect.poll(async()=>(await (await get('/api/conversations/same-task/page?displayMode=compact')).json()).sourceFreshness).toBe('current');
  expect(await (await read()).json()).toEqual({hit:false});
  const frame=await open();
  expect(frame.syncProtocol).toBe(2);
  const audit=vi.spyOn(alice.workspaces,'lookup');
  audit.mockClear();
  const preview=await (await read()).json();
  expect(preview).toMatchObject({hit:true,source:'index',indexHint:{bindingEpoch:frame.bindingEpoch,headRevision:frame.headRevision}});
  expect(preview.entries.at(-1).text).toBe('alice reply');
  expect(audit).not.toHaveBeenCalled();
  audit.mockRestore();
  expect(alice.session.getHistory).not.toHaveBeenCalled();
},15000);

it('does not expose stale data after archiving, access revocation or a different binding',async()=>{
  const {alice,get,read,open,url}=await fixture('pi');
  await open();
  const path='/api/conversations/same-task/hot-preview?displayMode=compact&projection=1';
  expect((await fetch('http://'+url+path)).status).toBe(401);
  expect((await get(path+'&userScope=bob')).status).toBe(400);
  expect((await get(path+'&projection=1')).status).toBe(400);
  expect((await get(path.replace('compact','invalid'))).status).toBe(400);
  expect((await get(path.replace('same-task','unknown'))).status).toBe(404);
  const revoke=await fetch('http://'+url+'/api/revoke-files',{method:'POST',headers:{authorization:'Bearer synthetic-token','x-pi-coffee-user':'alice'}});
  expect(revoke.status).toBe(200);
  expect(await (await read()).json()).toEqual({hit:false});
  await open();
  await alice.workspaces.archive('same-task',true,false);
  expect((await read()).status).toBe(404);
  await alice.workspaces.archive('same-task',false,false);
  expect(await (await read()).json()).toEqual({hit:false});
  await open();
  await alice.workspaces.setNativeBinding('same-task',{state:'bound',id:'replacement'});
  expect(await (await read()).json()).toEqual({hit:false});
},15000);

it('has no advertised capability or retained body in off mode',async()=>{
  const {get,read,open}=await fixture('pi','off');
  expect((await (await get('/api/workspace')).json()).capabilities.hotPreview).toBeUndefined();
  await open();
  expect(await (await read()).json()).toEqual({hit:false});
  expect((await (await get('/api/history-pressure')).json()).hotCache).toBeUndefined();
});

it('does not prefill on legacy clients and does not reuse a mismatched live Codex thread',async()=>{
  const {read,open,alice}=await fixture('codex');
  expect((await open('alice',false)).entries.at(-1).text).toBe('alice reply');
  expect(await (await read()).json()).toEqual({hit:false});
  alice.session.getHistoryBinding=()=>'another-live-thread';
  await open();
  expect(await (await read()).json()).toEqual({hit:false});
},15000);
