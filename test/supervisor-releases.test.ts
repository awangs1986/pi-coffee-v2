import {expect,it} from 'vitest';
import {join} from 'node:path';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {rollingFixture} from './rolling-fixture.js';
import {openWebOwner} from '../scripts/lib/split-web.mjs';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {listenRole,roleClient} from '../scripts/lib/supervisor-role.mjs';

const uid=process.getuid?.()??0;
const linux=it.skipIf(process.platform!=='linux');

linux('the supervisor reconnects to the same Web owner and previews a sealed plan without changing traffic',async()=>{
 const f=await rollingFixture();
 const socketPath=join(f.root,'web.sock');
 const config={roles:{web:{socketPath,uid}}};
 for(const side of ['active','target'] as const){
  for(const key of ['logic','runner.inspect','handler']){
   delete f.scope[side].parts[key];
   delete f.scope.selection[side][key];
  }
 }
 const receipt={...f.receipt,version:f.target.version,recordSha256:'d'.repeat(64),
  combinationSha256:sha256(JSON.stringify(f.scope)),checks:[{name:'http',status:'passed'}]};
 const owner=await openWebOwner({root:join(f.root,'owner'),initial:'first',minimumBytes:1},async()=>({receipt,options:f.options}));
 const server=await listenRole({owner,role:'web',socketPath,supervisorUid:uid});
 try{
  const connect=(instanceId?:string)=>roleClient(config,'web',Date.now()+5000,instanceId);
  const before=await connect().command({action:'status'});
  expect(before).toMatchObject({current:{generation:0},role:'web',pid:process.pid,browserIdentity:{commit:f.active.commit}});
  const preview={action:'preview',expectedGeneration:0,expectedCombination:receipt.combinationSha256,side:'target',plan:'next'};
  const report=await connect(before.instanceId).command(preview);
  expect(report).toMatchObject({status:'eligible',paths:['assets'],receipt:{status:'READY',recordSha256:'d'.repeat(64)}});
  expect(JSON.stringify(report)).not.toContain(f.root);
  const {releasesAction}=await import('../scripts/lib/supervisor-releases.mjs');
  const site={...config,operators:[{permissions:['releases']}],
    releasePlans:[{key:'next',side:'target',role:'web',combinationSha256:receipt.combinationSha256}]};
  const catalog=releasesAction({inspect:async()=>({web:{instanceId:before.instanceId,pid:process.pid,
    state:'active',healthy:true,version:f.active.version,commit:f.active.commit}})});
  const read=()=>catalog.read({config:site,actor:'id:42'});
  expect((await read()).observation.candidates[0].preview.reasons).toEqual(['preview_pending']);
  await catalog.refresh(site);
  expect((await read()).observation).toMatchObject({blocked:true,generation:0,
    candidates:[{receipt:{status:'READY'},preview:{status:'eligible',paths:['assets']}}]});
  await expect(connect('a'.repeat(32)).command(preview)).rejects.toThrow();
  await expect(connect().command({...preview,program:'/bin/sh'})).rejects.toThrow();
  await expect(connect().command({...preview,expectedCombination:'b'.repeat(64)})).rejects.toThrow();
  expect(await connect().command({action:'status'})).toEqual(before);
 }finally{
  await new Promise<void>(done=>server.close(done));
  await owner.services.close();
  await f.close();
 }
});

linux('the CLI shows only bounded local facts and a safe reason when a candidate or the Host is unavailable',async()=>{
 const root=await mkdtemp(join(tmpdir(),'sv-releases-'));
 const {openSupervisor}=await import('../scripts/lib/supervisor.mjs');
 const {supervisorCli,supervisorRequest}=await import('../scripts/lib/supervisor-client.mjs');
 const configPath=join(root,'config.json'),socketPath=join(root,'control.sock');
 const role={commit:'a'.repeat(40),port:8788,unit:'pi-coffee-host.service'};
 const config={socketPath,stateDir:root,agentUids:[uid+1],
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},deadlineMs:1000,
  operators:[{uid,actor:'id:42',permissions:['status','releases']}],
  roles:{host:role,web:{...role,unit:'pi-coffee-web.service',port:3000}},
  releasePlans:[{key:'site',role:'web',side:'target',combinationSha256:'1'.repeat(64)}]};
 await writeFile(configPath,JSON.stringify(config),{mode:0o600});
 const daemon=await openSupervisor({configPath,service:{
  inspect:async()=>({host:{state:'inactive'},web:{state:'active',healthy:true,...role,version:'2.0.7',secret:'private-key'}}),
 }});
 try{
  const response=await supervisorCli(['releases'],socketPath,uid);
  expect(response).toMatchObject({ok:true,observation:{remote:'unknown',candidates:[{
   key:'site',preview:{status:'blocked',reasons:['role_unavailable']}}]}});
  expect(JSON.stringify(response)).not.toMatch(/private-key|\.service|8788/);
  expect(await supervisorRequest(socketPath,{action:'web',actor:'id:42',request:{action:'releases'}},uid))
   .toMatchObject({ok:false});
 }finally{await daemon.close();await rm(root,{recursive:true,force:true});}
});

