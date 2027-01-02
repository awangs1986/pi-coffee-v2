import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {expect, it} from 'vitest';
import {WebSocket} from 'ws';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {stage} from './host-business-fixture.js';

it('swaps only Host admission between two actual Codex deltas while a second task enters the new process', async () => {
  const {HostBusinessController} = await import('../src/host/business-controller.js');
  const business = new HostBusinessController();
  const root = await mkdtemp(join(tmpdir(), 'coffee-business-'));
  const cliPath = join(root, 'codex'), codexHome = join(root, 'home');
  await writeFile(cliPath, `#!/bin/sh\nexec "${process.execPath}" "${resolve('test/fixtures/fake-codex-app-server.mjs')}" "$@"\n`, {mode: 0o700});
  const factory = new CodexSessionFactory({cliPath, cwd: root, codexHome});
  Object.assign(factory, {engineAvailability: async () => ({id:'codex', available:true})});
  const workspaces = new Workspaces(join(root, 'projects'));
  const host = new HostServer({port: 0, token: 'synthetic', factory, workspaces, business});
  const sockets: WebSocket[] = [];
  try {
    const old = await stage(root, 1, `export const hostProtocol=1;
      export class HostBusiness { decide(op) {return {admit: op.imageCount === 0};} }`);
    const next = await stage(root, 2, await readFile('dist/src/host/business.js', 'utf8'));
    (await business.prepare(old)).activate(null);
    const firstPid = business.observe().activePid;
    await host.start();
    const base = 'http://127.0.0.1:' + host.address().port;
    const headers = {authorization: 'Bearer synthetic'};
    async function task(id: string, digest: string) {
      const response = await fetch(base + '/api/workspace', {method: 'POST', headers: {...headers, 'content-type': 'application/json'},
        body: JSON.stringify({action: 'conversation', workspaceKind: 'chat', engine: 'codex', id})});
      expect(response.status, await response.clone().text()).toBe(200);
      expect(response.headers.get('x-pi-coffee-host-business')).toBe(digest);
      const socket = new WebSocket(base.replace('http:', 'ws:') + '/host', {headers});
      sockets.push(socket);
      const frames: any[] = [];
      socket.on('message', data => frames.push(JSON.parse(String(data))));
      const send = (frame: object) => socket.send(JSON.stringify({v: 1, ...frame}));
      const until = (predicate: (frame: any) => boolean) => expect.poll(() => frames.find(predicate), {timeout: 10000});
      await once(socket, 'open');
      send({type: 'open', sessionId: id, nativeProtocol: 1});
      await until(f => f.type === 'history').toBeDefined();
      const deltas = () => frames.flatMap(f => f.event?.assistantMessageEvent?.delta ?? []);
      const observe = async () => (await fetch(base + '/api/conversations/' + id + '/execution', {headers})).json();
      return {until, send, deltas, observe};
    }
    const image = [{type: 'image', mimeType: 'image/png', data: 'YQ=='}];
    const active = await task('original', old.digest);
    active.send({type: 'prompt', text: 'image', images: image, requestId: 'refused'});
    await active.until(f => f.requestId === 'refused').toMatchObject({type: 'error'});
    active.send({type: 'prompt', text: 'fixture:hold-first-delta', requestId: 'first'});
    await active.until(f => f.requestId === 'first').toMatchObject({type: 'ack', businessDigest: old.digest});
    await expect.poll(active.deltas, {timeout: 5000}).toHaveLength(1);
    const owner = await active.observe();
    const candidate = await business.prepare(next);
    expect(() => candidate.activate(next.digest)).toThrow();
    candidate.activate(old.digest);
    expect(business.observe().activePid).not.toBe(firstPid);
    expect(business.observe().draining).toMatchObject([{digest: old.digest, pid: firstPid}]);
    const second = await task('second', next.digest);
    second.send({type: 'prompt', text: 'image', images: image, requestId: 'second'});
    await second.until(f => f.requestId === 'second').toMatchObject({type: 'ack', businessDigest: next.digest});
    await second.until(f => f.event?.type === 'agent_settled').toBeDefined();
    expect(await active.observe()).toMatchObject({ownerEpoch: owner.ownerEpoch, nativeId: owner.nativeId,
      workerInstance: owner.workerInstance, requestId: 'first', businessDigest: old.digest});
    await writeFile(join(codexHome, 'allow-remaining-deltas'), '1');
    await active.until(f => f.event?.type === 'agent_settled').toBeDefined();
    expect(active.deltas().join('')).toBe('echo: fixture:hold-first-delta');
    const threads = JSON.parse(await readFile(join(codexHome, 'fake-threads.json'), 'utf8'));
    expect(Object.values(threads).map((thread: any) => thread.turns.length)).toEqual([1, 1]);
    await expect.poll(() => business.observe().draining).toEqual([]);
  } finally {
    for (const ws of sockets) ws.terminate();
    await host.close();
    await business.close();
    await rm(root, {recursive: true, force: true});
  }
}, 35000);

