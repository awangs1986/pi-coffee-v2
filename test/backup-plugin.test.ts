import {it,expect} from 'vitest';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {configuredBackupPlugin} from '../src/host/backup-plugin.js';

it('uses scoped Rust status, never accepts a browser-selected binary or falls through to another backup engine',async()=>{
 const root=await mkdtemp(join(tmpdir(),'plugin-http-')),binary=join(root,'backup-cli');
 const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('no model');}};
 const store=new Workspaces(join(root,'projects'));
 const server=new HostServer({port:0,token:'synthetic',requireUser:true,factory,scopeForUser:()=>({factory,workspaces:store}),
    backupPlugin:configuredBackupPlugin({PI_COFFEE_BACKUP_CLI:binary,PI_COFFEE_BACKUP_PLUGIN_ROOT:root})});
 const op=randomUUID();
 const request=async(body?:object,actor='fixtureadmin')=>{
  const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/backup',{method:body?'POST':'GET',
   headers:{authorization:'Bearer synthetic','x-pi-coffee-user':actor,'x-pi-coffee-actor':actor,'content-type':'application/json'},
   body:body&&JSON.stringify(body)});
  return {code:r.status,data:await r.json()};
 };
 const setup=async(version:number)=>writeFile(binary,`#!/usr/bin/env node
 const fs=require('node:fs'),[cmd,...args]=process.argv.slice(2);
 fs.appendFileSync(__filename+'.log',cmd+'\\n');
 if(cmd==='describe')console.log(JSON.stringify({name:'@pi-coffee/backup',version:'2.0.0-rc.1',apiVersion:${version},capabilities:{operationLookup:true,hostBundleFormats:['coffee-source-bundle-v1']}}));
 else if(cmd==='status'&&args[0]==='--root'&&args[1]===__dirname&&args[2]==='--operation-id')console.log(JSON.stringify({schemaVersion:1,operationId:args[3],state:'unknown',secret:'hidden'}));
 else process.exit(1)`,{mode:0o700});
 try{
  await store.createChatConversation('normal-work');
  await server.start();
  expect((await request()).data.plugin.available).toBe(false);
  await setup(2);
  expect((await request()).data.plugin.available).toBe(false);
  await setup(1);
  const input={action:'plugin-status',operationId:op};
  expect((await request(input,'bob')).code).toBe(403);
  expect((await request({...input,scope:'bob'})).code).toBe(400);
  expect((await request({...input,operationId:'../../outside'})).code).toBe(400);
  expect((await request()).data.plugin).toMatchObject({available:true,version:'2.0.0-rc.1',operationLookup:true});
  for(let i=0;i<2;i++)expect(await request(input)).toEqual({code:200,data:{schemaVersion:1,operationId:op,state:'unknown'}});
  expect((await request({action:'repository-backup'})).code).toBe(400);
  expect((await readFile(binary+'.log','utf8')).trim().split('\n').filter(s=>s!=='describe')).toEqual(['status','status']);
  await rm(binary);
  expect((await request(input)).code).toBe(503);
  expect((await request()).data.tasks.map((t:any)=>t.taskId)).toContain('normal-work');
 }finally{await server.close();await rm(root,{recursive:true,force:true});}
});
