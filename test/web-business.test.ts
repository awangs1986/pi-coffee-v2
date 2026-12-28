import {once,on} from 'node:events';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {expect,it} from 'vitest';
import {WebSocket} from 'ws';
import {HostServer} from '../src/host/server.js';
import {GiteaAuth} from '../src/web/auth.js';
import {WebBusinessController} from '../src/web/business-controller.js';
import {WebServer} from '../src/web/server.js';
import {decodeServerFrame,encodeFrame} from '../src/shared/protocol.js';
import {stageWeb} from './web-business-fixture.js';

it('keeps one authenticated Host stream and its question open while HTTP and new upgrades use a different Web process',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-web-business-'));
  const old=await stageWeb(root,1,`export const webProtocol=1;
    export class WebBusiness { decide({path}) {return path==='/api/runtime'?
      {forward:false,status:404,error:'Unavailable on this version'}:{forward:true};} }`);
  const next=await stageWeb(root,2,await readFile('dist/src/web/business.js','utf8'));
  let prompts=0,answers=0;
  const senders=new Set<(event:unknown)=>void>();
  const emit=(event:unknown)=>{for(const send of senders)send(event);};
  const delta=(delta:string)=>emit({type:'message_update',assistantMessageEvent:{type:'text_delta',delta}});
  const finish=Promise.withResolvers<void>();
  const factory={
    list:async()=>[],delete:async()=>false,
    create:async()=>({
      prompt:async()=>{
        prompts++;emit({type:'agent_start'});delta('first');
        await finish.promise;
        delta('last');emit({type:'agent_settled'});
      },
      respondUi:async()=>{answers++;},
      getHistory:async()=>({entries:[],leafId:null}),
      getState:async()=>({isStreaming:prompts>0,messageCount:0}),
      onEvent:(send:(event:unknown)=>void)=>{senders.add(send);return ()=>senders.delete(send);},
      stop:async()=>{},abort:async()=>{},
    }),
  };
  const business=new WebBusinessController(['pi','codex']);
  const host=new HostServer({port:0,factory,token:'fixture-token',requireUser:true,scopeForUser:()=>({factory})});
  await host.start();
  const auth=new GiteaAuth({giteaUrl:'http://gitea.test',clientId:'app',clientSecret:'fixture',allowedUsers:['alice'],
    fetch:async url=>Response.json(String(url).endsWith('/access_token')?{access_token:'fixture'}:{login:'alice'})});
  const web=new WebServer({port:0,auth,hostToken:'fixture-token',hostUrl:'ws://127.0.0.1:'+host.address().port+'/host',business});
  const sockets:WebSocket[]=[];
  try {
    (await business.prepare(old)).activate(null);
    await web.start();
    const origin='http://127.0.0.1:'+web.address().port;
    const start=await fetch(origin+'/auth/login',{redirect:'manual'});
    const state=new URL(start.headers.get('location')!).searchParams.get('state');
    const authResponse=await fetch(origin+'/auth/callback?state='+state+'&code=alice',{redirect:'manual',headers:{cookie:start.headers.get('set-cookie')!.split(';')[0]}});
    const headers={cookie:authResponse.headers.get('set-cookie')!.split(';')[0],origin};
    const http=async(status:number,digest:string)=>{
      const r=await fetch(origin+'/api/runtime',{headers});
      expect(r.status).toBe(status);
      expect(r.headers.get('x-pi-coffee-web-handler')).toBe(digest);
    };
    const connect=async(digest:string)=>{
      const ws=new WebSocket(origin.replace('http:','ws:')+'/ws',{headers});
      sockets.push(ws);
      let identity:string|undefined;
      ws.on('upgrade',response=>{identity=String(response.headers['x-pi-coffee-web-handler']);});
      await once(ws,'open');
      expect(identity).toBe(digest);
      return ws;
    };
    await http(404,old.digest);
    const ws=await connect(old.digest);
    const frames=on(ws,'message');
    const take=async()=>{
      for(;;){
        const frame=decodeServerFrame((await frames.next()).value[0]);
        if(frame.type!=='sessions')return frame;
      }
    };
    ws.send(encodeFrame({v:1,type:'open'}));
    const opened=await take();
    expect(opened.type).toBe('opened');
    expect((await take()).type).toBe('history');
    ws.send(encodeFrame({v:1,type:'prompt',requestId:'r',text:'go'}));
    expect(await take()).toMatchObject({type:'ack',requestId:'r'});
    expect(await take()).toMatchObject({type:'event',event:{type:'agent_start'}});
    const visible=async(text:string)=>expect(await take()).toMatchObject({type:'event',event:{assistantMessageEvent:{delta:text}}});
    await visible('first');
    const endTransfer=business.retain('transfer');
    const before=business.observe();
    const preparing=business.prepare(next);
    delta('preparing');
    await visible('preparing');
    const prepared=await preparing;
    expect(()=>prepared.assertReady(next.digest)).toThrow();
    await http(404,old.digest);
    emit({type:'extension_ui_request',method:'confirm',id:'pending',title:'Continue?'});
    expect(await take()).toMatchObject({type:'event',event:{id:'pending'}});
    prepared.assertReady(old.digest);
    prepared.activate(old.digest);
    expect(business.observe().activePid).not.toBe(before.activePid);
    expect(business.observe().activeDigest).toBe(next.digest);
    delta('switched');
    await visible('switched');
    await http(200,next.digest);
    ws.send(encodeFrame({v:1,type:'ui_response',id:'pending',requestId:'answer',confirmed:true}));
    expect(await take()).toMatchObject({type:'ack',requestId:'answer'});
    const second=await connect(next.digest);
    second.close();
    finish.resolve();
    await visible('last');
    expect(await take()).toMatchObject({type:'event',event:{type:'agent_settled'}});
    expect({prompts,answers}).toEqual({prompts:1,answers:1});
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(business.draining()).toMatchObject([{pid:before.activePid,bridge:1,transfer:1}]);
    const rollback=await business.prepare(old);
    rollback.activate(next.digest);
    await http(404,old.digest);
    expect(()=>process.kill(before.activePid!,0)).not.toThrow();
    const closed=once(ws,'close');ws.close();await closed;
    await expect.poll(()=>business.draining().find(row=>row.pid===before.activePid)?.bridge).toBe(0);
    expect(business.draining().find(row=>row.pid===before.activePid)?.transfer).toBe(1);
    endTransfer();endTransfer();
    await expect.poll(()=>business.draining()).toEqual([]);
    expect(()=>process.kill(before.activePid!,0)).toThrow();
    await http(404,old.digest);
  }finally{
    finish.resolve();
    for(const socket of sockets)socket.close();
    await web.close();await host.close();await business.close();
    await rm(root,{force:true,recursive:true});
  }
});

