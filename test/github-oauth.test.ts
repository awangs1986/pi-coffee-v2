import {it,expect,afterEach} from 'vitest';
import {mkdtemp,rm,readFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {WebServer} from '../src/web/server.js';import {HostServer} from '../src/host/server.js';
import {GiteaAuth} from '../src/web/auth.js';import {GitHubAccounts} from '../src/host/github-accounts.js';
import {createServer,type Server} from 'node:http';
const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('No Agent');}};
let web:WebServer,host:HostServer,api:Server,root='';
afterEach(async()=>{await web?.close();await host?.close();await new Promise<void>(r=>api?.close(()=>r())??r());if(root)await rm(root,{recursive:true,force:true});});
it('requires Gitea login and same-origin start, binds callbacks to that browser, and never exposes tokens',async()=>{
 root=await mkdtemp(join(tmpdir(),'coffee-oauth-'));let exchanges=0;
 api=createServer((req,res)=>{res.setHeader('content-type','application/json');if(req.url==='/login/oauth/access_token'){exchanges++;res.end(JSON.stringify({access_token:'private-github-token',scope:'repo,read:user,workflow',refresh_token:'private-refresh-token',expires_in:28800,refresh_token_expires_in:15552000}));}else if(req.url==='/user')res.end(JSON.stringify({id:42,login:'github-alice'}));else{res.writeHead(404);res.end('{}');}});
 await new Promise<void>(r=>api.listen(0,'127.0.0.1',r));const a=api.address();if(!a||typeof a==='string')throw Error();const provider=`http://127.0.0.1:${a.port}`;
 host=new HostServer({port:0,token:'transport',factory,requireUser:true,scopeForUser:user=>({factory,githubAccounts:new GitHubAccounts(join(root,user),{apiUrl:provider})})});await host.start();
 const auth=new GiteaAuth({giteaUrl:'http://gitea.invalid',clientId:'gitea',clientSecret:'private',allowedUsers:['alice','bob'],fetch:async(url,init)=>new Response(JSON.stringify(String(url).endsWith('/user')?{login:init?.headers && JSON.stringify(init.headers).includes('bob')?'bob':'alice'}:{access_token:JSON.parse(String(init?.body)).code}),{status:200})});
 web=new WebServer({port:0,auth,hostUrl:`ws://127.0.0.1:${host.address().port}/host`,hostToken:'transport',githubOAuth:{clientId:'coffee',clientSecret:'oauth-private',publicUrl:'http://coffee.test',providerUrl:provider}});await web.start();const base=`http://127.0.0.1:${web.address().port}`;
 const login=async(user:string)=>{const r=await fetch(base+'/auth/login',{redirect:'manual'});const state=new URL(r.headers.get('location')!).searchParams.get('state');const callback=await fetch(base+`/auth/callback?code=${user}&state=${state}`,{redirect:'manual',headers:{cookie:r.headers.get('set-cookie')!.split(';')[0]}});return callback.headers.getSetCookie().find(c=>c.startsWith('pi_coffee_session='))!.split(';')[0];};
 const alice=await login('alice'),bob=await login('bob');
 const call=(body:object,cookie=alice,origin=base)=>fetch(base+'/api/github-accounts',{method:'POST',headers:{cookie,origin,'content-type':'application/json'},body:JSON.stringify(body)});
 expect((await call({action:'list'},'')).status).toBe(401);
 expect((await call({action:'connect'},alice,'http://evil.test')).status).toBe(403);
 for(const [path,action] of [['/api/github-accounts','list'],['/api/workspace','github_repos'],['/api/workspace','github_project']]){
   const stale=await fetch(base+path,{method:'POST',headers:{cookie:bob,origin:base,'content-type':'application/json','x-coffee-expected-scope':'alice'},body:JSON.stringify({action})});
   expect(stale.status).toBe(409);expect((await stale.json()).error).toContain('账号已改变');
 }
 expect((await fetch(base+'/api/github-accounts',{method:'POST',headers:{cookie:alice,origin:base,'content-type':'application/json','x-coffee-expected-scope':'alice'},body:JSON.stringify({action:'list'})})).status).toBe(200);
 expect((await call({action:'bind',token:'stolen'})).status).toBe(400);
 const start=await call({action:'connect'});expect(start.status).toBe(200);const target=new URL((await start.json()).authorizeUrl);expect(target.searchParams.get('code_challenge_method')).toBe('S256');expect(target.searchParams.get('scope')?.split(' ').sort()).toEqual(['offline_access','read:user','repo','workflow']);
 const callback=base+'/auth/github/callback?code=code&state='+target.searchParams.get('state');
 expect((await fetch(callback,{headers:{cookie:bob}})).status).toBe(400);expect(exchanges).toBe(0);
 const retry=await call({action:'connect'});const url=new URL((await retry.json()).authorizeUrl);const correct=base+'/auth/github/callback?code=code&state='+url.searchParams.get('state');
 const done=await fetch(correct,{headers:{cookie:alice}});expect(done.status).toBe(200);expect(await done.text()).not.toContain('private-github-token');
 expect((await fetch(correct,{headers:{cookie:alice}})).status).toBe(400);expect(exchanges).toBe(1);
 const accounts=await (await call({action:'list'})).json();expect(accounts.accounts).toHaveLength(1);expect(JSON.stringify(accounts)).not.toContain('private-github-token');
 expect((await (await call({action:'list'},bob)).json()).accounts).toEqual([]);
 const stored=JSON.parse(await readFile(join(root,'alice','accounts.json'),'utf8')).accounts[0];
 expect(stored.refreshToken).toBe('private-refresh-token');expect(stored.expiresAt).toBeGreaterThan(Date.now());
 expect(JSON.stringify(accounts)).not.toContain('private-refresh-token');
});
