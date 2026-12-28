import {pathToFileURL} from 'node:url';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,readFile,writeFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect,vi} from 'vitest';
import {Workspaces,type CodeForge} from '../src/host/workspaces.js';
import {discoverTurnRepositories} from '../src/host/turn-repositories.js';

// Exercise actual Workspaces, Git, task files and registry reload. The Windows
// runner has neither the production flock addon nor directory fsync.
vi.mock('../src/host/linux-file-lease.js',async original=>{
 const impl=await original<typeof import('../src/host/linux-file-lease.js')>();
 return process.platform==='win32'?{...impl,acquireFileLease:()=>({assertHeld(){},release(){}})}:impl;
});
vi.mock('../src/host/restore-files.js',async original=>{
 const impl=await original<typeof import('../src/host/restore-files.js')>();
 return process.platform==='win32'?{...impl,durableJson:async(path:string,data:unknown)=>writeFile(path,JSON.stringify(data))}:impl;
});
const exec=promisify(execFile);
const git=async(cwd:string,...args:string[])=>(await exec('git',['-c','user.name=Test','-c','user.email=test@localhost',...args],{cwd})).stdout.trim();
async function makeRemote(root:string,label:string){
 const source=join(root,label),bare=source+'.git';
 await mkdir(source);await git(source,'init','-b','main');
 await writeFile(join(source,'README.md'),label+'\n');
 await git(source,'add','.');await git(source,'commit','-m','initial');
 await git(source,'checkout','-b','feature/next');
 await writeFile(join(source,'README.md'),label+' next\n');
 await git(source,'commit','-am','next');
 await git(source,'checkout','main');await git(root,'clone','--bare',source,bare);
 return bare;
}

it('routes repository changes, turn evidence and publication through the live task and persists a reversible switch',async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'coffee-slot-routing-')));
 try{
  const a=await makeRemote(root,'green'),b=await makeRemote(root,'blue');
  const requests:string[][]=[];
  const forge:CodeForge={async createPullRequest(p,source,target,title){
   requests.push([p.id,source,target,title]);return {source,target,number:1,state:'open',url:'https://example.invalid/1'};
  }};
  const reload=()=>new Workspaces(join(root,'projects'),{taskRoot:join(root,'tasks'),ownerId:'vm',forge});
  let ws=reload();
  const pa=await ws.registerProject('green',a),pb=await ws.registerProject('blue',b);
  const {id,cwd,branch}=await ws.createConversation(pa.id,'main','test-task','codex');
  await ws.setNativeBinding(id,{state:'bound',id:'original-thread'});
  await ws.markRun(id,'running','first');
  await writeFile(join(cwd,'green-note.txt'),'first note');
  await ws.recordRunStatus(id,'settled');
  await git(cwd,'add','green-note.txt');await writeFile(join(cwd,'green-note.txt'),'unstaged');
  expect((await ws.turnChanges(id)).files.map(f=>f.path)).toContain('green-note.txt');
  const before=await git(a,'show-ref'),beforeB=await git(b,'show-ref');
  const added=await ws.changeTaskRepository(id,{expectedRevision:0,operation:'add',projectId:pb.id});
  expect(added.activeKey).toBe('primary');
  const companion=added.items.find(item=>!item.active)!;
  const env=await ws.runtimeEnvironment(id);
  expect(JSON.parse(env.PI_COFFEE_TASK_REPOSITORIES)).toContainEqual(expect.objectContaining({name:'blue',active:false,cwd:companion.cwd}));
  const discovered=await discoverTurnRepositories(join(root,'tasks',id),[{key:companion.key,label:'blue'}]);
  expect(discovered.repositories[0]).toMatchObject({attached:true,displayName:'blue'});
  expect(await git(b,'show-ref')).toBe(beforeB);
  expect((await ws.changes(id)).projectId).toBe(pa.id);
  const switched=await ws.changeTaskRepository(id,{operation:'switch',key:companion.key,expectedRevision:1});
  expect(switched.activeKey).toBe(companion.key);
  expect((await readFile(join(cwd,'README.md'),'utf8')).trim()).toBe('blue');
  await expect(ws.turnChanges(id)).rejects.toThrow(/No turn/);
  await expect(ws.changeTaskRepository(id,{operation:'branch',branch:'missing',expectedRevision:2})).rejects.toThrow();
  expect((await ws.taskRepositories(id)).revision).toBe(2);
  const result=await ws.changeTaskRepository(id,{operation:'branch',branch:'feature/next',expectedRevision:2});
  const next=result.items[0];
  ws=reload();
  const task=(await ws.list()).conversations.find(c=>c.id===id)!;
  expect(task).toMatchObject({id,cwd,projectId:pb.id,branch:next.branch,repositoryKey:next.key,repositoryBaseBranch:'feature/next',repositoryRevision:3,nativeBinding:{id:'original-thread'}});
  expect(task.repositories).toBeUndefined();
  expect((await readFile(join(cwd,'README.md'),'utf8')).trim()).toBe('blue next');
  expect((await ws.runtimeEnvironment(id)).PI_COFFEE_WORKSPACE_CWD).toBe(cwd);
  expect(await git(b,'show-ref')).toBe(beforeB);
  await git(cwd,'config','user.name','Test');await git(cwd,'config','user.email','test@localhost');
  await writeFile(join(cwd,'new-file.txt'),'hello\n');
  const diff=await ws.changes(id);
  expect(diff).toMatchObject({projectId:pb.id,branch:next.branch,targetBranch:'feature/next'});
  expect(diff.files.map(f=>f.path)).toEqual(['new-file.txt']);
  await ws.checkpoint(id,['new-file.txt'],'Test commit');
  await ws.openPullRequest(id,'Blue');
  expect(requests).toEqual([[pb.id,next.branch,'feature/next','Blue']]);
  expect(await git(a,'show-ref')).toBe(before);
  expect(await git(b,'rev-parse','refs/heads/'+next.branch)).toBe(await git(cwd,'rev-parse','HEAD'));
  await ws.changeTaskRepository(id,{operation:'switch',key:'primary',expectedRevision:3});
  expect(await git(cwd,'show',':green-note.txt')).toBe('first note');
  expect(await readFile(join(cwd,'green-note.txt'),'utf8')).toBe('unstaged');
  expect((await ws.lookup(id))?.branch).toBe(branch);
  expect((await ws.lookup(id))?.pullRequest).toBeUndefined();
  expect((await ws.turnChanges(id)).files.map(f=>f.path)).toContain('green-note.txt');
  expect((await ws.lookup(id))?.nativeBinding?.id).toBe('original-thread');
  await ws.changeTaskRepository(id,{operation:'switch',key:next.key,expectedRevision:4});
  expect((await ws.lookup(id))?.pullRequest?.target).toBe('feature/next');
  await ws.archive(id,true);
  await expect(ws.deleteWorkspace(id,id,async()=>{},true)).rejects.toThrow(/companion/);
 }finally{await rm(root,{recursive:true,force:true})}
},90000);

