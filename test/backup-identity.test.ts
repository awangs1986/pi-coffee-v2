import {configuredBackupPlugin} from '../src/host/backup-plugin.js';
import {BackupSource} from '../src/host/backup-source.js';
import {WriterAdmissionFence} from '../src/host/backup.js';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {it,expect} from 'vitest';
import {mkdtemp,rm,readFile,writeFile,mkdir,chmod} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {HostServer} from '../src/host/server.js';
import {WebServer} from '../src/web/server.js';
import {Workspaces} from '../src/host/workspaces.js';

async function identityFixture(backupPlugin?:ReturnType<typeof configuredBackupPlugin>,backupSource?:BackupSource){
 const root=await mkdtemp(join(tmpdir(),'coffee-backup-identity-')),owner=new Workspaces(join(root,'owner','projects')),participant=new Workspaces(join(root,'participant','projects'));
 await owner.createChatConversation('owner-task');await participant.createChatConversation('participant-task');
 const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('Backup identity must not start native');}};
 const scopes:string[]=[];const host=new HostServer({port:0,token:'identity-fixture',backupPlugin,backupSource,factory,workspaces:owner,scopeForUser:user=>{scopes.push(user);if(user!=='gitea-2')throw Error('Unexpected source scope');return {factory,workspaces:participant};}});await host.start();
 const routes={'1':{hostUrl:`ws://127.0.0.1:${host.address().port}/host`,hostToken:'identity-fixture',legacyDefault:true},'2':{hostUrl:`ws://127.0.0.1:${host.address().port}/host`,hostToken:'identity-fixture'}};
 const web=new WebServer({port:0,hostUrl:'ws://127.0.0.1:1/host',identity:{giteaUrl:'http://gitea.test',clientId:'fixture',clientSecret:'fixture',publicUrl:'http://coffee.test',sharedHost:true,routes:()=>routes,fetch:async(url,options)=>{if(String(url).includes('access_token'))return Response.json({access_token:new URLSearchParams(String(options?.body)).get('code')});const id=Number(new Headers(options?.headers).get('authorization')?.replace('Bearer ',''));return Response.json({id,login:id===1?'fixtureadmin':'participant',active:true});}}});await web.start();
 const base=`http://127.0.0.1:${web.address().port}`;
 const sessions=new Map<string,string>();
 const login=async(id:number)=>{const start=await fetch(base+'/auth/login',{redirect:'manual'}),state=new URL(start.headers.get('location')!).searchParams.get('state'),result=await fetch(base+`/auth/callback?state=${state}&code=${id}`,{redirect:'manual',headers:{cookie:start.headers.get('set-cookie')!.split(';')[0]}});const cookie=result.headers.get('set-cookie')!.split(';')[0];sessions.set(cookie,'gitea-'+id);return cookie;};
 const call=(cookie:string,body?:unknown,expected=sessions.get(cookie))=>fetch(base+'/api/backup',{method:body?'POST':'GET',headers:{cookie,origin:'http://coffee.test','content-type':'application/json',...(expected?{'x-coffee-expected-scope':expected}:{}),'x-pi-coffee-actor':'fixtureadmin','x-pi-coffee-user':'fixtureadmin'},...(body?{body:JSON.stringify(body)}:{})});
 const close=async()=>{await web.close();await host.close();await rm(root,{recursive:true,force:true});};
 return {login,call,scopes,close,port:host.address().port};
}

it('authorizes authenticated legacy owner by actor while preserving data scope and rejecting ordinary actor spoofing',async()=>{
 const {login,call,scopes,close}=await identityFixture();
 try{
  const a=await login(1),b=await login(2),status=await(await call(a)).json();expect(status).toMatchObject({canManage:true,scope:'__legacy_default__',tasks:[{taskId:'owner-task'}]});
  expect((await call(a,{action:'capture',scope:'__legacy_default__',taskId:'owner-task'})).status).toBe(409);
  expect((await call(a,{action:'status',scope:'__legacy_default__'})).status).toBe(200);
  const other=await(await call(b)).json();expect(other).toMatchObject({canManage:false,scope:'gitea-2',tasks:[{taskId:'participant-task'}]});expect(JSON.stringify(other)).not.toContain('owner-task');
  expect((await call(b,{action:'capture',scope:'__legacy_default__',taskId:'owner-task'})).status).toBe(403);
  expect((await call(b,{action:'status',scope:'__legacy_default__'})).status).toBe(403);
  expect(scopes).toEqual(['gitea-2']);
 }finally{await close();}
});

