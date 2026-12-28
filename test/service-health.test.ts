import {it,expect} from 'vitest';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {HostServer} from '../src/host/server.js';
import {WebServer} from '../src/web/server.js';
import {readNativeScheduleHealth} from '../src/host/backup-job-runner.js';

it('distinguishes service loss, cached CLI readiness, plugin eligibility and the three backup sources without issuing work',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-health-'));
 const now=Date.now(),at=new Date(now).toISOString(),last=new Date(now-90000).toISOString();
 const put=(name:string,body:object)=>writeFile(join(root,name),JSON.stringify(body),{mode:0o600});
 await put('status.json',{at,status:'verified',gitea:{status:'daily_backup_missing'}});
 await put('receipt.json',{last_success:{result:'success',exit_status:'0',finished_at:at}});
 await put('gitea-receipt.json',{last_success:{result:'success',exit_status:'0',finished_at:last}});
 await put('state.json',{schema:1,lastCheckedAt:at,runs:[
   {scopes:['__legacy_default__'],scopeStates:{__legacy_default__:'succeeded'},finishedAt:last},
   {scopes:['gitea-2'],scopeStates:{'gitea-2':'succeeded'},finishedAt:at},
 ],alerts:[]});
 let writes=0;
 const deny=async()=>{writes++;throw Error('Unexpected active check');};
 const factory={create:deny,list:deny,delete:deny,engineAvailability:deny,engines:deny,
  engineObservations:()=>[
   {id:'codex' as const,name:'Codex',available:false,checkedAt:at,reason:'private-path',status:'unavailable' as const},
   {id:'pi' as const,name:'Pi',available:true,checkedAt:new Date(now-600000).toISOString()},
  ]};
 const host=new HostServer({port:0,token:'fixture',factory,scopeForUser:deny,diskBackupStatusDir:root,
   nativeBackupHealth:async scope=>({...await readNativeScheduleHealth(root,scope),frozen:true})});
 await host.start();
 const hostUrl='ws://127.0.0.1:'+host.address().port+'/host';
 const web=new WebServer({port:0,hostUrl,maintenanceOperators:['id:1'],identity:{sharedHost:true,publicUrl:'http://coffee.test',clientId:'app',
   giteaUrl:'http://gitea.test',clientSecret:'fixture',
   routes:()=>({'1':{hostUrl,hostToken:'fixture',legacyDefault:true},'2':{hostUrl,hostToken:'fixture'}}),
   fetch:async(url,init)=>{
    if(String(url).endsWith('/access_token'))return Response.json({access_token:new URLSearchParams(String(init?.body)).get('code')});
    const id=Number(new Headers(init?.headers).get('authorization')?.slice(7));
    return Response.json({id,login:id===1?'fixtureadmin':'visitor'});
   }}});
 try{
  await web.start();
  const base='http://127.0.0.1:'+web.address().port;
  const signIn=async(id:number)=>{
   const start=await fetch(base+'/auth/login',{redirect:'manual'});
   const state=new URL(start.headers.get('location')!).searchParams.get('state');
   const result=await fetch(base+'/auth/callback?state='+state+'&code='+id,{redirect:'manual',
     headers:{cookie:start.headers.get('set-cookie')!.split(';')[0]}});
   return result.headers.get('set-cookie')!.split(';')[0];
  };
  const [owner,visitor]=await Promise.all([signIn(1),signIn(2)]);
  const read=(cookie:string)=>fetch(base+'/api/service-health',{headers:{cookie,'x-pi-coffee-actor':'fixtureadmin'}});
  expect((await read('')).status).toBe(401);
  const pressure=(cookie:string)=>fetch(base+'/api/history-pressure',{headers:{cookie,'x-pi-coffee-user':'gitea-2'}});
  expect((await pressure(visitor)).status).toBe(403);
  const sample=await (await pressure(owner)).json();
  expect(sample).toMatchObject({userScope:'gitea-1',active:expect.any(Number),waitMs:{samples:expect.any(Number)}});
  const ordinary=await (await read(visitor)).json();
  expect(ordinary.userScope).toBe('gitea-2');
  expect(ordinary).not.toHaveProperty('backups');
  expect(ordinary.engines).toEqual([]);
  const status=await (await read(owner)).json();
  expect(status).toMatchObject({web:{state:'healthy'},host:{state:'healthy'},backups:{
    native:{lastBackupAt:last,frozen:true},disk:{state:'healthy',lastBackupAt:at},gitea:{state:'warning',lastBackupAt:last}}});
  expect(status.engines).toEqual(expect.arrayContaining([
    expect.objectContaining({id:'pi',state:'stale',model:'unknown'}),
    expect.objectContaining({id:'codex',state:'unavailable',model:'unknown'}),
  ]));
  expect(status.plugins.some((p:{id:string})=>p.id==='pi-coffee-mishu')).toBe(true);
  expect(JSON.stringify(status)).not.toContain('private-path');
  await host.close();
  expect(await (await read(owner)).json()).toMatchObject({web:{state:'healthy'},host:{state:'unreachable'}});
  expect(writes).toBe(0);
 }finally{await web.close();await host.close();await rm(root,{recursive:true,force:true});}
});
