import {execFileSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {mkdtemp,mkdir,writeFile,readFile,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {once} from 'node:events';import {WebSocket} from 'ws';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {BackupCoordinator,WriterAdmissionFence} from '../src/host/backup.js';import {BackupRepository} from '../src/host/backup-repository.js';
import {PiNativeRecoveryAdapter} from '../src/host/pi-recovery.js';import {RestoreCoordinator} from '../src/host/restore.js';
import {ConversationIndex} from '../src/host/conversation-index.js';
import {QueueStore} from '../src/host/queue-store.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';import {HostServer} from '../src/host/server.js';import {Workspaces} from '../src/host/workspaces.js';
const binary=process.env.PI_COFFEE_TEST_RESTIC;
it.skipIf(!binary)('restores an approved Pi task from real encrypted storage through live Host HTTP/WS and native RPC without replaying input',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-pi-restore-'));let host:HostServer|undefined,socket:WebSocket|undefined;
 try{
  const nativeDir=join(root,'native'),agentDir=join(root,'agent'),disk=join(root,'disk');for(const path of [nativeDir,agentDir,disk])await mkdir(path,{mode:0o700});
  await writeFile(join(agentDir,'models.json'),JSON.stringify({providers:{fixture:{apiKey:'SYNTHETIC-DO-NOT-RESTORE',headers:{Authorization:'SYNTHETIC-HEADER'}}}}));
  const alice=new Workspaces(join(root,'alice','projects')),bob=new Workspaces(join(root,'bob','projects'));await alice.createChatConversation('lost-task');await alice.createChatConversation('neighbor');await bob.createChatConversation('other-account');
  const task=(await alice.lookup('lost-task'))!;await writeFile(join(task.cwd,'draft.md'),'keep uncommitted draft');
  const git=(...args:string[])=>execFileSync('git',['-C',task.cwd,...args],{encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'Synthetic recovery',GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_COMMITTER_NAME:'Synthetic recovery',GIT_COMMITTER_EMAIL:'fixture@example.invalid'}});
  git('init','--quiet','-b','restore-fixture');await writeFile(join(task.cwd,'tracked.md'),'committed baseline');git('add','tracked.md');git('commit','--quiet','-m','Synthetic recovery baseline');await writeFile(join(task.cwd,'tracked.md'),'uncommitted working change');await writeFile(join(task.cwd,'staged.md'),'staged but uncommitted');git('add','staged.md');
  await mkdir(join(task.cwd,'research'),{recursive:true});await writeFile(join(task.cwd,'research','notes.md'),'research references survive');const attachment=join(task.taskRoot??task.cwd,'attachments'),artifact=join(task.taskRoot??task.cwd,'artifacts');await mkdir(attachment,{recursive:true});await mkdir(artifact,{recursive:true});const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP9sAAAAASUVORK5CYII=','base64');await writeFile(join(attachment,'image.png'),image);await writeFile(join(attachment,'input.txt'),'original attachment');await writeFile(join(artifact,'report.md'),'generated report');const gitStatus=git('status','--porcelain=v1');

  const neighborTask=(await alice.lookup('neighbor'))!;const parent=SessionManager.create(neighborTask.cwd,nativeDir,{id:'retained-parent'});parent.appendMessage({role:'user',content:'retained native parent history',timestamp:900});
  const unrelated=SessionManager.create(neighborTask.cwd,nativeDir,{id:'unrelated-native'});unrelated.appendMessage({role:'user',content:'unrelated native record',timestamp:950});
  const native=SessionManager.create(task.cwd,nativeDir,{id:task.id,parentSession:parent.getSessionFile()!});native.appendMessage({role:'user',content:'historic user turn',timestamp:1000});
  const fence=new WriterAdmissionFence({writerClasses:['platform','native'],uncoveredWriters:[],probe:async()=>({known:true})});
  const adapter=new PiNativeRecoveryAdapter({scope:'alice',workspaces:alice,sessionDir:nativeDir,agentDir,fence,sourceCustody:async()=>({known:true})});
  const sourceFactory=new RpcPiSessionFactory({cwd:root,sessionDir:nativeDir,agentDir,env:{PI_OFFLINE:'1'},args:['--no-extensions','--no-skills','--no-prompt-templates','--no-themes']});
  host=new HostServer({port:0,token:'restore-native',requireUser:true,factory:sourceFactory,scopeForUser:()=>({factory:sourceFactory,workspaces:alice})});await host.start();
  // Restore an existing note without installing or activating its original plugin.
  const notes = join(alice.root,'.coffee','mishu');
  await mkdir(notes,{recursive:true});
  const at = new Date().toISOString();
  const entry = {id:'note',revision:1,kind:'preference',text:'historical note stays inert',
    source:{kind:'manual',at},updatedAt:at,deleted:false,candidate:false,history:[]};
  await writeFile(join(notes,'memory.json'),JSON.stringify({version:1,books:{
    [task.id+':original']:{enabled:true,revision:1,entries:[entry],operations:[]}
  }}),{mode:0o600});
  await new QueueStore(join(alice.root,'.coffee','input-queues')).write(task.id,[{id:'old-input',revision:1,text:'pending draft never auto replay',imageCount:0,status:'pending',requestId:'old-request-id'}]);
  await host.close();host=undefined;
  const coordinator=new BackupCoordinator({root:join(root,'checkpoints'),adapter});expect(await coordinator.capture('alice',task.id,'pi')).toMatchObject({state:'protected'});
  const repository=new BackupRepository({root:join(root,'repository-runtime'),coordinator});await repository.configure({destination:disk,binary:binary!});const recovery=await repository.exportRecoveryPackage();await repository.verifyRecoveryPackage(recovery);const job=await repository.backup([{scope:'alice',taskId:task.id}]);
  await alice.archive(task.id,true);await alice.deleteWorkspace(task.id,task.id,async()=>{await rm(native.getSessionFile()!);await rm(parent.getSessionFile()!);},true);
  const priorIndex=new ConversationIndex({root:join(alice.root,'.coffee','conversation-index'),userScope:'alice',factory:sourceFactory,auditIntervalMs:0});await priorIndex.reconcile(task.id,[{kind:'user',id:'stale-index-entry',text:'newer cache must not replace checkpoint history'}],{binding:'previous-binding',sourceFreshness:'current',checkedAt:new Date().toISOString()});await priorIndex.remove(task.id);await priorIndex.close();
  let authorized=true;const restore=new RestoreCoordinator({root:join(root,'restore-runtime'),repository,authorize:async(actor,scope,manage)=>authorized&&actor==='fixtureadmin'&&scope==='alice'||!manage&&actor===scope,scope:async scope=>({workspaces:scope==='alice'?alice:bob,adapter:scope==='alice'?adapter:undefined,withPublication:async(id,run,operationId,preparation)=>{await preparation.preflight();await preparation.commitIntent();return host!.withRestorePublication(scope,id,run,operationId);}})});
  const nativeFactory=new RpcPiSessionFactory({cwd:root,sessionDir:nativeDir,agentDir:join(root,'runtime-agent'),env:{PI_OFFLINE:'1'},args:['--no-extensions','--no-skills','--no-prompt-templates','--no-themes'],cwdForSession:async id=>(await alice.lookup(id))!.cwd});
  host=new HostServer({port:0,token:'restore-native',requireUser:true,factory:nativeFactory,backup:{coordinator,repository,restore,scopes:['alice','bob']},scopeForUser:user=>({factory:nativeFactory,workspaces:user==='alice'?alice:bob})});await host.start();
  const call=async(user:string,body?:unknown)=>{const r=await fetch(`http://127.0.0.1:${host!.address().port}/api/backup`,{method:body?'POST':'GET',headers:{authorization:'Bearer restore-native','x-pi-coffee-user':user,'x-pi-coffee-actor':user,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,data:await r.json()};};
  const request=(await call('alice',{action:'restore-request',taskId:task.id,jobId:job.id})).data;expect(request.state).toBe('requested');
  let plan=(await call('fixtureadmin',{action:'restore-plan',id:request.id,revision:1}));expect(plan.status).toBe(200);expect(plan.data.state).toBe('staged');
  expect((await alice.list()).conversations.map(t=>t.id)).toEqual(['neighbor']);expect(await readdir(nativeDir)).toEqual([unrelated.getSessionFile()!.split('/').at(-1)]);
  expect((await call('fixtureadmin',{action:'restore-approve',id:request.id,revision:0,digest:plan.data.digest})).status).toBe(409);
  expect((await call('fixtureadmin',{action:'restore-publish',id:request.id,revision:1,digest:plan.data.digest})).status).toBe(409);
  await call('fixtureadmin',{action:'restore-revise',id:request.id,revision:1});expect((await call('fixtureadmin',{action:'restore-approve',id:request.id,revision:1,digest:plan.data.digest})).status).toBe(409);
  plan=await call('fixtureadmin',{action:'restore-plan',id:request.id,revision:2});expect(plan.status).toBe(200);
  expect((await call('fixtureadmin',{action:'restore-approve',id:request.id,revision:2,digest:plan.data.digest})).data.state).toBe('approved');
  authorized=false;expect((await call('fixtureadmin',{action:'restore-publish',id:request.id,revision:2,digest:plan.data.digest})).status).toBe(403);authorized=true;
  const completed=await call('fixtureadmin',{action:'restore-publish',id:request.id,revision:2,digest:plan.data.digest});expect(completed.status).toBe(200);expect(completed.data.state).toBe('completed');expect((await call('fixtureadmin',{action:'restore-publish',id:request.id,revision:2,digest:plan.data.digest})).data.state).toBe('completed');
  expect((await alice.list()).conversations.map(t=>t.id).sort()).toEqual(['lost-task','neighbor']);expect((await bob.list()).conversations.map(t=>t.id)).toEqual(['other-account']);expect(await readFile(join(task.cwd,'draft.md'),'utf8')).toBe('keep uncommitted draft');expect(git('branch','--show-current').trim()).toBe('restore-fixture');expect(git('status','--porcelain=v1').split('\n').filter(line=>!line.endsWith('.recovery-history/')).join('\n')).toBe(gitStatus);expect(await readFile(join(task.cwd,'tracked.md'),'utf8')).toBe('uncommitted working change');expect(await readFile(join(task.cwd,'staged.md'),'utf8')).toBe('staged but uncommitted');expect(await readFile(join(task.cwd,'research','notes.md'),'utf8')).toBe('research references survive');expect(await readFile(join(attachment,'image.png'))).toEqual(image);expect(await readFile(join(attachment,'input.txt'),'utf8')).toBe('original attachment');expect(await readFile(join(artifact,'report.md'),'utf8')).toBe('generated report');
  expect(await host.mishuRuntime('alice',task.id)).toEqual({extensions:[],env:{}});
  const archive=join(task.cwd,'.recovery-history'),checkpoint=(await readdir(archive))[0];expect(await readFile(join(archive,checkpoint,'mishu-notes-only.json'),'utf8')).toContain('historical note stays inert');expect(await readFile(join(archive,checkpoint,'pending-inputs-not-restored.json'),'utf8')).toContain('pending draft never auto replay');expect(await readFile(join(archive,checkpoint,'configuration-reconfigure.json'),'utf8')).not.toContain('SYNTHETIC-DO-NOT-RESTORE');
  socket=new WebSocket(`ws://127.0.0.1:${host.address().port}/host`,{headers:{authorization:'Bearer restore-native','x-pi-coffee-user':'alice','x-pi-coffee-actor':'alice'}});await once(socket,'open');
  const frames:any[]=[];socket.on('message',raw=>frames.push(JSON.parse(raw.toString())));socket.send(JSON.stringify({v:1,type:'open',sessionId:task.id,requireExisting:true,syncProtocol:2}));
  const deadline=Date.now()+15000;while(Date.now()<deadline&&!frames.some(f=>f.type==='history'))await new Promise(r=>setTimeout(r,20));
  const history=frames.find(f=>f.type==='history');expect(history,JSON.stringify(frames)).toBeDefined();expect(JSON.stringify(history)).toContain('historic user turn');expect(JSON.stringify(history)).not.toContain('SYNTHETIC');expect(JSON.stringify(history)).not.toContain('newer cache');
  socket.send(JSON.stringify({v:1,type:'get_queue'}));await new Promise(r=>setTimeout(r,100));expect(frames.filter(f=>f.type==='queue').flatMap(f=>f.items??[])).toEqual([]);
  expect(SessionManager.open(parent.getSessionFile()!).getSessionId()).toBe('retained-parent');expect(JSON.stringify(SessionManager.open(unrelated.getSessionFile()!).buildSessionContext())).toContain('unrelated native record');
  const persisted=SessionManager.open(native.getSessionFile()!);expect(persisted.getSessionId()).toBe(task.id);expect(persisted.buildSessionContext().messages).toHaveLength(1);
 }finally{socket?.terminate();await host?.close();await rm(root,{recursive:true,force:true});}
},90000);