it('projects only a qualified Host business subset and refuses a corrupted candidate without changing the route', async () => {
  const {qualifiedBusinessArtifact} = await import('../scripts/lib/business-activation.mjs');
  const {HostBusinessController} = await import('../src/host/business-controller.js');
  const root = await mkdtemp(join(tmpdir(), 'coffee-business-selection-'));
  const business = new HostBusinessController();
  try {
    const source = await readFile('dist/src/host/business.js','utf8');
    const old = await stage(root, 1, source);
    (await business.prepare(old)).activate(null);
    const next = await stage(root, 2, source + '\n');
    const scope = {
      target:{parts:{logic:{kind:'business',digest:next.digest}}},
      selection:{target:{logic:{commit:next.commit,role:'host',files:['dist/src/host/business.js']}}},
      releases:{[next.commit]:{manifests:{[next.commit+'-host/release.json']:next.manifestSha256}}},
    };
    const receipt = () => ({status:'READY',scope,combinationSha256:sha256(JSON.stringify(scope))});
    const selected = qualifiedBusinessArtifact(receipt(),'logic',next.directory);
    expect(selected).toEqual(next);
    expect(() => qualifiedBusinessArtifact({...receipt(),status:'VERIFIED'},'logic',next.directory)).toThrow();
    scope.target.parts.logic.kind='host';
    expect(() => qualifiedBusinessArtifact(receipt(),'logic',next.directory)).toThrow();
    scope.target.parts.logic.kind='business';
    scope.selection.target.logic.files.push('dist/src/host/server.js');
    expect(() => qualifiedBusinessArtifact(receipt(),'logic',next.directory)).toThrow();
    await writeFile(join(next.directory, 'dist/src/host/business.js'), source);
    await expect(business.prepare(selected)).rejects.toThrow(/digest/);
    expect(business.observe()).toMatchObject({activeDigest: old.digest, ready: true, draining: []});
    const lease = business.acquire();
    try { expect(lease.digest).toBe(old.digest); } finally { lease.release(); }
  } finally {
    await business.close();
    await rm(root, {recursive:true, force:true});
  }
});