const fixture=process.env.PI_COFFEE_TEST_BACKUP_RC;
it.skipIf(!fixture)('reads one isolated Rust job from Web and CLI, denying spoofed admin headers',async()=>{
 const binary=join(fixture!,'bin/pi-coffee-backup'),root=join(fixture!,'root');
 const operationId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const cli=JSON.parse(execFileSync(binary,['status','--root',root,'--operation-id',operationId],{encoding:'utf8'}));
 expect(cli).toMatchObject({state:'succeeded',operationId,verification:'snapshot-read'});
 const {login,call,close}=await identityFixture(configuredBackupPlugin({PI_COFFEE_BACKUP_CLI:binary,PI_COFFEE_BACKUP_PLUGIN_ROOT:root}));
 try{
  const admin=await login(1),other=await login(2);
  const input={action:'plugin-status',operationId};
  expect((await call(other,input)).status).toBe(403);
  expect(await (await call(admin,input)).json()).toEqual(cli);
 }finally{await close();}
});

async function manualFixture(binary:string,home:string){
 const root=join(home,'plugin');
 const plugin=configuredBackupPlugin({PI_COFFEE_BACKUP_CLI:binary,PI_COFFEE_BACKUP_PLUGIN_ROOT:root})!;
 const fence=new WriterAdmissionFence({writerClasses:['native'],uncoveredWriters:[],probe:async()=>({known:true})});
 const task={scope:'alice',taskId:'native-task',engine:'pi' as const};
 const reopen=()=>new BackupSource({
   root:join(home,'source'),scopes:['alice','empty'],fence,assertOwner:()=>{},
   version:async()=>({version:'2.1.2',commit:'b'.repeat(40)}),
   account:async scope=>Buffer.from(JSON.stringify({scope,userId:scope==='alice'?1:2})),
   inventory:async()=>[task],receipt:id=>plugin.status(id),
   resolve:async()=>({groupId:'pi',fence,adapterVersion:'pi-v1',
     members:[{...task,nativeBindings:['original-pi']}],
     sources:[
       {id:'registry',recoveryKey:'registry',role:'registry',data:Buffer.from(JSON.stringify(task))},
       {id:'workspace',recoveryKey:'workspace',role:'workspace',path:join(home,'task')},
       {id:'task-data',recoveryKey:'task-data',role:'task-data',path:join(home,'task')},
       {id:'pi',recoveryKey:'native-session/original-pi',role:'native',data:Buffer.from('native')},
       {id:'settings',recoveryKey:'native-config/settings.json',role:'native',data:Buffer.from('{}')},
     ],validate:async()=>{},
   }),
 });
 const source=reopen();
 await mkdir(join(home,'task'));
 await writeFile(join(home,'task','doc.txt'),'draft');
 const fixture=await identityFixture(plugin,source);
 const cli=async(...args:string[])=>JSON.parse((await promisify(execFile)(process.execPath,['scripts/pi-coffee','backup',...args],{
   env:{HOME:home,PATH:process.env.PATH,PI_COFFEE_BACKUP_ADMIN:'fixtureadmin',PI_COFFEE_HOST_PORT:String(fixture.port),PI_COFFEE_HOST_TOKEN:'identity-fixture'},
 })).stdout);
 return {...fixture,cli,plugin,fence,root,source,reopen};
}

