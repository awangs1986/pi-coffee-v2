import {expect,onTestFinished,vi} from 'vitest';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {delimiter,join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {RunnerManager} from '../../src/host/runners.js';
import type {CoffeeEndpoint} from '../../src/host/tool-registry/client.js';

type Platform='windows'|'linux';
type Call=(tool:'search'|'exec',args:object)=>Promise<any>;
export const ordinary='HI，日志取到了吗？';

// Real Host settings and receipt store. Two managed SSH test receivers
// identify themselves by pinned address. A third serves personal logs.
export async function workContinuity(base:string,conversationId:string,dir:string,personal:RunnerManager,endpoint:CoffeeEndpoint){
 const bin=join(dir,'receiver'),log=join(dir,'accepted');
 await mkdir(bin);
 await writeFile(join(bin,'ssh'),'#!'+process.execPath+'\n'+`
 const address=process.argv.at(-2),command=process.argv.at(-1);
 const label={'192.0.2.51':'windows','192.0.2.54':'linux'}[address]??'unexpected';
 require('node:fs').appendFileSync(${JSON.stringify(log)},label+'\\n');
 if(command.includes('drop-reply'))process.exit(255);
 const encoded=command.match(/-EncodedCommand ([A-Za-z0-9+/=]+)/);
 const script=encoded?Buffer.from(encoded[1],'base64').toString('utf16le'):command;
 const marker=script.match(/coffee-[0-9a-f]{32}:started/);
 if(marker)console.log(marker[0]);
 console.log(label+'\\nCOFFEE_TEST_CASE_STARTED_V1');
 `,{mode:0o700});
 vi.stubEnv('PATH',bin+delimiter+process.env.PATH);
 onTestFinished(()=>vi.unstubAllEnvs());
 const api=async(action:string,body:object={})=>{
  const response=await fetch(base+'/api/runners',{method:'POST',headers:{authorization:'Bearer fixture'},
   body:JSON.stringify({action,conversationId,...body})});
  expect(response.status,action).toBe(200);
  return response.json() as Promise<any>;
 };
 const scope='conversation';
 const select=async(platform:Platform,target:string)=>{
  const {editToken,testChoices}=await api('connection_settings');
  expect(await api('select_target',{editToken,version:testChoices.version,choice:{action:'set',scope,platform,target}}))
   .toMatchObject({status:'verified',dispatch:'not_sent',platform,target});
 };
 const targets={} as Record<Platform,string>;
 for(const platform of ['windows','linux'] as const){
  const {editToken}=await api('connection_settings');
  await api('add_connection',{scope,editToken,connection:{name:platform,platform,username:'fixture',port:22,
   host:platform==='windows'?'192.0.2.51':'192.0.2.54',keyOnly:true}});
  const {connections}=await api('connection_settings');
  targets[platform]=connections.find((row:any)=>row.platform===platform).target;
  await select(platform,targets[platform]);
 }
 const logs:string[]=[],release=Promise.withResolvers<void>();
 personal.run=async(id,op)=>{
  if(op.kind==='test')return {code:0,stdout:'coffee-runner-ready',stderr:''};
  if(op.kind!=='exec')throw Error('unexpected personal operation');
  logs.push(id+' '+op.command);
  await release.promise;
  return {code:0,stdout:'personal log',stderr:''};
 };
 const job='core',linux={job,platform:'linux',intent:'test'};
 const status=async(operationId?:string)=>{
  const {url,token}=endpoint.workStatus!;
  const res=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+token},
   body:JSON.stringify({origin:targets.linux,...linux,operationId})});
  return res.json() as Promise<any>;
 };
 let lost:{workRef:string;operationId:string};
 const step=async(n:number,call:Call,personalId:string,interrupt:()=>Promise<void>)=>{
  const test=async(platform:Platform,command:string)=>{
   const search=await call('search',{query:'runner.exec',intent:'test',platform,job,...(n?{resume:'auto'}:{})});
   const match=search.matches?.[0];
   expect(match??search.reason).toMatchObject({target:targets[platform],selection:'conversation',locked:true});
   const result=await call('exec',{handle:match.handle,arguments:{command,environment:platform==='linux'?'posix':'windows'}});
   if(command==='drop-reply'){
    expect(result).toMatchObject({dispatch:'unknown',workRef:expect.any(String),operationId:expect.any(String)});
    lost=result;
    return;
   }
   expect(result.replay,platform+' reused a settled test').not.toBe(true);
   expect(result.reason??result.status,platform+' '+command).toBe('verified');
   expect(result).toMatchObject({dispatch:'sent',target:targets[platform],testStarted:true,stdout:platform+'\nCOFFEE_TEST_CASE_STARTED_V1\n'});
  };
  if(n===0){
   await test('windows','smoke-win');
   await test('linux','smoke-linux');
   const {matches}=await call('search',{query:'runner.exec',origin:'sshme',intent:'assist'});
   const command='Get-Content -LiteralPath C:\\Logs\\app.log -Tail 5';
   const pending=call('exec',{handle:matches[0].handle,arguments:{command,environment:'windows'}});
   try{
    await expect.poll(()=>logs.length,{timeout:5000,interval:20}).toBe(1);
    await interrupt();
   }finally{release.resolve();}
   expect(await pending).toMatchObject({origin:'sshme',dispatch:'sent',stdout:'personal log'});
   expect(logs).toEqual([personalId+' '+command]);
  }else if(n===1)await test('windows','smoke-win');
  else if(n===2){
   // No tool call was submitted for this new independent operation.
   // Recheck the same login through the separate Host lifecycle listener.
   const route=await status();
   expect(route).toMatchObject({status:'observed',origin:targets.linux,address:'192.0.2.54',login:'independent_required'});
   await promisify(execFile)(join(bin,'ssh'),['--',route.address,'independent-read']);
   await test('linux','smoke-linux');
   await test('linux','drop-reply');
  }else{
   // A new Linux job can use the Windows machine's WSL. It cannot
   // inherit or replay the original Linux command after the switch.
   await select('linux',targets.windows);
   const {workRef,operationId}=lost;
   expect(await status(operationId)).toMatchObject({origin:targets.linux,reason:'reconcile_required',operationId,workRef,canReplay:false});
   expect(await call('search',{query:'runner.exec',resume:workRef})).toMatchObject({
    matches:[],reason:'reconcile_required',operationId,workRef,dispatch:'not_sent'});
   const fresh=await call('search',{query:'runner.exec',...linux,job:'next'});
   expect(fresh.matches[0]).toMatchObject({selection:'conversation',target:targets.windows});
   expect((await readFile(log,'utf8')).trim().split('\n')).toEqual(['windows','linux','windows','linux','linux','linux']);
   expect(logs).toHaveLength(1);
  }
 };
 return {step};
}
