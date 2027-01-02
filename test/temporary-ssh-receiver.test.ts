import {expect,it,vi} from 'vitest';
import {spawn,spawnSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {accessSync,constants,statSync} from 'node:fs';
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import type {Writable} from 'node:stream';
import {temporaryConnections} from '../public/temporary-ssh.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {RunnerManager} from '../src/host/runners.js';
import {runRunner} from '../src/host/runner-ssh.js';

const python='/usr/bin/python3';
const sshpass=process.env.PI_COFFEE_TEST_SSHPASS??'/usr/bin/sshpass';
const path='/usr/bin:/bin:'+dirname(sshpass);
function executable(file:string){
 try{accessSync(file,constants.X_OK);return statSync(file).isFile();}
 catch{return false;}
}
const mandatory=process.env.PI_COFFEE_TEST_SSH_RECEIVERS==='1';
const available=process.platform==='linux'&&isAbsolute(sshpass)&&basename(sshpass)==='sshpass'&&
 !sshpass.includes(':')&&['/usr/bin/ssh',sshpass,python].every(executable)&&
 spawnSync(python,['-I','-B','-c','import paramiko'],{env:{PATH:path},stdio:'ignore',timeout:6000}).status===0;
const contract=it.skipIf(!mandatory&&!available);
const script=resolve('test/fixtures/temporary-ssh-receiver.py');
const scope='a',task='work',generation='one',host='127.0.0.1';

for(const engine of ['pi','codex'] as const)contract(engine+' authenticates two temporary SSH receivers and never redirects rejected or expired work',async()=>{
 if(!available)throw Error('Linux, /usr/bin/python3 with paramiko, openssh-client and sshpass required');
 const root=await mkdtemp(join(tmpdir(),'coffee-real-ssh-'));
 const tools=new CoffeeTools(),manager=new RunnerManager(root);
 const sshme=new RunnerManager(join(root,'personal'),'sshme'),projectIdentity='af'.repeat(32);
 const saved=new Map<number,string>();
 const server=createServer((req,res)=>void tools.handle(req,res));
 const vault=temporaryConnections();
 const passwords=[randomBytes(24).toString('hex'),randomBytes(24).toString('hex')];
 const privateFree=(s:string)=>expect(passwords.some(secret=>s.includes(secret))).toBe(false);
 const child=spawn(python,['-I','-B',script],{cwd:root,env:{PATH:path,HOME:root,LANG:'C.UTF-8'},
  stdio:['pipe','pipe','ignore','pipe'],timeout:35000});
 const exited=once(child,'close');
 const reader=createInterface({input:child.stdout!});
 const lines=reader[Symbol.asyncIterator]();
 const message=async()=>{
  const {done,value}=await lines.next();
  if(done)throw Error('SSH receiver exited without an observation');
  privateFree(value);
  return JSON.parse(value);
 };
 const audit=async()=>{
  child.stdin!.write('audit\n');
  return (await message()).events as [string,string][];
 };
 try{
  vi.stubEnv('PATH',path);
  // No credential in environment, argv, test descriptions or event logs.
  const pipe=child.stdio[3] as Writable;
  pipe.on('error',()=>{});
  child.stdin!.on('error',()=>{});
  pipe.end(JSON.stringify(passwords)+'\n');
  const {hosts}=await message() as {hosts:{port:number;key:string}[]};
  expect(hosts).toHaveLength(2);
  expect(new Set(hosts.map(h=>h.port)).size).toBe(2);
  const known=join(manager.root,'temporary','known_hosts');
  await mkdir(join(manager.root,'temporary'),{mode:0o700});
  await writeFile(known,hosts.map(h=>'['+host+']:'+h.port+' '+h.key+'\n').join(''),{mode:0o600,flag:'wx'});
  // Verify the production localhost refusal before installing the test-only
  // endpoint seam. No product code or default machine policy is changed.
  await expect(tools.temporary.run({host,id:randomUUID(),name:'T1',port:hosts[0].port,
   platform:'linux',username:'receiver_a',workdir:''},undefined,known,{kind:'exec',command:'printf alpha'}))
   .rejects.toThrow('local_target');
  expect(await audit()).toEqual([]);
  const wire:{target:string;code:number;kind:string;stdout:boolean}[]=[];
  const diagnostics=async()=>JSON.stringify({wire,events:await audit()});
  tools.temporary.run=async(row,password,pinned,op)=>{
   const i=hosts.findIndex(h=>h.port===row.port);
   if(i<0||row.host!==host||row.platform!=='linux'||row.name!==(saved.get(i)??'T'+(i+1))||known!==pinned||
      op.kind!=='exec'||!['printf alpha','printf beta','printf gamma','printf denied'].includes(op.command))
    throw Error('unexpected receiver or operation');
   const result=await runRunner(row,password,pinned,op);
   privateFree(result.stdout+result.stderr);
   const kind=!result.stderr?'clean':/permission denied/i.test(result.stderr)?'denied':
    /reset by peer/i.test(result.stderr)?'reset':/connection closed/i.test(result.stderr)?'closed':
    /timed out/i.test(result.stderr)?'timeout':/exec request failed/i.test(result.stderr)?'exec_refused':
    /host key/i.test(result.stderr)?'host_key':'other';
   wire.push({target:row.name,code:result.code,kind,stdout:!!result.stdout});
   return result;
  };
  server.listen(0,host);await once(server,'listening');
  let ep=tools.open('http://'+host+':'+(server.address() as {port:number}).port+'/coffee-tools',
   {scope,task,engine,workspace:root,generation,manager,sshme,projectIdentity,current:async()=>true});
  ep.updateClient({ready:true,images:false});
  const request=async(tool:string,args:object)=>{
   const body=JSON.stringify({tool,args,callId:randomBytes(32).toString('hex')});
   privateFree(body);
   const response=await fetch(ep.url,{method:'POST',headers:{
    authorization:'Bearer '+ep.token,'content-type':'application/json'},body,signal:AbortSignal.timeout(16000)});
   const result=await response.text();
   privateFree(result);
   return JSON.parse(result);
  };
  const search=(target:string)=>request('search',{query:'runner.exec',intent:'test',target});
  const discover=async(target:string)=>{
   const handle=(await search(target)).matches.find((row:any)=>row.name==='runner.exec')?.handle;
   if(typeof handle!=='string')throw Error('runner.exec missing for explicit receiver');
   return handle;
  };
  const invoke=(handle:string,marker:string)=>request(engine==='pi'?'call':'exec',
    {handle,arguments:{environment:'posix',command:'printf '+marker,timeoutMs:14000}});
  const submit=(denyA=false)=>{
   const raw=hosts.map((h,i)=>'ssh://'+(i===0?(denyA?'disabled':'receiver_a'):'receiver_b')+
    ':'+passwords[i]+'@'+host+':'+h.port).join('；')+' 同时运行测试';
   const draft=vault.mask(raw,scope,task);
   privateFree(draft);
   const input=vault.take(draft,scope,task);
   try{
    privateFree(input.text);
    const prepared=tools.temporary.prepare(scope,task,generation,input.text,input.targets);
    privateFree(JSON.stringify(prepared));
    return {requestId:prepared.requestId,text:input.text};
   }finally{input.forget();}
  };
  const next=async(denyA=false)=>{
   const {text,requestId}=submit(denyA);
   await tools.begin(scope,task,text,requestId);
   return Promise.all(['T1','T2'].map(discover));
  };
  const [first,second]=await next();
  const pair=await Promise.all([invoke(first,'alpha'),invoke(second,'beta')]);
  expect(pair,await diagnostics()).toMatchObject([
   {target:'T1',purpose:'temporary',status:'verified',stdout:'alpha',code:0},
   {target:'T2',purpose:'temporary',status:'verified',stdout:'beta',code:0},
  ]);
  const initial=await audit();
  expect(initial.filter(([,name])=>name.startsWith('completed-'))).toEqual([
   ['T2','completed-beta'],['T1','completed-alpha']]);
  expect(initial.filter(([id])=>id==='T1').map(([,name])=>name)).toEqual(['authenticated','started-alpha','completed-alpha']);
  expect(initial.filter(([id])=>id==='T2').map(([,name])=>name)).toEqual(['authenticated','started-beta','completed-beta']);

  // The disabled synthetic account has no command permission. Its rejection
  // must not stop or redirect the other endpoint's authenticated command.
  const [denied,allowed]=await next(true);
  const failure=await Promise.all([invoke(denied,'denied'),invoke(allowed,'gamma')]);
  const observed=await diagnostics();
  expect(failure[0],observed).toMatchObject({status:'error',target:'T1',canReplay:false});
  expect(failure[1],observed).toMatchObject({status:'verified',target:'T2',stdout:'gamma',code:0});
  await tools.begin(scope,task,'next','ordinary');
  expect((await invoke(allowed,'gamma')).reason).toBe('stale_handle');
  expect((await search('T2')).matches).toEqual([]);
  const expired=(()=>{
   vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
   try{const ticket=submit();vi.advanceTimersByTime(600001);return ticket;}
   finally{vi.useRealTimers();}
  })();
  await expect(tools.begin(scope,task,expired.text,expired.requestId)).rejects.toThrow('temporary_target_expired');
  const final=await audit();
  const tail=final.slice(initial.length);
  expect(tail.filter(([id])=>id==='T1'),observed).toEqual([['T1','denied']]);
  expect(tail.filter(([id])=>id==='T2').map(([,name])=>name),observed).toEqual(['authenticated','started-gamma','completed-gamma']);
  expect((await manager.handle({action:'list'}) as any).runners).toEqual([]);
  // Retain two independent logins, then discover them in reverse order
  // in another turn. The same receiver guard still verifies each SSH port.
  const connections=sshme.forConversation(task).connections;
  for(const [i,entry] of hosts.entries()){
   const text='project test T1';
   const prepared=tools.temporary.prepare(scope,task,generation,text,[{host,port:entry.port,platform:'linux',
    username:i===0?'receiver_a':'receiver_b',password:passwords[i]}],[],await connections.snapshot(projectIdentity));
   await tools.begin(scope,task,text,prepared.requestId);
  }
  await tools.begin(scope,task,'new test','ordinary-new');
  const records=(await request('search',{query:'connections'})).connections;
  expect(records).toHaveLength(2);
  for(const row of records)saved.set(hosts.findIndex(h=>h.port===row.port),row.target);
  const continued=await Promise.all([1,0].map(async i=>invoke(await discover(saved.get(i)!),i?'beta':'alpha')));
  expect(continued).toMatchObject([{target:saved.get(1),origin:'saved',status:'verified',stdout:'beta'},
   {target:saved.get(0),origin:'saved',status:'verified',stdout:'alpha'}]);
  const extra=(await audit()).slice(final.length);
  for(const key of ['T1','T2'])expect(extra.filter(([id,event])=>id===key&&event==='authenticated')).toHaveLength(1);
  // A once-only replacement must not overwrite the prior credential.
  // Reopen the same Work store with entirely new manager and registry objects.
  const before=await connections.snapshot(projectIdentity);
  const override=tools.temporary.prepare(scope,task,generation,'mixed',hosts.map(({port},i)=>({
   host,port,platform:'linux',username:i?'receiver_b':'receiver_a',password:passwords[1]
  })),[],before,['once','conversation']);
  await tools.begin(scope,task,'mixed',override.requestId);
  const fresh=new CoffeeTools(),restored=new RunnerManager(join(root,'personal'),'sshme');
  const nextServer=createServer((req,res)=>void fresh.handle(req,res));
  nextServer.listen(0,host);await once(nextServer,'listening');
  try{
   await tools.close();
   fresh.temporary.run=tools.temporary.run;
   ep=fresh.open('http://'+host+':'+(nextServer.address() as {port:number}).port+'/coffee-tools',
    {scope,task,engine,workspace:root,generation,manager:new RunnerManager(root),sshme:restored,projectIdentity,current:async()=>true});
   ep.updateClient({ready:true,images:false});
   await fresh.begin(scope,task,'after restart','new-work');
   const latest=(await request('search',{query:'connections'})).connections;
   expect(latest[0].target).toBe(saved.get(0));
   expect(latest[1].target).not.toBe(saved.get(1));
   saved.set(1,latest[1].target);
   for(const i of [0,1]){
    const result=await invoke(await discover(saved.get(i)!),i?'beta':'alpha');
    expect(result.status).toBe('verified');
   }
   await restored.deleteConversation(task);
   await fresh.begin(scope,task,'no stored credentials','ordinary-cleared');
   expect((await request('search',{query:'connections'})).connections).toEqual([]);
  }finally{await fresh.close();nextServer.closeAllConnections();nextServer.close();}
  for(const file of await readdir(root,{recursive:true,withFileTypes:true}))
   if(file.isFile())privateFree(await readFile(join(file.parentPath,file.name),'utf8'));
 }finally{
  child.stdin!.end();
  const timer=setTimeout(()=>child.kill('SIGKILL'),2500);
  try{await exited;}finally{clearTimeout(timer);reader.close();}
  vi.unstubAllEnvs();vault.clear();passwords.fill('');
  await tools.close();
  server.closeAllConnections();
  if(server.listening)await new Promise<void>(done=>server.close(()=>done()));
  await rm(root,{recursive:true,force:true});
 }
},45000);
