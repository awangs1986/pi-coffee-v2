import {spawnSync} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterEach,beforeEach,expect,it} from 'vitest';

// Exercise the same emitted CLI as usage.command. An empty PATH and a nonexistent
// runner ID on all transport commands keep even an unpatched build offline.
const cli=resolve('dist/src/host/runner-cli.js');
let root:string,config:string;
beforeEach(async()=>{
 root=await mkdtemp(join(tmpdir(),'coffee-runner-cli-'));
 config=join(root,'runners.json');
 await writeFile(config,JSON.stringify({version:1,runners:[{
  id:'saved',name:'operator-fixture',host:'synthetic.invalid',port:22,username:'fixture',
  platform:'windows',workdir:'',credentialFile:join(root,'private-location')
 }]}));
});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});

function run(env:Record<string,string>,args:string[]){
 const result=spawnSync(process.execPath,[cli,'--config',config,...args],{
  cwd:root,env:{PATH:root,HOME:root,...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{}),...env},
  encoding:'utf8',timeout:8000
 });
 expect(result.error).toBeUndefined();
 return result;
}
const actions=[
 ['list'],['exec','missing','--env','windows','--','private-command'],
 ['exec','missing','--env','wsl','--','private-command'],
 ['upload','missing','local-fixture','/remote-fixture'],['download','missing','/remote-fixture','local-fixture']
];
it.each(['chat','work'])('denies all direct configuration operations for managed %s without disclosing input',async mode=>{
 const before=await readFile(config,'utf8');
 for(const args of actions){
  const result=run({PI_COFFEE_INITIAL_MODE:mode},args);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('managed_runner_cli_denied');
  expect(result.stderr).not.toMatch(/synthetic|fixture|private-|runners\.json|Unknown runner/);
  if(mode==='chat'){
   expect(result.stderr).toContain('PI_COFFEE_ASSIST_CLI');
   expect(result.stderr).toContain('/sshme');
   expect(result.stderr).not.toContain('Coffee Tools');
  }else{
   expect(result.stderr).toContain('Coffee Tools');
   expect(result.stderr).not.toContain('PI_COFFEE_ASSIST_CLI');
  }
 }
 expect(await readFile(config,'utf8')).toBe(before);
},20000);

it.each([
 ['PI_COFFEE_INITIAL_MODE',''],['PI_COFFEE_DATA_ROOT','task-root'],['PI_COFFEE_WORKSPACE_CWD','workspace'],
 ['PI_COFFEE_TASK_REPOSITORIES','[]'],['PI_COFFEE_ROOT_SESSION','session'],
 ['PI_SUBAGENTS_TEMP_ROOT','/task/artifacts/subagent-runs'],['PI_COFFEE_DISPATCH_CONTROL','private-token'],
 ['PI_COFFEE_ASSIST_CLI','private-cli'],['PI_COFFEE_ASSIST_TOKEN','private-token'],['PI_COFFEE_ASSIST_URL','private-url'],
 ['COFFEE_TOOLS_URL','private-url'],['COFFEE_TOOLS_TOKEN','private-token'],['PI_COFFEE_PEER_CLI','private-cli']
])('rejects inherited %s before parsing even a broken configuration',async(key,value)=>{
 await writeFile(config,'not valid json');
 const result=run({[key]:value},['list']);
 expect(result.status).toBe(1);
 expect(result.stdout).toBe('');
 expect(result.stderr).toContain('managed_runner_cli_denied');
 expect(result.stderr).not.toMatch(/json|private-|workspace|task-root/);
 if(key.startsWith('PI_COFFEE_ASSIST_'))expect(result.stderr).not.toContain('Coffee Tools');
 if(key.startsWith('COFFEE_TOOLS_'))expect(result.stderr).not.toContain('PI_COFFEE_ASSIST_CLI');
});

it('keeps the independent operator CLI usable without treating generic native CLI or installation settings as a task',()=>{
 const env={CODEX_HOME:root,PI_CODING_AGENT_DIR:root,PI_SUBAGENTS_TEMP_ROOT:join(root,'other'),
  PI_COFFEE_WORKDIR:root,PI_COFFEE_SESSION_DIR:root,PI_COFFEE_MISHU:'off'};
 const result=run(env,['list']);
 expect(result.status).toBe(0);
 expect(JSON.parse(result.stdout)).toMatchObject({runners:[{name:'operator-fixture',host:'synthetic.invalid',hasPassword:true}]});
 expect(result.stdout).not.toContain('private-location');
 expect(run(env,['exec','missing','--','never-dispatched']).stderr).toContain('Unknown runner');
});