it('shares Web and CLI manual receipts, rejects unauthorized scope or changed selection and never replays uncertain writes',async()=>{
 const home=await mkdtemp(join(tmpdir(),'manual-web-')),binary=join(home,'fixture');
 await writeFile(binary,`#!/usr/bin/env node
 const fs=require('node:fs'),[command,...args]=process.argv.slice(2);
 if(process.env.PI_COFFEE_HOST_TOKEN)process.exit(10);
 if(command==='describe'){
  console.log(JSON.stringify({name:'@pi-coffee/backup',apiVersion:1,version:'fixture',capabilities:{operationLookup:true,manualAll:true,hostBundleFormats:['coffee-source-bundle-v1']}}));
  process.exit(0);
 }
 const get=k=>args[args.indexOf(k)+1],id=get('--operation-id'),file=__dirname+'/'+id;
 if(command==='status'){
  console.log(fs.existsSync(file)?fs.readFileSync(file,'utf8'):JSON.stringify({schemaVersion:1,operationId:id,state:'unknown'}));
 }else if(command==='run'){
  fs.appendFileSync(__filename+'.log',id+'\\n');
  const prior={schemaVersion:1,operationId:id,jobId:id,state:'running'};
  fs.writeFileSync(file,JSON.stringify(prior));
  setTimeout(()=>process.exit(1),500);
 }else process.exit(1);`,{mode:0o700});
 const f=await manualFixture(binary,home);
 try{
  const admin=await f.login(1),ordinary=await f.login(2),operationId=randomUUID();
  const input={action:'plugin-run',operationId,selection:{kind:'account',scope:'alice'}};
  expect((await f.call(admin,input,'gitea-2')).status).toBe(409);
  expect((await f.call(admin,input,'')).status).toBe(409);
  expect((await f.call(ordinary,input)).status).toBe(403);
  expect((await f.call(admin,{...input,selection:{kind:'account',scope:'someone-else'}})).status).toBe(400);
  expect((await f.call(admin,{...input,root:'private'})).status).toBe(400);
  const first=f.call(admin,input);
  await expect.poll(async()=>readFile(binary+'.log','utf8').catch(()=>''),{timeout:10000}).toBe(operationId+'\n');
  const receipt=await f.cli('status','--operation-id',operationId);
  expect(receipt).toMatchObject({state:'running',operationId});
  expect(await (await first).json()).toEqual(receipt);
  expect(await (await f.call(admin,input)).json()).toEqual(receipt);
  expect((await f.call(admin,{...input,selection:{kind:'account',scope:'empty'}})).status).toBe(409);
  expect(await readFile(binary+'.log','utf8')).toBe(operationId+'\n');
  const result=(await f.source.status(operationId)).result!;
  expect(result.bundleDirectory).toBeTruthy();
  const stored={operationId,jobId:operationId,state:'succeeded',schemaVersion:1,verification:'snapshot-read',
   bundleId:result.bundleId,manifestSha256:result.manifestSha256,releaseEligible:false,serviceCovered:false};
  await writeFile(join(home,operationId),JSON.stringify(stored));
  expect(await f.cli('status','--operation-id',operationId)).toMatchObject({releasePending:true,serviceCovered:false});
  const all=randomUUID();
  const {reply}=await f.source.claim({schemaVersion:1,operationId:all,format:'coffee-source-bundle-v1',selection:{kind:'all'}},true);
  const partial={...stored,operationId:all,jobId:all,bundleId:reply.result!.bundleId,
   manifestSha256:reply.result!.manifestSha256,releaseEligible:true,serviceCovered:true};
  await writeFile(join(home,all),JSON.stringify(partial));
  expect((await f.call(admin,{action:'plugin-status',operationId:all})).status).toBe(503);
  await expect(f.source.release(all)).rejects.toThrow();
  expect(f.scopes).toEqual([]);
 }finally{await f.close();await rm(home,{recursive:true,force:true});}
},30000);

