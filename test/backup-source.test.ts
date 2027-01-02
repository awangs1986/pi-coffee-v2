import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp, mkdir, readFile, writeFile, rm, symlink, lstat} from 'node:fs/promises';
import {afterEach, expect, it} from 'vitest';
import {WriterAdmissionFence} from '../src/host/backup.js';
import {BackupSource, bundleFormat} from '../src/host/backup-source.js';
import {sha} from '../src/host/restore-files.js';

const cleanup: string[] = [];
afterEach(async () => {while (cleanup.length) await rm(cleanup.pop()!, {recursive:true,force:true});});
const request = (selection:unknown={kind:'all'}) => ({
  schemaVersion:1, operationId:randomUUID(), format:bundleFormat, selection,
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(),'source-export-'));
  cleanup.push(home);
  const fence = new WriterAdmissionFence({writerClasses:['native'],uncoveredWriters:[],probe:async()=>({known:true})});
  const root = join(home,'source');
  const tasks = ['same','other'].map(taskId => ({scope:'alice',taskId,engine:'pi' as const}));
  for (const task of tasks) {
    const path = join(home,task.taskId);
    await mkdir(path);
    await writeFile(join(path,'draft.md'),task.taskId);
    await symlink('draft.md',join(path,'local.link'));
  }
  let reads = 0;
  let receipt:Record<string,unknown> = {};
  const open = () => new BackupSource({
    root, fence, scopes:['alice','empty'], assertOwner:()=>{},
    version:async()=>({version:'2.1.2',commit:'a'.repeat(40)}),
    inventory:async()=>[...tasks,{scope:'alice',taskId:'excluded',engine:'claude'}],
    account:async(scope:string)=>Buffer.from(JSON.stringify({scope,userId:scope==='alice'?1:2})),
    receipt:async()=>receipt,
    resolve:async(scope:string,taskId:string)=>{
      reads++;
      return {
        groupId:'shared', fence, adapterVersion:'pi-v1',
        members:[{scope,taskId,engine:'pi' as const,nativeBindings:[taskId]}],
        sources:[
          {id:'registry',recoveryKey:'registry',role:'registry' as const,data:Buffer.from(taskId)},
          {id:'workspace',recoveryKey:'workspace',role:'workspace' as const,path:join(home,taskId)},
          {id:'task-data',recoveryKey:'task-data',role:'task-data' as const,path:join(home,taskId)},
          {id:'shared',recoveryKey:'native-config/settings.json',role:'native' as const,data:Buffer.from('shared')},
          {id:'native',recoveryKey:'native-session/'+taskId,role:'native' as const,data:Buffer.from('native-'+taskId)},
        ], validate:async()=>{},
      };
    },
  });
  return {home,root,fence,open,reads:()=>reads,verified:(value:Record<string,unknown>)=>{receipt=value;}};
}

it('seals only authorized tasks and real account bindings, sharing each native source once',async()=>{
  const f = await fixture();
  const source = f.open();
  const input = request();
  const result = await source.export(input);
  expect(result.state).toBe('succeeded');
  const {bundleDirectory,manifestSha256} = result.result!;
  const bytes = await readFile(join(bundleDirectory,'manifest.json'));
  expect(sha(bytes)).toBe(manifestSha256);
  expect(await readFile(join(bundleDirectory,'seal'),'utf8')).toBe(manifestSha256+'\n');
  const manifest = JSON.parse(bytes.toString());
  expect(manifest.members.map((m:any)=>m.taskId)).toEqual(['other','same']);
  const identity = manifest.objects.filter((o:any)=>o.category==='account'&&o.scope==='empty');
  expect(identity).toHaveLength(1);
  expect(JSON.parse(await readFile(join(bundleDirectory,identity[0].path),'utf8'))).toEqual({scope:'empty',userId:2});
  const shared = manifest.objects.filter((o:any)=>o.sha256===sha('shared'));
  expect(shared).toHaveLength(1);
  for(const member of manifest.members) {
    const groups=manifest.groups.filter((g:any)=>member.groupIds.includes(g.id));
    expect(groups.flatMap((g:any)=>g.objects)).toContain(shared[0].id);
    expect(member.objects).not.toContain(identity[0].id);
  }
  expect(manifest.objects.filter((o:any)=>o.kind==='symlink')).toHaveLength(2);
  expect(await f.open().export(input)).toEqual(result);
  expect(f.reads()).toBe(2);
  await expect(source.export({...input,selection:{kind:'account',scope:'alice'}})).rejects.toThrow();
  const account=await source.export(request({kind:'account',scope:'empty'}));
  const empty=JSON.parse(await readFile(join(account.result!.bundleDirectory,'manifest.json'),'utf8'));
  expect(empty.members).toEqual([]);
  expect(empty.objects).toMatchObject([{scope:'empty',category:'account',kind:'file'}]);
  const single=await source.export(request({kind:'tasks',tasks:[{scope:'alice',taskId:'same'}]}));
  const one=JSON.parse(await readFile(join(single.result!.bundleDirectory,'manifest.json'),'utf8'));
  expect(one.members).toMatchObject([{scope:'alice',taskId:'same'}]);
  expect(one.objects.some((o:any)=>o.scope==='empty')).toBe(false);
});

