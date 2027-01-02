import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {expect,it,onTestFinished} from 'vitest';
import {BackupPlugin} from '../src/host/backup-plugin.js';

it('reads only the original Gitea recovery plan and never discloses staging paths',async()=>{
 const root=await mkdtemp(join(tmpdir(),'restore-lookup-'));
 onTestFinished(()=>rm(root,{recursive:true,force:true}));
 const cli=join(root,'fixture'),profile=join(root,'profile'),id=randomUUID();
 const service={id,jobId:randomUUID(),digest:'a'.repeat(64),snapshotId:'b'.repeat(64),repositoryId:'c'.repeat(64),
   manifestSha256:'d'.repeat(64),serviceCovered:true,serviceVersion:'1.27.3',scopes:['gitea-1','gitea-2'],
   mode:'missing-only',publicationComplete:false,state:'staged'};
 await writeFile(cli,`#!/usr/bin/env node
 const fs=require('node:fs');
 if(process.argv[2]==='describe'){
  console.log(JSON.stringify({name:'@pi-coffee/backup',version:'test',apiVersion:1,capabilities:{operationLookup:true,hostBundleFormats:['coffee-source-bundle-v1']}}));
 }else if(process.argv[2]==='gitea-status'&&process.argv.includes('--operation-id')&&process.argv.includes('--profile')){
  console.log(fs.readFileSync(__dirname+'/response','utf8'));
 }else process.exit(1);`,{mode:0o700});
 const output=join(root,'response');
 const plugin=new BackupPlugin(cli,root);
 await writeFile(output,JSON.stringify({...service,actions:[{conflict:false,target:root}]}));
 const staged=await plugin.servicePlan(id,profile);
 expect(staged).toMatchObject(service);
 expect(JSON.stringify(staged)).not.toContain(root);
 await expect(plugin.servicePlan(randomUUID(),profile)).rejects.toThrow();
 await writeFile(output,JSON.stringify({...service,serviceCovered:false}));
 await expect(plugin.servicePlan(id,profile)).rejects.toThrow();
});

import {mkdir,readFile} from 'node:fs/promises';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {Workspaces} from '../src/host/workspaces.js';
import {BackupSource,bundleFormat} from '../src/host/backup-source.js';
import {BackupRestore} from '../src/host/backup-restore.js';
import {PiNativeRecoveryAdapter} from '../src/host/pi-recovery.js';
import {WriterAdmissionFence} from '../src/host/backup.js';

const actor='fixtureadmin';
async function site(){
 const root=await mkdtemp(join(tmpdir(),'restore-site-'));
 onTestFinished(()=>rm(root,{recursive:true,force:true}));
 const fence=new WriterAdmissionFence({writerClasses:['native','platform'],uncoveredWriters:[],probe:async()=>({known:true})});
 const scopes=['gitea-1','gitea-2'];
 const stores=new Map<string,Workspaces>(),adapters=new Map<string,PiNativeRecoveryAdapter>();
 const account=async(scope:string)=>Buffer.from(JSON.stringify({schemaVersion:1,scope,taskAccount:scope,account:{login:scope,userId:scopes.indexOf(scope)+1}}));
 for(const scope of scopes){
  const workspaces=new Workspaces(join(root,scope,'projects')),sessionDir=join(root,scope,'native'),agentDir=join(root,scope,'agent');
  await workspaces.createChatConversation('same');
  await mkdir(sessionDir,{mode:0o700});await mkdir(agentDir,{mode:0o700});
  const task=(await workspaces.lookup('same'))!;
  SessionManager.create(task.cwd,sessionDir,{id:task.id}).appendMessage({role:'user',content:scope,timestamp:1});
  await writeFile(join(task.cwd,'doc'),scope);
  stores.set(scope,workspaces);
  adapters.set(scope,new PiNativeRecoveryAdapter({scope,workspaces,sessionDir,agentDir,fence,sourceCustody:async()=>({known:true})}));
 }
 const source=new BackupSource({root:join(root,'exports'),scopes,fence,assertOwner:()=>{},account,receipt:async()=>({}),
  version:async()=>({version:'2.1.2',commit:'a'.repeat(40)}),
  inventory:async()=>scopes.map(scope=>({scope,taskId:'same',engine:'pi' as const})),
  resolve:(scope,id)=>adapters.get(scope)!.resolve(scope,id)});
 const jobId=randomUUID(),operationId=randomUUID(),selection={kind:'all'};
 const job=await source.export({schemaVersion:1,format:bundleFormat,operationId:jobId,selection});
 expect(job.state,job.error?.code).toBe('succeeded');
 const request={schemaVersion:1,operationId,jobId,selection,materialDirectory:job.result!.bundleDirectory,manifestSha256:job.result!.manifestSha256};
 for(const scope of scopes){
  const store=stores.get(scope)!;
  await store.archive('same',true);
  await store.deleteWorkspace('same','same',async()=>rm(join(root,scope,'native'),{recursive:true}),true);
  await mkdir(join(root,scope,'native'),{mode:0o700});
 }
 const pin={extractionId:randomUUID(),repositoryId:'a'.repeat(64),snapshotId:'b'.repeat(64),scopes,assertHeld:()=>{}};
 const service={id:operationId,jobId:randomUUID(),mode:'missing-only',digest:'c'.repeat(64),repositoryId:pin.repositoryId,
  snapshotId:'d'.repeat(64),manifestSha256:'e'.repeat(64),serviceCovered:true,serviceVersion:'1.27.3',scopes,
  state:'staged',conflicts:0,publicationComplete:false,serviceState:'unconfirmed'};
 const published:string[]=[];
 const control={blocked:false,breakAfterFirst:false,mismatch:false};
 const open=()=>new BackupRestore({root,account:scope=>account(control.mismatch&&scope===scopes[1]?scopes[0]:scope),assertOwner:()=>{if(control.blocked)throw Error('Owner unavailable');},
  authorize:async(who,scope)=>who===actor&&scopes.includes(scope),
  site:{scopes,service:async()=>({...service})},withExtraction:async(_m,run)=>run(pin),
  scope:async scope=>({workspaces:stores.get(scope)!,adapter:adapters.get(scope),withPublication:async(id,run,_op,preparation)=>{
   if(control.breakAfterFirst&&published.length)throw Error('Interrupted second account');
   await preparation.preflight();await preparation.commitIntent();published.push(scope+'/'+id);return run();
  }})});
 const finishService=()=>Object.assign(service,{state:'completed',publicationComplete:true,serviceState:'healthy'});
 return {open,request,service,pin,published,control,stores,scopes,finishService};
}