const rust=process.env.PI_COFFEE_TEST_RUST_BACKUP;
it.skipIf(!rust||!process.env.PI_COFFEE_TEST_RESTIC||!process.env.PI_COFFEE_TEST_GITEA)(
 'runs one CLI increment and one Web all backup against the same Rust repository, including an isolated Gitea service',async()=>{
 const {giteaBackupFixture}=await import('./gitea-backup-fixture.js');
 const {codexFixture}=await import('./codex-recovery-fixture.js');
 const {CodexNativeRecoveryAdapter}=await import('../src/host/codex-recovery.js');
 const {PiNativeRecoveryAdapter}=await import('../src/host/pi-recovery.js');
 const {SessionManager}=await import('@earendil-works/pi-coding-agent');
 const g=await giteaBackupFixture();
 const home=await mkdtemp(join(tmpdir(),'manual-real-')),root=join(home,'root'),disk=join(home,'disk');
 let host:Awaited<ReturnType<typeof identityFixture>>|undefined;
 let codex:Awaited<ReturnType<typeof codexFixture>>|undefined;
 try{
  const owner=await g.api('user'),empty=await g.api('users/second');
  await g.api('user/repos',{name:'notes',private:true,auto_init:true});
  await g.api('user/applications/oauth2',{name:'Backup Fixture',redirect_uris:['http://127.0.0.1:9/auth/callback'],confidential_client:true});
  const scopes=[owner,empty].map(user=>'gitea-'+user.id);
  const scope=scopes[0];
  const profile=join(home,'profile.json'),policy=join(home,'policy.json'),key=join(home,'key');
  await writeFile(profile,JSON.stringify({schema:1,binary:g.binary,version:'1.27.3',url:`http://127.0.0.1:${g.port}/`,
    workPath:g.work,appIni:g.config,roots:{gitea:g.work},allowServicePause:true,
    coffee:{configurationFiles:[g.config],bindings:[owner,empty].map((u,i)=>({accountId:String(u.id),scope:scopes[i],projects:join(home,scopes[i])}))},
    checkStopped:['/usr/bin/python3',g.control,'check'],start:['/usr/bin/python3',g.control,'start'],stop:['/usr/bin/python3',g.control,'stop']}),{mode:0o600});
  await writeFile(policy,JSON.stringify({schema:1,enabled:false,revision:'test',scopes,giteaProfile:profile}),{mode:0o600});
  const run=(op:string,...args:string[])=>promisify(execFile)(rust!,[op,'--root',root,...args],{env:{HOME:home,PATH:process.env.PATH}});
  await mkdir(disk,{mode:0o700});
  await run('configure','--binary',process.env.PI_COFFEE_TEST_RESTIC!,'--destination',disk);
  await run('export','--output',key);
  await run('verify','--recovery',key);
  await run('schedule-configure','--policy',policy);
  const oldPolicy=await readFile(join(root,'schedule/policy.json'),'utf8');

  const plugin=configuredBackupPlugin({PI_COFFEE_BACKUP_CLI:rust,PI_COFFEE_BACKUP_PLUGIN_ROOT:root})!;
  codex=await codexFixture({personalConfiguration:true});
  const codexAdapter=new CodexNativeRecoveryAdapter({...codex.adapter.options,scope});
  const {fence}=codex;
  const store=new Workspaces(join(home,'pi-work','projects'));
  await store.createChatConversation('pi-task');
  const task=(await store.lookup('pi-task'))!,sessionDir=join(home,'sessions'),agentDir=join(home,'agent');
  await mkdir(sessionDir,{mode:0o700});await mkdir(agentDir,{mode:0o700});
  SessionManager.create(task.cwd,sessionDir,{id:task.id}).appendMessage({role:'user',content:'persisted',timestamp:1});
  const pi=new PiNativeRecoveryAdapter({scope,workspaces:store,sessionDir,agentDir,fence,sourceCustody:async()=>({known:true})});
  const source=new BackupSource({
   root:join(home,'exports'),scopes,fence,assertOwner:()=>{},version:async()=>({version:'2.1.2',commit:'a'.repeat(40)}),
   inventory:async()=>[{scope,taskId:task.id,engine:'pi'},{scope,taskId:codex!.task.id,engine:'codex'}],
   resolve:(s,id)=>(id===task.id?pi:codexAdapter).resolve(s,id),
   account:async s=>Buffer.from(JSON.stringify({scope:s,userId:s===scope?owner.id:empty.id})),
   receipt:id=>plugin.sourceReceipt(id),
  });
  const manifests=new Map<string,any>();
  const claim=source.claim.bind(source);
  source.claim=async(...args)=>{
   const result=await claim(...args);
   if(result.fresh&&result.reply.result)manifests.set(result.reply.operationId,
    JSON.parse(await readFile(join(result.reply.result.bundleDirectory,'manifest.json'),'utf8')));
   return result;
  };
  host=await identityFixture(plugin,source);
  const cookie=await host.login(1);
  const cli=async(...args:string[])=>JSON.parse((await promisify(execFile)(process.execPath,['scripts/pi-coffee','backup',...args],{
   env:{HOME:home,PATH:process.env.PATH,PI_COFFEE_BACKUP_ADMIN:'fixtureadmin',PI_COFFEE_HOST_PORT:String(host!.port),PI_COFFEE_HOST_TOKEN:'identity-fixture'},
  })).stdout);
  const web=async(body:object)=>{const response=await host!.call(cookie,body);expect(response.status).toBe(200);return response.json();};
  const first=randomUUID(),second=randomUUID(),file=join(home,'request.json');
  const verify=async(operationId:string)=>{
   await expect.poll(async()=>(await source.status(operationId)).released,{timeout:80000,interval:400}).toBe(true);
   const receipt=await web({action:'plugin-status',operationId});
   expect(receipt).toEqual(await cli('status','--operation-id',operationId));
   expect(receipt).toMatchObject({operationId,state:'succeeded',verification:'snapshot-read',bytesAdded:expect.any(Number)});
   const raw=JSON.parse((await run('status','--operation-id',operationId)).stdout);
   expect(receipt.bytesAdded).toBe(raw.bytesAdded);
   expect(receipt.bundleId).toBe(manifests.get(operationId).bundleId);
   return receipt;
  };
  if(process.env.PI_COFFEE_TEST_BACKUP_DAILY==='1'){
   const token=join(home,'inventory-token');
   await writeFile(token,'identity-fixture',{mode:0o600});
   const worker=async()=>JSON.parse((await promisify(execFile)(rust!,['schedule-tick','--root',root],{
    env:{HOME:home,PATH:process.env.PATH,PI_COFFEE_BACKUP_INVENTORY_TOKEN_FILE:token,PI_COFFEE_BACKUP_ADMIN:'fixtureadmin',PI_COFFEE_HOST_PORT:String(host!.port)},
   })).stdout);
   expect((await worker()).dispatched).toBe(false);
   const inactive=await web({action:'plugin-schedule-status',scope});
   expect(inactive.enabled).toBe(false);
   expect(inactive.coverage.state).toBe('unknown');
   const now=new Date();
   if(now.getUTCSeconds()>49)await new Promise(r=>setTimeout(r,(61-now.getUTCSeconds())*1000));
   const at=new Date();
   await writeFile(policy,JSON.stringify({schema:1,enabled:true,revision:'daily',scopes,giteaProfile:profile,
     sourceBinary:resolve('scripts/pi-coffee'),timeZone:'UTC',hour:at.getUTCHours(),minute:at.getUTCMinutes()}));
   await run('schedule-configure','--policy',policy);
   const due=await worker();
   expect(due).toMatchObject({dispatched:true,state:'succeeded',run:{serviceCovered:true,releasePending:false}});
   const id=due.operationId;
   const scheduled=await verify(id);
   expect(scheduled.serviceCovered).toBe(true);
   const daily=await web({action:'plugin-schedule-status',scope:scopes[1]});
   expect(daily).toMatchObject({enabled:true,workerState:'recent',coverage:{state:'complete',points:[{kind:'account',scope:scopes[1]}]}});
   const held=await plugin.scheduledProtection(scopes,[{scope,taskId:task.id,engine:'pi'},{scope,taskId:codex.task.id,engine:'codex'}]);
   expect(held.evidence.job).toBe(id);held.assertHeld();
   expect((await worker()).dispatched).toBe(false);
   await writeFile(join(task.cwd,'delta.txt'),'small change');
   await writeFile(file,JSON.stringify({schemaVersion:1,operationId:second,selection:{kind:'account',scope}}),{mode:0o600});
   await cli('run','--request',file);
   const increment=await verify(second);
   expect(manifests.get(second).objects.some((o:any)=>o.path.endsWith('/delta.txt'))).toBe(true);
   expect((await worker()).dispatched).toBe(false);
   expect(manifests.size).toBe(2);
   expect(JSON.parse((await run('offline-list')).stdout)).toHaveLength(3);
   await g.ready();
   console.info('daily verified',id,scheduled.bytesAdded,scheduled.gitea.operationId,second,increment.bytesAdded);
   return;
  }
  await writeFile(file,JSON.stringify({schemaVersion:1,operationId:first,selection:{kind:'account',scope}}),{mode:0o600});
  await cli('run','--request',file);
  const firstReceipt=await verify(first);
  await writeFile(join(task.cwd,'delta.txt'),'small change');
  const action={action:'plugin-run',operationId:second,selection:{kind:'all'}};
  await web(action);
  const secondReceipt=await verify(second);
  expect(secondReceipt).toMatchObject({serviceCovered:true,gitea:{state:'succeeded',serviceVersion:'1.27.3'}});
  const manifest=manifests.get(second);
  expect([...new Set(manifest.objects.map((o:any)=>o.category))].sort()).toEqual(['account','codex','coffee-config','pi','task']);
  expect(manifest.objects.filter((o:any)=>o.scope===scopes[1])).toMatchObject([{category:'account'}]);
  expect(manifest.objects.some((o:any)=>o.path.endsWith('/delta.txt'))).toBe(true);
  expect(await web(action)).toEqual(secondReceipt);
  expect(manifests.size).toBe(2);
  expect(JSON.parse((await run('offline-list')).stdout)).toHaveLength(3);
  expect(await readFile(join(root,'schedule/policy.json'),'utf8')).toBe(oldPolicy);
  await g.ready();
  console.info('manual verified',first,firstReceipt.bytesAdded,second,secondReceipt.bytesAdded,secondReceipt.gitea.operationId);
 }finally{
  await host?.close();
  await g.close();
  await rm(home,{recursive:true,force:true});
  if(codex)await rm(codex.root,{recursive:true,force:true});
 }
},200000);

