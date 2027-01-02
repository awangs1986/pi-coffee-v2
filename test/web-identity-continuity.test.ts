import {once} from "node:events";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {WebSocket,WebSocketServer} from "ws";
import {MaintenanceGate} from "../src/shared/maintenance.js";
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {expect, it} from 'vitest';
import {GiteaAuth} from '../src/web/auth.js';
import {Identity} from '../src/web/identity.js';
import {WebServer, WebBusiness} from '../src/web/server.js';

async function login(base:string, code:string) {
  const start = await fetch(base+'/auth/login',{redirect:'manual'});
  const state = new URL(start.headers.get('location')!).searchParams.get('state');
  const callback = await fetch(base+'/auth/callback?state='+state+'&code='+code,{
    redirect:'manual', headers:{cookie:start.headers.get('set-cookie')!.split(';')[0]},
  });
  expect(callback.headers.get('location')).toBe('/');
  return callback.headers.get('set-cookie')!.split(';')[0];
}

it.each(['fixed routes','allow-list'])('keeps the two protected scopes through Web replacement and rollback with %s', async mode=>{
  const host = createServer((req,res)=>{
    if(req.headers.authorization!=='Bearer service' || req.headers.cookie) {
      res.writeHead(401).end();
      return;
    }
    res.end(JSON.stringify({
      scope:req.headers['x-pi-coffee-user'] ?? 'legacy',
      actor:req.headers['x-pi-coffee-actor'],
      engines:[{id:'pi'},{id:'codex'}],chatEngines:['pi','codex'],contextResetEngines:['pi','codex'],
      forkModes:{pi:['native'],codex:['handoff']},
    }));
  });
  await new Promise<void>(resolve=>host.listen(0,'127.0.0.1',resolve));
  const hostUrl='ws://127.0.0.1:'+(host.address() as AddressInfo).port+'/host';
  const route = {hostUrl,hostToken:'service'};
  let legacyDefault=true;
  let exchanges=0;
  const provider:typeof fetch=async(url,init)=>{
    if(String(url).endsWith('/access_token')){
      exchanges++;
      const code = init?.body instanceof URLSearchParams ? init.body.get('code') : JSON.parse(String(init?.body)).code;
      return Response.json({access_token:code,refresh_token:'synthetic-refresh'});
    }
    const alice = new Headers(init?.headers).get('authorization')?.endsWith(' alice');
    return Response.json(alice ? {id:1,login:'alice'} : {id:2,login:'bob'});
  };
  const oauth={giteaUrl:'http://gitea.test',publicUrl:'http://coffee.test',clientId:'app',clientSecret:'fixture',fetch:provider};
  const fixed = mode==='fixed routes';
  const web=new WebServer({
    port:0,...route, agentIds:['pi'],
    ...(fixed ? {identity:{...oauth,sharedHost:true,routes:()=>({'1':{...route,legacyDefault},'2':route})}}
      : {auth:new GiteaAuth({...oauth,allowedUsers:['alice','bob']})}),
  });
  try {
    await web.start();
    const base='http://127.0.0.1:'+web.address().port;
    const [alice,bob]=await Promise.all([login(base,'alice'),login(base,'bob')]);
    const call=(cookie:string,path='/api/engines')=>fetch(base+path,{redirect:'manual',
      headers:{cookie,'x-pi-coffee-user':'bob','x-pi-coffee-actor':'bob',authorization:'Bearer browser'}});
    const check=async(chatEngines:string[])=>{
      const replies=await Promise.all([alice,bob,alice].map(cookie=>call(cookie)));
      for(const reply of replies){
        expect(reply.status).toBe(200);
        expect(reply.headers.has('set-cookie')).toBe(false);
      }
      const scopes=fixed?['legacy','gitea-2','legacy']:['alice','bob','alice'];
      const codexVisible=chatEngines.includes('codex');
      expect(await Promise.all(replies.map(r=>r.json()))).toEqual(scopes.map(scope=>({
        scope,chatEngines,contextResetEngines:chatEngines,engines:chatEngines.map(id=>({id})),
        forkModes:codexVisible?{pi:['native'],codex:['handoff']}:{pi:['native']},
      })));
      for (const [cookie,id,login] of [[alice,'1','alice'],[bob,'2','bob']]) {
        // The browser sees the authenticated identity, never the Host route
        // or either provider credential, even inside a nested user object.
        const me=await call(cookie,'/auth/me');
        expect(me.status).toBe(200);
        expect(await me.json()).toEqual({auth:true,user:fixed?{id,login}:login});
        if (fixed) {
          const profile=await call(cookie,'/api/me');
          expect(profile.status).toBe(200);
          expect(await profile.json()).toEqual({id,login});
        }
        const detail=await call(cookie,'/api/engines/codex');
        expect(detail.status).toBe(codexVisible?200:404);
        if (codexVisible) expect(await detail.json()).toMatchObject({scope:login==='alice'?scopes[0]:scopes[1]});
        else expect(await detail.json()).toEqual({error:'Agent unavailable in this release'});
      }
      expect(await (await call(alice,'/api/backup')).json()).toMatchObject({scope:scopes[0],actor:'alice'});
      expect((await call(alice.split('=')[0]+'=unknown')).status).toBe(401);
    };
    await check(['pi']);
    const original=web.replaceBusiness(new WebBusiness(['pi','codex']));
    await check(['pi','codex']);
    web.replaceBusiness(original);
    await check(['pi']);
    expect(exchanges).toBe(2);
    if(fixed) {
      legacyDefault=false;
      expect((await call(alice)).status).toBe(401);
      legacyDefault=true;
      web.replaceBusiness(new WebBusiness(['pi','codex']));
      expect((await call(alice)).status).toBe(401);
      expect((await call(bob)).status).toBe(200);
    }
  } finally {
    await web.close();
    await new Promise<void>(resolve=>host.close(()=>resolve()));
  }
});