it('refuses caller-selected data, unresolved writers and escaping links without replaying an operation',async()=>{
  const f=await fixture(), source=f.open();
  await expect(source.export({...request(),actor:'fixtureadmin'})).rejects.toThrow();
  await expect(source.export(request({kind:'all',path:f.home}))).rejects.toThrow();
  await expect(source.export(request({kind:'account',scope:'unapproved'}))).rejects.toThrow();
  const release=f.fence.beginWriter('native');
  const busy=request();
  const status=await source.export(busy);
  expect(status).toMatchObject({state:'failed',error:{code:'writers_active'}});
  release();
  expect(await f.open().export(busy)).toEqual(status);
  expect(f.reads()).toBe(0);
  await symlink('../other/draft.md',join(f.home,'same','escape'));
  expect(await source.export(request())).toMatchObject({state:'failed',error:{code:'unsafe_source'}});
});

it('keeps a running export queryable and never dispatches a lost or interrupted receipt again',async()=>{
  const f=await fixture(), source=f.open(), input=request();
  const begin=f.fence.lease.bind(f.fence);
  const entered=Promise.withResolvers<void>(), resume=Promise.withResolvers<void>();
  f.fence.lease=async()=>{entered.resolve();await resume.promise;return begin();};
  const job=source.export(input);
  await entered.promise;
  try{
    expect((await source.status(input.operationId)).state).toBe('running');
    expect((await source.export(input)).state).toBe('running');
    expect((await f.open().export(input)).state).toBe('unknown');
    await expect(source.release(input.operationId)).rejects.toThrow();
    expect(f.reads()).toBe(0);
  }finally{resume.resolve();}
  expect((await job).state).toBe('succeeded');
  expect(f.reads()).toBe(2);
});

it('requires a verified same-job readback and no live references before releasing a sealed package',async()=>{
  const f=await fixture(), source=f.open(), input=request();
  const id=input.operationId;
  expect((await source.status(id)).state).toBe('unknown');
  const result=await source.export(input);
  const {bundleId,manifestSha256,bundleDirectory}=result.result!;
  const verified={operationId:id,jobId:id,bundleId,manifestSha256,state:'succeeded',verification:'snapshot-read',releaseEligible:true};
  for(const receipt of [{},{...verified,jobId:randomUUID()},{...verified,releaseEligible:false},{...verified,manifestSha256:'other'}]){
    f.verified(receipt);
    await expect(source.release(id)).rejects.toThrow();
    expect((await lstat(bundleDirectory)).isDirectory()).toBe(true);
  }
  f.verified(verified);
  expect(await source.release(id)).toMatchObject({state:'succeeded',released:true});
  await expect(lstat(bundleDirectory)).rejects.toMatchObject({code:'ENOENT'});
  expect(await f.open().export(input)).toMatchObject({state:'succeeded',released:true});
  expect(f.reads()).toBe(2);
});