it('shows only the authorized original retention receipt without exposing paths or recalculating policy',async()=>{
 const root=await mkdtemp(join(tmpdir(),'retention-query-')),binary=join(root,'cli');
 const operationId=randomUUID(),scope='__legacy_default__';
 const data={plans:[{id:operationId,scopes:[scope],state:'unknown',phase:'forgetting',
   keep:[{internalPath:'/private'}],remove:[],deletedSnapshotIds:[]}],pins:[{secret:'private'}]};
 const describe={name:'@pi-coffee/backup',version:'2.0.0-rc.1',apiVersion:1,
    capabilities:{operationLookup:true,hostBundleFormats:['coffee-source-bundle-v1']}};
 await writeFile(binary,'#!/bin/sh\ncase "$1" in\n describe) echo '+ "'"+JSON.stringify(describe)+"'"+';;\n retention-status) test "$5" = '+scope+' || exit 4; echo '+ "'"+JSON.stringify(data)+"'"+';;\n *) exit 9;;\nesac\n',{mode:0o700});
 const {call,login,close}=await identityFixture(configuredBackupPlugin({PI_COFFEE_BACKUP_CLI:binary,PI_COFFEE_BACKUP_PLUGIN_ROOT:root}));
 try{
  const a=await login(1),b=await login(2),input={action:'plugin-retention-status',scope,operationId};
  expect((await call(b,input)).status).toBe(403);
  expect(await (await call(a,input)).json()).toEqual({operationId,scope,state:'unknown',phase:'forgetting',keep:1,remove:0,deleted:0});
  const other=randomUUID();
  expect(await (await call(a,{...input,operationId:other})).json()).toEqual({operationId:other,scope,state:'unknown'});
  expect((await call(a,{...input,scope:'external'})).status).toBe(403);
 }finally{await close();await rm(root,{recursive:true,force:true});}
});

