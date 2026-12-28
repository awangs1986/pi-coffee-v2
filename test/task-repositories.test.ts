import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {afterEach,expect,it,vi} from 'vitest';
import {lstat,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Conversation,Project} from '../src/host/workspaces.js';
import {changeTaskRepository,listTaskRepositories,recoverTaskRepositories,taskRepositoryPaths,verifyTaskRepositoryOrigin,
  type TaskRepositoryPorts} from '../src/host/task-repositories.js';

const roots:string[]=[];
afterEach(async()=>{vi.unstubAllEnvs();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true})});

async function fixture(){
  const taskRoot=await realpath(await mkdtemp(join(tmpdir(),'coffee-repository-')));
  roots.push(taskRoot);
  const id=taskRoot.split(/[\\/]/).at(-1)!;
  const cwd=join(taskRoot,'workspace'),gitdir=join(cwd,'.git');
  const projects:Project[]=['a','b'].map(id=>({id,name:'org/'+id,path:'',branch:'main',repoUrl:'https://example.invalid/org/'+id+'.git',
    ...(id==='b'?{forge:'github' as const,githubAccountId:'bob'}:{})}));
  const c:Conversation={id,cwd,taskRoot,workspaceKind:'project',projectId:'a',branch:'coffee/vm/'+id,startBranch:'old-local-base',
    githubAccountId:'alice',engine:'codex',nativeBinding:{state:'bound',id:'thread-a'},createdAt:new Date().toISOString(),
    archived:false,runState:'idle',creationState:'ready',lastRemoteSha:'a'.repeat(40),
    pullRequest:{source:'task',target:'main',number:12,state:'open',url:'https://example.invalid/pulls/12'},
    baseline:{'index.html':'v1'},turnSnapshot:{phase:'closed',startedAt:'then',tree:'snapshot-a'}};
  const write=async(path:string,url:string,branch:string)=>{
    await mkdir(join(path,'.git'),{recursive:true});
    await writeFile(join(path,'.git','config'),url);
    await writeFile(join(path,'.git','HEAD'),branch);
    await writeFile(join(path,'README.md'),url+' '+branch);
  };
  await write(cwd,projects[0].repoUrl!,c.branch);
  await writeFile(join(cwd,'untracked'),'pending edits');
  await writeFile(join(gitdir,'index'),'pending staged changes');
  const ports:TaskRepositoryPorts={
    ownerId:'vm',project(id){const p=projects.find(p=>p.id===id);if(!p)throw Error('Unknown project');return p},
    async git(path,args,account){
      const git=join(path,'.git'),branch=await readFile(join(git,'HEAD'),'utf8');
      const url=await readFile(join(git,'config'),'utf8');
      if(url===projects[1].repoUrl&&account!=='bob')throw Error('Lost project credential scope');
      if(args[0]==='check-ref-format'){if(args[1].includes('..'))throw Error('invalid ref');return ''}
      if(args[0]==='remote')return url;
      if(args[0]==='rev-parse')return args[1]==='--show-toplevel'?path:'a'.repeat(40);
      if(args[0]==='checkout'&&args[1]==='--no-track'&&args[2]==='-b'){
        await writeFile(join(git,'HEAD'),args[3]);return '';
      }
      if(args[0]==='status')return '';
      if(args[0]==='ls-files')return 'README.md\0';
      if(args.includes('status'))return '# branch.oid '+'a'.repeat(40)+'\n# branch.head '+branch+
        (await lstat(join(path,'untracked')).catch(()=>null)?'\n? untracked':'');
      throw Error('Unexpected Git command '+args[0]);
    },
    clone:async(p,base,path)=>write(path,p.repoUrl!,base),
    save:async()=>{}
  };
  const add=()=>changeTaskRepository(c,{expectedRevision:0,operation:'add',projectId:'b'},ports);
  const select=(key:string)=>changeTaskRepository(c,{expectedRevision:c.repositoryRevision!,operation:'switch',key},ports);
  return {taskRoot,cwd,c,ports,projects,add,select};
}

async function armFence(taskRoot:string){
  const sha='b'.repeat(40),dir=join(taskRoot,sha,'rollback'),used=join(dir,'used');
  await mkdir(dir,{recursive:true,mode:0o700});
  await writeFile(join(dir,'armed'),sha,{mode:0o600});
  vi.stubEnv('PI_COFFEE_REPOSITORY_ROLLBACK_FENCE',used);
  return used;
}

