import { describe,it,expect,vi } from 'vitest';
import { WebServer } from '../src/web/server.js';
import { parseUserRoutes, type UserRoute } from '../src/web/identity.js';
import { WebSocket } from 'ws';
import { createServer } from 'node:http';
describe('Gitea identity and fixed VM routing',()=> {
 it('fails closed during a transient Gitea check and recovers the same login without OAuth',async()=>{
  let upstream=200;
  const clock=vi.spyOn(Date,'now');
  const host=createServer((_req,res)=>{res.writeHead(401);res.end('{}');});
  await new Promise<void>(resolve=>host.listen(0,'127.0.0.1',resolve));
  const hostUrl='ws://127.0.0.1:'+(host.address() as {port:number}).port+'/host';
  const web=new WebServer({port:0,hostUrl,identity:{
   giteaUrl:'http://gitea.test',clientId:'app',clientSecret:'fixture',publicUrl:'http://coffee.test',
   routes:()=>({'7':{hostUrl,hostToken:'fixture'}}),
   fetch:(async url=>String(url).includes('access_token')?Response.json({access_token:'fixture'}):
    upstream===200?Response.json({id:7,login:'owner',active:true}):new Response(null,{status:upstream})) as typeof fetch,
  }});
  await web.start();const base='http://127.0.0.1:'+web.address().port;
  try{
   const login=await fetch(base+'/auth/login',{redirect:'manual'});
   const state=new URL(login.headers.get('location')!).searchParams.get('state');
   const callback=await fetch(base+'/auth/callback?state='+state+'&code=fixture',{redirect:'manual',headers:{cookie:login.headers.get('set-cookie')!.split(';')[0]}});
   const headers={cookie:callback.headers.get('set-cookie')!.split(';')[0]};
   const started=Date.now();
   clock.mockReturnValue(started+31000);
   upstream=503;
   for(const path of ['/auth/me','/api/me','/api/conversations/task/meta','/api/workspace']){
    const response=await fetch(base+path,{headers,redirect:'manual'});
    expect(response.status,path).toBe(503);
    expect(response.headers.has('location')).toBe(false);
   }
   const ws=new WebSocket(base.replace('http:','ws:')+'/ws',{headers:{...headers,origin:'http://coffee.test'}});
   const blocked=await new Promise<number>((resolve,reject)=>{
    ws.on('unexpected-response',(_,res)=>{res.resume();resolve(res.statusCode!);ws.terminate();});
    ws.on('error',reject);
   });
   expect(blocked).toBe(503);
   upstream=200;
   const recovered=await fetch(base+'/auth/me',{headers});
   expect(recovered.status).toBe(200);
   expect(await recovered.json()).toMatchObject({user:{id:'7',login:'owner'}});
   const rejectedRoute=await fetch(base+'/api/conversations/task/meta',{headers});
   expect(rejectedRoute.status).toBe(502);
   expect((await fetch(base+'/auth/me',{headers})).status).toBe(200);
   clock.mockReturnValue(started+62000);
   upstream=401;
   expect((await fetch(base+'/auth/me',{headers})).status).toBe(401);
   upstream=200;
   expect((await fetch(base+'/auth/me',{headers})).status).toBe(401);
  }finally{clock.mockRestore();await web.close();await new Promise<void>(resolve=>host.close(()=>resolve()));}
 });
 it.each(['rotated','provider-outage','wrong-user','invalid_grant','forbidden'] as const)('handles %s Gitea refresh without extending the Web session',async scenario=>{
  const start=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(start);
  let checks=0,renewals=0;
  const route={hostUrl:'ws://127.0.0.1:1/host',hostToken:'fixture'};
  const provider:typeof fetch=async(url,init)=>{
   if(String(url).endsWith('/access_token')){
    const form=init?.body as URLSearchParams;
    if(form.get('grant_type')==='authorization_code')return Response.json({access_token:'a',refresh_token:'r1'});
    renewals++;
    expect(form.get('refresh_token')).toBe('r'+renewals);
    if(scenario==='invalid_grant')return Response.json({error:'invalid_grant'},{status:400});
    return Response.json({access_token:'new'+renewals,refresh_token:'r'+(renewals+1)});
   }
   checks++;
   const token=new Headers(init?.headers).get('authorization');
   if(scenario==='provider-outage' && token==='Bearer new1' && Date.now()<start+32000)return new Response(null,{status:503});
   if(checks>1 && (token==='Bearer a'||(token==='Bearer new1' && Date.now()>=start+62000)))
    return new Response(null,{status:scenario==='forbidden'?403:401});
   return Response.json({id:scenario==='wrong-user'&&checks>1?8:7,login:'owner'});
  };
  const web=new WebServer({port:0,hostUrl:route.hostUrl,identity:{giteaUrl:'http://gitea.test',publicUrl:'http://coffee.test',clientId:'app',clientSecret:'fixture',routes:()=>({'7':route}),sessionMs:95000,fetch:provider}});
  await web.start();
  try {
   const base='http://127.0.0.1:'+web.address().port;
   const login=await fetch(base+'/auth/login',{redirect:'manual'});
   const state=new URL(login.headers.get('location')!).searchParams.get('state');
   const callback=await fetch(base+'/auth/callback?state='+state+'&code=fixture',{redirect:'manual',headers:{cookie:login.headers.get('set-cookie')!.split(';')[0]}});
   const headers={cookie:callback.headers.get('set-cookie')!.split(';')[0]};
   const me=()=>fetch(base+'/auth/me',{headers}).then(r=>r.status);
   clock.mockReturnValue(start+31000);
   const expected=scenario==='rotated'?200:scenario==='provider-outage'?503:401;
   expect(await Promise.all([me(),me(),me()])).toEqual([expected,expected,expected]);
   expect(renewals).toBe(scenario==='forbidden'?0:1);
   if(scenario==='provider-outage'){
    clock.mockReturnValue(start+32000);
    expect(await me()).toBe(200);expect(renewals).toBe(1);
   }
   if(scenario==='rotated'||scenario==='provider-outage'){
    clock.mockReturnValue(start+63000);
    expect(await me()).toBe(200);expect(renewals).toBe(2);
    clock.mockReturnValue(start+96000);
    expect(await me()).toBe(401);expect(renewals).toBe(2);
   }
  }finally{clock.mockRestore();await web.close();}
 });
 it('recovers legacy login deep links after identity expiry without an open redirect',async()=> {
  const web=new WebServer({port:0,hostUrl:'ws://127.0.0.1:1/host',identity:{giteaUrl:'http://gitea.test',clientId:'app',clientSecret:'fixture',publicUrl:'http://coffee.test',routes:()=>({'7':{hostUrl:'ws://127.0.0.1:1/host',hostToken:'fixture'}}),fetch:(async(url)=>new Response(JSON.stringify(String(url).includes('access_token')?{access_token:'fixture'}:{id:7,login:'owner',active:true}))) as typeof fetch}});
  await web.start();const base=`http://127.0.0.1:${web.address().port}`;
  try {
   expect((await fetch(base+'/auth/me',{headers:{cookie:'coffee_session=expired'}})).status).toBe(401);
   const legacy=await fetch(base+'/login?returnTo=%2Fconversations%2Ftask',{redirect:'manual'});
   expect(legacy.status).toBe(302);expect(legacy.headers.get('location')).toBe('/auth/login?returnTo=%2Fconversations%2Ftask');expect(legacy.headers.get('cache-control')).toBe('no-store');
   const login=await fetch(base+legacy.headers.get('location'),{redirect:'manual'});
   const state=new URL(login.headers.get('location')!).searchParams.get('state');
   const callback=await fetch(base+`/auth/callback?state=${state}&code=x`,{redirect:'manual',headers:{cookie:login.headers.get('set-cookie')!.split(';')[0]}});
   expect(callback.headers.get('location')).toBe('/conversations/task');
   for(const target of ['https://evil.test','//evil.test','/conversations/task/extra']) {
    const invalid=await fetch(base+'/login?returnTo='+encodeURIComponent(target),{redirect:'manual'});
    expect(invalid.headers.get('location')).toBe('/auth/login');
   }
  }finally{await web.close();}
 });
 it('offers a safe login recovery screen when Gitea returns an unconfigured account',async()=> {
  const web=new WebServer({port:0,hostUrl:'ws://127.0.0.1:1/host',identity:{giteaUrl:'http://gitea.test',clientId:'app',clientSecret:'fixture',publicUrl:'http://coffee.test',routes:()=>({}),fetch:(async(url)=>new Response(JSON.stringify(String(url).includes('access_token')?{access_token:'private-token'}:{id:4,login:'<script>bad</script>',active:true}))) as typeof fetch}});
  await web.start();const base=`http://127.0.0.1:${web.address().port}`;
  try {
   const login=await fetch(base+'/auth/login',{redirect:'manual'});
   const state=new URL(login.headers.get('location')!).searchParams.get('state');
   const callback=await fetch(base+`/auth/callback?state=${state}&code=private-code`,{redirect:'manual',headers:{cookie:login.headers.get('set-cookie')!.split(';')[0]}});
   expect(callback.status).toBe(401);
   expect(callback.headers.get('content-type')).toContain('text/html');
   const body=await callback.text();
   expect(body).toContain('重新登录');expect(body).toContain('href="/auth/login"');
   expect(body).toContain('http://gitea.test/user/login');
   expect(body).not.toContain('<script>bad');
   expect(body).not.toContain('private-token');expect(body).not.toContain('private-code');
   expect(callback.headers.get('location')).toBeNull();
   expect((await fetch(base+'/api/me')).status).toBe(401);
  }finally{await web.close();}
 });
 it('accepts the UTF-8 BOM emitted by Windows PowerShell route files',()=> {
  expect(parseUserRoutes('\uFEFF{"4":{"hostUrl":"ws://127.0.0.1:8788/host","hostToken":"token"}}')).toEqual({
   '4':{hostUrl:'ws://127.0.0.1:8788/host',hostToken:'token'},
  });
 });
 it('returns a Gitea login target when a pre-restart session cookie is no longer known',async()=> {
  const identity={giteaUrl:'http://gitea.test',clientId:'app',clientSecret:'test-only',publicUrl:'http://coffee.test',routes:()=>({'7':{hostUrl:'ws://127.0.0.1:1/host',hostToken:'test-only'}}),fetch:(async(url)=>new Response(JSON.stringify(String(url).includes('access_token')?{access_token:'test-only'}:{id:7,login:'owner',active:true}))) as typeof fetch};
  const beforeRestart=new WebServer({port:0,hostUrl:'ws://127.0.0.1:1/host',identity});
  await beforeRestart.start();const firstBase=`http://127.0.0.1:${beforeRestart.address().port}`;
  let cookie='',oauthCookie='',state='';
  try {
   const login=await fetch(firstBase+'/auth/login',{redirect:'manual'});
   state=new URL(login.headers.get('location')!).searchParams.get('state')!;
   oauthCookie=login.headers.get('set-cookie')!.split(';')[0];
   const callback=await fetch(firstBase+`/auth/callback?state=${state}&code=x`,{redirect:'manual',headers:{cookie:login.headers.get('set-cookie')!.split(';')[0]}});
   cookie=callback.headers.get('set-cookie')!.split(';')[0];
  }finally{await beforeRestart.close();}

  // A new Web process has an empty in-memory session map while the browser
  // continues sending the old cookie.
  const afterRestart=new WebServer({port:0,hostUrl:'ws://127.0.0.1:1/host',identity});
  await afterRestart.start();const secondBase=`http://127.0.0.1:${afterRestart.address().port}`;
  try {
   const stale=await fetch(secondBase+'/api/me',{headers:{cookie}});
   expect(stale.status).toBe(401);
   expect(stale.headers.get('content-type')).toContain('application/json');
   expect(await stale.json()).toEqual({error:'Login required',loginUrl:'/auth/login'});
   const interruptedLogin=await fetch(secondBase+`/auth/callback?state=${state}&code=x`,{headers:{cookie:oauthCookie},redirect:'manual'});
   expect(interruptedLogin.status).toBe(303);
   expect(interruptedLogin.headers.get('location')).toBe('/auth/login');
  }finally{await afterRestart.close();}
 });
 it('invalidates login immediately even when the VM file-revocation endpoint is stalled',async()=> {
  let release!:()=>void;
  let requested!:()=>void;
  const stalled=new Promise<void>(resolve=>{release=resolve;});
  const revoking=new Promise<void>(resolve=>{requested=resolve;});
  const host=createServer(async(_req,res)=>{requested();await stalled;res.writeHead(200);res.end('{"ok":true}');});
  await new Promise<void>(resolve=>host.listen(0,'127.0.0.1',resolve));
  const address=host.address() as {port:number};
  const web=new WebServer({port:0,hostUrl:'ws://127.0.0.1:1/host',identity:{
   giteaUrl:'http://gitea.test',clientId:'app',clientSecret:'test-only',publicUrl:'http://coffee.test',
   routes:()=>({'7':{hostUrl:`ws://127.0.0.1:${address.port}/host`,hostToken:'test-only'}}),
   fetch:(async(url)=>new Response(JSON.stringify(String(url).includes('access_token') ? {access_token:'test-only'} : {id:7,login:'owner',active:true}))) as typeof fetch,
  }});
  await web.start();const base=`http://127.0.0.1:${web.address().port}`;
  let logout:Promise<Response>|undefined;
  try {
   const login=await fetch(base+'/auth/login',{redirect:'manual'});
   const state=new URL(login.headers.get('location')!).searchParams.get('state');
   const callback=await fetch(base+`/auth/callback?state=${state}&code=x`,{redirect:'manual',headers:{cookie:login.headers.get('set-cookie')!.split(';')[0]}});
   const cookie=callback.headers.get('set-cookie')!.split(';')[0];
   let confirmed=false;
   logout=fetch(base+'/auth/logout',{method:'POST',headers:{cookie,origin:'http://coffee.test'}}).then(result=>{confirmed=true;return result;});
   await revoking;
   expect((await fetch(base+'/api/me',{headers:{cookie}})).status).toBe(401);
   expect(confirmed).toBe(false);
   release();
   expect((await logout).status).toBe(204);
  }finally {
   release();await logout;await web.close();await new Promise<void>(resolve=>host.close(()=>resolve()));
  }
 });
 it('uses PKCE/state and HttpOnly sessions; denies absent routes, revoked routes and foreign origins',async()=> {
  let routes:Record<string,UserRoute>={'7':{hostUrl:'ws://127.0.0.1:1/host',hostToken:'vm-only-secret'}};
  let challenge='';
  const fakeFetch=async(url:any,options:any)=>{
   if(String(url).includes('access_token')){expect(String(options.body)).toContain('code_verifier=');return new Response(JSON.stringify({access_token:'gitea-token'}));}
   expect(options.headers.authorization).toBe('Bearer gitea-token');return new Response(JSON.stringify({id:7,login:'owner',active:true}));
  };
  const web=new WebServer({port:0,hostUrl:'ws://127.0.0.1:1/host',identity:{giteaUrl:'http://gitea.test',clientId:'app',clientSecret:'server-only',publicUrl:'http://coffee.test',routes:()=>routes,fetch:fakeFetch as typeof fetch}});
  await web.start();const base=`http://127.0.0.1:${web.address().port}`;
  try {
   const unauthApiMe=await fetch(base+'/api/me');expect(unauthApiMe.status).toBe(401);expect(await unauthApiMe.json()).toEqual({error:'Login required',loginUrl:'/auth/login'});
   const unauthMe=await fetch(base+'/auth/me');expect(unauthMe.status).toBe(401);expect(await unauthMe.json()).toEqual({error:'Login required',loginUrl:'/auth/login'});
   const staleCallback=await fetch(base+'/auth/callback?state=invalid&code=x',{redirect:'manual'});expect(staleCallback.status).toBe(303);expect(staleCallback.headers.get('location')).toBe('/auth/login');
   const deep=await fetch(base+'/conversations/task',{redirect:'manual'});expect(deep.headers.get('location')).toBe('/auth/login?returnTo=%2Fconversations%2Ftask');
   const login=await fetch(base+deep.headers.get('location'),{redirect:'manual'});const target=new URL(login.headers.get('location')!);
   expect(target.searchParams.get('code_challenge_method')).toBe('S256');challenge=target.searchParams.get('state')!;
   const result=await fetch(base+`/auth/callback?state=${challenge}&code=x`,{redirect:'manual',headers:{cookie:login.headers.get('set-cookie')!.split(';')[0]}});
   expect(result.status).toBe(302);expect(result.headers.get('location')).toBe('/conversations/task');expect(result.headers.get('set-cookie')).toContain('HttpOnly');
   const cookie=result.headers.get('set-cookie')!.split(';')[0];
   const me=await fetch(base+'/api/me',{headers:{cookie}});expect(await me.json()).toEqual({id:'7',login:'owner'});
   const authMe=await fetch(base+'/auth/me',{headers:{cookie}});expect(await authMe.json()).toEqual({auth:true,user:{id:'7',login:'owner'}});
   const forbidden=new WebSocket(base.replace('http:','ws:')+'/ws',{headers:{cookie,origin:'http://evil.test'}});
   const status=await new Promise<number>((resolve,reject)=>{forbidden.on('unexpected-response',(_,res)=>{res.resume();forbidden.terminate();resolve(res.statusCode!);});forbidden.on('error',()=>{});});expect(status).toBe(403);
   routes={};expect((await fetch(base+'/api/me',{headers:{cookie}})).status).toBe(401);
   const replay=await fetch(base+`/auth/callback?state=${challenge}&code=x`,{headers:{cookie:'coffee_oauth='+challenge},redirect:'manual'});expect(replay.status).toBe(303);expect(replay.headers.get('location')).toBe('/auth/login');
  }finally{await web.close();}
 });
});
