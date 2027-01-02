import {afterEach,beforeEach,expect,it} from 'vitest';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {copyFile,link,mkdir,mkdtemp,readFile,readdir,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {RunnerOperation} from '../src/host/runner-ssh.js';
import {stageProjectInputs} from '../src/host/tool-registry/project-inputs.js';

const exec=promisify(execFile);
let root:string,workspace:string,remote:string,controller:AbortController;
beforeEach(async()=>{
 root=await mkdtemp(join(tmpdir(),'input-case-'));
 workspace=join(root,'working tree');remote=join(root,'remote home');
 await mkdir(workspace);await mkdir(remote);
 controller=new AbortController();
});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});

function endpoint(home:string,hook?:(op:RunnerOperation)=>Promise<void>){
 const received:RunnerOperation[]=[];
 return {received,windows:false,valid:async()=>true,runner:{workdir:home,run:async(op:RunnerOperation)=>{
  received.push(op);
  if(op.kind==='exec'){
   await hook?.(op);
   try{
    const {stdout,stderr}=await exec('/bin/sh',['-c',op.command],{env:{PATH:'/usr/bin:/bin',HOME:home},cwd:home,signal:op.signal});
    return {code:0,stdout,stderr};
   }catch{return {code:1,stdout:'',stderr:'synthetic_private_error'};}
  }
  if(op.kind==='upload'||op.kind==='download'){
   expect(op.singleFile).toBe(true);
   const [from,to]=op.kind==='upload'?[op.local,op.remote]:[op.remote,op.local];
   await copyFile(from,to);
   await hook?.(op);
   return {code:0,stdout:'',stderr:''};
  }
  throw Error('unexpected operation');
 }}};
}
const base=()=>({workspace,signal:controller.signal,operationId:randomUUID()});
const run=(target:ReturnType<typeof endpoint>,command:string)=>target.runner.run({kind:'exec',command});

it('stages the selected dirty bytes once, excludes unrelated files and isolates concurrent operations',async()=>{
 await mkdir(join(workspace,'src'));
 await writeFile(join(workspace,'src','untitled one.ts'),'dirty');
 await writeFile(join(workspace,'package.json'),'{}');
 await writeFile(join(workspace,'.env'),'private');
 const target=endpoint(remote),inputs=['src/untitled one.ts','package.json'];
 const first=await stageProjectInputs({...base(),inputs,target});
 expect(target.received.filter(op=>op.kind==='upload')).toHaveLength(1);
 await writeFile(join(workspace,inputs[0]),'second');
 const other=await stageProjectInputs({...base(),inputs,target});
 expect(first.digest).toMatch(/^[a-f0-9]{64}$/);expect(other.digest).not.toBe(first.digest);
 expect(await run(target,first.command("test ! -e .env && cat 'src/untitled one.ts'"))).toMatchObject({code:0,stdout:'dirty'});
 const second=other.command("cat 'src/untitled one.ts'");
 await first.cleanup();await first.cleanup();
 expect((await run(target,second)).stdout).toBe('second');
 await other.cleanup();
 expect(await readdir(remote)).toEqual([]);
});

it('takes an SSHME working copy including uncommitted content instead of a same-named Host file',async()=>{
 const personal=join(root,'my project');
 await mkdir(personal);
 await writeFile(join(personal,'main.js'),'personal');
 await writeFile(join(workspace,'main.js'),'wrong');
 const source=endpoint(personal),target=endpoint(remote);
 const staged=await stageProjectInputs({...base(),source,target,inputs:['main.js']});
 expect(source.received.filter(op=>op.kind==='download')).toHaveLength(1);
 expect((await run(target,staged.command('cat main.js'))).stdout).toBe('personal');
 await staged.cleanup();
 expect(await readdir(personal)).toEqual(['main.js']);
});