it('assigns an accepted follow-up to its original business until that queued turn settles',async()=>{
  const {HostBusinessController}=await import('../src/host/business-controller.js');
  const {HostSessionRegistry}=await import('../src/host/session.js');
  const business=new HostBusinessController();
  const root=await mkdtemp(join(tmpdir(),'coffee-queue-business-'));
  const seen:string[]=[];
  let emit!:(event:unknown)=>void;
  const registry=new HostSessionRegistry({
    acquireBusiness:async()=>business.acquire(),
    factory:{create:async()=>({
      getState:async()=>({isStreaming:false,messageCount:0}),
      onEvent:(send:(event:unknown)=>void)=>{emit=send;return ()=>{};},
      prompt:async(text:string)=>{seen.push(text);emit({type:'agent_start'});},
      stop:async()=>{},
    })} as any,
  });
  try{
    const source='export const hostProtocol=1;export class HostBusiness{decide(){return {admit:true};}}';
    const old=await stage(root,1,source),next=await stage(root,2,source+'\n');
    (await business.prepare(old)).activate(null);
    const owner=await registry.connect('task');
    await owner.preparePrompt('first');await owner.prompt('first','first');
    await owner.enqueue('follow_up','queued',undefined,'queued');
    (await business.prepare(next)).activate(old.digest);
    emit({type:'agent_settled'});
    await expect.poll(()=>seen).toEqual(['first','queued']);
    expect(owner.businessDigest).toBe(old.digest);
    emit({type:'agent_settled'});
    await expect.poll(()=>business.observe().draining).toEqual([]);
    await owner.preparePrompt('new');await owner.prompt('new','new');
    expect(owner.businessDigest).toBe(next.digest);
    emit({type:'agent_settled'});
  }finally{await registry.close();await business.close();await rm(root,{recursive:true,force:true});}
});

it('holds the retiring Host for a pending native question and its admitted follow-up until both finish',async()=>{
  const {HostBusinessController} = await import('../src/host/business-controller.js');
  const business = new HostBusinessController(2);
  const root = await mkdtemp(join(tmpdir(),'coffee-host-retirement-'));
  const cliPath = join(root,'codex'), codexHome = join(root,'home');
  await writeFile(cliPath,'#!/bin/sh\nexec "'+process.execPath+'" "'+resolve('test/fixtures/fake-codex-app-server.mjs')+'" "$@"\n',{mode:0o700});
  const factory = new CodexSessionFactory({cliPath,cwd:root,codexHome});
  const host = new HostServer({port:0,token:'fixture',factory,business});
  const sockets:WebSocket[] = [];
  const connect = async()=>{
    const socket = new WebSocket('ws://127.0.0.1:'+host.address().port+'/host',{headers:{authorization:'Bearer fixture'}});
    sockets.push(socket);
    const frames:any[] = [];
    socket.on('message',raw=>frames.push(JSON.parse(String(raw))));
    await once(socket,'open');
    const send = (frame:object)=>socket.send(JSON.stringify({v:1,...frame}));
    const next = async(predicate:(frame:any)=>boolean)=>{
      await expect.poll(()=>frames.find(predicate),{timeout:8000}).toBeDefined();
      return frames.find(predicate);
    };
    send({type:'open',sessionId:'task'});
    await next(f=>f.type==='opened');
    return {send,next,socket,frames};
  };
  try {
    const source = 'export const hostProtocol=1; export class HostBusiness { decide(){return {admit:true}} }';
    const a = await stage(root,1,source), b = await stage(root,2,source+'\n');
    (await business.prepare(a)).activate(null);
    const oldPid = business.observe().activePid!;
    await host.start();
    const first = await connect();
    first.send({type:'prompt',requestId:'question',text:'ask structured'});
    const question = await first.next(f=>f.event?.type==='native_request');
    first.send({type:'prompt',mode:'follow_up',text:'fixture:hold-first-delta',requestId:'queued'});
    await first.next(f=>f.type==='ack' && f.requestId==='queued');
    first.socket.close();
    await once(first.socket,'close');

    (await business.prepare(b)).activate(a.digest);
    expect(business.observe().draining).toMatchObject([{pid:oldPid,digest:a.digest,refs:2}]);
    await expect(business.prepare(a)).rejects.toThrow('capacity');
    expect(business.observe()).toMatchObject({activeDigest:b.digest,capacity:2,instances:2,retired:0,exited:0});
    expect(process.kill(oldPid,0)).toBe(true);

    const resumed = await connect();
    const dialog = await resumed.next(f=>f.event?.id===question.event.id);
    resumed.send({type:'ui_response',requestId:'answer',id:dialog.event.id,value:'Blue',
      dialogCursor:dialog.cursor,controlEpoch:dialog.controlEpoch});
    expect(await resumed.next(f=>f.requestId==='answer')).toMatchObject({type:'ack',businessDigest:a.digest});
    await resumed.next(f=>f.requestId==='queued' && f.event?.assistantMessageEvent?.delta);
    expect(business.observe().draining).toMatchObject([{pid:oldPid,refs:1,closing:false}]);
    expect(process.kill(oldPid,0)).toBe(true);
    await expect(business.prepare(a)).rejects.toThrow('capacity');

    await writeFile(join(codexHome,'allow-remaining-deltas'),'1');
    await expect.poll(()=>business.observe().draining,{timeout:8000}).toEqual([]);
    expect(business.observe()).toMatchObject({instances:1,exited:1,retired:1,activeDigest:b.digest,
      lastRetired:{pid:oldPid,digest:a.digest,commit:a.commit,version:'2.0.1'}});
    expect(()=>process.kill(oldPid,0)).toThrow();
    const threads = JSON.parse(await readFile(join(codexHome,'fake-threads.json'),'utf8'));
    expect(Object.values(threads).map((thread:any)=>thread.turns.length)).toEqual([2]);
    const restored = await business.prepare(a);
    restored.activate(b.digest);
    expect(business.observe().activeDigest).toBe(a.digest);
    expect(business.observe().activePid).not.toBe(oldPid);
    await expect.poll(()=>business.observe().retired).toBe(2);
  } finally {
    for (const socket of sockets) socket.terminate();
    await host.close();
    await business.close();
    await rm(root,{recursive:true,force:true});
  }
},35000);