linux('Web can read only a registered actor view, never turn its delegated channel into a CLI or command runner',async()=>{
 const root=await mkdtemp(join(tmpdir(),'sv-proxy-'));
 const {openSupervisor}=await import('../scripts/lib/supervisor.mjs');
 const {supervisorIntent}=await import('../src/web/supervisor.js');
 const {supervisorRequest}=await import('../scripts/lib/supervisor-client.mjs');
 const configPath=join(root,'config.json'),socketPath=join(root,'control.sock');
 const role={commit:'a'.repeat(40),port:8788,unit:'pi-coffee-host.service',uid,socketPath:join(root,'host.sock')};
 const config={socketPath,stateDir:root,webUid:uid,agentUids:[uid+1],
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},deadlineMs:1000,
  operators:[{uid:uid+2,actor:'id:42',permissions:['status','releases','restart']}],
  roles:{host:{...role,uid:uid+3},web:{...role,socketPath:join(root,'web.sock'),unit:'pi-coffee-web.service',port:3000}}};
 await writeFile(configPath,JSON.stringify(config),{mode:0o600});
 const daemon=await openSupervisor({configPath,service:{inspect:async()=>({web:{},host:{}})}});
 try{
  const request=(actor:string,action:string)=>supervisorIntent({socketPath,serviceUid:uid},actor,{action});
  expect(await request('id:42','releases')).toMatchObject({ok:true,observation:{owner:'id:42'}});
  expect(await request('id:43','releases')).toMatchObject({ok:false});
  expect(await request('id:42','restart')).toMatchObject({ok:false});
  expect(await supervisorRequest(socketPath,{action:'status'},uid)).toMatchObject({ok:false});
 }finally{await daemon.close();await rm(root,{recursive:true,force:true});}
});

linux('authenticated release center preserves local evidence with the Host offline and rejects a stale account tab',async()=>{
 const root=await mkdtemp(join(tmpdir(),'sv-http-'));
 const {openSupervisor}=await import('../scripts/lib/supervisor.mjs');
 const {WebServer}=await import('../src/web/server.js');
 const {parseUserRoutes}=await import('../src/web/identity.js');
 const configPath=join(root,'config.json'),socketPath=join(root,'control.sock');
 const role={commit:'a'.repeat(40),port:8788,unit:'pi-coffee-host.service',uid,socketPath:join(root,'host.sock')};
 const config={socketPath,stateDir:root,webUid:uid,agentUids:[uid+1],
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},deadlineMs:1000,
  operators:[{uid:uid+2,actor:'id:42',permissions:['status','releases']}],
  roles:{host:{...role,uid:uid+3},web:{...role,socketPath:join(root,'web.sock'),unit:'pi-coffee-web.service',port:3000}},
  releasePlans:[{key:'web-assets',role:'web',side:'target',combinationSha256:'f'.repeat(64)}]};
 await writeFile(configPath,JSON.stringify(config),{mode:0o600});
 const daemon=await openSupervisor({configPath,service:{inspect:async()=>({web:{},host:{state:'inactive'}})}});
 const hostUrl='ws://127.0.0.1:1/host';
 const routes=parseUserRoutes(JSON.stringify({42:{hostUrl,hostToken:'fixture'}}));
 const web=new WebServer({port:0,hostUrl,supervisor:{socketPath,serviceUid:uid},
  maintenanceOperators:['id:42'],identity:{giteaUrl:'http://gitea.test',clientId:'fixture',clientSecret:'fixture',
  publicUrl:'http://example.test',sharedHost:true,routes:()=>routes,fetch:async url=>String(url).includes('access_token')?
   Response.json({access_token:'fixture'}):Response.json({id:42,login:'operator',active:true})}});
 try{
  await web.start();
  const base='http://127.0.0.1:'+web.address().port;
  const login=await fetch(base+'/auth/login',{redirect:'manual'});
  const state=new URL(login.headers.get('location')!).searchParams.get('state');
  const auth=await fetch(base+'/auth/callback?state='+state+'&code=42',{redirect:'manual',
    headers:{cookie:login.headers.get('set-cookie')!.split(';')[0]}});
  const cookie=auth.headers.get('set-cookie')!.split(';')[0];
  const view=(scope:string)=>fetch(base+'/api/release-center',{headers:{cookie,'x-coffee-expected-scope':scope}});
  expect((await view('gitea-43')).status).toBe(409);
  const response=await view('gitea-42');
  expect(response.headers.get('cache-control')).toBe('no-store');
  const report=await response.json();
  expect(report).toMatchObject({aligned:false,remote:'unknown',userScope:'gitea-42',attempts:[],
   candidates:[{key:'web-assets',eligible:false,reasons:['role_unavailable']}]});
  expect(JSON.stringify(report)).not.toMatch(/fixture|\.sock|\.service/);
 }finally{await web.close();await daemon.close();await rm(root,{recursive:true,force:true});}
});