it.each(['../x','/absolute','C:/other','src//x','a/.env','.ssh/id_rsa','private.key','con.txt',
 'secret.json','credentials.txt','auth.json','token.env','node_modules/pkg/main.js','a;exit','a:b','x\\..\\y'])(
 'rejects invalid or sensitive input %s before any remote step',async path=>{
 const target=endpoint(remote);
 await expect(stageProjectInputs({...base(),inputs:[path],target})).rejects.toThrow();
 expect(target.received).toEqual([]);
});
it('rejects directories, links, credential content, oversized files and ambiguous paths before publishing',async()=>{
 const target=endpoint(remote);
 await writeFile(join(workspace,'one'),'source');
 await link(join(workspace,'one'),join(workspace,'two'));
 await symlink(remote,join(workspace,'linked'));
 await symlink(join(workspace,'one'),join(workspace,'alias'));
 await writeFile(join(workspace,'config.json'),'{"password":"synthetic-only"}');
 await writeFile(join(workspace,'binary'),Buffer.from([1,0,2]));
 await writeFile(join(workspace,'huge.txt'),Buffer.alloc(8388609,65));
 for(const inputs of [[],['one'],['alias'],['linked/file'],['config.json'],['binary'],['huge.txt'],
    ['one','One'],['src','src/index.ts'],Array.from({length:33},(_,i)=>String(i))]){
  await expect(stageProjectInputs({...base(),inputs,target})).rejects.toThrow();
 }
 expect(target.received).toEqual([]);
});

it.each(['download','upload'])('refuses altered %s bytes and cleans only this operation',async phase=>{
 await writeFile(join(workspace,'app.ts'),'original');
 await writeFile(join(remote,'untouched'),'sentinel');
 const corrupt=async(op:RunnerOperation)=>{
  if(op.kind===phase&&(op.kind==='download'||op.kind==='upload'))await writeFile(op.kind==='download'?op.local:op.remote,'changed');
 };
 const source=endpoint(workspace,corrupt),target=endpoint(remote,corrupt);
 await expect(stageProjectInputs({...base(),source,target,inputs:['app.ts']})).rejects.toThrow();
 expect(await readdir(remote)).toEqual(['untouched']);
 expect((await readFile(join(workspace,'app.ts'),'utf8'))).toBe('original');
});

it('does not run the requested program if a delivered file changes before execution',async()=>{
 await writeFile(join(workspace,'app.ts'),'original');
 const target=endpoint(remote);
 const result=await stageProjectInputs({...base(),target,inputs:['app.ts']});
 const packet=target.received.find(op=>op.kind==='upload');
 if(packet?.kind!=='upload')throw Error('missing upload');
 await writeFile(join(dirname(packet.remote),'tree','app.ts'),'changed');
 expect((await run(target,result.command('echo should-not-run'))).code).not.toBe(0);
 await result.cleanup();
});

it('rejects a remote source symlink, a relative project directory or cancellation without touching the target',async()=>{
 const target=endpoint(remote),source=endpoint(workspace);
 await symlink('/etc/hosts',join(workspace,'example'));
 await expect(stageProjectInputs({...base(),source,target,inputs:['example']})).rejects.toThrow();
 source.runner.workdir='relative';
 const calls=source.received.length;
 await expect(stageProjectInputs({...base(),source,target,inputs:['example']})).rejects.toThrow();
 controller.abort();
 await expect(stageProjectInputs({...base(),target,inputs:['example']})).rejects.toThrow();
 expect(source.received).toHaveLength(calls);
 expect(target.received).toEqual([]);
});

it('retains unowned data, rejects a replaced stage marker and never retries cleanup',async()=>{
 await writeFile(join(workspace,'app.ts'),'original');
 const target=endpoint(remote);
 const result=await stageProjectInputs({...base(),target,inputs:['app.ts']});
 const packet=target.received.find(op=>op.kind==='upload');
 if(packet?.kind!=='upload')throw Error('missing upload');
 const root=dirname(packet.remote);
 await writeFile(join(root,'owner'),'changed');
 await expect(result.cleanup()).rejects.toThrow();
 const requests=target.received.length;
 await expect(result.cleanup()).rejects.toThrow();
 expect(target.received).toHaveLength(requests);
 expect((await readFile(join(root,'tree','app.ts'),'utf8'))).toBe('original');
 expect(()=>result.command('test')).toThrow();
});

