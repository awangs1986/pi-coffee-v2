import {once} from 'node:events';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {expect,it,vi} from 'vitest';
import {WebServer} from '../src/web/server.js';
import {GiteaAuth} from '../src/web/auth.js';

const origin='http://coffee.invalid',path='/api/localsend/v2/';
async function fixture(fixed=true){
 const log:string[]=[];
 let session=0;
 const done=Promise.withResolvers<void>();
 const host=createServer(async(req,res)=>{
  const action=req.url!.split('?')[0].split('/').at(-1)!;
  if(action==='workspace'){
   let body='';for await(const chunk of req)body+=chunk;
   const token=body?JSON.parse(body).token:'grant';
   res.end(JSON.stringify({scope:'task',token,url:base}));return;
  }
  if(action==='revoke-files'){res.end('{"ok":true}');return;}
  log.push(action);
  if(action==='prepare-upload'){res.end(JSON.stringify({sessionId:String(++session),files:{f:'file'}}));return;}
  if(action==='download'){res.write('old-');await done.promise;res.end('stream');return;}
  req.resume();res.end('{}');
 });
 host.listen(0,'127.0.0.1');await once(host,'listening');
 const base='http://127.0.0.1:'+(host.address() as AddressInfo).port;
 const route={hostUrl:base.replace('http:','ws:')+'/host',hostToken:'service',user:'first'};
 const options={giteaUrl:'http://gitea.invalid',publicUrl:origin,clientId:'app',clientSecret:'fixture',fetch:async(url:any,init:any)=>{
  if(String(url).endsWith('access_token'))return Response.json({access_token:init.body instanceof URLSearchParams?init.body.get('code'):JSON.parse(init.body).code});
  const login=new Headers(init.headers).get('authorization')!.split(' ')[1];
  return Response.json({id:login==='alice'?1:2,login});
 }};
 const web=new WebServer({port:0,...route,...(fixed?{identity:{...options,routes:()=>({'1':route})}}:
   {auth:new GiteaAuth({...options,allowedUsers:['alice','bob']})})});
 await web.start();
 const entry='http://127.0.0.1:'+web.address().port;
 async function login(user='alice'){
  const start=await fetch(entry+'/auth/login',{redirect:'manual'});
  const state=new URL(start.headers.get('location')!).searchParams.get('state');
  const finish=await fetch(entry+'/auth/callback?code='+user+'&state='+state,{redirect:'manual',headers:{cookie:start.headers.get('set-cookie')!.split(';')[0]}});
  const cookie=finish.headers.get('set-cookie')!.split(';')[0];
  const send=(route:string,body?:string)=>fetch(entry+route,{headers:{cookie,origin},method:body===undefined?'GET':'POST',body,redirect:'manual'});
  return {
   grant:(token='grant')=>send('/api/workspace',JSON.stringify({token})),
   prepare:()=>send(path+'prepare-upload?scope=task&token=grant','{}'),
   download:()=>send(path+'download?scope=task&token=grant'),
   upload:(id='1')=>send(path+'upload?sessionId='+id+'&fileId=f&token=file','contents'),
   cancel:(id:string)=>send(path+'cancel?sessionId='+id+'&scope=task&token=grant','{}'),
   logout:()=>send('/auth/logout','')
  };
 }
 return {login,route,log,done,async close(){
  done.resolve();await web.close();host.closeAllConnections();await new Promise<void>(resolve=>host.close(()=>resolve()));
 }};
}

