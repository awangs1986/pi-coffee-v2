import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RunnerManager} from '../src/host/runners.js';
import {HostServer} from '../src/host/server.js';
import {WebServer} from '../src/web/server.js';

const device={name:'Studio',host:'work.invalid',port:22,username:'tester',platform:'windows',workdir:''};
const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'coffee-desktop-consent-'));
 cleanup.push(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
 const manager=new RunnerManager(join(root,'alice'));
 const save=async(runner:object,decision:object={})=>
  (await manager.handleWeb({action:'save',runner,...decision}) as any).runner;
 const choose=async(row:any,desktopAllowed:boolean)=>
  (await manager.handleWeb({action:'desktop',id:row.id,desktopVersion:row.desktopVersion,desktopAllowed}) as any).runner;
 return {root,manager,save,choose};
}

it('does not infer consent from an existing Windows runner, a tool argument or a personal SSHME record',async()=>{
 const {root,manager,choose}=await fixture();
 await manager.handle({action:'save',runner:device});
 const [row]=(await manager.handleWeb({action:'list'}) as any).runners;
 expect(row.desktopAllowed).toBe(false);
 expect(await manager.desktopPermission()).toBeUndefined();
 const attempt={action:'desktop',id:row.id,desktopAllowed:true,desktopVersion:row.desktopVersion};
 for(const registry of [true,false]){
  await expect(manager.handle(attempt,registry)).rejects.toThrow();
  await expect(manager.handle({action:'save',runner:{...device,id:row.id},desktopAllowed:true},registry)).rejects.toThrow();
 }
 await expect(manager.handle({action:'save',runner:{...row,desktopAllowed:true}})).rejects.toThrow();
 expect(await manager.handleWeb({action:'save',runner:{...row,desktopAllowed:true}})).toMatchObject({runner:{desktopAllowed:false}});
 await expect(manager.handleWeb({...attempt,desktopAllowed:'true'})).rejects.toThrow();
 const personal=new RunnerManager(join(root,'personal'),'sshme').forConversation('one');
 await personal.handle({action:'save',runner:device});
 await expect(personal.handle(attempt)).rejects.toThrow();
 await expect(personal.handleWeb(attempt)).rejects.toThrow();
 expect(await personal.desktopPermission()).toBeUndefined();
 expect(await manager.desktopPermission()).toBeUndefined();
 expect((await choose(row,true)).desktopAllowed).toBe(true);
 expect(await new RunnerManager(manager.root,'sshme').desktopPermission()).toBeUndefined();
});

it('persists an explicit choice separately, does not expose a grant or password, and revokes without SSH',async()=>{
 const {manager,save,choose}=await fixture();
 const run=vi.spyOn(manager,'run').mockRejectedValue(Error('Unexpected connection'));
 const row=await save({...device,password:'fixture-only'},{desktopAllowed:true});
 const active=(await manager.desktopPermission())!;
 expect(active.revision).toBe((await manager.boundTarget())?.revision);
 expect(await active.current()).toBe(true);
 expect(row).toMatchObject({desktopAllowed:true,hasPassword:true});
 const reloaded=new RunnerManager(manager.root);
 const prior=(await reloaded.desktopPermission())!;
 expect(prior.id).toBe(active.id);
 const config=await readFile(manager.configPath,'utf8');
 expect(config).not.toContain(active.id);
 const output=JSON.stringify([row,await manager.handleWeb({action:'list'}),await manager.list()]);
 for(const secret of ['fixture-only','credentialFile',active.id,active.revision,manager.root])expect(output).not.toContain(secret);
 expect((await manager.list()).runners[0]).not.toHaveProperty('desktopVersion');
 const disabled=await choose(row,false);
 expect(disabled).toMatchObject({desktopAllowed:false,hasPassword:true});
 expect(await readFile(manager.configPath,'utf8')).toBe(config);
 expect(await prior.current()).toBe(false);
 expect(await manager.desktopPermission()).toBeUndefined();
 await expect(choose(row,true)).rejects.toThrow();
 await choose(disabled,true);
 expect((await manager.desktopPermission())?.id).not.toBe(active.id);
 expect(await active.current()).toBe(false);
 expect(await prior.current()).toBe(false);
 expect(run).not.toHaveBeenCalled();
});

