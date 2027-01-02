import {it,vi,expect} from 'vitest';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdir,mkdtemp,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {RunnerManager} from '../src/host/runners.js';
import {TemporaryRunners} from '../src/host/tool-registry/temporary.js';
import {runnerCapabilities,targetId} from '../src/host/tool-registry/runner.js';
import type {RunnerOperation} from '../src/host/runner-ssh.js';
import {runRunner} from '../src/host/runner-ssh.js';

vi.mock('node:dns/promises',async original=>({...await original<typeof import('node:dns/promises')>(),lookup:vi.fn()}));
it.each([
 ['PI_COFFEE_PUBLIC_URL','https://web.invalid:9000/coffee','192.0.2.51','local_target'],
 ['PI_COFFEE_HOST_URL','wss://host.invalid:8788/host','192.0.2.52','local_target'],
 ['PI_COFFEE_HOST_BIND','2001:db8::70','2001:0db8:0:0:0:0:0:70','local_target'],
 ['PI_COFFEE_WEB_BIND','192.0.2.54','192.0.2.54','local_target'],
 ['PI_COFFEE_PUBLIC_URL','https://unresolved.invalid','192.0.2.55','testing_policy_unknown'],
 ['PI_COFFEE_HOST_URL','wss://host.invalid/host','192.0.2.80','allowed'],
])('checks a managed SSH alias against %s=%s before starting a process',async(name,value,address,result)=>{
 const root=await mkdtemp(join(tmpdir(),'work-production-'));
 const marker=join(root,'dispatch');
 const row={id:'fixture',name:'test',host:'build.invalid',username:'test',port:22,platform:'linux' as const,workdir:''};
 try{
  await writeFile(join(root,'ssh'),'#!'+process.execPath+'\nrequire("node:fs").writeFileSync('+JSON.stringify(marker)+',process.argv.at(-2))',{mode:0o700});
  vi.stubEnv('PATH',root);vi.stubEnv(name,value);
  vi.mocked(lookup).mockImplementation(async (host:string,options:any)=>{
   if(host==='build.invalid')return {address,family:address.includes(':')?6:4};
   if(!options?.all||!['web.invalid','host.invalid'].includes(host))throw Error('no fixture address');
   return [{address:'192.0.2.50',family:4},{address:host==='web.invalid'?'192.0.2.51':'192.0.2.52',family:4}];
  });
  const send=runRunner(row,undefined,join(root,'known'),{kind:'exec',command:'fixture'},{row,current:async()=>true});
  if(result==='allowed')await expect(send).resolves.toMatchObject({code:0});
  else await expect(send).rejects.toThrow(result);
  expect(await readFile(marker,'utf8').catch(()=>'' )).toBe(result==='allowed'?address:'');
 }finally{
  vi.unstubAllEnvs();vi.mocked(lookup).mockReset();
  await rm(root,{recursive:true,force:true});
 }
});

it.each(['remove','rotate','pause','end','active'] as const)('rechecks the saved endpoint after DNS and pins the original host key (%s)',async event=>{
 const dir=await mkdtemp(join(tmpdir(),'work-dispatch-'));
 const log=join(dir,'sent'),bin=join(dir,'bin');
 const store=new RunnerManager(join(dir,'personal'),'sshme').forConversation('work').connections;
 const manager=new RunnerManager(join(dir,'dedicated'));
 const project='ac'.repeat(32),temporary=new TemporaryRunners();
 const answer=Promise.withResolvers<any>(),asked=Promise.withResolvers<void>();
 vi.mocked(lookup).mockImplementationOnce(()=>{asked.resolve();return answer.promise;});
 try{
  await mkdir(bin);
  const program='#!'+process.execPath+'\nrequire("node:fs").writeFileSync('+JSON.stringify(log)+',JSON.stringify(process.argv.slice(2))); console.log("ok")';
  await writeFile(join(bin,'ssh'),program,{mode:0o700});
  vi.stubEnv('PATH',bin);
  let active=true;
  const submit=async(secret?:string)=>{
   const item={host:'build.test',username:'runner',platform:'linux',port:2244,password:secret};
   const ticket=temporary.prepare('owner','work','short','check',[item],[],await store.snapshot(project));
   return (await temporary.claim('owner','work','short','check',ticket.requestId,manager,[],
    {connections:store,project,current:()=>true}))[0];
  };
  const {target}=await submit();
  const attempt=target.runner.run({kind:'exec',command:'echo marker'},async()=>active&&await target.valid()).then(()=>true,()=>false);
  await asked.promise;
  if(event==='remove')await store.forget(project,(await store.snapshot(project)).rows[0].target);
  if(event==='rotate')await submit('synthetic-change');
  if(event==='pause'){
   await mkdir(manager.root,{recursive:true});
   await writeFile(join(manager.root,'testing-policy.json'),JSON.stringify({version:1,pause:'all'}));
  }
  if(event==='end')active=false;
  answer.resolve({address:'192.0.2.145',family:4});
  expect(await attempt).toBe(event==='active');
  const sent=await readFile(log,'utf8').catch(()=>'');
  if(event==='active')expect(JSON.parse(sent)).toEqual(expect.arrayContaining(['HostKeyAlias=[build.test]:2244','192.0.2.145']));
  else expect(sent).toBe('');
 }finally{
  vi.unstubAllEnvs();vi.mocked(lookup).mockReset();
  await rm(dir,{recursive:true,force:true});
 }
});