it('keeps already submitted admission work alive across lease release and accounts for candidate exits separately',async()=>{
  const {HostBusinessController} = await import('../src/host/business-controller.js');
  expect(()=>new HostBusinessController(1)).toThrow('capacity');
  const business = new HostBusinessController(2);
  const root = await mkdtemp(join(tmpdir(),'coffee-host-lease-'));
  try {
    const source = 'export const hostProtocol=1; export class HostBusiness { decide(){return {admit:true}} }';
    const old = await stage(root,1,source), next = await stage(root,2,source+'\n');
    (await business.prepare(old)).activate(null);
    const attempts = await Promise.allSettled([business.prepare(next),business.prepare(next)]);
    expect(attempts.filter(row=>row.status==='rejected')).toHaveLength(1);
    const staged = attempts.find(row=>row.status==='fulfilled')!;
    if (staged.status!=='fulfilled') throw Error('No candidate');
    expect(business.observe()).toMatchObject({instances:2,exited:0,retired:0});
    await staged.value.discard();
    expect(business.observe()).toMatchObject({instances:1,exited:1,retired:0,activeDigest:old.digest});

    const lease = business.acquire();
    const candidate = await business.prepare(next);
    const pending = lease.admit({kind:'prompt',engine:'pi',workspace:'chat',imageCount:0})
      .then(()=>'admitted',()=>'rejected');
    lease.release();
    lease.release();
    candidate.activate(old.digest);
    const waiting = business.observe();
    expect(await pending).toBe('admitted');
    expect(waiting.draining).toMatchObject([{digest:old.digest,refs:0,admissions:1,closing:false}]);
    await expect.poll(()=>business.observe().exited).toBe(2);
    expect(business.observe()).toMatchObject({instances:1,retired:1,lastRetired:{digest:old.digest}});
    await business.close();
    expect(business.observe()).toMatchObject({instances:0,ready:false,retired:1,exited:3});
  } finally {
    await business.close();
    await rm(root,{recursive:true,force:true});
  }
},15000);

