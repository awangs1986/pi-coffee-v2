import {it,expect,vi} from 'vitest';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {BackupCoordinator,BackupError} from '../src/host/backup.js';
import {RestoreCoordinator} from '../src/host/restore.js';
const execute=promisify(execFile);

it('reports the failing preview phase without echoing native errors or silently repeating recovery',async()=>{
 const root=await mkdtemp(join(tmpdir(),'personal-preview-'));
 const workspaces=new Workspaces(join(root,'alice','projects'));
 const restore=new RestoreCoordinator({root:join(root,'operations'),scope:async()=>({workspaces}),authorize:async()=>true});
 const request=vi.spyOn(restore,'request');
 const plan=vi.spyOn(restore,'operate').mockRejectedValueOnce(new BackupError('native_row_conflict','/private/file token secret'))
  .mockRejectedValueOnce(new BackupError('secret','/private/provider'));
 const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('No native provider calls');}};
 const host=new HostServer({port:0,token:'fixture-token',requireUser:true,factory,scopeForUser:()=>({factory,workspaces}),
  backup:{personal:true,coordinator:new BackupCoordinator({root:join(root,'checkpoints')}),restore,scopes:['alice']}});
 try{
  await host.start();
  const endpoint='http://127.0.0.1:'+host.address().port;
  const profile=join(root,'profile.json');
  await writeFile(profile,JSON.stringify({schema:3,endpoint,token:'fixture-token',scope:'alice'}),{mode:0o600});
  const job=randomUUID();
  await expect(execute(process.execPath,['dist/src/restore-cli.js','preview','--profile',profile,'--task','task','--job',job]))
   .rejects.toMatchObject({code:1,stderr:JSON.stringify({error:'http_409',code:'native_row_conflict',stage:'plan'})+'\n'});
  expect(request).toHaveBeenCalledTimes(1);expect(plan).toHaveBeenCalledTimes(1);
  const next=await fetch(endpoint+'/api/backup',{method:'POST',headers:{
   authorization:'Bearer fixture-token','x-pi-coffee-user':'alice','x-pi-coffee-actor':'fixtureadmin','content-type':'application/json'},
   body:JSON.stringify({action:'restore-preview',taskId:'task',jobId:job})});
  expect(next.status).toBe(409);
  const body=await next.text();
  expect(body).not.toMatch(/secret|private|provider|token/);
  expect(JSON.parse(body)).toMatchObject({stage:'plan',code:'restore_conflict'});
  expect(request).toHaveBeenCalledTimes(2);expect(plan).toHaveBeenCalledTimes(2);
 }finally{await host.close();await rm(root,{recursive:true,force:true});}
},20000);

it('does not trust server text, unknown codes or mismatched phases on a personal recovery conflict',async()=>{
 const root=await mkdtemp(join(tmpdir(),'personal-preview-invalid-'));
 const replies=[JSON.stringify({code:'secret',stage:'plan'}),JSON.stringify({code:'operation_active',stage:'confirm'}),'not JSON /private/file'];
 let calls=0;
 const server=createServer((_request,response)=>{response.writeHead(409,{'content-type':'application/json'});response.end(replies[calls++]);});
 try{
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const address=server.address();if(!address||typeof address==='string')throw Error('Synthetic listener missing');
  const profile=join(root,'profile.json');
  await writeFile(profile,JSON.stringify({schema:3,endpoint:'http://127.0.0.1:'+address.port,token:'fixture-token',scope:'alice'}),{mode:0o600});
  for(const _reply of replies){
   await expect(execute(process.execPath,['dist/src/restore-cli.js','preview','--profile',profile,'--task','task','--job',randomUUID()]))
    .rejects.toMatchObject({code:1,stderr:'{"error":"http_409"}\n'});
  }
  expect(calls).toBe(replies.length);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
},20000);

it('the recovery CLI authenticates the explicit login independently of its routed scope',async()=>{
 const root=await mkdtemp(join(tmpdir(),'recovery-cli-identity-'));let host:HostServer|undefined;
 try{
  const workspaces=new Workspaces(join(root,'gitea-2','projects'));
  const restore=new RestoreCoordinator({root:join(root,'restore'),scope:async()=>({workspaces}),authorize:async(actor,scope,manage)=>!manage&&actor==='alice'&&scope==='gitea-2'});
  const requested=await restore.request('alice','gitea-2',{taskId:'lost-task',jobId:randomUUID()});
  const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('No native provider calls');}};
  host=new HostServer({port:0,token:'synthetic-cli-token',requireUser:true,factory,scopeForUser:()=>({factory,workspaces}),backup:{coordinator:new BackupCoordinator({root:join(root,'checkpoints')}),restore}});await host.start();
  const profile=join(root,'profile.json');await writeFile(profile,JSON.stringify({schema:2,endpoint:`http://127.0.0.1:${host.address().port}/`,token:'synthetic-cli-token',user:'gitea-2',actor:'alice'}),{mode:0o600});
  const result=await execute(process.execPath,['dist/src/restore-cli.js','status','--profile',profile],{timeout:15000});
  expect(JSON.parse(result.stdout)).toMatchObject({scope:'gitea-2',canManage:false,restores:[{id:requested.id,requestedBy:'alice',state:'requested'}]});
  expect(result.stdout).not.toContain('synthetic-cli-token');
  await writeFile(profile,JSON.stringify({schema:2,endpoint:`http://127.0.0.1:${host.address().port}/`,token:'synthetic-cli-token',user:'fixtureadmin',actor:'alice'}),{mode:0o600});
  await expect(execute(process.execPath,['dist/src/restore-cli.js','status','--profile',profile,'--scope','gitea-2'],{timeout:15000})).rejects.toMatchObject({stderr:expect.stringContaining('http_403')});
 }finally{await host?.close();await rm(root,{recursive:true,force:true});}
},20000);


it('the recovery CLI rejects legacy profiles and missing or malformed actors before any HTTP request',async()=>{
 const root=await mkdtemp(join(tmpdir(),'recovery-cli-invalid-'));let requests=0;
 const server=createServer((_request,response)=>{requests++;response.writeHead(200,{'content-type':'application/json'});response.end('{}');});
 try{
  server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();if(!address||typeof address==='string')throw Error('Synthetic listener missing');
  const profile=join(root,'profile.json'),base={endpoint:`http://127.0.0.1:${address.port}/`,token:'synthetic-cli-token',user:'fixtureadmin'};
  const profiles=[{...base,schema:1},{...base,schema:1,actor:'alice'},...[undefined,null,42,'','Alice',' alice','../fixtureadmin','alice\r\nx-actor:fixtureadmin','a'.repeat(41)].map(actor=>({...base,schema:2,...(actor===undefined?{}:{actor})}))];
  for(const value of profiles){
   await writeFile(profile,JSON.stringify(value),{mode:0o600});
   await expect(execute(process.execPath,['dist/src/restore-cli.js','status','--profile',profile],{timeout:15000})).rejects.toMatchObject({stderr:expect.stringContaining('profile_invalid')});
  }
  expect(requests).toBe(0);
 }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await rm(root,{recursive:true,force:true});}
},20000);
