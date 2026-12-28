import {afterEach,expect,it} from 'vitest';
import {mkdtemp,readdir,realpath,rm,mkdir,writeFile,readFile,rename,lstat,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Conversation,Project,Workspaces} from '../src/host/workspaces.js';
import {bindRestoredRepositoryRoot,restoreTaskRepositories} from '../src/host/task-repository-restore.js';
import {taskRepositoryPaths} from '../src/host/task-repositories.js';

const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true,maxRetries:3});});
const key='7cf5c547-4097-4c84-bd65-9f769c26d771';
async function fixture(){
 const root=await realpath(await mkdtemp(join(tmpdir(),'restore-repositories-')));
 roots.push(root);
 const active=join(root,'workspace'),parked=join(root,'repositories','primary');
 const projects:Project[]=[
  {id:'main',branch:'main',name:'org/main',path:'',repoUrl:'https://example.invalid/org/main.git'},
  {id:'second',branch:'main',name:'org/second',path:'',repoUrl:'https://example.invalid/org/second.git',forge:'github',githubAccountId:'current'},
 ];
 for(const [index,path] of [parked,active].entries()){
  await mkdir(join(path,'.git'),{recursive:true});
  await writeFile(join(path,'.git','HEAD'),'ref: refs/heads/coffee/'+index+'\n');
  await writeFile(join(path,'.git','config'),'[remote "origin"]\n\turl = '+projects[index].repoUrl+'\n');
  await writeFile(join(path,'draft.txt'),'keep-'+index);
 }
 const taskRoot=join(root,'future','task');
 const now=new Date().toISOString();
 const original:Conversation={
  id:'task',taskRoot,cwd:join(taskRoot,'workspace'),createdAt:now,workspaceKind:'project',archived:false,
  projectId:'second',githubAccountId:'current',startBranch:'feature',branch:'coffee/1',repositoryRevision:5,
  rootReservation:{dev:0,ino:0},repositories:{activeKey:key,slots:[
   {key:'primary',projectId:'main',lastUsedAt:now,branch:'coffee/0',baseBranch:'main',parked:{startSha:'a'.repeat(40),githubAccountId:'retired',syncError:'private'}},
   {key,projectId:'second',branch:'coffee/1',baseBranch:'feature',lastUsedAt:now},
  ]},
 };
 const ws={list:async()=>({projects}),lookup:async()=>({...original,repositoryRevision:8})} as unknown as Workspaces;
 return {root,active,parked,projects,original,ws,prepare:()=>restoreTaskRepositories(ws,original,root)};
}

it('retains active/parked identities, baseline, monotonic revision and only current project authority',async()=>{
 const f=await fixture(),selection=await f.prepare();
 expect(selection.repositoryRevision).toBe(9);
 expect(selection.repositories?.activeKey).toBe(key);
 expect(selection.repositories?.slots[1].baseBranch).toBe('feature');
 expect(selection.repositories?.slots[0].parked).toEqual({startSha:'a'.repeat(40)});
 expect(selection.githubAccountId).toBe('current');
 const task={...f.original,...selection};
 const {dev,ino}=await lstat(f.root);
 bindRestoredRepositoryRoot(task,f.original,[{target:task.taskRoot!,dev,ino,phase:'task'}]);
 expect(task.rootReservation).toEqual({dev,ino});
 const paths=taskRepositoryPaths(task);
 expect(paths.map(r=>r.cwd)).toEqual([join(f.original.taskRoot!,'repositories','primary'),f.original.cwd]);
 expect(await readFile(join(f.parked,'draft.txt'),'utf8')).toBe('keep-0');
 expect(await readFile(join(f.active,'draft.txt'),'utf8')).toBe('keep-1');
});

it.each(['missing','unknown','moved','mismatch','inflight','duplicate','path','binding','head','project','config','overflow','linked'])('refuses %s repository snapshots before publishing anything',async kind=>{
 const f=await fixture(),slots=f.original.repositories!.slots;
 if(kind==='missing')await rm(f.parked,{recursive:true});
 if(kind==='unknown')await mkdir(join(f.root,'repositories','unmanaged'));
 if(kind==='moved')await rename(f.parked,join(f.root,'repositories',key));
 if(kind==='mismatch')f.original.projectId='main';
 if(kind==='inflight')await writeFile(join(f.root,'repositories','.switch.json'),'{}');
 if(kind==='duplicate')slots.push({...slots[1]});
 if(kind==='path')slots[0].key='../workspace';
 if(kind==='binding')f.projects[1].githubAccountId='rotated';
 if(kind==='head')await writeFile(join(f.active,'.git','HEAD'),'ref: refs/heads/wrong\n');
 if(kind==='project')f.projects.shift();
 if(kind==='config')await writeFile(join(f.parked,'.git','config'),'[remote "origin"]\n url = https://example.invalid/other.git\n');
 if(kind==='overflow')f.original.repositoryRevision=Number.MAX_SAFE_INTEGER;
 if(kind==='linked'){
  await rename(f.parked,join(f.root,'external'));
  await symlink(join(f.root,'external'),f.parked,process.platform==='win32'?'junction':'dir');
 }
 await expect(f.prepare()).rejects.toThrow(/Recovery refused: repository_/);
 expect(await readFile(join(f.active,'draft.txt'),'utf8')).toBe('keep-1');
 expect(await readdir(f.root)).not.toContain('future');
});

it('leaves old single-checkout captures alone and refuses a silent multi-checkout downgrade',async()=>{
 const f=await fixture(),older={...f.original,repositories:undefined,repositoryRevision:undefined};
 await expect(restoreTaskRepositories(f.ws,older,f.root)).rejects.toThrow('repository_downgrade');
 const ws={lookup:async()=>undefined} as unknown as Workspaces;
 expect(await restoreTaskRepositories(ws,older,f.root)).toEqual({});
 expect((await restoreTaskRepositories({...f.ws,lookup:async()=>undefined} as Workspaces,f.original,f.root)).repositoryRevision).toBe(6);
});

it('keeps mixed-engine projections identical until one task directory has been selected',async()=>{
 const a=await fixture(),b=await fixture();
 const projected=await Promise.all([a.root,b.root].map(dir=>restoreTaskRepositories(a.ws,a.original,dir)));
 expect(projected[0]).toEqual(projected[1]);
 expect(projected[0]).not.toHaveProperty('rootReservation');
 const task={...a.original,...projected[0]};
 const action={target:task.taskRoot!,phase:'task' as const,dev:12,ino:34};
 expect(()=>bindRestoredRepositoryRoot(task,a.original,[action,action])).toThrow('repository_target');
 expect(()=>bindRestoredRepositoryRoot(task,a.original,[{...action,target:'other'}])).toThrow('repository_target');
 expect(()=>bindRestoredRepositoryRoot(task,{...a.original,repositoryRevision:9},[action])).toThrow('repository_revision');
 expect(()=>bindRestoredRepositoryRoot({...task,repositories:undefined},a.original,[action])).toThrow('repository_downgrade');
 bindRestoredRepositoryRoot(task,a.original,[action]);
 expect(task.rootReservation).toEqual({dev:12,ino:34});
});