it('avoids an orphaned extraction pin when the second account fails before staging',async()=>{
 const f=await site(),active=new Set<string>();
 Object.assign(f.pin,{protect:async(id:string)=>active.add(id),complete:async(id:string)=>active.delete(id)});
 f.control.mismatch=true;
 await expect(f.open().preview(actor,f.request)).rejects.toThrow();
 expect([...active]).toEqual([]);
 f.control.mismatch=false;
 const preview=await f.open().preview(actor,f.request);
 expect([...active]).toEqual([f.request.operationId]);
 f.finishService();
 f.control.breakAfterFirst=true;
 const confirmation={schemaVersion:1,operationId:f.request.operationId,revision:preview.revision,digest:preview.digest};
 expect((await f.open().confirm(actor,confirmation)).state).toBe('partial');
 expect([...active]).toEqual([f.request.operationId]);
},45000);

it('binds both scopes and service approval before publishing the original site collection once',async()=>{
 const f=await site(),{request}=f;
 await expect(f.open().preview('other',request)).rejects.toThrow();
 const preview=await f.open().preview(actor,request);
 expect(preview).toMatchObject({operationId:request.operationId,state:'staged',service:{state:'staged'}});
 expect(preview.accounts).toHaveLength(2);
 const confirm={schemaVersion:1,operationId:request.operationId,digest:preview.digest,revision:preview.revision};
 await expect(f.open().confirm(actor,confirm)).rejects.toThrow();
 f.finishService();
 await expect(f.open().confirm(actor,{...confirm,selection:request.selection})).rejects.toThrow();
 await expect(f.open().preview(actor,{...request,mode:'replace'})).rejects.toThrow();
 const old=f.service.snapshotId;
 f.service.snapshotId='0'.repeat(64);
 await expect(f.open().confirm(actor,confirm)).rejects.toThrow();
 f.service.snapshotId=old;
 f.control.blocked=true;
 await expect(f.open().confirm(actor,confirm)).rejects.toThrow();
 expect(f.published).toEqual([]);
 f.control.blocked=false;
 const done=await f.open().confirm(actor,confirm);
 expect(done,JSON.stringify(done)).toMatchObject({state:'completed',service:{state:'completed',serviceState:'healthy'}});
 expect(await f.open().status(actor,request.operationId)).toEqual(done);
 expect(await f.open().confirm(actor,confirm)).toEqual(done);
 expect(f.published).toEqual(['gitea-1/same','gitea-2/same']);
 for(const scope of f.scopes){
  const task=await f.stores.get(scope)!.lookup('same');
  expect(await readFile(join(task!.cwd,'doc'),'utf8')).toBe(scope);
 }
},45000);

it('rejects the wrong repository or extra scopes and keeps an interrupted account separate from completed work',async()=>{
 const f=await site();
 const repository=f.pin.repositoryId;
 f.pin.repositoryId='0'.repeat(64);
 await expect(f.open().preview(actor,f.request)).rejects.toThrow();
 f.pin.repositoryId=repository;
 f.pin.scopes=[...f.scopes,'gitea-3'];
 await expect(f.open().preview(actor,f.request)).rejects.toThrow();
 f.pin.scopes=f.scopes;
 const p=await f.open().preview(actor,f.request);
 f.finishService();f.control.breakAfterFirst=true;
 const confirm={schemaVersion:1,operationId:p.operationId,digest:p.digest,revision:p.revision};
 const result=await f.open().confirm(actor,confirm);
 expect(result.state).toBe('partial');
 expect(result.accounts[0].state).toBe('completed');
 expect(result.accounts[1].state).not.toBe('completed');
 f.control.breakAfterFirst=false;
 expect((await f.open().confirm(actor,confirm)).state).toBe('partial');
 expect(f.published).toEqual(['gitea-1/same']);
},45000);
