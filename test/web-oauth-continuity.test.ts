import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {expect, it, onTestFinished, vi} from 'vitest';
import {WebSocket} from 'ws';
import {WebBusiness, WebServer} from '../src/web/server.js';
import {GiteaAuth} from '../src/web/auth.js';

const origin='http://coffee.test';
const oauth={giteaUrl:'http://gitea.test',publicUrl:origin,clientId:'app',clientSecret:'fixture'};
const route={hostUrl:'ws://127.0.0.1:1/host',hostToken:'service'};
const profile = {id:1,login:'alice'};

async function logoutRoute(){
  const host=createServer((req,res)=>{
    if(req.url!=='/api/revoke-files'||req.method!=='POST'){res.writeHead(404).end();return;}
    res.end('{"ok":true}');
  });
  await new Promise<void>(resolve=>host.listen(0,'127.0.0.1',resolve));
  onTestFinished(()=>new Promise<void>(resolve=>host.close(()=>resolve())));
  return {hostToken:'service',hostUrl:'ws://127.0.0.1:'+(host.address() as AddressInfo).port+'/host'};
}

async function startLogin(base:string, code='login') {
  const start = await fetch(base+'/auth/login',{redirect:'manual'});
  const state = new URL(start.headers.get('location')!).searchParams.get('state');
  return ()=>fetch(base+'/auth/callback?state='+state+'&code='+code,{
    redirect:'manual', headers:{cookie:start.headers.get('set-cookie')!.split(';')[0]},
  });
}

async function login(base:string){
  const response = await (await startLogin(base))();
  expect(response.headers.get('location')).toBe('/');
  return response.headers.get('set-cookie')!.split(';')[0];
}

function upgradeStatus(base:string,cookie:string) {
  return new Promise<number>((resolve,reject)=>{
    const ws=new WebSocket(base.replace('http:','ws:')+'/ws',{headers:{origin,cookie}});
    ws.on('unexpected-response',(_,response)=>{response.resume();resolve(response.statusCode!);ws.terminate();});
    ws.on('error',reject);
    ws.on('open',()=>{resolve(101);ws.close();});
  });
}

it('checks a lost Gitea refresh by reading identity, never replaying the grant after a Web change',async()=>{
  let rejected=false, renewals=0;
  const provider:typeof fetch=async(url,init)=>{
    if(String(url).endsWith('/access_token')) {
      if((init?.body as URLSearchParams).get('grant_type')==='authorization_code'){
        return Response.json({access_token:'a',refresh_token:'r'});
      }
      renewals++;
      throw Error('provider accepted rotation but response was lost');
    }
    return rejected ? new Response(null,{status:401}) : Response.json(profile);
  };
  const web=new WebServer({port:0,...route,identity:{...oauth,routes:()=>({'1':route}),fetch:provider}});
  const clock=vi.spyOn(Date,'now');
  try {
    await web.start();
    const base='http://127.0.0.1:'+web.address().port;
    const cookie=await login(base);
    const read=()=>fetch(base+'/auth/me',{headers:{cookie}}).then(r=>r.status);
    rejected=true;
    clock.mockReturnValue(Date.now()+31000);
    const original=web.replaceBusiness(new WebBusiness(['pi']));
    expect(await read()).toBe(503);
    web.replaceBusiness(original);
    expect(await Promise.all([read(),upgradeStatus(base,cookie)])).toEqual([503,503]);
    expect(renewals).toBe(1);
    rejected=false;
    expect(await read()).toBe(200);
  } finally {clock.mockRestore();await web.close();}
});

