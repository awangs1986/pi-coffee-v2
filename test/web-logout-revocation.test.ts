import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it,vi} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {RunnerManager} from '../src/host/runners.js';
import {GiteaAuth} from '../src/web/auth.js';
import {WebServer} from '../src/web/server.js';

const origin='http://coffee.invalid';
const options={giteaUrl:'http://gitea.invalid',publicUrl:origin,clientId:'app',clientSecret:'fixture',fetch:async(url:any)=>
 Response.json(String(url).endsWith('access_token')?{access_token:'fixture'}:{id:1,login:'alice'})};
async function login(base:string){
 const start=await fetch(base+'/auth/login',{redirect:'manual'});
 const state=new URL(start.headers.get('location')!).searchParams.get('state');
 return fetch(base+'/auth/callback?state='+state+'&code=login',{redirect:'manual',headers:{cookie:start.headers.get('set-cookie')!.split(';')[0]}});
}

it.each(['unreadable','route change','expired','provider rejection','allow-list expiry','transient'])(
 'revokes pending and active SSHME on the trusted Host after %s without a WebSocket',async scenario=>{
 const clock=vi.spyOn(Date,'now');
 const root=await mkdtemp(join(tmpdir(),'logout-assistance-'));
 const sshme=new RunnerManager(root,'sshme');
 const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('No agent expected');}};
 const host=new HostServer({port:0,token:'host',factory,requireUser:true,scopeForUser:user=>{
  if(user!==(scenario==='allow-list expiry'?'alice':'gitea-1'))throw Error('Wrong user');
  return {factory,sshme};
 }});
 await host.start();
 const route={hostUrl:'ws://127.0.0.1:'+host.address().port+'/host',hostToken:'host'};
 let readable=true,selected=route,providerStatus=200;
 const legacy=scenario==='allow-list expiry';
 const web=new WebServer({port:0,...route,...(legacy?
  {auth:new GiteaAuth({...options,allowedUsers:['alice'],ttlMs:60000})}:
  {identity:{...options,sharedHost:true,sessionMs:60000,
   fetch:async url=>providerStatus!==200&&String(url).endsWith('/user')?new Response(null,{status:providerStatus}):options.fetch(url),
   routes(){if(!readable)throw Error('inventory temporarily offline');return {'1':selected};}}})});
 try{
  await web.start();
  const base='http://127.0.0.1:'+web.address().port;
  const cookie=(await login(base)).headers.get('set-cookie')!.split(';')[0];
  const prepare=async(task:string)=>{
   const personal=sshme.forConversation(task);
   personal.run=async()=>({code:0,stdout:'coffee-runner-ready',stderr:''});
   const {runner,desktopRevision}=await personal.handle({action:'save',runner:{name:'synthetic',host:'test.invalid',platform:'windows',username:'user',workdir:'',port:22}}) as any;
   const {prompt,requestId}=await personal.handle({action:'sshme',id:runner.id,request:'inspect',desktopForTurn:true,desktopRevision}) as any;
   return ()=>sshme.assistance(task,prompt,requestId);
  };
  const waiting=await prepare('waiting'),active=await (await prepare('live'))();
  expect(await active!.valid()).toBe(true);
  if(scenario==='unreadable')readable=false;
  if(scenario==='route change')selected={hostUrl:'ws://127.0.0.1:1/host',hostToken:'new'};
  if(scenario==='expired'||legacy)clock.mockReturnValue(Date.now()+61000);
  if(scenario==='provider rejection'||scenario==='transient'){
   clock.mockReturnValue(Date.now()+31000);
   providerStatus=scenario==='transient'?503:403;
  }
  const me=()=>fetch(base+'/auth/me',{headers:{cookie}}).then(r=>r.status);
  if(scenario==='transient'||scenario==='unreadable'){
   expect(await me()).toBe(503);
   expect(await active!.valid()).toBe(true);
   if(scenario==='transient'){providerStatus=200;expect(await me()).toBe(200);}
  }else expect(await me()).toBe(401);
  const result=await fetch(base+'/auth/logout',{method:'POST',headers:{cookie,origin},redirect:'manual'});
  expect(result.status).toBe(legacy?303:204);
  readable=true;providerStatus=200;selected=route;
  expect((await login(base)).status).toBe(legacy?303:302);
  expect(await active!.valid()).toBe(false);
  await expect(waiting()).rejects.toThrow(/过期/);
  expect((await sshme.forConversation('live').list()).runners).toHaveLength(1);
 }finally{clock.mockRestore();await web.close();await host.close();await rm(root,{recursive:true,force:true});}
});