it('seals a shared Codex SQLite snapshot once while keeping two real native bindings distinct',async()=>{
  const {codexFixture,secondCodexAccount}=await import('./codex-recovery-fixture.js');
  const f=await codexFixture({personalConfiguration:true});
  cleanup.push(f.root);
  const {bobId,bobTask,bobAdapter}=await secondCodexAccount(f);
  const snapshots=new Set<Uint8Array>();
  const source=new BackupSource({
    root:join(f.root,'source'),scopes:['alice','bob'],fence:f.fence,assertOwner:()=>{},
    version:async()=>({version:'2.1.2',commit:'a'.repeat(40)}),
    account:async scope=>Buffer.from(JSON.stringify({scope,userId:scope==='alice'?1:2})),
    receipt:async()=>({}),
    inventory:async()=>[{scope:'alice',taskId:f.task.id,engine:'codex'},{scope:'bob',taskId:bobTask.id,engine:'codex'}],
    resolve:async(scope,id)=>{
      const header=await (scope==='alice'?f.adapter:bobAdapter).resolve(scope,id);
      return {...header,materialize:async lease=>{
        const group=await header.materialize!(lease);
        snapshots.add(group.sources.find(s=>s.recoveryKey==='codex/group-v1')!.data!);
        return group;
      }};
    },
  });
  const result=await source.export(request());
  expect(result,result.error?.code).toMatchObject({state:'succeeded'});
  const {bundleDirectory}=result.result!;
  const m=JSON.parse(await readFile(join(bundleDirectory,'manifest.json'),'utf8'));
  expect(m.members.map((x:any)=>x.nativeBindings)).toEqual([[f.id],[bobId]]);
  const ids=m.members.map((x:any)=>x.sources.find((s:any)=>s.recoveryKey==='codex/group-v1').objectId);
  expect(new Set(ids).size).toBe(1);
  expect(snapshots.size).toBe(1);
  const shared=m.objects.find((x:any)=>x.id===ids[0]);
  expect(shared.category).toBe('codex');
  expect(shared.scope).toBeUndefined();
  const snapshot=JSON.parse(await readFile(join(bundleDirectory,shared.path),'utf8'));
  expect(snapshot.databases['state_5.sqlite'].tables.threads.map((row:any)=>row.id).sort()).toEqual([f.id,bobId].sort());
},30000);

it('keeps another owner out of the sealed database and JSONL even when Codex homes are shared',async()=>{
 const {codexFixture,secondCodexAccount}=await import('./codex-recovery-fixture.js');
 const f=await codexFixture({personalConfiguration:true});
 cleanup.push(f.root);
 const {bobId,bobTask}=await secondCodexAccount(f);
 for(const [name,column] of [['session_index.jsonl','id'],['history.jsonl','session_id']]){
  await writeFile(join(f.home,name),[JSON.stringify({[column]:f.id,text:'alice-line'}),
    JSON.stringify({[column]:bobId,text:'foreign-only'})].join('\n')+'\n');
 }
 const source=new BackupSource({
   root:join(f.root,'source'),scopes:['alice','bob'],fence:f.fence,assertOwner:()=>{},
   version:async()=>({version:'2.1.2',commit:'a'.repeat(40)}),
   account:async scope=>Buffer.from(JSON.stringify({scope,userId:1})),receipt:async()=>({}),
   inventory:async()=>[{scope:'alice',taskId:f.task.id,engine:'codex'},{scope:'bob',taskId:bobTask.id,engine:'codex'}],
   resolve:(scope,id)=>f.adapter.resolve(scope,id),
 });
 for(const selection of [{kind:'account',scope:'alice'},{kind:'tasks',tasks:[{scope:'alice',taskId:f.task.id}]}]){
  const result=await source.export(request(selection));
  expect(result.state,result.error?.code).toBe('succeeded');
  const dir=result.result!.bundleDirectory,m=JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'));
  const blobs=await Promise.all(m.objects.filter((o:any)=>o.kind==='file').map((o:any)=>readFile(join(dir,o.path),'utf8')));
  expect(blobs.some(value=>value.includes(bobId))).toBe(false);
  expect(blobs.some(value=>value.includes('foreign-only'))).toBe(false);
  expect(blobs.filter(value=>value.includes('alice-line'))).toHaveLength(2);
  const group=m.members[0].sources.find((s:any)=>s.recoveryKey==='codex/group-v1');
  const data=JSON.parse(await readFile(join(dir,m.objects.find((o:any)=>o.id===group.objectId).path),'utf8'));
  expect(data.databases['state_5.sqlite'].tables.threads.map((t:any)=>t.id)).toEqual([f.id]);
 }
},60000);