it.runIf(process.platform==='linux')('resumes only a proven unsent sealed manual cut after restart and never retries a dispatched unknown job',async()=>{
 const home=await mkdtemp(join(tmpdir(),'manual-retry-')),binary=join(home,'fixture');
 const log=join(home,'run.log'),mode=join(home,'mode');
 await writeFile(binary,`#!/usr/bin/env node
 const fs=require('node:fs'),[command,...args]=process.argv.slice(2);
 const get=k=>args[args.indexOf(k)+1],id=get('--operation-id');
 const mode=fs.readFileSync(__dirname+'/mode','utf8');
 if(command==='describe'){
  console.log(JSON.stringify({name:'@pi-coffee/backup',apiVersion:1,version:'fixture',capabilities:{operationLookup:true,manualAll:true,hostBundleFormats:['coffee-source-bundle-v1']}}));
 }else if(command==='status'){
  if(mode==='offline')process.exit(1);
  if(mode==='cannot-start')fs.chmodSync(__filename,0o600);
  const known=mode==='exists'?{jobId:id}:mode==='ambiguous'?{phase:'starting'}:{};
  console.log(JSON.stringify({schemaVersion:1,operationId:id,state:'unknown',...known}));
 }else if(command==='run'){
  const dir=get('--bundle'),manifest=JSON.parse(fs.readFileSync(dir+'/manifest.json'));
  fs.appendFileSync(__dirname+'/run.log',JSON.stringify({id,dir,bundleId:manifest.bundleId,all:args.includes('--manual-all')})+'\\n');
  process.exit(1);
 }else process.exit(2);`,{mode:0o700});
 await writeFile(mode,'offline');
 const f=await manualFixture(binary,home);
 try{
  const operationId=randomUUID(),selection={kind:'account',scope:'alice'},admin=await f.login(1);
  const input={action:'plugin-run',operationId,selection};
  const pending={operationId,state:'pending',dispatch:'not_sent',canResume:true};
  const read=()=>f.plugin.manualStatus(operationId,f.reopen());
  const run=()=>f.plugin.run(f.reopen(),operationId,selection);
  const result=await f.call(admin,input);
  expect(await result.json()).toMatchObject(pending);
  const sealed=(await f.source.status(operationId)).result!;
  expect(sealed.bundleId).toBeTruthy();
  expect(await read()).toMatchObject(pending);
  expect(await run()).toMatchObject(pending);
  expect((await f.call(admin,{...input,selection:{kind:'all'}})).status).toBe(409);
  await writeFile(mode,'cannot-start');
  expect(await run()).toMatchObject(pending);
  await chmod(binary,0o700);
  await writeFile(mode,'absent');
  expect(await f.cli('status','--operation-id',operationId)).toMatchObject(pending);
  await expect(readFile(log)).rejects.toMatchObject({code:'ENOENT'});
  await writeFile(join(home,'task','doc.txt'),'changed after capture');
  const request=join(home,'request.json');
  await writeFile(request,JSON.stringify({schemaVersion:1,operationId,selection}),{mode:0o600});
  await Promise.all([run(),run(),f.cli('run','--request',request)]);
  for(const receipt of [await read(),await run()]){
   expect(receipt).toMatchObject({operationId,state:'unknown'});
   expect(receipt.canResume).not.toBe(true);
  }
  expect((await f.source.status(operationId)).result).toEqual(sealed);
  const calls=async()=>(await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  expect(await calls()).toEqual([{id:operationId,dir:sealed.bundleDirectory,bundleId:sealed.bundleId,all:false}]);
  for(const state of ['legacy','exists','ambiguous']){
   const id=randomUUID();
   await f.source.claim({schemaVersion:1,operationId:id,selection,format:'coffee-source-bundle-v1'},state!=='legacy');
   await writeFile(mode,state);
   const known=await f.plugin.manualStatus(id,f.reopen());
   expect(known.canResume).not.toBe(true);
   await writeFile(mode,'absent');
   expect(await f.plugin.run(f.reopen(),id,selection)).toMatchObject({state:'unknown',operationId:id});
  }
  const interrupted=randomUUID();
  await mkdir(join(home,'source',interrupted),{mode:0o700});
  expect(await f.plugin.run(f.reopen(),interrupted,selection)).toMatchObject({state:'unknown',operationId:interrupted});
  expect(await calls()).toHaveLength(1);
 }finally{await f.close();await rm(home,{recursive:true,force:true});}
},60000);