it.each(['hostUrl','user','hostToken','fixed login','allow-list login'])('isolates transfer authority on a new %s and finishes an admitted stream',async change=>{
 const f=await fixture(change!=='allow-list login');
 try{
  const old=await f.login();
  expect((await old.grant()).status).toBe(200);
  expect((await old.prepare()).status).toBe(200);
  const stream=await old.download();
  expect(stream.status).toBe(200);
  if(change==='hostUrl')f.route.hostUrl+='/new';
  if(change==='user')f.route.user='other';
  if(change==='hostToken')f.route.hostToken='rotated';
  const next=await f.login();
  expect((await next.download()).status).toBe(403);
  expect((await next.upload()).status).toBe(403);
  expect((await next.cancel('1')).status).toBe(403);
  expect(f.log).toEqual(['prepare-upload','download']);
  f.done.resolve();
  expect(await stream.text()).toBe('old-stream');
 }finally{await f.close();}
});

it('limits grants per account and expires stale grants without reviving a different login',async()=>{
 const f=await fixture(false);
 const clock=vi.spyOn(Date,'now');
 try{
  const alice=await f.login(),other=await f.login(),bob=await f.login('bob');
  for(let i=0;i<32;i++)expect((await alice.grant('t'+i)).status).toBe(200);
  expect((await alice.grant('t0')).status).toBe(200);
  expect((await other.grant()).status).toBe(429);
  expect((await bob.grant()).status).toBe(200);
  clock.mockReturnValue(Date.now()+901000);
  expect((await bob.prepare()).status).toBe(403);
  expect((await other.grant()).status).toBe(200);
 }finally{clock.mockRestore();await f.close();}
});

it('reserves space before preparing, releases completed and cancelled uploads, and refuses duplicate writes',async()=>{
 const f=await fixture(false);
 const clock=vi.spyOn(Date,'now');
 try{
  const alice=await f.login(),bob=await f.login('bob');
  await alice.grant();await bob.grant();
  const statuses=await Promise.all(Array.from({length:17},async()=> (await alice.prepare()).status));
  expect(statuses.filter(s=>s===429)).toHaveLength(1);
  expect(f.log).toHaveLength(16);
  expect((await bob.prepare()).status).toBe(200);
  expect((await alice.upload()).status).toBe(200);
  expect((await alice.upload()).status).toBe(409);
  expect((await alice.prepare()).status).toBe(200);
  expect((await alice.cancel('2')).status).toBe(200);
  expect((await alice.upload('2')).status).not.toBe(200);
  expect((await alice.prepare()).status).toBe(200);
  clock.mockReturnValue(Date.now()+901000);
  expect((await alice.upload('3')).status).toBe(403);
  await alice.grant();
  expect((await alice.prepare()).status).toBe(200);
  expect(f.log.filter(x=>x==='upload')).toHaveLength(1);
 }finally{clock.mockRestore();await f.close();}
});

it('checks each trusted routing field independently for both grants and uploads',async()=>{
 const {transferAuthority,TransferRoutes}=await import('../src/web/transfer-routes.js');
 const routes=new TransferRoutes();
 const route={hostUrl:'ws://a.invalid/host',hostToken:'original',user:'alice'};
 const principal=transferAuthority('alice',route,'session');
 const payload={scope:'task',token:'grant',url:'http://transfer.invalid'};
 const request=new URL(path+'prepare-upload?scope=task&token=grant',payload.url);
 const upload=new URL(path+'upload?sessionId=one&fileId=f&token=file',payload.url);
 try{
  expect(routes.grant(principal,payload)).toBe(true);
  const reservation=routes.resolve(principal,request,'POST');
  if('status' in reservation)throw Error('Missing preparation');
  expect(reservation.prepared!({sessionId:'one',files:{f:'file'}})).toBe(true);
  for(const other of [
   transferAuthority('alice',{...route,hostUrl:'ws://b.invalid/host'},'session'),
   transferAuthority('alice',{...route,hostToken:'rotated'},'session'),
   transferAuthority('alice',{...route,user:'bob'},'session'),
   transferAuthority('alice',route,'other-session')
  ]){
   expect(routes.resolve(other,request,'POST')).toMatchObject({status:403});
   expect(routes.resolve(other,upload,'POST')).toMatchObject({status:403});
  }
  expect(routes.resolve(principal,upload,'POST')).toMatchObject({url:payload.url});
 }finally{routes.close();}
});