it('allows reads and no-ops, but closes rollback before the first clone even if the clone fails',async()=>{
  const {c,ports,taskRoot,add}=await fixture(),used=await armFence(taskRoot);
  await listTaskRepositories(c,ports);
  await changeTaskRepository(c,{expectedRevision:0,operation:'switch',key:'primary'},ports);
  await expect(changeTaskRepository(c,{expectedRevision:1,operation:'add',projectId:'b'},ports)).rejects.toThrow(/refresh/);
  await expect(lstat(used)).rejects.toMatchObject({code:'ENOENT'});
  ports.clone=async()=>{expect(await readFile(used,'utf8')).toBe('used\n');throw Error('clone failure')};
  await expect(add()).rejects.toThrow('clone failure');
  expect(await readFile(used,'utf8')).toBe('used\n');
});

it('refuses an unsafe rollback fence before creating a checkout, switch journal or revision',async()=>{
  const {c,ports,taskRoot,add}=await fixture(),used=await armFence(taskRoot);
  await writeFile(used,'partial',{mode:0o600});
  const clone=vi.spyOn(ports,'clone');
  await expect(add()).rejects.toMatchObject({code:'repository_rollback_fence'});
  expect(clone).not.toHaveBeenCalled();
  expect(c.repositoryRevision).toBeUndefined();
  await expect(lstat(join(taskRoot,'repositories'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readFile(used,'utf8')).toBe('partial');
});

it('closes a newly armed gate on startup for an already registered parked checkout',async()=>{
  const {c,taskRoot,add}=await fixture();
  await add();
  const used=await armFence(taskRoot);
  await recoverTaskRepositories(c);
  expect(await readFile(used,'utf8')).toBe('used\n');
});

it('preserves both checkouts and the first switch intent if startup cannot close rollback',async()=>{
  const {c,taskRoot,cwd,add}=await fixture();
  const b=(await add()).items[1],dir=join(taskRoot,'repositories'),journal=join(dir,'.switch.json');
  const identify=async(path:string)=>{const {dev,ino}=await lstat(path);return {dev,ino}};
  const intent={task:c.id,revision:0,fromKey:'primary',toKey:b.key,from:await identify(cwd),to:await identify(b.cwd)};
  delete c.repositories;delete c.repositoryRevision;
  await writeFile(journal,JSON.stringify(intent));await rename(cwd,join(dir,'primary'));
  vi.stubEnv('PI_COFFEE_REPOSITORY_ROLLBACK_FENCE','invalid');
  await expect(recoverTaskRepositories(c)).rejects.toMatchObject({code:'repository_rollback_fence'});
  expect(await identify(join(dir,'primary'))).toEqual(intent.from);
  expect(await identify(b.cwd)).toEqual(intent.to);
  expect(await readFile(journal,'utf8')).toBe(JSON.stringify(intent));
  const used=await armFence(taskRoot);
  await recoverTaskRepositories(c);
  expect(await readFile(used,'utf8')).toBe('used\n');
  expect(await identify(cwd)).toEqual(intent.from);
});

it('parks independent checkouts, survives serialized reload and restores task-local metadata on return',async()=>{
  const {c,ports,cwd,add,select}=await fixture();
  const original=structuredClone(c),initial=await listTaskRepositories(c,ports);
  expect(initial).toMatchObject({activeKey:'primary',revision:0,items:[{baseBranch:'main',dirty:true,active:true}]});
  const added=await add(),b=added.items.find(s=>s.projectId==='b')!;
  expect(added.revision).toBe(1);
  expect(c.projectId).toBe('a');
  expect(await readFile(join(b.cwd,'README.md'),'utf8')).toContain('b.git main');
  await writeFile(join(b.cwd,'collaboration.txt'),'from collaborator');
  const switched=await select(b.key);
  expect(switched).toMatchObject({activeKey:b.key,revision:2});
  expect(c).toMatchObject({projectId:'b',githubAccountId:'bob',nativeBinding:original.nativeBinding,cwd});
  expect(c.baseline?.['README.md']).toMatch(/^[\d.]+:\d+$/);
  expect(c.pullRequest).toBeUndefined();
  expect(c.turnSnapshot).toBeUndefined();
  expect(await readFile(join(cwd,'collaboration.txt'),'utf8')).toBe('from collaborator');
  c.pullRequest={...original.pullRequest!,number:93};
  const reloaded:Conversation=JSON.parse(JSON.stringify(c));
  const returned=await changeTaskRepository(reloaded,{operation:'switch',key:'primary',expectedRevision:2},ports);
  expect(returned.revision).toBe(3);
  expect(reloaded).toMatchObject(original);
  expect(await readFile(join(cwd,'untracked'),'utf8')).toBe('pending edits');
  expect(await readFile(join(cwd,'.git','index'),'utf8')).toBe('pending staged changes');
  await changeTaskRepository(reloaded,{operation:'switch',key:b.key,expectedRevision:3},ports);
  expect(reloaded.pullRequest?.number).toBe(93);
});

it('preserves separate bases and does not checkout the selected remote branch in an existing checkout',async()=>{
  const {c,ports,select,cwd}=await fixture();
  const result=await changeTaskRepository(c,{operation:'branch',branch:'release/a',expectedRevision:0},ports);
  expect(result.items[0]).toMatchObject({projectId:'a',baseBranch:'release/a',branch:'coffee/vm/'+c.id+'-'+result.activeKey});
  expect(await readFile(join(cwd,'README.md'),'utf8')).toContain('release/a');
  await select('primary');
  const second=await changeTaskRepository(c,{operation:'branch',branch:'release/a',expectedRevision:2},ports);
  expect(second.activeKey).toBe(result.activeKey);
  expect(second.items).toHaveLength(2);
});

it('rejects stale, unsafe and cross-task requests before cloning',async()=>{
  const {c,ports,add,cwd}=await fixture();
  for(const input of [
    {operation:'switch' as const,key:'../workspace',expectedRevision:0},
    {operation:'add' as const,projectId:'private',expectedRevision:0},
    {operation:'branch' as const,branch:'-foo',expectedRevision:0},
    {operation:'branch' as const,branch:'other/../foo',expectedRevision:0},
    {operation:'branch' as const,branch:'@{-1}',expectedRevision:0},
    {operation:'branch' as const,branch:'feature',expectedRevision:8},
  ])await expect(changeTaskRepository(c,input,ports)).rejects.toThrow();
  c.runState='running';await expect(add()).rejects.toThrow(/idle/);
  c.runState='idle';c.archived=true;await expect(add()).rejects.toThrow(/idle/);
  expect(c.repositoryRevision).toBeUndefined();
  expect(await readFile(join(cwd,'untracked'),'utf8')).toBe('pending edits');
});

it('keeps the source intact after clone failure and metadata-publication failure',async()=>{
  const {c,ports,cwd,add,select}=await fixture();
  const clone=ports.clone;
  ports.clone=async(_project,_branch,path)=>{
    await mkdir(join(path,'.git'));await writeFile(join(path,'.git','partial'),'incomplete');
    throw Error('access denied');
  };
  await expect(add()).rejects.toThrow(/access denied/);
  expect(c.repositories).toBeUndefined();
  expect(await readdir(join(c.taskRoot!,'repositories'))).toEqual([]);
  ports.clone=clone;
  const added=await add(),b=added.items[1],before=structuredClone(c);
  ports.save=async()=>{throw Error('disk full')};
  await expect(select(b.key)).rejects.toThrow(/disk full/);
  expect(c).toEqual(before);
  expect(await readFile(join(cwd,'untracked'),'utf8')).toBe('pending edits');
  expect(await readFile(join(b.cwd,'README.md'),'utf8')).toContain('b.git');
});

it('refuses to move a linked checkout or a checkout with a changed origin',async()=>{
  const {add,cwd,select}=await fixture();
  const b=(await add()).items[1];
  const worktrees=join(cwd,'.git','worktrees');await mkdir(join(worktrees,'sibling'),{recursive:true});
  await expect(select(b.key)).rejects.toThrow(/worktree/);
  await rm(worktrees,{recursive:true});
  await writeFile(join(b.cwd,'.git','config'),'https://example.invalid/wrong.git');
  await expect(select(b.key)).rejects.toThrow(/origin changed/);
  expect(await readFile(join(cwd,'untracked'),'utf8')).toBe('pending edits');
});

it('does not follow an external repository store',async()=>{
  const {add,taskRoot}=await fixture();
  const outside=await mkdtemp(join(tmpdir(),'other-task-'));roots.push(outside);
  await symlink(outside,join(taskRoot,'repositories'),'junction');
  await expect(add()).rejects.toThrow(/Unsafe repository directory/);
});

it.each(['before','between','after','committed'])('reconciles an interrupted switch %s using the registry receipt',async stage=>{
  const {c,taskRoot,cwd,add}=await fixture();
  const b=(await add()).items[1],dir=join(taskRoot,'repositories');
  const identify=async(path:string)=>{const {dev,ino}=await lstat(path);return {dev,ino}};
  const record={task:c.id,revision:1,fromKey:'primary',toKey:b.key,from:await identify(cwd),to:await identify(b.cwd)};
  await writeFile(join(dir,'.switch.json'),JSON.stringify(record));
  if(stage!=='before')await rename(cwd,join(dir,'primary'));
  if(stage==='after'||stage==='committed')await rename(b.cwd,cwd);
  if(stage==='committed'){
    c.repositoryRevision=2;c.repositories!.activeKey=b.key;c.projectId=b.projectId;c.branch=b.branch;
  }
  await recoverTaskRepositories(c);
  await recoverTaskRepositories(c);
  expect(await readFile(join(cwd,'README.md'),'utf8')).toContain(stage==='committed'?'b.git':'a.git');
  const parked=taskRepositoryPaths(c).find(item=>!item.active)!;
  expect(await readFile(join(parked.cwd,'README.md'),'utf8')).toContain(stage==='committed'?'a.git':'b.git');
  await expect(lstat(join(dir,'.switch.json'))).rejects.toMatchObject({code:'ENOENT'});
});

it('uses real independent Git branches and preserves staged, unstaged and untracked files without publishing',async()=>{
  const {c,ports,projects,cwd,taskRoot,select}=await fixture();
  const run=promisify(execFile);
  const git=async(path:string,args:string[])=>(await run('git',['-c','user.name=Test','-c','user.email=test@localhost','-c','core.autocrlf=false',...args],{cwd:path})).stdout.trim();
  const origin=join(taskRoot,'origin');
  await mkdir(origin);
  await git(origin,['init','-b','main']);
  await writeFile(join(origin,'file'),'initial');
  await git(origin,['add','file']);await git(origin,['commit','-m','initial']);
  await git(origin,['branch','feature/界面']);
  projects[0].repoUrl=origin;
  await rm(cwd,{recursive:true});
  ports.git=git;ports.clone=async(p,base,path)=>{await git(taskRoot,['clone','--no-hardlinks','--branch',base,'--',p.repoUrl!,path])};
  await ports.clone(projects[0],'main',cwd);
  await git(cwd,['checkout','-b',c.branch]);
  await writeFile(join(cwd,'file'),'staged');await git(cwd,['add','file']);
  await writeFile(join(cwd,'file'),'unstaged');await writeFile(join(cwd,'extra'),'untracked');
  const refs=await git(origin,['show-ref']);
  const result=await changeTaskRepository(c,{operation:'branch',branch:'feature/界面',expectedRevision:0},ports);
  expect(await git(cwd,['branch','--show-current'])).toBe(result.items[0].branch);
  expect(await git(cwd,['status','--porcelain'])).toBe('');
  await select('primary');
  expect(await git(cwd,['show',':file'])).toBe('staged');
  expect(await readFile(join(cwd,'file'),'utf8')).toBe('unstaged');
  expect(await readFile(join(cwd,'extra'),'utf8')).toBe('untracked');
  expect(await git(origin,['show-ref'])).toBe(refs);
},30000);

it('validates the active push URL again immediately before publication',async()=>{
  const {c,add,ports,select}=await fixture();
  const b=(await add()).items[1];
  await select(b.key);
  await verifyTaskRepositoryOrigin(c,ports);
  const git=ports.git;
  ports.git=(path,args,account)=>args.includes('--push')?Promise.resolve('https://example.invalid/another.git'):git(path,args,account);
  await expect(verifyTaskRepositoryOrigin(c,ports)).rejects.toThrow(/origin changed/);
});

it('ignores unrelated legacy directories and unallocated tasks on startup',async()=>{
  const {taskRoot,c}=await fixture();
  await mkdir(join(taskRoot,'repositories'));
  await writeFile(join(taskRoot,'repositories','notes'),'existing user data');
  await recoverTaskRepositories({...c,cwd:join(taskRoot,'legacy')});
  await recoverTaskRepositories({...c,taskRoot:join(taskRoot,'not-created')});
  expect(await readFile(join(taskRoot,'repositories','notes'),'utf8')).toBe('existing user data');
});
