import {expect,it,vi} from 'vitest';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PluginPolicy} from '../src/shared/plugin-policy.js';

it('requires confirmation and preserves captured policy snapshots when the live selection changes',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'plugin-policy-')),file=join(dir,'plugins.json');
 try{
  const initial={instance:'fixture',generation:1,inspect:true,desktop:true};
  await writeFile(file,JSON.stringify(initial),{mode:0o600});
  const web=new PluginPolicy(file),host=new PluginPolicy(file),active=host.snapshot();
  const input={confirmed:true,plugin:'runner.inspect',enabled:false,expected:1,instance:'fixture'};
  for(const change of [{confirmed:false},{plugin:'pi-coffee-mishu'},{expected:0},{path:'x'},{instance:'other'}])
   expect(()=>web.change({...input,...change})).toThrow();
  expect(web.change(input).generation).toBe(2);
  expect(host.snapshot()).toMatchObject({inspect:false,desktop:true});
  expect(active.inspect).toBe(true);
  expect(()=>web.change(input)).toThrow();
  expect(web.change({...input,enabled:true,expected:2}).inspect).toBe(true);
  await writeFile(file,'{}');
  expect(host.snapshot()).toMatchObject({inspect:false,desktop:false});
 }finally{await rm(dir,{recursive:true,force:true});}
});

import {HostServer} from '../src/host/server.js';
import {WebServer} from '../src/web/server.js';
import {parseUserRoutes} from '../src/web/identity.js';
it.each([false,true])('rechecks operator, origin and generation with Host-owned policy %s',async managed=>{
 const dir=await mkdtemp(join(tmpdir(),'plugin-http-')),file=join(dir,'plugins.json');
 await writeFile(file,JSON.stringify({instance:'test',generation:1,inspect:true,desktop:true}),{mode:0o600});
 const host=new HostServer({port:0,token:'fixture',pluginPolicyFile:file,requireUser:true,pluginOperators:['id:1'],
  factory:{create:async()=>{throw Error('unexpected');},list:async()=>[],delete:async()=>false},
  scopeForUser:()=>{throw Error('No workspace should open');}});
 await host.start();
 const hostUrl='ws://127.0.0.1:'+host.address().port+'/host';
 const routes=parseUserRoutes(JSON.stringify({1:{hostUrl,hostToken:'fixture'},2:{hostUrl,hostToken:'fixture'}}));
 const web=new WebServer({port:0,hostUrl,pluginPolicyFile:managed?undefined:file,pluginOperators:['id:1'],
  supervisor:managed?{socketPath:'/unused'}:undefined,
  identity:{giteaUrl:'http://gitea.test',clientId:'fixture',clientSecret:'fixture',publicUrl:'http://example.test',
   sharedHost:true,routes:()=>routes,fetch:async(url,options)=>{
    if(String(url).includes('access_token'))return Response.json({access_token:new URLSearchParams(String(options?.body)).get('code')});
    const id=Number(new Headers(options?.headers).get('authorization')?.replace('Bearer ',''));
    return Response.json({id,login:'user'+id,active:true});
   }}});
 try{
  await web.start();
  const base='http://127.0.0.1:'+web.address().port;
  async function login(id:number){
   const state=await fetch(base+'/auth/login',{redirect:'manual'});
   const code=new URL(state.headers.get('location')!).searchParams.get('state');
   const r=await fetch(base+'/auth/callback?state='+code+'&code='+id,{redirect:'manual',
    headers:{cookie:state.headers.get('set-cookie')!.split(';')[0]}});
   return r.headers.get('set-cookie')!.split(';')[0];
  }
  const post=(cookie:string,origin='http://example.test',expected='gitea-1')=>fetch(base+'/api/plugins/selection',{
   method:'POST',headers:{cookie,origin,'content-type':'application/json','x-coffee-expected-scope':expected},body:JSON.stringify({
    plugin:'runner.inspect',enabled:false,confirmed:true,expected:1,instance:'test'})});
  const cookie=await login(1);
  if(managed){
   const wrong=await fetch(hostUrl.replace('ws:','http:').replace('/host','/api/plugins/selection'),{
     method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json',
       'x-pi-coffee-user':'gitea-2','x-pi-coffee-actor':'user1'},
     body:JSON.stringify({owner:'id:1',selection:{plugin:'runner.inspect',enabled:false,confirmed:true,expected:1,instance:'test'}})});
   expect(wrong.status).toBe(403);
  }
  expect((await post(cookie,'http://example.test','gitea-2')).status).toBe(409);
  for(const action of ['list','save','sshme','delete','resume_testing']){
   const stale=await fetch(base+'/api/sshme',{method:'POST',headers:{cookie,origin:'http://example.test',
    'x-coffee-expected-scope':'gitea-2','content-type':'application/json'},
    body:JSON.stringify({action,conversationId:'task'})});
   expect(stale.status).toBe(409);
   expect((await stale.json()).error).toContain('账号');
  }
  expect((await post(await login(2))).status).toBe(403);
  expect((await post(cookie,'http://other.test')).status).toBe(403);
  expect((await post(cookie)).status).toBe(200);
  expect((await post(cookie)).status).toBe(409);
  const disable=vi.spyOn(host['coffee'],'disableDesktop');
  const stop=()=>fetch(base+'/api/plugins/selection',{method:'POST',
   headers:{cookie,origin:'http://example.test','content-type':'application/json','x-coffee-expected-scope':'gitea-1'},
   body:JSON.stringify({plugin:'desktop-runner',enabled:false,confirmed:true,expected:2,instance:'test'})});
  expect((await stop()).status).toBe(200);
  expect((await stop()).status).toBe(409);
  expect(disable).toHaveBeenCalledTimes(1);
  const inventory=await (await fetch(base+'/api/plugins',{headers:{cookie}})).json();
  expect(inventory.plugins).toContainEqual(expect.objectContaining({id:'runner.inspect',state:'disabled'}));
  const health=await (await fetch(base+'/api/service-health',{headers:{cookie}})).json();
  expect(health.plugins).toContainEqual(expect.objectContaining({id:'runner.inspect',state:'disabled'}));
 }finally{await web.close();await host.close();await rm(dir,{recursive:true,force:true});}
});
