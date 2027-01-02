import {expect,it} from 'vitest';
import {mkdtemp,writeFile,rm,lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {BackupPlugin} from '../src/host/backup-plugin.js';

it('requires the current independent schedule, its actual task coverage and empty-account receipt during the release window',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-plugin-daily-'));
 const cli=join(root,'cli');
 const id=randomUUID(),bundleId=randomUUID(),started=Date.now(),at=new Date(started).toISOString();
 const serviceId=randomUUID();
 const chat={schemaVersion:1,state:'succeeded',jobId:id,operationId:id,verification:'snapshot-read',
    snapshotId:'a'.repeat(64),bundleId,manifestSha256:'b'.repeat(64),releaseEligible:true};
 const run={id,startedAt:at,finishedAt:at,revision:'v1',state:'succeeded',chat,serviceCovered:true,
   serviceRequired:true,gitea:{operationId:serviceId,state:'succeeded',serviceCovered:true,manifestSha256:'c'.repeat(64),serviceVersion:'1.27.3',verification:'snapshot-read'}};
 const point={jobId:id,checkpointId:bundleId,captureAt:at,manifestSha256:chat.manifestSha256,verification:'snapshot-read'};
 const row=(scope:string)=>({schemaVersion:1,configured:true,enabled:true,lastCheckedAt:at,
   schedule:{timeZone:'UTC',hour:2,minute:10,revision:'v1'},runs:[run],
   coverage:{state:'complete',points:[{...point,scope,...(scope==='alice'?{taskId:'pi',engine:'pi'}:{kind:'account'})}]}});
 const setup=async(extra:object={})=>writeFile(join(root,'records'),JSON.stringify({
   alice:{...row('alice'),...extra},empty:row('empty'),
   operation:{...chat,schedule:{id,revision:'v1',serviceRequired:true},state:'pending',chat,releaseEligible:false},
 }));
 try{
  await writeFile(cli,`#!/usr/bin/env node
 const fs=require('node:fs'),[cmd,...args]=process.argv.slice(2);
 const rows=JSON.parse(fs.readFileSync(__dirname+'/records'));
 if(cmd==='describe') console.log(JSON.stringify({name:'@pi-coffee/backup',apiVersion:1,version:'test',capabilities:{operationLookup:true,hostBundleFormats:['coffee-source-bundle-v1']}}));
 else if(cmd==='schedule-status') console.log(JSON.stringify(rows[args[args.indexOf('--scope')+1]]));
 else if(cmd==='status') console.log(JSON.stringify(rows.operation));
 else process.exit(1);`,{mode:0o700});
  const plugin=new BackupPlugin(cli,root);
  const tasks=[{scope:'alice',taskId:'pi',engine:'pi' as const}];
  let now=started;
  const proof=()=>plugin.scheduledProtection(['alice','empty'],tasks,()=>now);
  await setup();
  const held=await proof();
  expect(held.evidence).toMatchObject({kind:'scheduled',job:id,digest:expect.stringMatching(/^[0-9a-f]{64}$/)});
  expect((await plugin.status(id)).state).toBe('pending');
  expect(await plugin.sourceReceipt(id)).toMatchObject({state:'succeeded',jobId:id,releaseEligible:true});
  now+=120001;
  expect(()=>held.assertHeld()).toThrow();
  await expect(proof()).rejects.toThrow();
  now=started;
  for(const extra of [{enabled:false},{runs:[{...run,revision:'previous'}]},
   {coverage:{state:'complete',points:[]}}, {runs:[{...run,serviceCovered:false}]}]){
    await setup(extra); await expect(proof()).rejects.toThrow();
  }
 }finally{await rm(root,{recursive:true,force:true});}
},30000);

it('prevents a competing legacy schedule tick without touching the old repository when Rust is selected',async()=>{
 const home=await mkdtemp(join(tmpdir(),'coffee-old-worker-'));
 try{
  const root=join(home,'old');
  await expect(promisify(execFile)(process.execPath,['dist/src/backup-cli.js','schedule-tick','--root',root],{
    env:{PATH:process.env.PATH,HOME:home,PI_COFFEE_BACKUP_PLUGIN_ROOT:join(home,'plugin')},
  })).rejects.toMatchObject({stderr:expect.stringContaining('external_scheduler_selected')});
  await expect(lstat(root)).rejects.toMatchObject({code:'ENOENT'});
 }finally{await rm(home,{recursive:true,force:true});}
});

it('keeps old cleanup, recovery and configuration writers out of a selected external installation',async()=>{
 const home=await mkdtemp(join(tmpdir(),'coffee-retired-'));
 try {
  const run=(command:string)=>promisify(execFile)(process.execPath,['dist/src/backup-cli.js',command,'--root',join(home,'old')],{
   env:{PATH:process.env.PATH,HOME:home,PI_COFFEE_BACKUP_CLI:join(home,'absent')},
  });
  for (const command of ['retention-execute','recover','configure','rotate','gitea-confirm']) {
   await expect(run(command)).rejects.toMatchObject({stderr:expect.stringContaining('external_scheduler_selected')});
  }
  await expect(run('offline-extract')).rejects.toMatchObject({stderr:expect.stringContaining('invalid_cli_request')});
  await expect(lstat(join(home,'old','repository-runtime','config.json'))).rejects.toMatchObject({code:'ENOENT'});
 }finally{await rm(home,{recursive:true,force:true});}
});