it.each(['fixed','allow-list'])('keeps a failed %s logout locally revoked and requires Host acknowledgement before signing in again',async mode=>{
 const seen:string[]=[];
 let healthy=false;
 const host=createServer((req,res)=>{
  if(req.url!=='/api/revoke-files'||req.method!=='POST'||req.headers.authorization!=='Bearer service'){res.writeHead(403).end();return;}
  seen.push(String(req.headers['x-pi-coffee-user']));
  if(seen.length===1)res.writeHead(502);
  res.end(JSON.stringify({ok:healthy}));
 });
 host.listen(0,'127.0.0.1');await once(host,'listening');
 const route={hostUrl:'ws://127.0.0.1:'+(host.address() as AddressInfo).port+'/host',hostToken:'service',user:'original'};
 const web=new WebServer({port:0,...route,...(mode==='fixed'?{identity:{...options,routes:()=>({'1':route})}}:
  {auth:new GiteaAuth({...options,allowedUsers:['alice']})})});
 try{
  await web.start();
  const base='http://127.0.0.1:'+web.address().port;
  const cookie=(await login(base)).headers.get('set-cookie')!.split(';')[0];
  route.user='replacement';
  const result=await fetch(base+'/auth/logout',{method:'POST',headers:{origin,cookie},redirect:'manual'});
  expect(result.status).toBe(503);
  expect(result.headers.get('set-cookie')).toContain('Max-Age=0');
  expect((await fetch(base+'/auth/me',{headers:{cookie}})).status).toBe(401);
  const blocked=await login(base);
  expect(blocked.status).toBe(503);
  expect(blocked.headers.has('set-cookie')).toBe(false);
  healthy=true;
  const retry=await login(base);
  expect(retry.status).toBe(mode==='fixed'?302:303);
  expect(seen).toEqual(Array(3).fill(mode==='fixed'?'original':'alice'));
 }finally{await web.close();host.closeAllConnections();host.close();}
});

it.each(['fixed','allow-list','switch before check'])('retains an unconfirmed invalidation (%s) until the original Host acknowledges it',async mode=>{
 const clock=vi.spyOn(Date,'now');
 const seen:string[]=[];
 let healthy=false;
 const host=createServer((req,res)=>{
  if(req.url!=='/api/revoke-files'||req.method!=='POST'||req.headers.authorization!=='Bearer service'){res.writeHead(403).end();return;}
  seen.push(String(req.headers['x-pi-coffee-user']));
  res.end(JSON.stringify({ok:healthy}));
 });
 host.listen(0,'127.0.0.1');await once(host,'listening');
 const route={hostUrl:'ws://127.0.0.1:'+(host.address() as AddressInfo).port+'/host',hostToken:'service',user:'original'};
 const fixed=mode!=='allow-list';
 const web=new WebServer({port:0,...route,...(fixed?{identity:{...options,sessionMs:1000,routes:()=>({'1':route})}}:
  {auth:new GiteaAuth({...options,allowedUsers:['alice'],ttlMs:1000})})});
 try{
  await web.start();
  const base='http://127.0.0.1:'+web.address().port;
  const cookie=(await login(base)).headers.get('set-cookie')!.split(';')[0];
  const authenticated=(cookie:string)=>fetch(base+'/auth/me',{headers:{cookie}}).then(r=>r.status);
  if(mode==='switch before check')route.user='replacement';
  else{
   clock.mockReturnValue(Date.now()+2000);
   expect(await authenticated(cookie)).toBe(401);
   await expect.poll(()=>seen.length).toBe(1);
   expect((await fetch(base+'/auth/logout',{method:'POST',headers:{cookie,origin},redirect:'manual'})).status).toBe(503);
  }
  const blocked=await login(base);
  expect(blocked.status).toBe(503);
  expect(blocked.headers.has('set-cookie')).toBe(false);
  healthy=true;
  const fresh=await login(base);
  expect(fresh.status).toBe(fixed?302:303);
  const count=seen.length;
  expect(count).toBeGreaterThan(0);
  expect(seen).toEqual(Array(count).fill(fixed?'original':'alice'));
  expect(await authenticated(cookie)).toBe(401);
  expect(await authenticated(fresh.headers.get('set-cookie')!.split(';')[0])).toBe(200);
  expect(seen).toHaveLength(count);
 }finally{clock.mockRestore();await web.close();host.closeAllConnections();host.close();}
});
