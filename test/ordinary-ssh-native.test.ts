// Opt-in Linux fixture: exercise the *native* Shell tool, not runner.exec.
// Two independent loopback SSH servers expose a marker and a read-only file.
// A scripted model chooses the commands. This proves transport, not reasoning.
import {expect,it} from 'vitest';
import {createHash,randomUUID} from 'node:crypto';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {WebSocket} from 'ws';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {RunnerManager} from '../src/host/runners.js';
import {localProvider} from './fixtures/v2-provider.mjs';

const receiver=process.env.PI_COFFEE_TEST_SSH_RECEIVERS==='1';
it.skipIf(!receiver).each(['pi','codex'] as const)('%s Work keeps native SSH and file tools independent of Coffee registrations',async engine=>{
 const root=await mkdtemp(join(tmpdir(),'native-ssh-'));
 const source=join(root,'source');await mkdir(source);
 const git=(...args:string[])=>promisify(execFile)('git',['-c','user.name=Fixture','-c','user.email=test@localhost',...args],{cwd:source});
 await git('init','-b','main');await git('commit','--allow-empty','-m','fixture');
 const workspaces=new Workspaces(join(root,'projects')),project=await workspaces.registerProject('fixture',source);
 const work=await workspaces.createConversation(project.id,undefined,randomUUID(),engine),dir=work.cwd;
 const sshme=new RunnerManager(join(root,'personal'),'sshme'),personal=sshme.forConversation(work.id);
 const runners=new RunnerManager(join(root,'testing'));
 const secret='SYNTHETIC-MANAGED-ONLY';
 await runners.handleWeb({action:'save',runner:{name:'lab',host:'192.0.2.90',platform:'windows',
  username:'fixture',password:secret,port:22,workdir:''}});
 personal.run=async(_,op)=>{
  if(op.kind==='test')return {code:0,stdout:'coffee-runner-ready',stderr:''};
  if(op.kind!=='exec'||op.command!=='lost')throw Error('unexpected managed dispatch');
  return promisify(execFile)('/usr/bin/ssh',['-n','-F','./config','web-a','lost'],{cwd:dir,timeout:6000})
   .then(({stdout,stderr})=>({code:0,stdout,stderr}),error=>({code:Number(error.code),stdout:'',stderr:''}));
 };
 const child=spawn('/usr/bin/python3',['-I','-B',resolve('test/fixtures/native-ssh-pair.py')],{
  cwd:dir,env:{PATH:'/usr/bin:/bin'},stdio:['pipe','pipe','inherit'],timeout:50000});
 const exit=once(child,'close');
 const ssh='/usr/bin/ssh -n -F ./config';
 const commands=[
  ssh+' web-a read',
  ssh+' web-a pair & a=$!; '+ssh+' db-b pair; wait "$a"',
  '"$PI_COFFEE_WORK_NODE" "$PI_COFFEE_WORK_STATUS" sshme',
  '"$PI_COFFEE_WORK_NODE" "$PI_COFFEE_WORK_STATUS" testing test windows core',
  '"$PI_COFFEE_WORK_NODE" "$PI_COFFEE_WORK_STATUS" sshme',
  ssh+' -l unavailable web-a read || '+ssh+' offline read || '+ssh+' db-b read',
  '/usr/bin/scp -F ./config web-a:/marker ./web.txt && printf "get /marker db.txt\\n" | /usr/bin/sftp -F ./config -b - db-b && echo transferred',
 ];
 const outputs:string[]=[],status:string[]=[];
 const stages:string[]=[];
 let leaked=false,phase=-1,receipt:any,channel:any;
 const roles:{rule:boolean;independent:boolean;registry:boolean;userChanged:boolean}[]=[];
 const fixture=localProvider([],request=>{
  leaked||=JSON.stringify(request).includes(secret);
  const last=request.input?.findLast((item:any)=>item.type==='function_call_output'||item.role==='user')??request.messages?.at(-1);
  stages.push(last?.role??last?.type??'empty');
  let cmd;
  if(last?.type==='function_call_output'||last?.role==='tool'){
   const report=JSON.stringify(last.output??last.content);
   if(outputs.length===2&&!status.length){
    status.push(report);
    // The model fixture knows the independent OpenSSH profile. A missing
    // target or a managed-only login must never cause an SSH invocation.
    if(!report.includes('web-a')||!report.includes('independent_required')){
     outputs.push('blocked');return;
    }
    cmd=ssh+' web-a read';
   }else{outputs.push(report);return;}
  }else{
   if(last?.role!=='user')return;
   const context=JSON.stringify([request.instructions,...(request.input??request.messages).filter((m:any)=>['system','developer'].includes(m.role))]);
   roles.push({rule:context.includes('PI_COFFEE_WORK_STATUS'),independent:context.includes('No saved connection or /sshme is required.'),registry:JSON.stringify(request.tools??[]).includes('coffee_tools'),
    userChanged:JSON.stringify(last).includes('PI_COFFEE_WORK_STATUS')});
   cmd=commands.shift();
  }
  if(!cmd)throw Error('unexpected shell invocation');
  if(engine==='pi')return {name:'bash',args:{command:cmd}};
  // Codex can expose an invocation through the developer tool list instead
  // of a top-level tools array. Do not fall back to an unadvertised tool.
  const inventory=JSON.stringify([request.tools,request.input.filter((i:any)=>i.role==='developer')]);
  if(!inventory.includes('exec_command')&&!inventory.includes('shell_command')){stages.push('no-shell');throw Error('shell missing');}
  return inventory.includes('exec_command')?{name:'exec_command',args:{cmd,login:false,yield_time_ms:10000}}:
    {name:'shell_command',args:{command:cmd,login:false}};
 });
 // A managed command has reached the original receiver but the native
 // client has lost its entire registry. The Host's receipt must remain
 // discoverable without starting a second operation or opening the GUI.
 const server=createServer(async(req,res)=>{
  if(phase===4&&!receipt){
   const managed=async(tool:string,args:object)=>{
    const response=await fetch(channel.url,{method:'POST',headers:{authorization:'Bearer '+channel.token},
     body:JSON.stringify({tool,args})});
    return response.json() as Promise<any>;
   };
   const search=await managed('search',{query:'runner.exec',origin:'sshme',intent:'assist'});
   receipt=await managed(engine==='pi'?'call':'exec',{handle:search.matches?.[0]?.handle,arguments:{environment:'posix',command:'lost'}});
  }
  await fixture(req,res);
 });
 let host:HostServer|undefined,socket:WebSocket|undefined,codex:CodexSessionFactory|undefined;
 try{
  const ready=await Promise.race([once(child.stdout!,'data').then(([buf])=>String(buf).trim()),exit.then(()=>'')]);
  expect(ready).toBe('ready');
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url='http://127.0.0.1:'+(server.address() as {port:number}).port+'/v1';
  const env:Record<string,string>={HOME:dir,USERPROFILE:dir,CODEX_SQLITE_HOME:dir,PI_COFFEE_INITIAL_MODE:'work',PI_OFFLINE:'1'};
  for(const k of Object.keys(process.env))if(/TOKEN|API_KEY|AUTH|PASSWORD|SECRET/i.test(k))env[k]='';
  // No coffeeTools callback, MCP process or Pi registry tools. Only the
  // Host lifecycle reader is available through the native shell.
  const workStatus=async()=>(channel=await host!.coffeeForTask(undefined,work.id))?.workStatus;
  await writeFile(join(dir,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:url,api:'openai-completions',apiKey:'synthetic',models:[{id:'fixture',name:'fixture',input:['text'],contextWindow:128000,maxTokens:2048}]}}}));
  await writeFile(join(dir,'config.toml'),['model_provider="fixture"','check_for_update_on_startup=false','[model_providers.fixture]',
   'name="fixture"','base_url="'+url+'"','wire_api="responses"','requires_openai_auth=false','request_max_retries=0','stream_max_retries=0'].join('\n'));
  // Disposable user profile, fixed in-process provider. The commands point
  // only to the two ephemeral loopback receivers, never a configured target.
  const cli=process.env.PI_COFFEE_MODE_TEST_CLI;
  if(engine==='codex'){
   if(!cli)throw Error('PI_COFFEE_MODE_TEST_CLI required for native SSH fixture');
   codex=new CodexSessionFactory({cliPath:cli,codexHome:dir,cwd:dir,env,model:'gpt-6.3-astra',reasoningEffort:'low',
    sandbox:'danger-full-access',approvalPolicy:'never',mappingFile:join(dir,'mapping.json'),workStatus});
  }
  const factory=codex??new RpcPiSessionFactory({cwd:dir,agentDir:dir,provider:'fixture',model:'fixture',
   sessionDir:join(dir,'sessions'),workStatus,args:['--offline','--no-skills','--no-extensions'],env});
  host=new HostServer({port:0,token:'fixture',factory,runners,sshme,workspaces});await host.start();
  socket=new WebSocket('ws://127.0.0.1:'+host.address().port+'/host',{headers:{authorization:'Bearer fixture'}});
  const frames:any[]=[];socket.on('message',data=>frames.push(JSON.parse(String(data))));
  await once(socket,'open');
  const send=(value:object)=>socket!.send(JSON.stringify({v:1,...value}));
  send({type:'open',sessionId:work.id,nativeProtocol:1});
  await expect.poll(()=>frames.find(f=>f.type==='error')?.code??frames.some(f=>f.type==='history'),{timeout:12000}).toBe(true);
  let grant:any;
  for(let i=0;i<7;i++){
   phase=i;
   const text='Server maintenance task '+i;
   if(i===1){
    const saved=await personal.handle({action:'save',continuous:true,runner:{name:'web-a',host:'web-a',username:'fixture',port:22,platform:'linux',workdir:''}}) as any;
    grant=await personal.handle({action:'sshme',id:saved.runner.id,request:text,multiResource:true,resumable:true,sessionRevision:saved.sessionRevision});
   }
   if(i===5)await personal.handle({action:'end_sshme',continuation:grant.continuation});
   const requestId=i===1?grant.requestId:'web-'+randomUUID();
   send({type:'prompt',requestId,text,...(i===2||i===4?{sshmeRelation:grant.relation}:{})});
   await expect.poll(()=>frames.find(f=>f.type==='error')?.code??frames.filter(f=>f.event?.type==='agent_settled').length,{timeout:12000}).toBe(i+1);
   if(i===0)expect(outputs[i],'native stages '+stages.join('/')+' WS '+frames.map(f=>f.event?.type??f.type).join('/')).toContain('web-a-read');
  }
  expect(outputs[1]).toContain('web-a-pair');expect(outputs[1]).toContain('db-b-pair');
  expect(outputs[2],'reader '+['status_unavailable','expired_session','target_changed','binding_changed','node:','127.0.0.1','Original target','web-a','independent_required'].filter(value=>status[0]?.includes(value)).join('/')).toContain('web-a-read');
  expect(outputs[3]).toContain('managed_login_only');
  expect(receipt).toMatchObject({dispatch:'unknown',operationId:expect.any(String)});
  expect(outputs[4]).toContain('reconcile_required');
  expect(outputs[4]).toContain(receipt.operationId);
  expect(await readFile(join(dir,'accepted'),'utf8')).toBe('web-a\n');
  expect(outputs[5]).toMatch(/permission denied/i);expect(outputs[5]).toMatch(/connection refused/i);
  expect(outputs[5]).toContain('db-b-read');
  expect(outputs[6]).toContain('transferred');
  expect(roles).toEqual(Array(7).fill({rule:true,independent:true,registry:false,userChanged:false}));
  expect(leaked||JSON.stringify(frames).includes(secret)).toBe(false);
  expect(status).toHaveLength(1);
  expect(status[0]).not.toMatch(/fixture-client|known_hosts|runners\.json|password|db-b/);
  expect(outputs.filter((_,i)=>i!==3&&i!==4).join('')).not.toMatch(/sshme|desktop_profile|register.*runner|configure.*test/i);
  for(const [name,value] of [['web.txt','from-web-a'],['db.txt','from-db-b']]){
   const digest=(buf:Buffer|string)=>createHash('sha256').update(buf).digest('hex');
   expect(digest(await readFile(join(dir,name)))).toBe(digest(value));
  }
 }finally{
  child.stdin!.end();server.closeAllConnections();server.close();
  socket?.terminate();await host?.close();await codex?.close();await exit;
  await rm(root,{recursive:true,force:true});
 }
},60000);
