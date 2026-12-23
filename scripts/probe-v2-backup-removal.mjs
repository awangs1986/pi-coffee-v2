// B2.3: run only from an isolated, built test checkout.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {cp, mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import {SessionManager} from '@earendil-works/pi-coding-agent';

const taskId='same-task';
const scopes=['alice','bob'];
const mode=process.argv[2];
if(!mode){
  const scratch=resolve('.scratch');
  await mkdir(scratch,{recursive:true});
  const root=await mkdtemp(join(scratch,'v2-backup-removal-'));
  const app=join(root,'app');
  const entry=join(app,'plugin/agents/pi');
  const run=promisify(execFile);
  const inspect=async phase=>{
    const result=await run(process.execPath,[import.meta.filename,phase,root],{
      timeout:45000,env:{PATH:process.env.PATH,HOME:root,PI_OFFLINE:'1'},
    });
    process.stdout.write(result.stdout);
  };
  try{
    await cp('dist',app,{recursive:true});
    await inspect('installed');
    await rename(entry,join(root,'retired-pi'));
    await inspect('removed');
    await rename(join(root,'retired-pi'),entry);
    await inspect('restored');
  }finally{await rm(root,{recursive:true,force:true});}
}else{
  const root=process.argv[3];
  const load=name=>import(pathToFileURL(join(root,'app/src/host',name+'.js')).href);
  const {BackupCoordinator,WriterAdmissionFence}=await load('backup');
  const {HostServer}=await load('server');
  const {NativeAgentFactory}=await load('native/factory');
  const {Workspaces}=await load('workspaces');
  const accounts=new Map();
  let launches=0;
  const pi={list:async()=>[],create:async()=>{launches++;throw Error('Unexpected native launch');}};
  for(const scope of scopes){
    const workspace=new Workspaces(join(root,scope,'projects'));
    if(mode==='installed'){
      const task=await workspace.createChatConversation(taskId,'pi');
      const sessionDir=join(root,scope,'sessions');
      await mkdir(sessionDir);
      const session=SessionManager.create(task.cwd,sessionDir);
      session.appendMessage({role:'user',content:scope+' history',timestamp:1000});
      await workspace.setNativeBinding(taskId,{state:'bound',id:session.getSessionId()});
      await writeFile(join(task.cwd,'draft.txt'),scope+' draft');
      accounts.set(scope,{workspaces:workspace,nativeFile:session.getSessionFile()});
    }else accounts.set(scope,{workspaces:workspace});
    accounts.get(scope).factory=new NativeAgentFactory({pi,workspaces:workspace});
  }
  const fence=new WriterAdmissionFence({writerClasses:['fixture'],uncoveredWriters:[],probe:async()=>({known:true})});
  const coordinator=new BackupCoordinator({root:join(root,'points'),...(mode==='installed'?{adapter:{
    version:'v2-backup-removal-fixture',
    async resolve(scope,id){
      const account=accounts.get(scope);
      const task=await account.workspaces.lookup(id);
      return {
        groupId:scope,fence,members:[{scope,taskId:id,engine:'pi',nativeBindings:[task.nativeBinding.id]}],
        sources:[
          {id:'workspace',role:'workspace',recoveryKey:'workspace',path:task.cwd},
          {id:'native',role:'native',recoveryKey:'native-session/'+task.nativeBinding.id,path:account.nativeFile},
          {id:'registry',role:'registry',recoveryKey:'registry',data:Buffer.from(JSON.stringify(task))},
          {id:'task-data',role:'task-data',recoveryKey:'task-data',data:Buffer.from('{}')},
        ],
        validate:async()=>assert.equal(SessionManager.open(account.nativeFile).getSessionId(),task.nativeBinding.id),
      };
    },
  }}:{})});
  const selections=join(root,'selection.json');
  const selected=mode==='installed'?{}:JSON.parse(await readFile(selections,'utf8'));
  if(mode==='installed'){
    for(const scope of scopes){
      const point=await coordinator.capture(scope,taskId,'pi');
      assert.equal(point.state,'protected',point.reason);
      selected[scope]={checkpointId:point.checkpointId};
    }
  }
  const host=new HostServer({port:0,token:'fixture',requireUser:true,factory:accounts.get('alice').factory,
    backup:{coordinator},scopeForUser:scope=>accounts.get(scope)});
  try{
    await host.start();
    for(const scope of scopes){
      const account=accounts.get(scope);
      const other=scope==='alice'?'bob':'alice';
      const get=async path=>{
        const response=await fetch('http://127.0.0.1:'+host.address().port+'/api/'+path,{
          headers:{authorization:'Bearer fixture','x-pi-coffee-user':scope,'x-pi-coffee-actor':scope},
          signal:AbortSignal.timeout(10000),
        });
        assert.equal(response.status,200,path);
        return response.json();
      };
      const task=await account.workspaces.lookup(taskId);
      assert.equal(task.engine,'pi');
      assert.equal((await get('engines/directory')).engines.find(row=>row.id==='pi').enabled,mode!=='removed');
      const backup=await get('backup');
      const checkpointId=selected[scope].checkpointId;
      assert.equal(backup.scope,scope);
      assert.equal(backup.tasks.length,1);
      assert.ok(!JSON.stringify(backup).includes(selected[other].checkpointId));
      const status=backup.tasks[0];
      assert.equal(status.state,'protected');
      assert.equal(status.checkpointId,checkpointId);
      const point=await coordinator.sealedCheckpoint(scope,taskId,checkpointId);
      assert.ok(point);
      assert.deepEqual(point.manifest.members,[{scope,taskId,engine:'pi',nativeBindings:[task.nativeBinding.id]}]);
      assert.equal(await coordinator.sealedCheckpoint(scope,taskId,selected[other].checkpointId),undefined);
      const revision={task,manifest:point.manifest};
      if(mode==='installed')selected[scope].revision=revision;
      else assert.deepEqual(revision,selected[scope].revision);
      const files=point.manifest.objects.filter(object=>object.kind==='file').map(object=>object.path).sort();
      assert.deepEqual(files,['objects/native','objects/registry','objects/task-data','objects/workspace/draft.txt']);
      assert.equal(await readFile(join(point.directory,'objects/workspace/draft.txt'),'utf8'),scope+' draft');
      const native=SessionManager.open(join(point.directory,'objects/native'));
      assert.equal(native.getSessionId(),task.nativeBinding.id);
      assert.equal(native.buildSessionContext().messages[0].content,scope+' history');
      if(mode==='removed')await assert.rejects(account.factory.create({sessionId:taskId}),/disabled or unavailable/);
      console.log(mode,scope,checkpointId,task.engine,task.nativeBinding.id,files.join(', '));
    }
    assert.equal(launches,0);
    if(mode==='installed')await writeFile(selections,JSON.stringify(selected),{mode:0o600});
    console.log(mode,'native launches:',launches);
  }finally{await host.close();}
}
