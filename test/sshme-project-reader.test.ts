import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {RunnerManager} from '../src/host/runners.js';
import {runRunner,type RunnerOperation} from '../src/host/runner-ssh.js';
import {stageProjectInputs} from '../src/host/tool-registry/project-inputs.js';

vi.mock('../src/host/runner-ssh.js',()=>({runRunner:vi.fn()}));
const roots:string[]=[];
const io=vi.mocked(runRunner);
afterEach(async()=>{
 io.mockReset();
 for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
});
const hash=(data:string)=>createHash('sha256').update(data).digest('hex');
async function fixture(project:boolean){
 const root=await mkdtemp(join(tmpdir(),'sshme-project-'));
 roots.push(root);
 const current={work:true,workspace:hash(JSON.stringify('/host')),generation:'c'.repeat(64)};
 const manager=new RunnerManager(root,'sshme');
 const personal=manager.forConversation('work',async()=>current);
 const login={name:'personal',host:'home.invalid',port:22,username:'owner',workdir:'/source',platform:'linux',password:'fixture-only'};
 io.mockResolvedValue({code:0,stdout:'coffee-runner-ready',stderr:''});
 const {runner,sessionRevision}=await personal.handle({action:'save',runner:login,continuous:true}) as any;
 const first=await personal.handle({action:'sshme',id:runner.id,sessionRevision,multiResource:true,
  request:'open',resumable:true,...(project?{projectDirectory:'/source'}:{})}) as any;
 const active=await manager.assistance('work','open',first.requestId);
 io.mockClear();
 return {manager,personal,current,active,first};
}

it('requires an active personal project and never exports a tool or desktop grant to a temporary test',async()=>{
 const fileOnly=await fixture(false);
 expect(await fileOnly.manager.projectReader('work','/host',fileOnly.first.relation)).toBeUndefined();
 const {manager,personal,active,first}=await fixture(true);
 expect(await manager.projectReader('other','/host',first.relation)).toBeUndefined();
 expect(await manager.projectReader('work','/different',first.relation)).toBeUndefined();
 const reader=await manager.projectReader('work','/host',first.relation);
 expect(reader?.runner.workdir).toBe('/source');
 expect(reader).not.toHaveProperty('withConnection');
 expect(reader).not.toHaveProperty('assistanceGrant');
 expect(await reader?.valid()).toBe(true);
 for(const operation of [
  {kind:'exec',command:'not an input probe'},
  {kind:'download',remote:'/source/a.ts',local:'/outside',singleFile:true},
  {kind:'upload',remote:'/source/a.ts',local:'/outside'}
 ] as RunnerOperation[])await expect(reader!.runner.run(operation)).rejects.toThrow('project_read_only');
 expect(io).not.toHaveBeenCalled();
 expect(await active?.valid()).toBe(true);
 active?.endPersonalTurn?.();
 expect(await reader?.valid()).toBe(true);
 await personal.handle({action:'end_sshme',continuation:first.continuation});
 expect(await reader?.valid()).toBe(false);
 expect(await manager.projectReader('work','/host',first.relation)).toBeUndefined();
});

it('allows only a checked input probe and its one matching download, even during concurrent revocation',async()=>{
 const {manager,personal,first}=await fixture(true);
 const reader=await manager.projectReader('work','/host',first.relation);
 const bytes='dirty';
 const observed:RunnerOperation[]=[];
 io.mockImplementation(async(row,password,_known,op)=>{
  expect(row.workdir).toBe('/source');
  expect(password).toBe('fixture-only');
  observed.push(op);
  if(op.kind==='exec'){
   expect(op.command).toContain('/source/app.ts');
   return {code:0,stdout:hash(bytes)+' '+bytes.length+' 0',stderr:''};
  }
  if(op.kind!=='download'||op.singleFile!==true||op.remote!=='/source/app.ts')throw Error('unexpected transport');
  await writeFile(op.local,bytes,{flag:'wx'});
  return {code:0,stdout:'',stderr:''};
 });
 const received=vi.fn(async()=>({code:1,stdout:'',stderr:'intentional target rejection'}));
 const stage=()=>stageProjectInputs({workspace:'/host',source:reader,inputs:['app.ts'],signal:new AbortController().signal,
  target:{windows:false,runner:{workdir:'',run:received}},operationId:randomUUID()});
 await expect(stage()).rejects.toThrow('project_transfer_failed');
 expect(observed.map(item=>item.kind)).toEqual(['exec','download']);
 expect(received).toHaveBeenCalledTimes(1);
 for(const op of observed)await expect(reader!.runner.run(op)).rejects.toThrow('project_read_only');
 io.mockImplementationOnce(async()=>{
  await personal.handle({action:'end_sshme',continuation:first.continuation});
  return {code:0,stdout:hash(bytes)+' '+bytes.length+' 0',stderr:''};
 });
 await expect(stage()).rejects.toThrow('project_transfer_failed');
 expect(io).toHaveBeenCalledTimes(3);
 expect(received).toHaveBeenCalledTimes(1);
});

it.each(['before upload','before unpack'])('revokes the project after download %s but still releases the target directory',async phase=>{
 const {manager,personal,first}=await fixture(true);
 const reader=await manager.projectReader('work','/host',first.relation);
 const bytes='dirty';
 io.mockImplementation(async(_row,_password,_known,op)=>{
  if(op.kind==='exec')return {code:0,stdout:hash(bytes)+' '+bytes.length+' 0',stderr:''};
  if(op.kind!=='download')throw Error('unexpected source operation');
  await writeFile(op.local,bytes,{flag:'wx'});
  return {code:0,stdout:'',stderr:''};
 });
 const sent:string[]=[];
 const end=()=>personal.handle({action:'end_sshme',continuation:first.continuation});
 const receive=async(op:RunnerOperation)=>{
  let stdout='';
  if(op.kind==='upload'){
   sent.push('upload');
   if(phase==='before unpack')await end();
  }else if(op.kind==='exec'&&op.command.includes('mkdir "$b"')){
   sent.push('create');
   stdout='/home/test/'+/coffee-input-[0-9a-f-]+/.exec(op.command)![0];
   if(phase==='before upload')await end();
  }else if(op.kind==='exec'&&op.command.includes('-delete'))sent.push('cleanup');
  else sent.push('unpack');
  return {code:0,stdout,stderr:''};
 };
 await expect(stageProjectInputs({workspace:'/host',source:reader,inputs:['app.ts'],signal:new AbortController().signal,
  target:{windows:false,runner:{workdir:'',run:receive}},operationId:randomUUID()})).rejects.toThrow('project_connection_unavailable');
 expect(io).toHaveBeenCalledTimes(2);
 expect(sent).toEqual(phase==='before upload'?['create','cleanup']:['create','upload','cleanup']);
});
