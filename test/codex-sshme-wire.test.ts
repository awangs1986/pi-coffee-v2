import {it,expect,vi} from 'vitest';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';
import {CodexAppServer,type Obj} from '../plugin/runtime/codex/rpc.js';
import {localProvider} from './fixtures/v2-provider.mjs';

// Checking turn/start alone misses Codex suppressing unchanged mode notices.
// Observe only the developer items AFTER the last assistant reply at the wire.
const cli=process.env.PI_COFFEE_MODE_TEST_CLI;
it.skipIf(!cli)('delivers the SSHME boundary on consecutive real Codex turns and ends it on ordinary follow-up',async()=>{
 const root=await mkdtemp(join(tmpdir(),'sshme-wire-'));
 const observed:{hint:boolean;ended:boolean;user:boolean}[]=[];
 const fixture=localProvider([]);
 const server=createServer((req,res)=>{
  const chunks:Buffer[]=[];
  req.on('data',chunk=>chunks.push(chunk));
  req.on('end',()=>{
   const {input}=JSON.parse(Buffer.concat(chunks).toString());
   const items=input.slice(input.findLastIndex((i:any)=>i.role==='assistant')+1);
   const developer=JSON.stringify(items.filter((i:any)=>i.role==='developer'));
   const users=items.filter((i:any)=>i.role==='user');
   observed.push({hint:developer.includes('PI_COFFEE_ASSIST_CLI')&&developer.includes('purpose=sshme'),
    ended:developer.includes('SSHME authorization ended'),
    user:users.at(-1)?.content?.some((p:any)=>p.text==='wire-'+observed.length)===true});
  });
  void fixture(req,res);
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const env:Record<string,string>={HOME:root,USERPROFILE:root,CODEX_SQLITE_HOME:root};
 for(const k of Object.keys(process.env))if(/TOKEN|API_KEY|AUTH|PASSWORD|SECRET/i.test(k))env[k]='';
 const factory=new CodexSessionFactory({cliPath:cli,codexHome:root,cwd:root,env,model:'gpt-6.3-astra',reasoningEffort:'high',
  sandbox:'read-only',approvalPolicy:'never',mappingFile:join(root,'mapping.json'),
  coffeeTools:async()=>({url:'http://127.0.0.1:1/unused',token:'fixture',assistanceOnly:true})});
 try{
  await writeFile(join(root,'config.toml'),['model_provider="fixture"','check_for_update_on_startup=false',
   '[model_providers.fixture]','name="fixture"','base_url="http://127.0.0.1:'+(server.address() as any).port+'/v1"',
   'wire_api="responses"','requires_openai_auth=false','request_max_retries=0','stream_max_retries=0'].join('\n'));
  const session=await factory.create({sessionId:'synthetic'});
  try{
   for(const [i,active] of [false,true,true,false].entries()){
    await session.setTurnInstructions!(undefined,active);
    await session.prompt('wire-'+i);
    await expect.poll(async()=>observed.length===i+1&&!(await session.getState()).isStreaming,{timeout:10000}).toBe(true);
   }
   expect(observed).toEqual([
    {hint:false,ended:false,user:true},{hint:true,ended:false,user:true},
    {hint:true,ended:false,user:true},{hint:false,ended:true,user:true}
   ]);
  }finally{await session.stop();}
 }finally{
  await factory.close();server.closeAllConnections();server.close();
  await rm(root,{recursive:true,force:true});
 }
},60000);

// Seed a disposable native Work thread with the actual 2.0.7 application
// notice, then reconnect without intercepting any requests on the new process.
it.skipIf(!cli)('refreshes legacy personal pause guidance on Work resume without changing user input',async()=>{
 const root=await mkdtemp(join(tmpdir(),'work-resume-wire-'));
 const legacy='SSHME authorization ended. Never use a previous target or saved config. For personal access ask for /sshme again. Testing remains paused for this task.';
 const correction='Personal SSHME status does not determine dedicated testing policy.';
 const requests:{all:string;latest:string;user:string}[]=[];
 const fixture=localProvider([]);
 const server=createServer((req,res)=>{
  const chunks:Buffer[]=[];
  req.on('data',chunk=>chunks.push(chunk));
  req.on('end',()=>{
   const {input}=JSON.parse(Buffer.concat(chunks).toString());
   const items=input.slice(input.findLastIndex((i:any)=>i.role==='assistant')+1);
   requests.push({all:JSON.stringify(input),latest:JSON.stringify(items.filter((i:any)=>i.role==='developer')),
    user:items.filter((i:any)=>i.role==='user').at(-1)?.content?.find((p:any)=>p.type==='input_text')?.text});
  });
  void fixture(req,res);
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const env:Record<string,string>={HOME:root,USERPROFILE:root,CODEX_SQLITE_HOME:root};
 for(const k of Object.keys(process.env))if(/TOKEN|API_KEY|AUTH|PASSWORD|SECRET/i.test(k))env[k]='';
 const factory=new CodexSessionFactory({cliPath:cli,codexHome:root,cwd:root,env,model:'gpt-6.3-astra',reasoningEffort:'high',
  sandbox:'read-only',approvalPolicy:'never',mappingFile:join(root,'mapping.json'),
  coffeeTools:async()=>({url:'http://127.0.0.1:1/coffee-tools',token:'fixture'})});
 try{
  await writeFile(join(root,'config.toml'),['model_provider="fixture"','check_for_update_on_startup=false',
   '[model_providers.fixture]','name="fixture"','base_url="http://127.0.0.1:'+(server.address() as any).port+'/v1"',
   'wire_api="responses"','requires_openai_auth=false','request_max_retries=0','stream_max_retries=0'].join('\n'));
  const old=await factory.create({sessionId:'work'});
  const binding=old.getHistoryBinding!();
  const original=CodexAppServer.prototype.request;
  const seed=vi.spyOn(CodexAppServer.prototype,'request').mockImplementation(function(this:CodexAppServer,method,params,...rest){
   if(method==='turn/start')params={...params as Obj,additionalContext:{pi_coffee_sshme:{kind:'application',value:legacy}}};
   return original.call(this,method,params,...rest);
  });
  try{
   await old.prompt('wire-0');
   await expect.poll(async()=>requests.length===1&&!(await old.getState()).isStreaming,{timeout:10000}).toBe(true);
   expect(requests[0].latest).toContain(legacy);
  }finally{seed.mockRestore();await old.stop();await factory.close();}
  const resumed=await factory.create({sessionId:'work'});
  try{
   expect(resumed.getHistoryBinding!()).toBe(binding);
   for(const i of [1,2]){
    await resumed.setTurnInstructions!(undefined,false);
    await resumed.prompt('wire-'+i);
    await expect.poll(async()=>requests.length===i+1&&!(await resumed.getState()).isStreaming,{timeout:10000}).toBe(true);
   }
   expect(requests.map(r=>r.user)).toEqual(['wire-0','wire-1','wire-2']);
   expect(requests[1].all).toContain('wire-0');
   expect(requests[1].all).toContain(legacy);
   expect(requests[1].latest).toContain(correction);
   expect(requests[1].latest).toContain('runner.inspect');
   expect(requests[1].latest).toContain('Respect current restrictions');
   expect(requests[1].all.lastIndexOf(correction)).toBeGreaterThan(requests[1].all.lastIndexOf(legacy));
   expect(requests[2].latest).not.toContain(correction);
  }finally{await resumed.stop();}
 }finally{
  await factory.close();server.closeAllConnections();server.close();
  await rm(root,{recursive:true,force:true});
 }
},60000);