it.each(['pi','codex'] as const)('restarts the %s adapter against the new Git files with the original session identity',async engine=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'coffee-resume-')));
 try{
  const ws=new Workspaces(join(root,'state'),{taskRoot:join(root,'tasks'),ownerId:'vm'});
  const a=await ws.registerProject('alpha',await makeRemote(root,'alpha'));
  const b=await ws.registerProject('beta',await makeRemote(root,'beta'));
  const task=await ws.createConversation(a.id,'main','keep-id',engine);
  const home=join(root,'sessions'),log=join(root,'launch.jsonl'),wrapper=join(root,'wrapper.mjs');
  await mkdir(home);
  const fixture=pathToFileURL(join(process.cwd(),'test/fixtures',engine==='pi'?'fake-pi-rpc.mjs':'fake-codex-app-server.mjs')).href;
  await writeFile(wrapper,`import {readFileSync,appendFileSync} from 'node:fs';
    const repos=JSON.parse(process.env.PI_COFFEE_TASK_REPOSITORIES??'[]');
    appendFileSync(${JSON.stringify(log)},JSON.stringify({cwd:process.cwd(),text:readFileSync('README.md','utf8').trim(),active:repos.find(r=>r.active)?.name})+'\\n');
    await import(${JSON.stringify(fixture)});`);
  let binding=task.id;
  if(engine==='pi'){
   const timestamp='2026-01-01T00:00:00.000Z';
   await writeFile(join(home,'previous.jsonl'),[
    {type:'session',version:3,id:binding,timestamp,cwd:task.cwd},
    {type:'message',id:'m1',parentId:null,timestamp,message:{role:'user',content:[{type:'text',text:'prior exchange'}],timestamp:1}}
   ].map(v=>JSON.stringify(v)).join('\n')+'\n');
   await ws.setNativeBinding(task.id,{state:'bound',id:binding});
  }
  async function open(first:boolean){
   const environment=()=>ws.runtimeEnvironment(task.id);
   const instructions=async()=>ws.repositoryInstructions((await ws.lookup(task.id))!);
   if(engine==='pi'){
    const factory=new RpcPiSessionFactory({cliPath:wrapper,cwd:task.cwd,sessionDir:home,envForSession:environment,instructions});
    const session=await factory.create({sessionId:binding,requireExisting:true});
    try{expect((await session.getHistory()).entries[0]).toMatchObject({text:expect.stringMatching(/resumed from .*previous\.jsonl$/)})}
    finally{await session.stop()}
   }else{
    const factory=new CodexSessionFactory({cwd:task.cwd,cliPath:process.execPath,commandArgs:[wrapper],codexHome:home,
     mappingFile:join(root,'codex.json'),envForSession:environment,instructions});
    try{
     const session=await factory.create({sessionId:binding,requireExisting:!first});
     if(first){
      binding=session.getHistoryBinding!();
      await ws.setNativeBinding(task.id,{state:'bound',id:binding});
      await session.prompt('prior exchange');
      await expect.poll(async()=> (await session.getHistory()).entries.at(-1)?.kind).toBe('assistant');
     }
     expect(session.getHistoryBinding!()).toBe(binding);
     expect((await session.getHistory()).entries[0]).toMatchObject({text:'prior exchange'});
     await session.stop();
    }finally{await factory.close()}
   }
  }
  await open(true);
  await ws.changeTaskRepository(task.id,{expectedRevision:0,operation:'switch',projectId:b.id});
  await open(false);
  await ws.changeTaskRepository(task.id,{expectedRevision:1,operation:'switch',key:'primary'});
  await open(false);
  expect((await readFile(log,'utf8')).trim().split('\n').map(r=>JSON.parse(r))).toEqual([
   {cwd:task.cwd,text:'alpha'},{cwd:task.cwd,text:'beta',active:'beta'},{cwd:task.cwd,text:'alpha',active:'alpha'}
  ]);
  expect((await ws.lookup(task.id))?.nativeBinding?.id).toBe(binding);
 }finally{await rm(root,{recursive:true,force:true})}
},70000);