it('enforces global limits across owners, drops revoked preparations and preserves the other accounts',async()=>{
 const {transferAuthority,TransferRoutes}=await import('../src/web/transfer-routes.js');
 const routes=new TransferRoutes();
 const access=(i:number)=>transferAuthority('owner-'+i,{hostUrl:'ws://example.invalid/host',hostToken:'sample'},'session');
 const payload={scope:'task',url:'http://transfer.invalid',token:'0'};
 const prepare=(i:number)=>routes.resolve(access(i),new URL(path+'prepare-upload?scope=task&token=0',payload.url),'POST');
 try{
  let pending;
  for(let owner=0;owner<16;owner++){
   for(let i=0;i<32;i++)expect(routes.grant(access(owner),{...payload,token:String(i)})).toBe(true);
   for(let i=0;i<16;i++){
    const admission=prepare(owner);
    expect(admission).toMatchObject({url:payload.url});
    pending??=admission;
   }
  }
  expect(routes.grant(access(16),payload)).toBe(false);
  routes.revoke('owner-0');
  if(!pending||'status' in pending)throw Error('Missing pending grant');
  expect(pending.prepared!({sessionId:'late',files:{f:'token'}})).toBe(false);
  expect(routes.grant(access(16),payload)).toBe(true);
  expect(routes.grant(access(17),payload)).toBe(true);
  for(let i=0;i<16;i++)expect(prepare(16)).toMatchObject({url:payload.url});
  expect(prepare(17)).toMatchObject({status:429});
  routes.revoke('owner-1');
  expect(prepare(17)).toMatchObject({url:payload.url});
  expect(prepare(2)).toMatchObject({status:429});
 }finally{routes.close();}
});

it('reclaims both grant and upload slots on logout without admitting old uploads in the next login',async()=>{
 const f=await fixture(false);
 try{
  const first=await f.login();
  await first.grant();
  for(let i=1;i<32;i++)expect((await first.grant(String(i))).status).toBe(200);
  for(let i=0;i<16;i++)expect((await first.prepare()).status).toBe(200);
  expect((await first.logout()).status).toBe(303);
  const next=await f.login();
  expect((await next.grant()).status).toBe(200);
  expect((await next.prepare()).status).toBe(200);
  expect((await next.upload('1')).status).toBe(403);
  expect(f.log.filter(x=>x==='upload')).toHaveLength(0);
 }finally{await f.close();}
});

it('holds a multi-file upload slot until every dispatched stream has settled',async()=>{
 const {transferAuthority,TransferRoutes}=await import('../src/web/transfer-routes.js');
 const routes=new TransferRoutes();
 const access=transferAuthority('alice',{hostUrl:'ws://example.invalid/host',hostToken:'fixture'},'login');
 const payload={scope:'task',url:'http://transfer.invalid',token:'grant'};
 const post=(name:string)=>routes.resolve(access,new URL(path+name,payload.url),'POST');
 const prepare=()=>post('prepare-upload?scope=task&token=grant');
 try{
  routes.grant(access,payload);
  const first=prepare();
  if('status' in first)throw Error('Missing preparation');
  expect(first.prepared!({sessionId:'one',files:{a:'first',b:'second'}})).toBe(true);
  for(let i=1;i<16;i++)expect(prepare()).toMatchObject({url:payload.url});
  const a=post('upload?sessionId=one&fileId=a&token=first');
  const b=post('upload?sessionId=one&fileId=b&token=second');
  if('status' in a||'status' in b)throw Error('Missing upload');
  expect(post('upload?sessionId=one&fileId=a&token=first')).toMatchObject({status:409});
  a.finish!();
  expect(prepare()).toMatchObject({status:429});
  b.finish!();
  expect(prepare()).toMatchObject({url:payload.url});
 }finally{routes.close();}
});