it('does not delegate a task identity or honor an admission with a replacement destination',async()=>{
 const {HostBusinessController}=await import('../src/host/business-controller.js');
 const policy=new HostBusinessController();
 const root=await mkdtemp(join(tmpdir(),'coffee-policy-boundary-'));
 try{
  const first=await stage(root,1,'export const hostProtocol=1;export class HostBusiness{decide(){return {admit:true}}}');
  (await policy.prepare(first)).activate(null);
  const lease=policy.acquire();
  try{
   const prompt={kind:'prompt',engine:'pi',workspace:'project',imageCount:0} as const;
   await expect(lease.admit({...prompt,task:'different'} as any)).rejects.toThrow();
   await expect(lease.admit({...prompt,imageCount:9})).rejects.toThrow();
   const override=await stage(root,2,'export const hostProtocol=1;export class HostBusiness{decide(){return {admit:true,destination:"other"}}}');
   await expect(policy.prepare(override)).rejects.toThrow();
   await expect(lease.admit(prompt)).resolves.toBeUndefined();
   expect(policy.observe().activeDigest).toBe(first.digest);
  }finally{lease.release();}
 }finally{await policy.close();await rm(root,{recursive:true,force:true});}
});

it('replaces the display window for new HTTP and WS reads without moving native sessions or changing outstanding cursors',async()=>{
 const {HostBusinessController}=await import('../src/host/business-controller.js');
 const business=new HostBusinessController(),root=await mkdtemp(join(tmpdir(),'coffee-page-policy-'));
 const entries=Array.from({length:61},(_,i)=>({id:'msg-'+i,kind:'assistant',text:String(i)}));
 const opened:string[]=[];
 const factory:any={list:async()=>[],create:async({sessionId}:{sessionId:string})=>{
  opened.push(sessionId);
  return {getHistory:async()=>{throw Error('unexpected full history');},
   getHistoryPage:async()=>({entries,leafId:'msg-60',olderCursor:null}),getHistoryBinding:()=>sessionId+'-native',
   getState:async()=>({isStreaming:false,messageCount:61}),onEvent:()=>()=>{},stop:async()=>{},abort:async()=>{}};
 }};
 const server=new HostServer({port:0,token:'synthetic',factory,business,conversationIndexRoot:root});
 const headers={authorization:'Bearer synthetic'},sockets:WebSocket[]=[];
 try{
  const original='export const hostProtocol=1;export class HostBusiness {decide(){return {admit:true};}}';
  const before=await stage(root,1,original),after=await stage(root,2,original+'export const historyPageEntries=10;');
  (await business.prepare(before)).activate(null);
  await server.start();
  const base='http://127.0.0.1:'+server.address().port;
  const open=async(sessionId:string)=>{
   const socket=new WebSocket(base.replace('http:','ws:')+'/host',{headers});
   sockets.push(socket);
   const frames:any[]=[];socket.on('message',data=>frames.push(JSON.parse(String(data))));
   await once(socket,'open');socket.send(JSON.stringify({v:1,type:'open',sessionId,recentHistory:true,syncProtocol:2,displayMode:'compact'}));
   await expect.poll(()=>frames.find(f=>f.type==='history')).toBeDefined();
   return frames.find(f=>f.type==='history');
  };
  const read=async(id:string,cursor='')=>fetch(base+'/api/conversations/'+id+'/recent-page?displayMode=compact'+(cursor?'&cursor='+cursor:''),{headers});
  const prior=await open('first');
  expect(prior.entries).toHaveLength(40);
  (await business.prepare(after)).activate(before.digest);
  expect((await open('second')).entries).toHaveLength(10);
  expect((await (await read('first')).json()).entries).toHaveLength(10);
  expect((await read('second',prior.recentPage.olderCursor)).status).toBe(409);
  expect((await (await read('first',prior.recentPage.olderCursor)).json()).entries.map((e:any)=>e.id)).toEqual(entries.slice(0,21).map(e=>e.id));
  expect(opened).toEqual(['first','second']);
  const unsafe=await stage(root,3,original+'export const historyPageEntries=41;');
  await expect(business.prepare(unsafe)).rejects.toThrow();
  expect(business.observe().activeDigest).toBe(after.digest);
  (await business.prepare(before)).activate(after.digest);
  expect((await (await read('first')).json()).entries).toHaveLength(40);
  expect(opened).toEqual(['first','second']);
 }finally{for(const socket of sockets)socket.terminate();await server.close();await business.close();await rm(root,{recursive:true,force:true});}
},30000);