it('a cancelled transfer cannot invoke the project and cleanup cannot follow links created by a test',async()=>{
 await writeFile(join(workspace,'app.ts'),'original');
 const cancel=endpoint(remote,async op=>{if(op.kind==='upload')controller.abort();});
 await expect(stageProjectInputs({...base(),target:cancel,inputs:['app.ts']})).rejects.toThrow();
 expect(await readdir(remote)).toEqual([]);
 controller=new AbortController();
 const target=endpoint(remote);
 const staged=await stageProjectInputs({...base(),target,inputs:['app.ts']});
 const packet=target.received.find(op=>op.kind==='upload');
 if(packet?.kind!=='upload')throw Error('missing upload');
 await symlink(workspace,join(dirname(packet.remote),'tree','unexpected'));
 await staged.cleanup();
 expect((await readFile(join(workspace,'app.ts'),'utf8'))).toBe('original');
 expect(await readdir(remote)).toEqual([]);
});

it('generates a Windows target command with a private transfer path and a verified working directory',async()=>{
 await writeFile(join(workspace,'project.ts'),'source marker');
 const commands:string[]=[],uploads:string[]=[];
 const target={windows:true,runner:{workdir:'',run:async(op:RunnerOperation)=>{
  if(op.kind==='upload'){
   expect(op.singleFile).toBe(true);
   uploads.push(op.remote);
   return {code:0,stdout:'',stderr:''};
  }
  if(op.kind!=='exec')throw Error('unexpected');
  expect(op.environment).toBe('windows');
  commands.push(op.command);
  const dir=/coffee-input-[0-9a-f-]+/.exec(op.command)?.[0];
  const expected=/Write-Output '([a-f0-9]{64})'/.exec(op.command)?.[1];
  const stdout=op.command.includes('Write-Output $b')?'C:/Users/Test User/AppData/Local/'+dir:expected??'';
  return {code:0,stdout,stderr:''};
 }}};
 const staged=await stageProjectInputs({...base(),target,inputs:['project.ts']});
 const cmd=staged.command('Write-Output ok');
 expect(uploads).toHaveLength(1);
 expect(uploads[0]).toMatch(/^C:\/Users\/Test User\/AppData\/Local\/coffee-input-[0-9a-f-]+\/payload\.tar$/);
 expect(cmd).toContain(staged.digest);
 expect(cmd).toContain('Set-Location -LiteralPath $t -ErrorAction Stop\nWrite-Output ok');
 expect(commands[1]).toContain('tar.exe');
 await staged.cleanup();
 expect(commands.at(-1)).toContain('ReparsePoint');
 expect(JSON.stringify(commands)).not.toContain('source marker');
});

it('keeps internal transfer paths and checksums intact with a short credential but filters tool output',async()=>{
 const {TemporaryRunners}=await import('../src/host/tool-registry/temporary.js');
 const {RunnerManager}=await import('../src/host/runners.js');
 const temporary=new TemporaryRunners(),fake=endpoint(remote);
 temporary.run=async(_row,_secret,_known,op)=>fake.runner.run(op);
 const ticket=temporary.prepare('owner','task','generation','test',
  [{host:'test.invalid',username:'runner',password:'e',platform:'linux',port:22}]);
 const [{target}]=await temporary.claim('owner','task','generation','test',ticket.requestId,new RunnerManager(root));
 await writeFile(join(workspace,'main.js'),'echo');
 const staged=await stageProjectInputs({...base(),inputs:['main.js'],target});
 const result=await target.runner.run({kind:'exec',command:staged.command('cat main.js; printf e >&2')});
 expect(result).toMatchObject({code:0,stdout:'[redacted]cho',stderr:'[redacted]'});
 await staged.cleanup();
 expect(await readdir(remote)).toEqual([]);
});
