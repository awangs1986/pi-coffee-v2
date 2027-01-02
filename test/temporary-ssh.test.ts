import {it,expect} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {RunnerManager} from '../src/host/runners.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {temporaryConnections} from '../public/temporary-ssh.js';

it('removes pasted and typed SSH credentials before any draft, captures distinct endpoints and forgets them',()=>{
 const vault=temporaryConnections();
 const pass='synthetic-only';
 const a=vault.mask('去 192.0.2.3 用户名 runner 密码 '+pass+'，再去 ssh://ops:example@sample.test:2202 跑测试','alice','project');
 expect(a).not.toContain(pass);expect(a).not.toContain('example');
 const input=vault.take(a,'alice','project');
 expect(input.targets).toMatchObject([{host:'192.0.2.3',username:'runner',password:pass},{host:'sample.test',username:'ops',password:'example',port:2202}]);
 expect(input.text).not.toContain(pass);
 expect(()=>vault.take(a,'bob','project')).toThrow();
 input.forget();expect(()=>vault.take(a,'alice','project')).toThrow();
 let pasted='ssh ops@demo.test 密码 ';
 for(const c of pass)pasted=vault.mask(pasted+c,'alice','project');
 expect(vault.take(pasted,'alice','project').targets[0].password).toBe(pass);
 const changed=pasted.replace('demo.test','other.test');
 expect(()=>vault.take(changed,'alice','project')).toThrow();
 const plain='解释 SSH 的工作方式';expect(vault.mask(plain,'alice','project')).toBe(plain);
});
for(const engine of ['pi','codex'] as const)it(engine+' binds concurrent temporary destinations to this Work input and denies stale handles',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-ephemeral-'));
 const received:string[]=[];
 const tools=new CoffeeTools();
 const manager=new RunnerManager(root);
 const server=createServer((req,res)=>void tools.handle(req,res));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const ep=tools.open('http://127.0.0.1:'+(server.address() as any).port+'/coffee-tools',{scope:'a',task:'work',engine,workspace:root,generation:'one',manager,current:async()=>true});
  ep.updateClient({ready:true,images:false});
  const request=async(tool:string,args:object)=>{
   const res=await fetch(ep.url,{method:'POST',headers:{authorization:'Bearer '+ep.token,'content-type':'application/json'},body:JSON.stringify({tool,args,callId:crypto.randomUUID().replaceAll('-','').repeat(2)})});
   return res.json() as Promise<any>;
  };
  const search=async(target?:string,query='runner.exec')=>request('search',{query,target,intent:'test'});
  const call=async(handle:string)=>request(engine==='pi'?'call':'exec',{handle,arguments:{environment:'posix',command:'printf marker'}});
  const text='测试 T1 和 T2',targets=['first.test','second.test'].map(host=>({host,port:22,username:'user',platform:'linux',password:'synthetic-secret'}));
  const provide=()=>tools.temporary.prepare('a','work','one',text,targets);
  const {requestId}=provide();
  await expect(tools.begin('a','work','edited',requestId)).rejects.toThrow();
  const ready=provide();
  expect(JSON.stringify(ready)).not.toContain('synthetic-secret');
  tools.temporary.run=async(row,password,_hosts,op)=>{
   expect(password).toBe('synthetic-secret');received.push(row.host);
   if(row.host==='first.test')await new Promise(done=>setTimeout(done,40));
   return {code:0,stdout:row.host+' '+password,stderr:''};
  };
  await tools.begin('a','work',text,ready.requestId);
  expect((await search()).reason).toBe('choose_temporary_target');
  expect((await search('T1','desktop.run')).matches).toEqual([]);
  expect((await search('T4')).matches).toEqual([]);
  const handles=await Promise.all(['T1','T2'].map(async t=>(await search(t)).matches[0].handle));
  const results=await Promise.all(handles.map(call));
  expect(results.map(x=>x.status)).toEqual(['verified','verified']);
  expect(results.map(x=>x.target)).toEqual(['T1','T2']);
  expect(JSON.stringify(results)).not.toContain('synthetic-secret');
  expect(received.sort()).toEqual(['first.test','second.test']);
  await tools.begin('a','work','next','normal');
  expect((await call(handles[0])).reason).toBe('stale_handle');
  expect((await search('T1')).matches).toEqual([]);
  await expect(tools.begin('a','work',text,ready.requestId)).rejects.toThrow();
  expect((await manager.handle({action:'list'}) as any).runners).toEqual([]);
 }finally{await tools.close();server.closeAllConnections();server.close();await rm(root,{recursive:true,force:true});}
});
