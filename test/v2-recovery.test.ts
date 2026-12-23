import {it,expect,vi} from 'vitest';
import {mkdir,mkdtemp,readFile,writeFile,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {BackupCoordinator,WriterAdmissionFence} from '../src/host/backup.js';
import {BackupRepository} from '../src/host/backup-repository.js';
import {Workspaces} from '../src/host/workspaces.js';
import {HostServer} from '../src/host/server.js';
import {NativeAgentFactory} from '../src/host/native/factory.js';

const taskId='same-task';
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
async function fixture(root:string){
  const accounts=new Map<string,{store:Workspaces;file:string;cwd:string;id:string}>();
  for(const scope of ['alice','bob']){
    const store=new Workspaces(join(root,scope,'projects'));
    const task=await store.createChatConversation(taskId,'pi');
    const sessionDir=join(root,scope,'sessions');
    await mkdir(sessionDir);
    const session=SessionManager.create(task.cwd,sessionDir);
    session.appendMessage({role:'user',content:scope+' history',timestamp:1000});
    await store.setNativeBinding(taskId,{state:'bound',id:session.getSessionId()});
    await writeFile(join(task.cwd,'draft'),scope+' draft');
    accounts.set(scope,{store,file:session.getSessionFile()!,cwd:task.cwd,id:session.getSessionId()});
  }
  const fence=new WriterAdmissionFence({writerClasses:['fixture'],uncoveredWriters:[],probe:async()=>({known:true})});
  const coordinator=new BackupCoordinator({root:join(root,'points'),adapter:{version:'v2-fixture',async resolve(scope,id){
    const a=accounts.get(scope)!;
    const task=await a.store.lookup(id);
    if(task?.nativeBinding?.id!==a.id)throw Error('wrong binding');
    return {groupId:scope,fence,members:[{taskId:id,scope,engine:'pi',nativeBindings:[a.id]}],sources:[
      {id:'workspace',role:'workspace',recoveryKey:'workspace',path:a.cwd},
      {id:'native',role:'native',recoveryKey:'native-session/'+a.id,path:a.file},
      {id:'registry',role:'registry',recoveryKey:'registry',data:Buffer.from(JSON.stringify(task))},
      {id:'task-data',role:'task-data',recoveryKey:'task-data',data:Buffer.from('{}')}
    ],validate:async()=>{expect(SessionManager.open(a.file).getSessionId()).toBe(a.id);}};
  }}});
  const points=new Map<string,string>();
  for(const scope of accounts.keys()){
    const state=await coordinator.capture(scope,taskId,'pi');
    expect(state.state).toBe('protected');
    points.set(scope,state.checkpointId!);
  }
  return {coordinator,accounts,points,fence};
}
it('retains each account checkpoint across a restart with its Agent disabled',async()=>{
  const root=await mkdtemp(join(tmpdir(),'v2-preview-'));
  let host:HostServer|undefined;
  try{
    const {accounts,coordinator,points}=await fixture(root);
    let opens=0;
    const pi={list:async()=>[],delete:async()=>false,create:async()=>{opens++;throw Error('Backup reads must be passive');}};
    const before=new Map();
    for(const enabled of [true,false]){
      vi.stubEnv('PI_COFFEE_DISABLED_AGENTS',enabled?'':'pi');
      const scopes=new Map([...accounts].map(([name,{store}])=>
        [name,{workspaces:store,factory:new NativeAgentFactory({pi,workspaces:store})}] as const));
      host=new HostServer({port:0,token:'fixture',requireUser:true,factory:scopes.get('alice')!.factory,
        backup:{coordinator},scopeForUser:user=>scopes.get(user)!});
      await host.start();
      try{
        for(const scope of accounts.keys()){
          const other=scope==='alice'?'bob':'alice';
          const url='http://127.0.0.1:'+host.address().port;
          const headers={authorization:'Bearer fixture','x-pi-coffee-user':scope,'x-pi-coffee-actor':scope};
          const directory=await (await fetch(url+'/api/engines/directory',{headers})).json();
          expect(directory.engines.find((row:{id:string})=>row.id==='pi').enabled).toBe(enabled);
          const response=await fetch(url+'/api/backup',{headers});
          expect(response.status).toBe(200);
          const data=await response.json();
          expect(data).toMatchObject({scope,tasks:[{taskId,engine:'pi',checkpointId:points.get(scope)}]});
          expect(JSON.stringify(data)).not.toContain(points.get(other));
          expect(await coordinator.sealedCheckpoint(scope,taskId,points.get(other))).toBeUndefined();
          const point=(await coordinator.sealedCheckpoint(scope,taskId,points.get(scope)))!;
          const binding=accounts.get(scope)!.id;
          expect(point.manifest.members).toMatchObject([{taskId,scope,engine:'pi',nativeBindings:[binding]}]);
          const fileDigest=digest(await readFile(join(point.directory,'objects/workspace/draft'),'utf8'));
          expect(fileDigest).toBe(digest(scope+' draft'));
          const observed={manifest:point.manifest,fileDigest,task:await accounts.get(scope)!.store.lookup(taskId)};
          if(enabled)before.set(scope,observed);
          else{
            expect(observed).toEqual(before.get(scope));
            await expect(scopes.get(scope)!.factory.create({sessionId:taskId})).rejects.toThrow('Agent plugin disabled or unavailable');
          }
        }
      }finally{
        await host.close();
        host=undefined;
      }
    }
    expect(opens).toBe(0);
  }finally{vi.unstubAllEnvs();await host?.close();await rm(root,{recursive:true,force:true});}
});

it.skipIf(!process.env.PI_COFFEE_TEST_RESTIC)('restores only the previewed history into an empty target',async()=>{
  const root=await mkdtemp(join(tmpdir(),'v2-extract-'));
  try{
    const {accounts,coordinator,points,fence}=await fixture(root);
    const disk=join(root,'disk'),target=join(root,'empty');
    await mkdir(disk,{mode:0o700});
    const repository=new BackupRepository({root:join(root,'repository'),coordinator});
    await repository.configure({destination:disk,binary:process.env.PI_COFFEE_TEST_RESTIC!});
    await repository.verifyRecoveryPackage(await repository.exportRecoveryPackage());
    const scope='alice',alice=accounts.get(scope)!,bob=accounts.get('bob')!;
    const old=points.get(scope)!;
    const selected=await coordinator.sealedCheckpoint(scope,taskId,old);
    const file='objects/workspace/draft';
    const preview=digest(await readFile(join(selected!.directory,file),'utf8'));
    await fence.runWriter('fixture',()=>writeFile(join(alice.cwd,'draft'),'newer draft'));
    const newer=await coordinator.capture(scope,taskId,'pi');
    expect(newer.checkpointId).not.toBe(old);
    const save=(expectedCheckpointId:string)=>repository.backup([{scope,taskId,expectedCheckpointId}]);
    await expect(save(points.get('bob')!)).rejects.toMatchObject({code:'checkpoint_unavailable'});
    await expect(readdir(target)).rejects.toMatchObject({code:'ENOENT'});
    const saved=await save(old);
    expect(saved.points).toMatchObject([{checkpointId:old}]);
    await repository.extract(saved.id,target);
    expect(await readdir(target)).toEqual([old]);
    const restored=join(target,old);
    expect(digest(await readFile(join(restored,file),'utf8'))).toBe(preview);
    const task=JSON.parse(await readFile(join(restored,'objects/registry'),'utf8'));
    expect(task).toMatchObject({id:taskId,engine:'pi',nativeBinding:{id:alice.id}});
    expect(JSON.stringify(task)).not.toContain(bob.id);
    const original=await readFile(alice.file);
    const native=join(restored,'objects/native');
    expect((await readFile(native)).equals(original)).toBe(true);
    const recovered=SessionManager.open(native);
    expect(recovered.getSessionId()).toBe(alice.id);
    expect(recovered.buildSessionContext().messages).toMatchObject([{role:'user',content:'alice history'}]);
    expect(await readFile(join(alice.cwd,'draft'),'utf8')).toBe('newer draft');
    expect(await readFile(join(bob.cwd,'draft'),'utf8')).toBe('bob draft');
    expect(await coordinator.sealedCheckpoint(scope,taskId,old)).toBeDefined();
  }finally{await rm(root,{recursive:true,force:true});}
},60000);