it('keeps provider grants inside the identity service when it authorizes a Host route', async()=>{
  const identity = new Identity({
    giteaUrl:'http://gitea.test',publicUrl:'http://coffee.test',clientId:'app',clientSecret:'fixture',
    routes:()=>({'1':{hostUrl:'ws://127.0.0.1:1/host',hostToken:'service'}}),
    fetch:async url=>String(url).endsWith('/access_token')
      ? Response.json({access_token:'synthetic-access',refresh_token:'synthetic-refresh'})
      : Response.json({id:1,login:'alice'}),
  });
  const server=createServer(async(req,res)=>{
    if(await identity.handle(req,res))return;
    const access=await identity.authorize(req);
    res.end(JSON.stringify(access));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
    const cookie=await login(base,'alice');
    const response=await fetch(base+'/protected',{headers:{cookie}});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id:'1',login:'alice',route:{hostUrl:'ws://127.0.0.1:1/host',hostToken:'service'},
    });
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});

it('keeps both Web identities and the shell while fencing new writes on existing bridges', async()=>{
  const dir=await mkdtemp(join(tmpdir(),'coffee-maintenance-'));
  const maintenanceFile=join(dir,'active.json');
  const operator=new MaintenanceGate(maintenanceFile);
  const now=Date.now();
  const operation={operationId:'release-1',scope:'host' as const,observedAt:now,deadline:now+60000};
  operator.publish({...operation,phase:'ready',generation:1});
  const writes:string[]=[];
  const host=createServer((req,res)=>{
    if(req.method==='POST')writes.push(req.url!);
    res.end(JSON.stringify({ok:true,protocolVersion:1,scope:req.headers['x-pi-coffee-user']}));
  });
  const upstream=new WebSocketServer({server:host});
  upstream.on('connection',(ws,req)=>ws.on('message',data=>{
    writes.push(String(req.headers['x-pi-coffee-user'])+':'+JSON.parse(data.toString()).type);
    ws.send('accepted');
  }));
  await new Promise<void>(resolve=>host.listen(0,'127.0.0.1',resolve));
  const origin='http://coffee.test';
  const web=new WebServer({
    port:0,maintenanceFile,hostUrl:'ws://127.0.0.1:'+(host.address() as AddressInfo).port+'/host',hostToken:'service',
    auth:new GiteaAuth({giteaUrl:'http://gitea.test',publicUrl:origin,clientId:'app',clientSecret:'fixture',allowedUsers:['alice','bob'],
      fetch:async(url,init)=>String(url).endsWith('/access_token')
        ? Response.json({access_token:JSON.parse(String(init?.body)).code})
        : Response.json(new Headers(init?.headers).get('authorization')?.endsWith(' alice')?{id:1,login:'alice'}:{id:2,login:'bob'})}),
  });
  let socket:WebSocket|undefined;
  try{
    await web.start();
    const base='http://127.0.0.1:'+web.address().port;
    const [alice,bob]=await Promise.all([login(base,'alice'),login(base,'bob')]);
    const call=(cookie:string,path:string,method='GET')=>fetch(base+path,{method,redirect:'manual',
      headers:{cookie,origin,'x-pi-coffee-user':'bob'},body:method==='POST'?'{}':undefined});
    socket=new WebSocket(base.replace('http:','ws:')+'/ws',{headers:{cookie:alice,origin}});
    await once(socket,'open');
    const first=once(socket,'message');
    socket.send(JSON.stringify({v:1,type:'list_sessions'}));
    expect(String((await first)[0])).toBe('accepted');
    operator.publish({...operation,phase:'draining',generation:2});
    const rejection=once(socket,'message'),closed=once(socket,'close');
    socket.send(JSON.stringify({v:1,type:'prompt',text:'do not deliver'}));
    expect(JSON.parse(String((await rejection)[0]))).toMatchObject({type:'error',code:'host_maintenance'});
    expect((await closed)[0]).toBe(1013);
    for(const [cookie,name] of [[alice,'alice'],[bob,'bob']]){
      expect((await call(cookie,'/')).status).toBe(200);
      expect(await (await call(cookie,'/auth/me')).json()).toEqual({auth:true,user:name});
      expect(await (await call(cookie,'/api/maintenance')).json()).toMatchObject({blocked:true});
      const blocked=await call(cookie,'/api/workspace','POST');
      expect(blocked.status).toBe(503);
      expect(await blocked.json()).toMatchObject({error:'host_maintenance'});
    }
    expect(writes).toEqual(['alice:list_sessions']);
    expect((await call(alice,'/auth/logout','POST')).status).toBe(303);
    expect((await call(alice,'/api/maintenance')).status).toBe(401);
    expect((await call(bob,'/auth/me')).status).toBe(200);
    operator.publish({...operation,phase:'complete',outcome:'success',generation:3});
    expect((await call(bob,'/api/workspace','POST')).status).toBe(200);
    expect(writes).toEqual(['alice:list_sessions','/api/revoke-files','/api/workspace']);
    await writeFile(maintenanceFile,'{');
    const unknown=await call(bob,'/api/workspace','POST');
    expect(unknown.status).toBe(503);
    expect(await unknown.json()).toMatchObject({error:'maintenance_unknown'});
    expect(writes).toHaveLength(3);
  }finally{
    socket?.terminate();
    await web.close();
    upstream.close();
    await new Promise<void>(resolve=>host.close(()=>resolve()));
    await rm(dir,{recursive:true,force:true});
  }
});

