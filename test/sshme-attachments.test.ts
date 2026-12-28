import {mkdtemp,rm,writeFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {afterEach,it,expect,vi} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {TransferServer} from '../src/host/transfer.js';
import {RunnerManager} from '../src/host/runners.js';
import {Workspaces} from '../src/host/workspaces.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';

const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});

async function setup(openSocket=false){
 const root=await mkdtemp(join(tmpdir(),'coffee-sshme-upload-'));
 cleanup.push(()=>rm(root,{recursive:true,force:true}));
 const transfer=new TransferServer({host:'127.0.0.1',port:0,workdir:root});
 await transfer.start();cleanup.push(()=>transfer.close());
 const factory=openSocket?new RpcPiSessionFactory({cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),cwd:root,sessionDir:root})
   : {list:async()=>[],delete:async()=>false,create:async()=>{throw Error('no model');}};
 function scope(user:string){
  return {factory,sshme:new RunnerManager(join(root,user,'sshme'),'sshme'),
   workspaces:new Workspaces(join(root,user,'projects'),{taskRoot:join(root,user,'tasks')})};
 }
 const alice=scope('alice'),bob=scope('bob');
 const first=await alice.workspaces.createChatConversation('task-a');
 await alice.workspaces.createChatConversation('task-b');
 await bob.workspaces.createChatConversation('task-a');
 const host=new HostServer({port:0,token:'fixture',factory,transfer,requireUser:true,scopeForUser:id=>id==='alice'?alice:bob});
 await host.start();cleanup.push(()=>host.close());
 async function post(api:string,body:object,user='alice'){
  const r=await fetch('http://127.0.0.1:'+host.address().port+'/api/'+api,{method:'POST',body:JSON.stringify(body),
   headers:{authorization:'Bearer fixture','x-pi-coffee-user':user,'content-type':'application/json'}});
  return {status:r.status,body:await r.json()};
 }
 const connect=vi.fn(async()=>({code:0,stdout:'coffee-runner-ready',stderr:''}));
 async function assistant(user:string,conversationId:string){
  const manager=(user==='alice'?alice:bob).sshme;
  manager.forConversation(conversationId).run=connect;
  const save=await post('sshme',{action:'save',conversationId,runner:{name:'Help',host:'help.invalid',username:'tester',platform:'macos',port:22,workdir:''}},user);
  expect(save.status).toBe(200);
  return (proof:object={})=>post('sshme',{action:'sshme',id:save.body.runner.id,request:'Read file',conversationId,...proof},user);
 }
 const assist=await assistant('alice',first.id);
 const grant=await post('workspace',{action:'files',id:first.id});expect(grant.status).toBe(200);
 const {url,token,scope:grantScope}=grant.body;
 if(openSocket){
  const ws=new WebSocket('ws://127.0.0.1:'+host.address().port+'/host',{headers:{authorization:'Bearer fixture','x-pi-coffee-user':'alice'}});
  cleanup.push(async()=>{ws.terminate();});
  const frames:any[]=[];ws.on('message',data=>frames.push(JSON.parse(String(data))));
  await once(ws,'open');ws.send(JSON.stringify({v:1,type:'open',sessionId:first.id}));
  await expect.poll(()=>frames.find(frame=>frame.type==='transfer')?.scope).toBe(grantScope);
 }
 async function upload(){
  const base=url+'/api/localsend/v2/';
  const prepare=await fetch(base+'prepare-upload?'+new URLSearchParams({token,scope:grantScope}),{method:'POST',
   body:JSON.stringify({files:{f:{fileName:'my (notes).txt',size:4}}})});
  expect(prepare.status).toBe(200);
  const {sessionId,files}=await prepare.json();
  const response=await fetch(base+'upload?'+new URLSearchParams({sessionId,fileId:'f',token:files.f}),{method:'POST',body:'ABCD'});
  expect(response.status).toBe(200);
  const {path,sha256}=await response.json();
  return {manifest:'\n\n[已上传到工作目录的文件]\n- '+path+' (4 B)',files:[{path,sha256,size:4,uploadId:sessionId}]};
 }
 const proof=await upload();
 const consume=(requestId:string)=>alice.sshme.assistance(first.id,'Read file'+proof.manifest,requestId);
 return {hostBase:'http://127.0.0.1:'+host.address().port,assist,assistant,consume,proof,upload,connect,post,path:join(first.cwd,proof.files[0].path),root};
}

