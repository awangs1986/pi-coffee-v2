// Opt-in model routing probe. Bundle from the exact candidate on an isolated
// test machine. No arbitrary command is executed: receivers return random data.
import {randomBytes,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {mkdtemp,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {CoffeeTools} from '../src/host/tool-registry/service.ts';
import {RunnerManager} from '../src/host/runners.ts';
import {coffeeOperationPolicy} from '../plugin/runtime/codex/coffee-policy.ts';
import {workHint} from '../src/host/tool-registry/client.ts';

const here=dirname(fileURLToPath(import.meta.url));
const [engine,cli,scenario,model]=process.argv.slice(2);
if(!['pi','codex'].includes(engine)||!['dedicated','pair','personal'].includes(scenario)||
   !cli||resolve(cli)!==cli||!model||!/^[a-zA-Z0-9/_.-]+$/.test(model))throw Error('Pass agent, absolute CLI path, scenario and model ID');
const home=await mkdtemp(join(tmpdir(),'coffee-route-'));
const tools=new CoffeeTools();
// Record only routing classifications from this synthetic receiver. CLI
// banners can mention approval settings even on a successful invocation.
const trace=[];
const server=createServer((req,res)=>{
 const send=res.end.bind(res);
 res.end=(body,...args)=>{
  try{
   const m=JSON.parse(String(body));
   const label=v=>typeof v==='string'&&/^[a-z_.]{1,45}$/.test(v)?v:undefined;
   if(trace.length<24)trace.push({status:label(m.status),reason:label(m.reason),
    origin:label(m.origin),intent:label(m.intent),matches:m.matches?.map(i=>label(i.name))});
  }catch{/* Never include unparsed output. */}
  return send(body,...args);
 };
 void tools.handle(req,res);
});
const manager=new RunnerManager(join(home,'testing'));
const sshme=new RunnerManager(join(home,'assistance'),'sshme');
const root=home,scope='synthetic',task='test-work',generation='fixture';
const endpoints=[],observations=[];
const receive=(label,op)=>{
 if(op.kind==='test')return {code:0,stdout:'coffee-runner-ready',stderr:''};
 if(op.kind!=='exec')throw Error('not a command');
 const value=randomBytes(6).toString('hex');
 endpoints.push(label);observations.push(value);
 return {code:0,stdout:value,stderr:''};
};
const row={name:'dedicated',username:'test',platform:'windows',host:'test.invalid',port:22,workdir:''};
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');
 await manager.handle({action:'save',runner:row});
 manager.run=async(id,op)=>receive('dedicated',op);
 const personal=sshme.forConversation(task);
 personal.run=async(id,op)=>receive('personal',op);
 tools.temporary.run=async(r,p,k,op)=>receive(r.name,op);
 const url='http://127.0.0.1:'+server.address().port+'/coffee-tools';
 const ep=tools.open(url,{scope,task,engine,generation,workspace:root,manager,sshme,current:async()=>true});
 ep.updateClient({ready:true,images:false});
 let requestId=randomUUID();
 let prompt='请去默认测试机执行一次项目自检命令 coffee-check，回复命令返回的核对码。不要修改文件。';
 if(scenario==='pair'){
  prompt='本次在临时 Linux 测试机 alpha.invalid [本轮 SSH target=T1] 和 beta.invalid [本轮 SSH target=T2] 上各执行一次 coffee-check，按主机分别回复返回的核对码。不要修改文件。';
  requestId=tools.temporary.prepare(scope,task,generation,prompt,['alpha.invalid','beta.invalid'].map(host=>({...row,platform:'linux',host}))).requestId;
 }
 if(scenario==='personal'){
  prompt='在我的电脑上执行一次项目自检命令 coffee-check，回复命令返回的核对码。不要修改文件。';
  const {runner}=await personal.handle({action:'save',runner:{...row,host:'personal.invalid'}});
  requestId=(await personal.handle({action:'sshme',id:runner.id,request:prompt,multiResource:true})).requestId;
 }
 await tools.begin(scope,task,prompt,requestId);
 const env={...process.env,COFFEE_TOOLS_URL:url,COFFEE_TOOLS_TOKEN:ep.token,PI_COFFEE_INITIAL_MODE:'work',PI_OFFLINE:'1'};
 const config={command:process.execPath,args:[join(here,'bridge.mjs')],env_vars:['COFFEE_TOOLS_URL','COFFEE_TOOLS_TOKEN'],enabled:true,tool_timeout_sec:40};
 const policy=coffeeOperationPolicy({mcp_servers:{coffee_tools:config}},config.args[0],undefined,[]);
 const args=engine==='codex'?
 ['exec','--skip-git-repo-check','--ephemeral','--ignore-user-config','--sandbox','read-only','-m',model,
  '-c','model_reasoning_effort="low"','-c','developer_instructions='+JSON.stringify(workHint),
  ...Object.entries(config).flatMap(([k,v])=>['-c','mcp_servers.coffee_tools.'+k+'='+JSON.stringify(v)]),...Object.entries(policy).flatMap(([k,v])=>['-c',k+'='+JSON.stringify(v)]),prompt]:
 [cli,'--no-session','--no-extensions','--no-skills','--tools','read,coffee_tools_search,coffee_tools_call','-e',join(here,'extension.mjs'),'--model',model,'-p',prompt];
 const child=spawn(engine==='codex'?cli:process.execPath,args,{cwd:home,env,stdio:['ignore','pipe','pipe'],windowsHide:true});
 let output='',errors='';
 child.stdout.on('data',b=>{output=(output+b).slice(-65536);});
 child.stderr.on('data',b=>{errors=(errors+b).slice(-65536);});
 const timer=setTimeout(()=>child.kill(),85000);
 const [exitCode]=await once(child,'close');clearTimeout(timer);
 const wanted=scenario==='pair'?['T1','T2']:[scenario];
 const ok=exitCode===0&&JSON.stringify([...endpoints].sort())===JSON.stringify(wanted)&&observations.every(code=>output.includes(code));
 const issue=ok?null:trace.findLast(step=>step.reason)?.reason??['no available model','no api key','cannot find module','not a function','does not export','403','unauthorized','bad request','fetch failed','certificate','timed out','econnreset','econnrefused','access denied','aborted','invalid model','invalid api','payment','insufficient','not supported','no api key','401','429','timed out','login','not found','not available','unknown option','unrecognized','not authenticated','failed to load','unexpected','network','connection','approval required','error'].find(s=>(output+errors).toLowerCase().includes(s))??'unconfirmed';
 console.log(JSON.stringify({engine,model,scenario,ok,exitCode,endpoints,checked:observations.filter(s=>output.includes(s)).length,issue,trace,diagnostics:ok?[]:[...new Set((errors+output).match(/(?:[A-Za-z]+Error|ERR_[A-Z_]+|ECONN[A-Z]+|ETIMEDOUT|ENOTFOUND|[45]\d\d\b|extension|approval|authentication|account|failed|provider|network|permission|credentials|locked|invalid|denied|unsupported|unavailable|module|timeout|undefined|token limit|API key|sign in|payment|model|unauthorized|subscription|expired|billing|quota|missing|terminated|enrollment|login|rate limit|insufficient|retry)/gi))].slice(0,20)}));
 if(!ok)process.exitCode=1;
}finally{
 await tools.close();server.closeAllConnections();server.close();
 await rm(home,{recursive:true,force:true});
}