linux('SV-36 separates a live scheduler and a recovered Host from frozen personal capture',async()=>{
 const {observeReleases}=await import('../scripts/lib/supervisor-releases.mjs');
 const root=await mkdtemp(join(tmpdir(),'sv-source-'));
 const socketPath=join(root,'host.sock'),config={operators:[
  {actor:'id:42',permissions:['releases','backup-status']},
  {actor:'id:43',permissions:['releases']},
 ],roles:{host:{socketPath,uid},web:{}}};
 const calls:string[]=[];
 const owner={command:async({action}:any)=>{
  calls.push(action);
  if(action==='status')return {current:{generation:2},host:{ready:true,version:'2.0.8',commit:'a'.repeat(40)}};
  if(action==='backup-status')return {source:'frozen',generation:4,changed:true,device:'sensitive-record',cookie:'secret'};
  throw Error('read only');
 }};
 const server=await listenRole({owner,role:'host',socketPath,supervisorUid:uid});
 try{
  const status=await roleClient(config,'host',Date.now()+5000).command({action:'status'});
  const host={state:'active',instanceId:status.instanceId,pid:process.pid,healthy:true};
  const scheduler={state:'active',instanceId:'a'.repeat(32),generation:1,version:'2.0.8',commit:'a'.repeat(40)};
  const service={inspect:async()=>({host,scheduler})};
  const read=(actor:string)=>observeReleases({config,actor,service});
  expect(await read('id:43')).not.toHaveProperty('backup');
  expect(calls).not.toContain('backup-status');
  const report=await read('id:42');
  expect(report).toMatchObject({backup:{scheduler:'active',source:'frozen',generation:4,changed:true},
    roles:{host:{version:'2.0.8'}}});
  expect(JSON.stringify(report)).not.toMatch(/sensitive-record|secret/);
  expect(calls.every(name=>name==='status'||name==='backup-status')).toBe(true);
  host.healthy=false;
  expect((await read('id:42')).backup).toMatchObject({scheduler:'active',source:'unknown',generation:null,changed:null});
 }finally{await new Promise<void>(done=>server.close(done));await rm(root,{recursive:true,force:true});}
});

linux('projects only recognized backup and format blockers from a sealed release preview',async()=>{
 const {preview}=await import('../scripts/lib/supervisor-releases.mjs');
 const plan={side:'target',role:'host',key:'core',combinationSha256:'1'.repeat(64)};
 const receipt={status:'READY',recordSha256:'2'.repeat(64),combinationSha256:plan.combinationSha256};
 const blocked=async(reasons:string[])=>preview(plan,{status:{current:{generation:1}},client:{
  command:async()=>({receipt,status:'blocked',reasons})}});
 for(const code of ['backup_schedule','backup_scope','backup_coverage','backup_expired','backup_changed',
  'backup_repository','backup_protection','incompatible_data_format']){
  expect((await blocked(['private-value',code])).preview.reasons).toEqual([code]);
 }
 expect((await blocked(['private-value'])).preview.reasons).toEqual(['candidate_unavailable']);
});