it('rejects another authorized Host scope during and after a GitHub refresh across rollback',async()=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const renewals:string[]=[];
  const provider=createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req)body+=chunk;
    const grant=JSON.parse(body).refresh_token;
    renewals.push(grant);
    if(grant==='lost'){res.destroy();return;}
    if(grant==='shared'){entered.resolve();await release.promise;}
    res.end(JSON.stringify({access_token:grant+'-renewed',refresh_token:grant+'-rotated',expires_in:3600,refresh_token_expires_in:86400}));
  });
  await new Promise<void>(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const providerUrl='http://127.0.0.1:'+(provider.address() as AddressInfo).port;
  const web=new WebServer({port:0,...route,githubOAuth:{...oauth,providerUrl},
    identity:{...oauth,sharedHost:true,routes:()=>({'1':route,'2':route})}});
  try {
    await web.start();
    const submit=async(refreshToken:string,user='gitea-1')=>{
      const response=await fetch('http://127.0.0.1:'+web.address().port+'/internal/github-refresh',{
        method:'POST',headers:{authorization:'Bearer service','x-pi-coffee-user':user},body:JSON.stringify({refreshToken}),
      });
      return {status:response.status,body:await response.json()};
    };
    const denied={status:503,body:{error:'github_refresh_unavailable'}};
    expect(await submit('lost')).toEqual(denied);
    const original=web.replaceBusiness(new WebBusiness(['pi']));
    expect(await submit('lost')).toEqual(denied);
    const first=submit('shared');
    await entered.promise;
    web.replaceBusiness(original);
    // The other authorized scope must be refused while the first provider
    // response is held. A timeout ends a broken wait and cannot pass the test.
    const other=submit('shared','gitea-2');
    let expired=false;
    const watchdog=setTimeout(()=>{expired=true;release.resolve();},3000);
    try {
      const rejected=await other;
      expect(rejected).toEqual(denied);
      expect(expired).toBe(false);
    } finally {clearTimeout(watchdog);release.resolve();}
    expect(await first).toMatchObject({status:200,body:{token:'shared-renewed',refreshToken:'shared-rotated'}});
    expect(await submit('shared','gitea-2')).toEqual(denied);
    expect(await submit('own','gitea-2')).toMatchObject({status:200,body:{token:'own-renewed',refreshToken:'own-rotated'}});
    expect(renewals).toEqual(['lost','shared','own']);
  } finally {
    release.resolve();
    await web.close();
    await new Promise<void>(resolve=>provider.close(()=>resolve()));
  }
},15000);

it.each(['fixed routes','allow-list'])('logout fences callbacks already being exchanged on %s',async mode=>{
  const route=await logoutRoute();
  let exchanges=0;
  const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const provider:typeof fetch=async(url,init)=>{
    if(String(url).endsWith('/access_token')) {
      const code=init?.body instanceof URLSearchParams ? init.body.get('code') : JSON.parse(String(init?.body)).code;
      exchanges++;
      if(code==='late'){entered.resolve();await release.promise;}
      return Response.json({access_token:'fixture'});
    }
    return Response.json(profile);
  };
  const web=new WebServer({port:0,...route,...(mode==='fixed routes'
    ? {identity:{...oauth,routes:()=>({'1':route}),fetch:provider}}
    : {auth:new GiteaAuth({...oauth,allowedUsers:['alice'],fetch:provider})})});
  try {
    await web.start();
    const base='http://127.0.0.1:'+web.address().port;
    const cookie=await login(base);
    const callback=await startLogin(base,'late');
    const original=web.replaceBusiness(new WebBusiness(['pi']));
    const late=callback();
    await entered.promise;
    web.replaceBusiness(original);
    expect((await callback()).headers.has('set-cookie')).toBe(false);
    const logout=await fetch(base+'/auth/logout',{method:'POST',redirect:'manual',headers:{origin,cookie}});
    expect([204,303]).toContain(logout.status);
    release.resolve();
    expect((await late).headers.has('set-cookie')).toBe(false);
    expect((await fetch(base+'/auth/me',{headers:{cookie}})).status).toBe(401);
    expect(exchanges).toBe(2);
    const fresh=await login(base);
    expect((await fetch(base+'/auth/me',{headers:{cookie:fresh}})).status).toBe(200);
  } finally {release.resolve();await web.close();}
});

it('revokes locally while HTTP and WS await the same provider rotation, even on the prior Web version',async()=>{
  const route=await logoutRoute();
  let renewals=0, expired=false;
  const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const provider:typeof fetch=async(url,init)=>{
    if(String(url).endsWith('/access_token')) {
      if((init?.body as URLSearchParams).get('grant_type')==='authorization_code')return Response.json({access_token:'old',refresh_token:'old-r'});
      renewals++;
      entered.resolve();
      await release.promise;
      return Response.json({access_token:'new',refresh_token:'new-r'});
    }
    return expired && new Headers(init?.headers).get('authorization')==='Bearer old'
      ? new Response(null,{status:401}) : Response.json(profile);
  };
  const web=new WebServer({port:0,...route,identity:{...oauth,routes:()=>({'1':route}),fetch:provider}});
  const clock=vi.spyOn(Date,'now');
  try {
    await web.start();
    const base='http://127.0.0.1:'+web.address().port, cookie=await login(base);
    const read=()=>fetch(base+'/auth/me',{headers:{cookie}}).then(r=>r.status);
    expired=true;
    clock.mockReturnValue(Date.now()+31000);
    const pending=read();
    await entered.promise;
    const original=web.replaceBusiness(new WebBusiness(['pi']));
    const socket=upgradeStatus(base,cookie);
    const logout=await fetch(base+'/auth/logout',{method:'POST',headers:{origin,cookie},signal:AbortSignal.timeout(2000)});
    expect(logout.status).toBe(204);
    web.replaceBusiness(original);
    expect(await read()).toBe(401);
    release.resolve();
    expect(await Promise.all([pending,socket])).toEqual([401,401]);
    expect(renewals).toBe(1);
  } finally {release.resolve();clock.mockRestore();await web.close();}
});