it('reports only authorized maintenance progress on Web while the Host is offline',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'coffee-progress-'));
  const maintenanceFile=join(dir,'active.json');
  const job=new MaintenanceGate(maintenanceFile);
  const now=Date.now(),baseline={operationId:'cohort-1',scope:'host' as const,deadline:now+60000,observedAt:now-30000};
  job.publish({...baseline,phase:'ready',generation:1});
  job.publish({...baseline,phase:'preflight',generation:2});
  job.publish({...baseline,phase:'draining',observedAt:now-10000,generation:3,reasonCode:'active_tasks',target:'private-version'});
  const web=new WebServer({port:0,maintenanceFile,supervisor:{socketPath:join(dir,'control.sock')},maintenanceOperators:['id:1'],hostUrl:'ws://127.0.0.1:1/host',
    identity:{giteaUrl:'http://gitea.test',publicUrl:'http://coffee.test',clientId:'app',clientSecret:'fixture',sharedHost:true,
      routes:()=>({'1':{hostUrl:'ws://127.0.0.1:1/host',hostToken:'fixture'},'2':{hostUrl:'ws://127.0.0.1:1/host',hostToken:'fixture'}}),
      fetch:async(url,init)=>String(url).endsWith('/access_token')
        ? Response.json({access_token:(init?.body as URLSearchParams).get('code')})
        : Response.json(new Headers(init?.headers).get('authorization')?.endsWith(' alice')?{id:1,login:'alice'}:{id:2,login:'bob'})},
  });
  try{
    await web.start();
    const base='http://127.0.0.1:'+web.address().port;
    const [alice,bob]=await Promise.all([login(base,'alice'),login(base,'bob')]);
    const read=(cookie:string,query='')=>fetch(base+'/api/maintenance'+query,{headers:{cookie,'x-pi-coffee-user':'gitea-1'}});
    expect((await read('')).status).toBe(401);
    expect((await read(bob,'?view=operator')).status).toBe(403);
    const pressure=(cookie:string)=>fetch(base+'/api/history-pressure',{headers:{cookie,'x-pi-coffee-actor':'alice'}});
    expect((await pressure(bob)).status).toBe(403);
    expect((await pressure(alice)).status).toBe(503);
    const ordinary=await read(bob);
    expect(ordinary.headers.get('cache-control')).toBe('no-store');
    const body=await ordinary.json();
    expect(body).toMatchObject({userScope:'gitea-2',blocked:true,progress:{phase:'draining',generation:3,stale:false}});
    expect(JSON.stringify(body)).not.toMatch(/cohort-1|history|reasonCode|active_tasks|private-version/);
    const operator=await (await read(alice,'?view=operator')).json();
    expect(operator.progress).toMatchObject({operationId:'cohort-1',phase:'draining',reasonCode:'active_tasks'});
    expect(operator.progress.elapsedMs).toBeGreaterThanOrEqual(30000);
    expect(operator.progress.phaseElapsedMs).toBeGreaterThanOrEqual(10000);
    job.publish({...baseline,phase:'verifying',observedAt:now-5000,deadline:now-1000,generation:4});
    expect(await (await read(bob)).json()).toMatchObject({blocked:true,error:'maintenance_unknown',progress:{stale:true}});
    job.publish({...baseline,phase:'rollback',observedAt:now,generation:5,reasonCode:'untrusted-detail'});
    const rollingBack=await (await read(alice)).json();
    expect(rollingBack.progress).toMatchObject({phase:'rollback',reasonCode:'other'});
    expect(JSON.stringify(rollingBack)).not.toContain('untrusted-detail');
    job.publish({...baseline,phase:'complete',observedAt:now,generation:6,outcome:'rolled_back'});
    expect(await (await read(bob)).json()).toMatchObject({blocked:false,progress:{outcome:'rolled_back'}});
    const disconnected=await fetch(base+'/api/maintenance',{headers:{cookie:bob,'x-coffee-resume':'1'}});
    expect(await disconnected.json()).toMatchObject({blocked:true,userScope:'gitea-2',error:'host_unavailable'});
    job.publish({...baseline,operationId:'cohort-2',phase:'preflight',observedAt:now,generation:7});
    const next=await (await read(alice)).json();
    expect(next.progress.operationId).toBe('cohort-2');
    expect(next.history).toContainEqual(expect.objectContaining({operationId:'cohort-1',generation:6,outcome:'rolled_back'}));
    expect(()=>job.publish({...baseline,phase:'complete',outcome:'failed',generation:8})).toThrow();
    expect((await (await read(alice)).json()).progress.operationId).toBe('cohort-2');
  }finally{
    await web.close();
    await rm(dir,{recursive:true,force:true});
  }
});

