import {mkdtemp,readFile,rm,mkdir,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import * as control from '../src/web/supervisor.js';
import {afterEach,expect,it,vi} from 'vitest';
import {WebServer} from '../src/web/server.js';
import {GiteaAuth} from '../src/web/auth.js';

let web:WebServer|undefined,root:string;
afterEach(async()=>{await web?.close();if(root)await rm(root,{recursive:true,force:true});});
it('uses only the supervised path, filters its receipt and never falls back on a lost reply',async()=>{
 const id=randomUUID(),{base,owner}=await fixture(false,true);
 const call=vi.spyOn(control,'supervisorIntent').mockResolvedValue({ok:true,operation:{
  operationId:id,action:'restart',scope:'both',phase:'accepted',updatedAt:1,secret:'never-send'}} as any);
 const post=()=>fetch(base+'/api/restart',{method:'POST',headers:{cookie:owner,origin:base,
  'content-type':'application/json','x-coffee-expected-scope':'owner'},body:JSON.stringify({id,confirmed:true})});
 try{
  const receipt=await post();
  expect(receipt.status).toBe(202);
  expect((await receipt.json()).operation).toEqual({id,phase:'scheduled',updatedAt:1});
  expect(call).toHaveBeenCalledWith(expect.anything(),'login:owner',{action:'restart',confirmed:true,scope:'both',operationId:id});
  call.mockRejectedValueOnce(Error('lost'));
  expect((await post()).status).toBe(503);
  expect((await fetch(base+'/api/restart?id='+id,{headers:{cookie:owner}})).status).toBe(200);
  expect(call).toHaveBeenLastCalledWith(expect.anything(),'login:owner',{action:'result',operationId:id});
  await expect(readFile(join(root,'request.json'))).rejects.toMatchObject({code:'ENOENT'});
 }finally{call.mockRestore();}
});
async function fixture(reuse=false,managed=false){
 if(!reuse)root=await mkdtemp(join(tmpdir(),'coffee-restart-'));
 const auth=new GiteaAuth({giteaUrl:'http://fixture',clientId:'fixture',clientSecret:'synthetic',allowedUsers:['owner','other','outsider'],fetch:async(url,options)=>{
  if(String(url).includes('access_token'))return Response.json({access_token:JSON.parse(String(options?.body)).code});
  return Response.json({id:1,login:options?.headers&&new Headers(options.headers).get('authorization')?.replace('token ','')});
 }});
 web=new WebServer({hostUrl:'ws://127.0.0.1:1/host',port:0,auth,supervisor:managed?{socketPath:'/fixture.sock'}:undefined,restart:{stateDir:root,operators:['login:owner','login:other']}});
 await web.start();const base='http://127.0.0.1:'+web.address().port;
 async function login(code:string){const start=await fetch(base+'/auth/login',{redirect:'manual'});const state=new URL(start.headers.get('location')!).searchParams.get('state');const r=await fetch(base+'/auth/callback?state='+state+'&code='+code,{redirect:'manual',headers:{cookie:start.headers.getSetCookie().map(x=>x.split(';')[0]).join('; ')}});expect(r.status).toBe(303);return r.headers.getSetCookie().map(x=>x.split(';')[0]).join('; ');}
 return {base,owner:await login('owner'),other:await login('other'),outsider:await login('outsider')};
}
it('admits an explicitly confirmed operator restart once, survives Web restart, and hides another operator receipt',async()=>{
 const {base,owner,other,outsider}=await fixture(),id=randomUUID();
 const post=(cookie:string,body:unknown,origin=base)=>fetch(base+'/api/restart',{method:'POST',headers:{cookie,origin,'content-type':'application/json'},body:JSON.stringify(body)});
 expect((await post('',{id,confirmed:true})).status).toBe(401);
 expect((await post(outsider,{id,confirmed:true})).status).toBe(403);
 expect((await post(owner,{id,confirmed:true},'http://evil')).status).toBe(403);
 expect((await post(owner,{id,confirmed:false})).status).toBe(400);
 expect((await post(owner,{id,confirmed:true,command:'sudo reboot'})).status).toBe(400);
 const accepted=await post(owner,{id,confirmed:true});expect(accepted.status).toBe(202);
 expect(await accepted.json()).toMatchObject({operation:{id,phase:'scheduled'}});
 const request=await readFile(join(root,'request.json'),'utf8');expect(JSON.parse(request)).toMatchObject({id,owner:'login:owner',phase:'scheduled'});
 expect((await post(owner,{id,confirmed:true})).status).toBe(202);
 expect(await readFile(join(root,'request.json'),'utf8')).toBe(request);
 expect((await post(other,{id:randomUUID(),confirmed:true})).status).toBe(409);
 const otherStatus=await fetch(base+'/api/restart',{headers:{cookie:other}});expect(await otherStatus.json()).toEqual({available:true,busy:true,operation:null});
 await web!.close();web=undefined;
 const restarted=await fixture(true);
 const receipt=await fetch(restarted.base+'/api/restart?id='+id,{headers:{cookie:restarted.owner}});expect(await receipt.json()).toMatchObject({operation:{id,phase:'scheduled'}});
 await web!.close();web=undefined;
 const reopened=new WebServer({hostUrl:'ws://127.0.0.1:1/host',port:0,allowUnauthenticated:true,restart:{stateDir:root,operators:['login:owner']}});web=reopened;await web.start();
 // A configured default/demo user never gains machine-maintenance authority.
 expect((await fetch('http://127.0.0.1:'+web.address().port+'/api/restart')).status).toBe(401);
});
it('reports a worker failure through authenticated HTTP and prevents a fresh request during cooldown',async()=>{
 const {base,owner}=await fixture(),id=randomUUID(),headers={cookie:owner,origin:base,'content-type':'application/json'};
 expect((await fetch(base+'/api/restart',{method:'POST',headers,body:JSON.stringify({id,confirmed:true})})).status).toBe(202);
 const config=join(root,'worker.json');await writeFile(config,JSON.stringify({stateDir:root,healthTimeoutSeconds:1,targets:['host','web'].map(role=>({role,pause:['/usr/bin/true'],resume:['/usr/bin/true'],restart:['/usr/bin/false'],healthUrl:'http://127.0.0.1:1/healthz'}))}),{mode:0o600});
 await expect(promisify(execFile)('python3',[resolve('scripts/restart-worker.py'),'--config',config])).rejects.toThrow();
 const receipt=await fetch(base+'/api/restart?id='+id,{headers:{cookie:owner}});expect(await receipt.json()).toMatchObject({operation:{id,phase:'failed',step:'restart-host'}});
 expect((await fetch(base+'/api/restart',{method:'POST',headers,body:JSON.stringify({id:randomUUID(),confirmed:true})})).status).toBe(429);
 const retry=await fetch(base+'/api/restart',{method:'POST',headers,body:JSON.stringify({id,confirmed:true})});expect(await retry.json()).toMatchObject({operation:{id,phase:'failed'}});
});
it('keeps admission closed after a partial publication without replaying an orphaned receipt',async()=>{
 const {base,owner}=await fixture(),headers={cookie:owner,origin:base,'content-type':'application/json'};
 await mkdir(join(root,'request.json'));
 expect((await fetch(base+'/api/restart',{method:'POST',headers,body:JSON.stringify({id:randomUUID(),confirmed:true})})).status).toBe(503);
 // Fault injection: a partially published current pointer is lost, while its
 // receipt survives. Another request must not silently reset admission.
 await unlink(join(root,'operation.json'));
 expect((await fetch(base+'/api/restart',{method:'POST',headers,body:JSON.stringify({id:randomUUID(),confirmed:true})})).status).toBe(409);
});
it('rejects a stale tab after another operator has signed in, before persisting a restart',async()=>{
 const {base,other}=await fixture();
 const headers={cookie:other,origin:base,'content-type':'application/json','x-coffee-expected-scope':'owner'};
 const url=base+'/api/restart';
 const res=await fetch(url,{method:'POST',headers,body:JSON.stringify({id:randomUUID(),confirmed:true})});
 expect(res.status).toBe(409);
 expect(await res.json()).toEqual({error:'restart_account_changed'});
 await expect(readFile(join(root,'request.json'))).rejects.toMatchObject({code:'ENOENT'});
 expect((await fetch(url,{method:'POST',headers:{...headers,'x-coffee-expected-scope':'other'},body:JSON.stringify({id:randomUUID(),confirmed:true})})).status).toBe(202);
});

it('rejects an in-flight restart body after the original login is revoked',async()=>{
 const {request}=await import('node:http');
 const {base,owner}=await fixture(false,true);
 const entered=Promise.withResolvers<void>();
 const principal=GiteaAuth.prototype.principalOf;
 const observe=vi.spyOn(GiteaAuth.prototype,'principalOf').mockImplementation(function(this:GiteaAuth,req){
  const identity=principal.call(this,req);
  if(req.url==='/api/restart'&&identity)entered.resolve();
  return identity;
 });
 const issue=vi.spyOn(control,'supervisorIntent').mockRejectedValue(Error('unexpected'));
 const response=Promise.withResolvers<number>();
 const post=request(base+'/api/restart',{method:'POST',headers:{cookie:owner,origin:base,
  'content-type':'application/json','x-coffee-expected-scope':'owner'}},res=>{res.resume();response.resolve(res.statusCode!);});
 post.on('error',response.reject);
 try{
  post.write('{"confirmed":true,');
  await entered.promise;
  await fetch(base+'/auth/logout',{method:'POST',redirect:'manual',headers:{cookie:owner,origin:base}});
  post.end('"id":"'+randomUUID()+'"}');
  expect(await response.promise).toBe(401);
  expect(issue).not.toHaveBeenCalled();
 }finally{post.destroy();observe.mockRestore();issue.mockRestore();}
});
