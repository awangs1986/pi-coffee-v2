import {expect,it} from 'vitest';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {join} from 'node:path';
import {WebSocket,WebSocketServer} from 'ws';
import {WebServer} from '../src/web/server.js';
import {GiteaAuth} from '../src/web/auth.js';
import {supervisorIntent} from '../src/web/supervisor.js';
import {rollingFixture} from './rolling-fixture.js';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {openWebOwner} from '../scripts/lib/split-web.mjs';
import {listenRole,roleClient} from '../scripts/lib/supervisor-role.mjs';
import {openSupervisor} from '../scripts/lib/supervisor.mjs';

const uid=process.getuid?.()??0;
const linux=it.skipIf(process.platform!=='linux');

linux('a supervised Web upgrade and reversal retain both identities, the old bridge and an in-flight response',async()=>{
 const f=await rollingFixture();
 for(const side of ['active','target'] as const)for(const key of ['logic','runner.inspect']){
  delete f.scope[side].parts[key];delete f.scope.selection[side][key];
 }
 f.target.parts.client={...f.active.parts.client};
 f.scope.selection.target.client={...f.scope.selection.active.client};
 const planSha256=sha256(JSON.stringify(f.scope));
 const receipt={...f.receipt,version:f.target.version,combinationSha256:planSha256,
  recordSha256:'d'.repeat(64),checks:[{name:'http',status:'passed'}]};
 const owner=await openWebOwner({root:join(f.root,'owner'),initial:'first',minimumBytes:1},
  async()=>({receipt,options:f.options}));
 const configPath=join(f.root,'site.json'),socketPath=join(f.root,'sv.sock'),webSocket=join(f.root,'web.sock');
 const server=await listenRole({owner,role:'web',socketPath:webSocket,supervisorUid:uid,supervisorSocket:socketPath});
 const config={stateDir:f.root,socketPath,webUid:uid,agentUids:[uid+1],
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},deadlineMs:15000,
  operators:[{uid:uid+2,actor:'login:alice',permissions:['status','releases','upgrade-web','rollback-web'],
   webPermissions:['upgrade-web','rollback-web']}],
  roles:{host:{unit:'pi-coffee-host.service',port:8788,commit:f.active.commit},
    web:{unit:'pi-coffee-web.service',port:3000,commit:f.active.commit,uid,socketPath:webSocket}},
  releasePlans:['target','active'].map(side=>({key:'handler',role:'web',side,combinationSha256:planSha256}))};
 await writeFile(configPath,JSON.stringify(config),{mode:0o600});
 const status=()=>roleClient(config,'web',Date.now()+5000).command({action:'status'});
 const initial=await status();
 let release=()=>{},started=()=>{},hold=true;
 const ready=new Promise<void>(done=>{started=done;});
 const host=createServer((req,res)=>{
  const finish=()=>res.end(JSON.stringify({ok:true,protocolVersion:1,conversations:[],scope:req.headers['x-pi-coffee-user']}));
  if(req.url==='/api/workspace'&&hold){hold=false;release=finish;started();}else finish();
 });
 const bridges=new WebSocketServer({server:host});
 bridges.on('connection',(ws,req)=>ws.on('message',()=>ws.send(String(req.headers['x-pi-coffee-user']))));
 await new Promise<void>(done=>host.listen(0,'127.0.0.1',done));
 const origin='http://coffee.test',hostUrl='ws://127.0.0.1:'+(host.address() as AddressInfo).port+'/host';
 const web=new WebServer({port:0,hostUrl,hostToken:'fixture',business:owner.services.web,browser:owner.services.browser,
  auth:new GiteaAuth({giteaUrl:'http://gitea.test',publicUrl:origin,clientId:'test',clientSecret:'fake',allowedUsers:['alice','bob'],
   fetch:async(url,init)=>String(url).endsWith('/access_token')?Response.json({access_token:JSON.parse(String(init?.body)).code}):
    Response.json(new Headers(init?.headers).get('authorization')?.endsWith(' alice')?{id:1,login:'alice'}:{id:2,login:'bob'})})});
 await web.start();
 const base='http://127.0.0.1:'+web.address().port;
 const login=async(code:string)=>{
  const start=await fetch(base+'/auth/login',{redirect:'manual'});
  const state=new URL(start.headers.get('location')!).searchParams.get('state');
  const callback=await fetch(base+'/auth/callback?state='+state+'&code='+code,{redirect:'manual',
   headers:{cookie:start.headers.get('set-cookie')!.split(';')[0]}});
  return callback.headers.get('set-cookie')!.split(';')[0];
 };
 const [alice,bob]=await Promise.all([login('alice'),login('bob')]);
 const call=(cookie:string)=>fetch(base+'/api/workspace',{headers:{cookie,origin}});
 const live={state:'active',healthy:true,version:f.active.version,commit:f.active.commit};
 const service={inspect:async()=>({host:{...live,instanceId:'host',pid:10},web:{...live,instanceId:initial.instanceId,pid:process.pid}}),
  verifyBusiness:async(_config:unknown,_deadline:number,member:any)=>{
   const response=await call(bob);
   return response.headers.get('x-pi-coffee-web-handler')===member.digest&&(await response.json()).scope==='bob';
  }};
 const daemon=await openSupervisor({configPath,service});
 const send=(request:object)=>supervisorIntent({socketPath,serviceUid:uid},'login:alice',request);
 const ws=new WebSocket(base.replace('http:','ws:')+'/ws',{headers:{cookie:alice,origin}});
 try{
  await once(ws,'open');
  const pending=call(alice);
  await ready;
  for(const [generation,target] of [[0,f.target],[1,f.active]] as const){
   const operationId=randomUUID();
   const reply=await send({action:generation?'rollback-web':'upgrade-web',key:'handler',generation,planSha256,
     version:target.version,commit:target.commit,plugin:null,confirmed:true,operationId});
   expect(reply).toMatchObject({ok:true,operation:{phase:'accepted'}});
   await expect.poll(async()=>(await send({action:'result',operationId})).operation.phase,{timeout:8000}).toBe('succeeded');
   expect((await status()).instanceId).toBe(initial.instanceId);
   expect((await status()).browserIdentity.id).toBe(initial.browserIdentity.id);
   const message=once(ws,'message');ws.send(JSON.stringify({v:1,type:'list_sessions'}));
   expect(String((await message)[0])).toBe('alice');
   for(const [cookie,user] of [[alice,'alice'],[bob,'bob']]){
    const response=await call(cookie);
    expect(response.headers.get('x-pi-coffee-web-handler')).toBe(target.parts.handler.digest);
    expect((await response.json()).scope).toBe(user);
   }
   if(!generation){
    release();
    const first=await pending;
    expect(first.headers.get('x-pi-coffee-web-handler')).toBe(f.active.parts.handler.digest);
    expect((await first.json()).scope).toBe('alice');
   }
  }
 }finally{
  release();ws.terminate();await daemon.close();await web.close();bridges.close();
  await new Promise<void>(done=>host.close(()=>done()));await new Promise<void>(done=>server.close(done));
  await owner.services.close();await f.close();
 }
},30000);

linux('a plan selecting authentication code is maintenance-only and cannot hold the Web worker slot',async()=>{
 const f=await rollingFixture();
 for(const side of ['active','target'] as const)for(const key of ['logic','runner.inspect']){
  delete f.scope[side].parts[key];delete f.scope.selection[side][key];
 }
 const receipt={...f.receipt,combinationSha256:sha256(JSON.stringify(f.scope))};
 const owner=await openWebOwner({root:join(f.root,'owner'),initial:'first',minimumBytes:1},async()=>({receipt,options:f.options}));
 try{
  const before=await owner.command({action:'status'});
  f.scope.selection.target.handler.files.push('dist/src/web/auth.js');
  const preview=await owner.command({action:'preview',plan:'auth',expectedGeneration:0,side:'target'});
  expect(preview).toMatchObject({status:'maintenance',reasons:['stable_identity']});
  await expect(owner.command({action:'activate',plan:'auth',expectedGeneration:0,operationId:randomUUID()})).rejects.toThrow();
  expect((await owner.command({action:'status'})).web.activePid).toBe(before.web.activePid);
 }finally{await owner.services.close();await f.close();}
},15000);