it('does not bind a late GitHub exchange to a revoked login or redeem its callback twice',async()=>{
  const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  let binds=0,exchanges=0;
  const server=createServer(async(req,res)=>{
    if(req.url==='/login/oauth/access_token'){
      exchanges++;
      entered.resolve();
      await release.promise;
      res.end(JSON.stringify({access_token:'fixture'}));
      return;
    }
    if(req.url==='/api/github-accounts')binds++;
    res.end(req.url==='/api/revoke-files'?'{"ok":true}':'{}');
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const providerUrl='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const hostUrl=providerUrl.replace('http:','ws:')+'/host';
  const web=new WebServer({port:0,hostUrl,githubOAuth:{...oauth,providerUrl},
    identity:{...oauth,routes:()=>({'1':{...route,hostUrl}}),fetch:async url=>
      Response.json(String(url).endsWith('/access_token')?{access_token:'fixture'}:profile)}});
  try {
    await web.start();
    const base='http://127.0.0.1:'+web.address().port,cookie=await login(base);
    const headers={origin,cookie};
    const start=await fetch(base+'/api/github-accounts',{method:'POST',headers,body:JSON.stringify({action:'connect'})});
    const state=new URL((await start.json()).authorizeUrl).searchParams.get('state');
    const callback=()=>fetch(base+'/auth/github/callback?state='+state+'&code=synthetic',{headers});
    const original=web.replaceBusiness(new WebBusiness(['pi']));
    const pending=callback();
    await entered.promise;
    web.replaceBusiness(original);
    expect((await callback()).status).toBe(400);
    expect((await fetch(base+'/auth/logout',{method:'POST',headers})).status).toBe(204);
    release.resolve();
    expect((await pending).status).not.toBe(200);
    expect({binds,exchanges}).toEqual({binds:0,exchanges:1});
  } finally {
    release.resolve();
    await web.close();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});

it('keeps an accepted rotation over rollback but drops an old actor name even if the numeric ID is unchanged',async()=>{
  let expired=false, renamed=false, renewals=0;
  const provider:typeof fetch=async(url,init)=>{
    if(String(url).endsWith('/access_token')){
      if((init?.body as URLSearchParams).get('grant_type')==='authorization_code')return Response.json({access_token:'old',refresh_token:'old-r'});
      renewals++;
      return Response.json({access_token:'new',refresh_token:'new-r'});
    }
    if(expired && new Headers(init?.headers).get('authorization')==='Bearer old')return new Response(null,{status:401});
    return Response.json(renamed ? {...profile,login:'renamed'} : profile);
  };
  const web=new WebServer({port:0,...route,identity:{...oauth,routes:()=>({'1':route}),fetch:provider}});
  const clock=vi.spyOn(Date,'now');
  try {
    await web.start();
    const base='http://127.0.0.1:'+web.address().port,cookie=await login(base);
    const read=()=>fetch(base+'/auth/me',{headers:{cookie}}).then(r=>r.status);
    const original=web.replaceBusiness(new WebBusiness(['pi']));
    expired=true;
    clock.mockReturnValue(Date.now()+31000);
    expect(await Promise.all([read(),read()])).toEqual([200,200]);
    web.replaceBusiness(original);
    expect(await read()).toBe(200);
    expect(renewals).toBe(1);
    renamed=true;
    clock.mockReturnValue(Date.now()+31000);
    expect(await read()).toBe(401);
    renamed=false;
    expect(await read()).toBe(401);
  } finally {clock.mockRestore();await web.close();}
});