it('keeps the active release if bytes, dependencies, protocol or an engine response fail validation',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-web-preflight-'));
  const business=new WebBusinessController(['pi','codex']);
  try {
    const original=await stageWeb(root,1,await readFile('dist/src/web/business.js','utf8'));
    (await business.prepare(original)).activate(null);
    const live=business.observe();
    expect(live.ready).toBe(true);
    const probe=async(id:number,source:string)=>{
      await expect(business.prepare(await stageWeb(root,id,source))).rejects.toThrow();
      expect(business.observe()).toMatchObject(live);
    };
    await expect(business.prepare({...original,digest:'0'.repeat(64)})).rejects.toThrow();
    await expect(business.prepare({...original,manifestSha256:'0'.repeat(64)})).rejects.toThrow();
    await probe(2,"import './other.js'; export const webProtocol=1;");
    await probe(3,'export const webProtocol=2;export class WebBusiness { decide(){return {forward:true};} }');
    await probe(4,`export const webProtocol=1;export class WebBusiness {
      decide({path}) {return path==='/api/engines'?{forward:true,visibleAgents:[null]}:{forward:true};}
    }`);
  }finally{await business.close();await rm(root,{recursive:true,force:true});}
});

it('limits the Web activation adapter to a READY selection of the self-contained business module', async()=>{
  const {qualifiedWebArtifact}=await import('../scripts/lib/web-activation.mjs');
  const {sha256}=await import('../scripts/lib/artifacts.mjs');
  const commit='a'.repeat(40), digest='b'.repeat(64), manifestSha256='c'.repeat(64);
  const selection={role:'web',commit,files:['dist/src/web/business.js']};
  const scope={
    target:{commit,parts:{handler:{kind:'web-handler',digest}}},
    selection:{target:{handler:selection}},
    releases:{[commit]:{manifests:{[commit+'-web/release.json']:manifestSha256}}},
  };
  const ready={scope,status:'READY',combinationSha256:sha256(JSON.stringify(scope))};
  const directory=join(tmpdir(),commit+'-web');
  const get=(receipt=ready)=>qualifiedWebArtifact(receipt,'handler',directory);
  expect(get()).toEqual({directory,commit,digest,manifestSha256});
  expect(()=>get({...ready,status:'VERIFIED'})).toThrow();
  expect(()=>get({...ready,combinationSha256:'0'.repeat(64)})).toThrow();
  selection.files.push('dist/src/web/identity.js');
  expect(()=>get({...ready,combinationSha256:sha256(JSON.stringify(scope))})).toThrow();
});

it('waits at the Web instance limit and never discards a slow stream to create capacity',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-web-capacity-'));
 const business=new WebBusinessController(['pi','codex'],2);
 try{
  const module=await readFile('dist/src/web/business.js','utf8');
  const a=await stageWeb(root,1,module),b=await stageWeb(root,2,module+'\n');
  const initial=await business.prepare(a);
  initial.activate(null);
  const hold=business.retain('bridge');
  (await business.prepare(b)).activate(a.digest);
  await expect(initial.discard()).rejects.toThrow();
  await expect(business.prepare(a)).rejects.toThrow('capacity');
  expect(business.observe().activeDigest).toBe(b.digest);
  hold();
  await expect.poll(()=>business.draining().length).toBe(0);
  (await business.prepare(a)).activate(b.digest);
  expect(business.observe().activeDigest).toBe(a.digest);
 }finally{await business.close();await rm(root,{recursive:true,force:true});}
});