it.each(['fixed routes','allow-list'])('fences a stale page on roster, goals and Backup through authenticated Web (%s)',async mode=>{
 const forwarded:unknown[]=[];
 const host=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=raw&&JSON.parse(raw);
  forwarded.push({action:body?.action,owner:req.headers['x-pi-coffee-user']??'legacy',
   actor:req.headers['x-pi-coffee-actor'],clientScope:req.headers['x-coffee-expected-scope']});
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({revision:1,state:'registered'}));
 });
 host.listen(0,'127.0.0.1');await once(host,'listening');
 const route={hostUrl:'ws://127.0.0.1:'+(host.address() as AddressInfo).port+'/host',hostToken:'fixture'};
 const provider:typeof fetch=async(url,init)=>{
  if(String(url).endsWith('/access_token')){
   const code=init?.body instanceof URLSearchParams?init.body.get('code'):JSON.parse(String(init?.body)).code;
   return Response.json({access_token:code,refresh_token:'synthetic'});
  }
  const alice=new Headers(init?.headers).get('authorization')?.endsWith(' alice');
  return Response.json(alice?{id:1,login:'alice'}:{id:2,login:'bob'});
 };
 const oauth={giteaUrl:'http://gitea.test',publicUrl:'http://coffee.test',clientId:'app',clientSecret:'fixture',fetch:provider};
 const fixed=mode==='fixed routes';
 const web=new WebServer({port:0,...route,...(fixed?{
  identity:{...oauth,sharedHost:true,routes:()=>({'1':{...route,legacyDefault:true},'2':route})}
 }:{auth:new GiteaAuth({...oauth,allowedUsers:['alice','bob']})})});
 try{
  await web.start();
  const base='http://127.0.0.1:'+web.address().port;
  const alice=await login(base,'alice'),bob=await login(base,'bob');
  const owner=fixed?'gitea-1':'alice',other=fixed?'gitea-2':'bob';
  const request=(cookie:string,action:string,expected?:string)=>fetch(base+(action.startsWith('plugin-')?'/api/backup':'/api/mishu'),{
   method:'POST',headers:{origin:'http://coffee.test',cookie,'content-type':'application/json',
    'x-pi-coffee-user':'alice','x-pi-coffee-actor':'alice',
    ...(expected!==undefined?{'x-coffee-expected-scope':encodeURIComponent(expected)}:{})},
   body:JSON.stringify({action,operationId:'same',expectedRevision:1})});
  for(const action of ['openRoster','commitRoster','memoryChoice','switchBrain','wechatStatus','submitGoal',
     'goalStatus','dispatchGoal','plugin-run','plugin-status','plugin-retention-status','plugin-schedule-status']){
   const count=forwarded.length;
   expect((await request(bob,action,owner)).status,action).toBe(409);
   expect((await request(alice,action,other)).status,action).toBe(409);
   expect(forwarded).toHaveLength(count);
   expect((await request(alice,action,owner)).status,action).toBe(200);
   expect(forwarded.at(-1)).toMatchObject({action,owner:fixed?'legacy':'alice',clientScope:undefined});
  }
  for(const action of ['submitGoal','dispatchGoal','plugin-run']){
   expect((await request(bob,action)).status).toBe(409);
  }
  // Callers predating project dispatch can still use the original request shape.
  expect((await request(bob,'openRoster')).status).toBe(200);
  expect(forwarded.at(-1)).toMatchObject({owner:other});
 }finally{await web.close();host.closeAllConnections();host.close();}
});