it('binds the authenticated upload and its final name to one SSHME request without forwarding proof',async()=>{
 const {assist,consume,proof,upload}=await setup();
 const result=await assist(proof);expect(result.status).toBe(200);
 expect(result.body.prompt).toBe('Read file');
 expect(JSON.stringify(result.body)).not.toContain(proof.files[0].sha256);
 await expect(consume(result.body.requestId)).resolves.toMatchObject({purpose:'sshme'});
 await expect(consume(result.body.requestId)).rejects.toThrow();
 const renamed=await upload();
 expect(renamed.files[0].path).not.toBe(proof.files[0].path);
 expect((await assist(renamed)).status).toBe(200);
 expect((await assist()).status).toBe(200);
});

it('rejects missing, forged, duplicated, cross-user and cross-task upload proofs before testing SSH',async()=>{
 const {assist,assistant,proof,connect}=await setup(),{manifest,files}=proof;
 const file=files[0];
 for(const bad of [{manifest},{files},{request:'Read file'+manifest},
   {manifest,files:[{...file,sha256:'0'.repeat(64)}]},{manifest,files:[{...file,uploadId:'wrong'}]},
   {manifest,files:[{...file,size:5}]},{manifest:manifest.replace('4 B','5 B'),files},
   {manifest:manifest+'\n- '+file.path+' (4 B)',files:[file,file]}]){
  expect((await assist(bad)).status).toBe(409);
 }
 expect((await (await assistant('bob','task-a'))(proof)).status).toBe(409);
 expect((await (await assistant('alice','task-b'))(proof)).status).toBe(409);
 expect(connect).not.toHaveBeenCalled();
});

it('rejects a same-path same-size edit at issuance even when the caller still has the original hash',async()=>{
 const {assist,proof,path,connect}=await setup();
 await writeFile(path,'DCBA');
 expect((await assist(proof)).status).toBe(409);
 expect(connect).not.toHaveBeenCalled();
});

it.each(['rewrite','replace','symlink','revoke','revoke-ws'])('refuses delivery after %s and never reissues the prepared request',async change=>{
 const {assist,proof,path,root,consume,post}=await setup(change==='revoke-ws');
 const result=await assist(proof);expect(result.status).toBe(200);
 if(change.startsWith('revoke'))expect((await post('revoke-files',{})).status).toBe(200);
 else if(change==='rewrite')await writeFile(path,'DCBA');
 else {
  await rm(path);
  if(change==='replace')await writeFile(path,'ABCD');
  else {await writeFile(join(root,'elsewhere'),'ABCD');await symlink(join(root,'elsewhere'),path);}
 }
 await expect(consume(result.body.requestId)).rejects.toThrow();
 await expect(consume(result.body.requestId)).rejects.toThrow();
});

it('reads a detached upload receipt for the same account and task without issuing assistance',async()=>{
 const {hostBase,proof,connect,path}=await setup();
 const {uploadId}=proof.files[0];
 const read=(user:string,task:string)=>fetch(hostBase+'/api/conversations/'+task+
   '/upload-receipt?'+new URLSearchParams({uploadId,fileId:'f'}),
   {headers:{authorization:'Bearer fixture','x-pi-coffee-user':user}}).then(r=>r.json());
 expect(await read('alice','task-a')).toMatchObject({conversationId:'task-a',state:'published',fileId:'f',...proof.files[0]});
 expect(await read('bob','task-a')).toMatchObject({state:'unknown'});
 expect(await read('alice','task-b')).toMatchObject({state:'unknown'});
 await writeFile(path,'changed');
 expect(await read('alice','task-a')).toMatchObject({state:'unknown'});
 expect(connect).not.toHaveBeenCalled();
});