it.each(['upload','unpack','command'])('rechecks project access after target DNS for %s with independent cleanup',async phase=>{
 const directory=await mkdtemp(join(tmpdir(),'project-dispatch-'));
 const log=join(directory,'sent'),bin=join(directory,'bin');
 const manager=new RunnerManager(join(directory,'dedicated'));
 const answer=Promise.withResolvers<any>(),asked=Promise.withResolvers<void>();
 vi.mocked(lookup).mockImplementationOnce(()=>{asked.resolve();return answer.promise;});
 try{
  await mkdir(bin);
  const program='#!'+process.execPath+'\nrequire("node:fs").writeFileSync('+JSON.stringify(log)+',"sent");';
  for(const name of ['ssh','scp'])await writeFile(join(bin,name),program,{mode:0o700});
  vi.stubEnv('PATH',bin);
  await manager.handle({action:'save',runner:{name:'dedicated',host:'destination.test',username:'runner',platform:'windows',port:22,workdir:''}});
  const target=(await manager.boundTarget('work'))!;
  const original=manager.run.bind(manager);
  const sent:string[]=[];
  manager.run=async(...args)=>{
   const op=args[1],dispatch=args[5];
   const script=op.kind==='exec'?op.command:'';
   const step=op.kind==='upload'?'upload':script.includes('Write-Output $b')?'create':
    script.includes('Remove-Owned')?'cleanup':script.endsWith('run-project')?'command':'unpack';
   // Only the step under examination crosses the real DNS/SSH boundary.
   if(step===phase)return original(...args);
   if(!await dispatch?.current())throw Error('target_changed');
   sent.push(step);
   const stdout=step==='create'?'C:/Temp/'+/coffee-input-[0-9a-f-]+/.exec(script)![0]:
    step==='unpack'?/([a-f0-9]{64})'$/.exec(script)![1]:'';
   return {code:0,stdout,stderr:''};
  };
  let valid=true;
  const source={valid:async()=>valid,windows:false,runner:{workdir:'/project',run:async(op:RunnerOperation)=>{
   if(op.kind==='download')await writeFile(op.local,'text',{flag:'wx'});
   return {code:0,stdout:createHash('sha256').update('text').digest('hex')+' 4 0',stderr:''};
  }}};
  const [entry]=runnerCapabilities({scope:'user',task:'work',engine:'pi',generation:'gen',workspace:directory,
   current:async()=>true,target:async()=>target,projectInput:async()=>source});
  const signal=new AbortController().signal;
  const executor=await entry.load(entry.definition,signal);
  const result=executor.invoke({inputs:['sample.ts'],command:'run-project',environment:'windows'},signal,randomUUID(),
   {turn:'turn',mode:'control',target:targetId(target),route:{intent:'test',origin:'testing'},current:target.valid});
  await Promise.race([asked.promise,result.then(r=>{throw Error('unexpected early result: '+r.reason);})]);
  valid=false;
  answer.resolve({address:'192.0.2.145',family:4});
  const receipt=await result;
  expect(await readFile(log,'utf8').catch(()=>'')).toBe('');
  expect(receipt).toMatchObject({status:'refused',reason:'project_connection_unavailable',dispatch:'not_sent'});
  expect(sent.at(-1)).toBe('cleanup');
  expect(await readdir(join(manager.root,'command-fences'))).toEqual([]);
 }finally{
  vi.unstubAllEnvs();vi.mocked(lookup).mockReset();
  await rm(directory,{recursive:true,force:true});
 }
});