it.each(['host','password','key','delete','file','duplicate'])('invalidates old authority on a %s change',async change=>{
 const {manager,save,choose}=await fixture();
 const row=await save({...device,password:'original'},{desktopAllowed:true});
 const permission=(await manager.desktopPermission())!;
 const edit={...device,id:row.id,password:''};
 await save(edit);
 expect(await permission.current()).toBe(true);
 if(change==='host')await save({...edit,host:'other.invalid',password:'another'});
 if(change==='password')await save({...edit,password:'another'});
 if(change==='key')await save({...edit,clearPassword:true});
 if(change==='delete')await manager.handleWeb({action:'delete',id:row.id});
 if(change==='file'||change==='duplicate'){
  const config=JSON.parse(await readFile(manager.configPath,'utf8'));
  if(change==='file')await writeFile(config.runners[0].credentialFile,'changed test credential');
  else{
   config.runners.push({...config.runners[0],host:'another.invalid'});
   await writeFile(manager.configPath,JSON.stringify(config));
  }
 }
 expect(await permission.current()).toBe(false);
 expect(await manager.desktopPermission()).toBeUndefined();
 await expect(choose(row,true)).rejects.toThrow();
});

it('allows a new explicit choice while changing the connection, without reviving earlier grants',async()=>{
 const {manager,save}=await fixture();
 const row=await save(device,{desktopAllowed:true});
 const first=(await manager.desktopPermission())!;
 const changed=await save({...device,id:row.id,host:'another.invalid'},{desktopAllowed:true,desktopVersion:row.desktopVersion});
 const current=(await manager.desktopPermission())!;
 expect(changed.desktopAllowed).toBe(true);
 expect(current.revision).toBe((await manager.boundTarget())?.revision);
 expect(current.id).not.toBe(first.id);
 expect(await first.current()).toBe(false);
 expect(await current.current()).toBe(true);
});

it('accepts same-origin Windows choices only through the scoped Web route',async()=>{
 const {root,manager}=await fixture();
 const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('Unexpected model');}};
 const other=new RunnerManager(join(root,'bob'));
 const host=new HostServer({port:0,token:'fixture',factory,requireUser:true,
  scopeForUser:user=>({factory,runners:user==='alice'?manager:other})});
 await host.start();
 cleanup.push(()=>host.close());
 const web=new WebServer({port:0,hostUrl:'ws://127.0.0.1:'+host.address().port+'/host',hostToken:'fixture',
  defaultUser:'alice',allowUnauthenticated:true});
 await web.start();
 cleanup.push(()=>web.close());
 const url='http://127.0.0.1:'+web.address().port;
 const post=async(body:object,origin=url)=>{
  const res=await fetch(url+'/api/runners',{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify(body)});
  return {status:res.status,...await res.json()};
 };
 const {runner}=await post({action:'save',runner:device});
 expect(runner.desktopAllowed).toBe(false);
 const enable={action:'desktop',id:runner.id,desktopVersion:runner.desktopVersion,desktopAllowed:true};
 expect((await post(enable,'http://other.invalid')).status).toBe(403);
 expect(await manager.desktopPermission()).toBeUndefined();
 const allowed=await post(enable);
 expect(allowed).toMatchObject({status:200,runner:{desktopAllowed:true}});
 expect(await other.desktopPermission()).toBeUndefined();
 const old=(await manager.desktopPermission())!;
 const revoked=await post({...enable,desktopAllowed:false,desktopVersion:allowed.runner.desktopVersion});
 expect(revoked).toMatchObject({status:200,runner:{desktopAllowed:false}});
 expect(await old.current()).toBe(false);
 expect((await post(enable)).status).toBe(409);
});
