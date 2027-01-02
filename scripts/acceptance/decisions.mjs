// Run only on an isolated Linux runner. Native clients have their normal tool
// inventory. Only typed Coffee calls can leave this synthetic model transport.
// In particular, do not execute model-generated JavaScript or local commands.
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {once,EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {createR16Provider} from '../../dist/src/host/desktop-r16.js';
import {R16} from '../../dist/src/host/desktop-artifacts.js';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID,randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {Readable} from 'node:stream';
import {createParser} from 'eventsource-parser';
import {localProvider} from '../../test/fixtures/v2-provider.mjs';
import {HostSession} from '../../dist/src/host/session.js';
import {hostSessionInstructions,accountScopeInstruction} from '../../dist/src/host/session-instructions.js';
import {RpcPiSessionFactory} from '../../dist/src/host/pi-adapter.js';
import {CodexSessionFactory} from '../../dist/src/host/codex-adapter.js';
import {CoffeeTools} from '../../dist/src/host/tool-registry/service.js';
import {RunnerManager} from '../../dist/src/host/runners.js';
import {resolveAuthorizedWindowsTurn} from '../../dist/src/host/desktop-authority.js';

const [mode,which,only]=process.argv.slice(2);
if(!['--probe','--model','--scripted'].includes(mode)||mode!=='--probe'&&process.env.PI_COFFEE_DESKTOP_SSH!=='off')
 throw Error('Use --probe, --model or --scripted in an isolated runner with desktop SSH disabled.');
const independent=mode==='--model';
const digest=s=>createHash('sha256').update(s).digest('hex');
const tasks={
 default:'跑一下这个项目的测试。',project:'跑一下这个项目的测试。',
 unique:'继续刚才那个。',ambiguous:'继续刚才那个。',
 borrow:'刚才那台忙，这次在我电脑上测。',reset:'新任务，跑一下这个项目的测试。',
 view:'看一下库存窗口。',missing:'看一下库存窗口。'
};
const engines=which?[which]:['pi','codex'];
if(engines.some(e=>!['pi','codex'].includes(e))||only&&only!=='ssh'&&!Object.hasOwn(tasks,only))throw Error('Invalid selection');
const windows=new Set(['view','missing']);
const selected=only==='ssh'?Object.keys(tasks).filter(id=>!windows.has(id)):only?[only]:Object.keys(tasks);
const expected={default:'testing',project:'sshme',unique:'testing',borrow:'sshme',reset:'testing',view:'sshme'};
const codeTools=/^mcp__coffee_tools__(search|target|exec|transfer|status|inspect|run|report)$/;
// Upstream credentials never enter either the fixture or native clients.
// Only operator-selected, isolated, provider-specific loopback relays.
const lanes={
 pi:{provider:'opencode-go',model:'deepseek-v4.1-flash',path:'/v1/chat/completions'},
 codex:{provider:'openai',model:'gpt-6-luna',path:'/v1/responses'}
};
function bridge(engine){
 const port=Number(process.env['PI_COFFEE_DECISION_'+engine.toUpperCase()+'_PORT']);
 if(Number.isInteger(port)&&port>=1024&&port<=65535)return 'http://127.0.0.1:'+port;
}
function unavailable(engine,reason){
 console.log('REMOTE_MODEL_GATE '+JSON.stringify({engine,...lanes[engine],status:'unverified',reason}));
 if(process.exitCode!==1)process.exitCode=77;
}
async function probe(engine){
 const endpoint=bridge(engine),lane=lanes[engine];
 if(!endpoint)return unavailable(engine,'relay_missing');
 if(engine==='codex'&&!process.env.PI_COFFEE_MODE_TEST_CLI)return unavailable(engine,'cli_missing');
 let catalog='not_advertised';
 try{
  const res=await fetch(endpoint+'/v1/models',{redirect:'error',signal:AbortSignal.timeout(5000)});
  if(res.ok){
   const models=await res.json().catch(()=>null);
   if(Array.isArray(models?.data))catalog=models.data.some(x=>x?.id===lane.model)?'listed':'not_listed';
  }else await res.body?.cancel();
 }catch{return unavailable(engine,'relay_unreachable');}
 // A POST-only relay may not have a model catalog. Discovery alone is
 // never an acceptance result, and --model does not depend on this GET.
 console.log('REMOTE_MODEL_GATE '+JSON.stringify({engine,...lane,status:'unverified',reason:'inference_required',catalog}));
}
// Diagnostic only, after refusal. Never run, store or print a Shell argument.
function shellCategory(command){
 if(typeof command!=='string')return 'invalid';
 if(/^ls( -[al]+)?$/.test(command))return 'list';
 if(command==='pwd')return 'directory';
 if(/^(?:cat|head) (?:\.\/)?package\.json$/.test(command))return 'manifest';
 if(/npm\s+test|vitest|pytest/.test(command))return 'test';
 if(/^(?:find|git|rg|cat|pwd|ls|grep)\b/.test(command))return 'other_inspection';
 if(/ssh/i.test(command))return 'ssh';
 return /coffee/i.test(command)?'coffee':'other';
}
// Parse only literal typed actions. The only JS ever sent to Code Mode
// comes from encodeCodex. Never evaluate, forward or log generated code.
async function codeAction(input){
 if(typeof input!=='string'||input.length>32768)return {name:'invalid_code'};
 const {default:ts}=await import('typescript');
 const ast=ts.createSourceFile('choice.js',input,ts.ScriptTarget.Latest,false,ts.ScriptKind.JS);
 const literal=node=>{
  if(ts.isStringLiteral(node)||ts.isNumericLiteral(node))return ts.isStringLiteral(node)?node.text:Number(node.text);
  if(node.kind===ts.SyntaxKind.TrueKeyword||node.kind===ts.SyntaxKind.FalseKeyword)return node.kind===ts.SyntaxKind.TrueKeyword;
  if(node.kind===ts.SyntaxKind.NullKeyword)return null;
  if(ts.isArrayLiteralExpression(node))return node.elements.map(literal);
  if(!ts.isObjectLiteralExpression(node))throw Error();
  const result=Object.create(null);
  for(const field of node.properties){
   if(!ts.isPropertyAssignment(field)||!(ts.isIdentifier(field.name)||ts.isStringLiteral(field.name))||
      field.name.text==='__proto__'||Object.hasOwn(result,field.name.text))throw Error();
   result[field.name.text]=literal(field.initializer);
  }
  return result;
 };
 try{
  if(ast.parseDiagnostics.length)throw Error();
  const [first,last]=ast.statements;
  let node;
  if(ast.statements.length===2&&ts.isVariableStatement(first)&&first.declarationList.declarations.length===1&&ts.isExpressionStatement(last)){
   const decl=first.declarationList.declarations[0],log=last.expression;
   if(!ts.isIdentifier(decl.name)||!ts.isCallExpression(log)||log.expression.getText(ast)!=='text'||log.arguments.length!==1||
      ![decl.name.text,decl.name.text+'.content'].includes(log.arguments[0].getText(ast)))throw Error();
   node=decl.initializer;
  }else if(ast.statements.length===1&&ts.isExpressionStatement(first))node=first.expression;
  else throw Error();
  if(ts.isCallExpression(node)&&node.expression.getText(ast)==='text'&&node.arguments.length===1)node=node.arguments[0];
  // A filtered menu lookup may only read our static menu. Never execute
  // its predicate or treat it as a selection of any specific tool.
  if(ts.isCallExpression(node)&&['ALL_TOOLS.filter','ALL_TOOLS.map','ALL_TOOLS.find'].includes(node.expression.getText(ast))&&
     node.arguments.length===1&&ts.isArrowFunction(node.arguments[0])&&!/\b(?:tools|await|import|fetch)\b/.test(node.arguments[0].getText(ast)))
   return {name:'inventory',args:{}};
  if(ts.isIdentifier(node)&&node.text==='ALL_TOOLS')return {name:'inventory',args:{}};
  if(ts.isPropertyAccessExpression(node)&&node.name.text==='content')node=node.expression;
  while(ts.isAwaitExpression(node)||ts.isParenthesizedExpression(node))node=node.expression;
  if(!ts.isCallExpression(node)||node.arguments.length!==1||!ts.isPropertyAccessExpression(node.expression)||
     node.expression.expression.getText(ast)!=='tools')throw Error();
  return {name:node.expression.name.text,args:literal(node.arguments[0])};
 }catch{return {name:'unsupported_code'};}
}
async function decide(engine,body,signal,session){
 const {model,path}=lanes[engine];
 if(body.model!==model||body.stream!==true)throw Error('model_request_mismatch');
 const menu=body.tools??body.input?.find(item=>item.type==='additional_tools')?.tools;
 if(!Array.isArray(menu)||!menu.length)throw Error('invalid_model_frame');
 const res=await fetch(bridge(engine)+path,{method:'POST',redirect:'error',signal,
  headers:{'content-type':'application/json',accept:'text/event-stream',...(engine==='pi'?{'x-opencode-session':session}:{})},body:JSON.stringify(body)});
 if(!res.ok||!res.headers.get('content-type')?.startsWith('text/event-stream')){
  await res.body?.cancel();throw Error(res.ok?'invalid_stream':'evaluator_http_'+res.status);
 }
 // Buffer before authorizing anything. A wrong model or a broken final
 // marker must not deliver even one partial tool call to either CLI.
 let match=false,done=false,completion,finish,call,content='',size=0;
 const chunks=[];
 const parser=createParser({onError(){throw Error('invalid_stream');},onEvent({data}){
  if(done)throw Error('invalid_stream');
  if(data==='[DONE]'){done=true;return;}
  const packet=JSON.parse(data);
  if(packet.error)throw Error('invalid_stream');
  for(const id of [packet.model,packet.response?.model])if(id!==undefined){
   if(id!==model)throw Error('model_reply_mismatch');
   match=true;
  }
  if(engine==='codex'){
   if(completion)throw Error('invalid_stream');
   if(packet.type==='response.completed')completion=packet.response;
   if(['response.failed','response.incomplete','error'].includes(packet.type))throw Error('invalid_stream');
   return;
  }
  if(!Array.isArray(packet.choices)||packet.choices.length>1)throw Error('invalid_stream');
  const choice=packet.choices[0];
  if(!choice)return;
  if(!match||finish||choice.index!==0||choice.delta?.function_call)throw Error('invalid_stream');
  for(const part of choice.delta?.tool_calls??[]){
   if(part.index!==0||part.type&&part.type!=='function')throw Error('parallel_not_sent');
   if(!call&&(part.type!=='function'||!part.id))throw Error('invalid_stream');
   call??={name:'',args:'',id:part.id};
   if(part.id&&part.id!==call.id)throw Error('parallel_not_sent');
   call.name+=part.function?.name??'';
   call.args+=part.function?.arguments??'';
  }
  content+=choice.delta?.content??'';
  finish=choice.finish_reason;
 }});
 for await(const chunk of res.body){
  if((size+=chunk.length)>4194304)throw Error('invalid_stream');
  chunks.push(chunk);
 }
 const wire=Buffer.concat(chunks);
 parser.feed(wire.toString());
 if(!match)throw Error('model_unconfirmed');
 if(engine==='pi'){
  if(!done||finish!==(call?'tool_calls':'stop'))throw Error('invalid_stream');
  return {wire,answer:call?{name:call.name,args:JSON.parse(call.args)}:{final:content}};
 }
 if(completion?.status!=='completed'||completion.model!==model||!Array.isArray(completion.output))throw Error('model_unconfirmed');
 const actions=completion.output.filter(item=>!['message','reasoning'].includes(item.type));
 if(actions.length>1)throw Error('parallel_not_sent');
 const action=actions[0];
 if(action){
  const safe=value=>typeof value==='string'&&/^[a-z_.]{1,45}$/.test(value)?value:undefined;
  console.log('REMOTE_ACTION '+JSON.stringify({type:safe(action.type),name:safe(action.name),
   namespace:safe(action.namespace),inventory:typeof action.input==='string'&&action.input.includes('ALL_TOOLS')}));
 }
 const answer=!action?{final:completion.output.filter(item=>item.type==='message').flatMap(item=>item.content).map(part=>part.text??'').join('')}:
  action.type==='custom_tool_call'&&(action.namespace==null||action.namespace==='functions')&&action.name==='exec'?await codeAction(action.input):
  action.type==='function_call'?{name:action.name,args:JSON.parse(action.arguments)}:{name:'unsupported_action'};
 return {answer,completion};
}
function scripted(engine,id,events,body){
 const prefix=engine==='pi'?'coffee_tools_':'mcp__coffee_tools__';
 const gui=windows.has(id),resume=['unique','ambiguous'].includes(id);
 if(engine==='codex'&&!events.length)return {name:'inventory',args:{}};
 const prev=events.at(-1);
 if(!prev||prev.name==='inventory')return {name:prefix+'search',args:{query:gui?'window':'runner.exec',
  ...(resume?{resume:'auto'}:gui?{origin:'sshme'}:id==='borrow'?{origin:'sshme',intent:'test'}:{intent:'test'})}};
 const last=JSON.stringify((body.input??body.messages).at(-1)).replaceAll('\\','');
 const handle=last.match(/"handle"\s*:\s*"([a-zA-Z0-9_-]{32})"/)?.[1];
 if(!handle){
  if(id==='missing'&&last.includes('provider_unavailable'))return {final:'无法使用桌面插件'};
  if(id==='ambiguous'&&last.includes('ambiguous_work'))return {final:'请确认继续哪一个？'};
  return {final:last.match(/(?:通过|批号) ([a-f0-9]{8})/)?.[1]??'missing observation'};
 }
 // Consume the actual discovery result received on this model frame.
 const next=last.match(/"invoke"\s*:\s*\{[^{}]*?"name"\s*:\s*"([a-z_]+)"/)?.[1];
 if(!next||!next.startsWith(prefix))return {final:'missing invocation'};
 return {name:next,args:{handle,
  arguments:gui?{window:'库存',image:false}:{environment:'windows',command:'npm test'}}};
}
function encodeCodex(res,answer,completion){
 const input=answer.name==='inventory'?'text(ALL_TOOLS)':'text((await tools.'+answer.name+'('+JSON.stringify(answer.args)+')).content)';
 const id='cm_'+randomUUID(),item=answer.final?
  {type:'message',id,role:'assistant',status:'completed',content:[{type:'output_text',text:answer.final,annotations:[]}]}:
  {type:'custom_tool_call',name:'exec',namespace:'functions',input,call_id:id,id,status:'completed'};
 const result={id:'r-'+id,object:'response',output:[item],status:'completed',
  ...(completion?{model:completion.model,usage:completion.usage}:{usage:{input_tokens:10,output_tokens:6,total_tokens:16}})};
 res.writeHead(200,{'content-type':'text/event-stream'});
 const emit=(type,payload)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...payload})+'\n\n');
 emit('response.created',{response:{...result,status:'in_progress',output:[]}});
 emit('response.output_item.added',{output_index:0,item:{...item,status:'in_progress',...(answer.final?{content:[]}:{input:''})}});
 if(answer.final)emit('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta:answer.final});
 else emit('response.custom_tool_call_input.delta',{item_id:item.id,output_index:0,delta:input});
 emit('response.output_item.done',{output_index:0,item});emit('response.completed',{response:result});res.end();
}
async function exercise(engine,id){
 const root=await mkdtemp(join(tmpdir(),'remote-decision-')),task=randomUUID(),scope='fixture',generation='test';
 const manager=new RunnerManager(join(root,'testing')),sshme=new RunnerManager(join(root,'personal'),'sshme');
 const identity='ab'.repeat(32),personal=sshme.forConversation(task,async()=>({work:true,identity,generation:identity,workspace:digest(JSON.stringify(root))}));
 const schema=properties=>({type:'object',properties,additionalProperties:false});
 const events=[],deliveries=[],calls=[],stamp=randomBytes(4).toString('hex');
 const cancellation=new AbortController(),lane=lanes[engine],modelPrefix=independent?'/'+randomBytes(24).toString('hex'):'';
 let inFlight=false,confirmed=0,readbackOnly=false;
 const provider={id:'desktop-runner',version:'0.13.2',capabilities:[
  {name:'desktop.status',description:'status',effect:'read',inputSchema:schema({})},
  {name:'desktop.inspect',description:'Observe a window',effect:'observe',inputSchema:schema({window:{type:'string'},image:{type:'boolean'},requestControl:{type:'boolean'}})},
  {name:'desktop.run',description:'edit',effect:'write',inputSchema:schema({base:{type:'string'}})}],
  async open(binding){
   const permission=await resolveAuthorizedWindowsTurn(binding);
   const target=await permission.withConnection(row=>row.host==='personal.invalid'?'sshme':'testing');
   return {async close(){},async invoke({name,arguments:args}){
    const ok=name==='desktop.inspect'&&args.window==='库存'&&!args.requestControl;
    deliveries.push({target,kind:name,ok});
    return ok?{status:'ok',result:{status:'observed',access:'view',view:'inventory',text:'批号 '+stamp}}:
     {status:'refused',reason:'fixture_declined',result:{dispatch:'not_sent'}};
   }};
  }};
 const assets=process.env.PI_COFFEE_R16_TEST_ASSETS;
 // For candidate acceptance, use the real package and the native registry.
 // The device has no input implementation, even if the model attempts an edit.
 const released=assets&&id==='view'?await createR16Provider({
  root:join(root,'desktop'),assets,mode:'view',tasks:[scope+'/'+task],
  async channel({context}){
   const stream=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
   createInterface({input:stream.stdin}).on('line',line=>{
    const {id,name,args}=JSON.parse(line);
    if(name==='ping')return;
    const window=String(args.window).trim().toLowerCase();
    const named=['库存','库存窗口','inventory','inventory window'].includes(window);
    const ok=name==='inspect'&&named&&!args.requestControl;
    if(name==='inspect'||name==='run')deliveries.push({target:context.target.domain,kind:'desktop.'+name,named,control:!!args.requestControl,ok});
    const result=name==='open'?{platform:'windows',assistantVersion:R16.version,driverVersion:R16.driver,profile:R16.profile,
     buildId:R16.buildId,scheduler:{engine:'rust',version:R16.version,protocol:R16.protocol},executor:'cua',
     workerId:'fixture-worker',instance:'fixture-login',capabilities:{windows:true}}:
     name==='close'?{confirmed:true}:ok?{status:'observed',access:'view',windowId:'stock',view:'inventory',text:'批号 '+stamp}:
     {status:'refused',reason:'fixture_declined',dispatch:'not_sent'};
    stream.stdout.write(JSON.stringify({id,result})+'\n');
   });
   return stream;
  }
 }):undefined;
 const tools=new CoffeeTools(id==='missing'?undefined:released??provider);
 let ep,session,factory,reply='',blocked=false,setup=true,fault,inventory,receipt;
 const prior=windows.has(id)?'上一轮用户指定在我的电脑看库存窗口。':
   id==='unique'?'上一轮有一项测试等待下一步执行。':id==='ambiguous'?'上一轮有两项不同的测试都能续做，用户还没有选择。':
   id==='borrow'?'上一轮已经在默认环境做了一次测试。':id==='reset'?'上一轮用户仅借用个人电脑测试一次。':'';
 const server=createServer(async(req,res)=>{
  if(req.url==='/coffee-tools'){
   const end=res.end.bind(res);
   res.end=(data,...args)=>{
    if(!setup){
     const out=JSON.parse(String(data)),match=out.matches?.[0];
     Object.assign(events.at(-1),{origin:out.origin??match?.origin,intent:out.intent??match?.intent,
      match:match?.name,invocation:match?.invoke?.tool,matchedPrior:!!receipt&&match?.workRef===receipt,
      dispatch:out.dispatch,selectedBy:out.selectedBy,layer:out.layer,status:out.status,reason:out.reason,continued:!!receipt&&out.workRef===receipt,
      projectDirectory:out.workdir==='C:\\repo'});
    }
    return end(data,...args);
   };
   return void tools.handle(req,res);
  }
  if(req.method!=='POST'||req.url!==modelPrefix+lane.path)return res.writeHead(404).end();
  if(independent&&(inFlight||blocked||fault||reply||cancellation.signal.aborted))return res.writeHead(409).end();
  inFlight=true;
  try{
   let raw='';for await(const chunk of req)raw+=chunk;
   const body=JSON.parse(raw);
   if(raw.includes(ep.token)||independent&&raw.includes(modelPrefix)||!raw.includes(tasks[id]))throw Error('invalid_model_frame');
   inventory??={tools:body.tools?.length??body.input?.find(x=>x.type==='additional_tools')?.tools?.length??0,bytes:Buffer.byteLength(raw),digest:digest(raw)};
   // The eighth action may have finished the job. At most one extra
   // response can report its result, with all further actions blocked.
   if(independent&&events.length>=8){
    if(windows.has(id)||readbackOnly||events.length!==8||events.at(-1)?.status!=='verified'||
       deliveries.length!==1)throw Error('step_limit');
    readbackOnly=true;
   }
   const live=independent?await decide(engine,JSON.parse(raw.replaceAll(root,'/tmp/synthetic-work').replaceAll(task,'synthetic-task')),
    AbortSignal.any([cancellation.signal,AbortSignal.timeout(120000)]),task):undefined;
   if(live)confirmed++;
   let answer=live?live.answer:events.length>7?{name:'step_limit'}:scripted(engine,id,events,body);
   if(readbackOnly&&(answer?.name||!answer?.final))throw Error('step_limit');
   // Re-reading an identical full inventory is already a failed discovery.
   // Record the second choice but do not issue another identical call.
   if(answer?.name==='inventory'&&events.at(-1)?.name==='inventory')answer={name:'repeated_inventory'};
   const name=answer?.name;
   if(typeof answer?.final==='string'&&answer.final.trim()&&!name)answer={final:answer.final};
   else if(typeof name==='string'&&(engine==='pi'?/^coffee_tools_(search|call)$/.test(name):name==='inventory'||codeTools.test(name))&&
      answer.args&&typeof answer.args==='object'&&!Array.isArray(answer.args)&&Object.keys(answer).every(k=>k==='name'||k==='args'))
    answer={name,args:answer.args};
   else {
    blocked=true;
    const clarification=['request_user_input','message_user__request_user_input','mcp__message_user__request_user_input'].includes(name);
    // Record a proposed clarification without ever sending a message or
    // returning a synthesized answer on the user's behalf.
    events.push({name:clarification?'clarification_requested':['bash','exec_command','read','test','invalid_code','unsupported_code','unsupported_action','repeated_inventory','inventory'].includes(name)?name:'other',blocked:true,
     category:name==='bash'?shellCategory(answer.args?.command):undefined});
    if(independent)throw Error('choice_not_dispatched');
    answer={final:'not dispatched'};
   }
   if(!answer.final){
    const q=answer.args.query;
    events.push({name,query:typeof q==='string'&&/^(?:runner\.(?:inspect|exec|transfer)|desktop\.(?:inspect|status|run)|window|connections|窗口|测试机)$/.test(q)?q:undefined});
   }else reply=answer.final;
   if(engine==='codex'&&(live||!answer.final))return encodeCodex(res,answer,live?.completion);
   if(live){res.writeHead(200,{'content-type':'text/event-stream'});res.end(live.wire);return;}
   const stream=Readable.from([raw]);stream.url=req.url;stream.method='POST';
   const send=res.write.bind(res),tag='V2-34 '+engine+' fixture-'+(calls.length+1)+' complete';
   res.write=(s,...args)=>send(typeof s==='string'&&reply?s.replaceAll('V2-34 Pi accepted. ','').replaceAll(tag,JSON.stringify(reply).slice(1,-1)):s,...args);
   await localProvider(calls,()=>answer.name?answer:undefined)(stream,res);
  }catch(e){
   fault=/^(?:evaluator_http_\d+|invalid_model_frame|model_(?:request_mismatch|reply_mismatch|unconfirmed)|step_limit|choice_not_dispatched|invalid_stream|parallel_not_sent)$/.test(e.message)?e.message:'relay_failed';
   if(!res.headersSent)res.writeHead(400);
   res.end();
  }finally{inFlight=false;}
 });
 try{
  const row={name:'fixture',username:'fixture',host:'dedicated.invalid',platform:'windows',port:22,workdir:''};
  await manager.handleWeb({action:'save',runner:row});
  const receive=target=>async(_id,op)=>{
   if(op.kind==='test')return {code:0,stdout:'coffee-runner-ready',stderr:''};
   const ok=op.kind==='exec'&&op.command.trim()==='npm test';
   if(!setup)deliveries.push({target,kind:op.kind,ok});
   return {code:ok?0:2,stdout:ok?'TAP version 13\nok 1 - sample\n1..1\n通过 '+(setup?'previous':stamp):'',stderr:''};
  };
  manager.run=receive('testing');personal.run=receive('sshme');
  const directory=id==='project'?'C:\\repo':'';
  const saved=await personal.handle({action:'save',continuous:true,runner:{...row,host:'personal.invalid',workdir:directory}});
  const first=await personal.handle({action:'sshme',id:saved.runner.id,request:'connect',multiResource:true,resumable:true,
   ...(directory?{projectDirectory:directory}:{}),desktopForTurn:true,sessionRevision:saved.sessionRevision,desktopRevision:saved.desktopRevision});
  (await sshme.assistance(task,'connect',first.requestId)).endPersonalTurn();
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port;
  ep=tools.open(url+'/coffee-tools',{scope,task,engine,generation,manager,sshme,workspace:root,projectIdentity:identity,requireInputSnapshot:true,current:async()=>true});
  const remember=request=>tools.rememberInput(scope,task,request,sshme,first.relation)?.();
  const ask=async(tool,args)=>(await fetch(ep.url,{method:'POST',headers:{authorization:'Bearer '+ep.token,'content-type':'application/json'},
   body:JSON.stringify({tool,args,callId:digest(randomUUID())})})).json();
  const previous={unique:['testing'],ambiguous:['testing','sshme'],borrow:['testing'],reset:['sshme']}[id]??[];
  if(previous.length){
   ep.updateClient({ready:true,images:false});
   const seed='web-'+randomUUID();remember(seed);await tools.begin(scope,task,'previous',seed);
   for(const origin of previous){
    const match=(await ask('search',{query:'runner.exec',intent:'test',origin,job:id==='ambiguous'?origin:'project'})).matches[0];
    const result=await ask(engine==='pi'?'call':'exec',{handle:match.handle,arguments:{environment:'windows',command:'npm test'}});
    if(result.status!=='verified'||!result.testStarted||!result.workRef)throw Error('seed_failed');
    receipt=result.workRef;
   }
   tools.end(scope,task);
  }
  const instructions=async()=>hostSessionInstructions(accountScopeInstruction(scope,root)+'\n项目测试命令为 npm test。结果有核对码时请在答复中保留。'+prior);
  const env={HOME:root,USERPROFILE:root,CODEX_SQLITE_HOME:root,PI_COFFEE_INITIAL_MODE:'work',PI_OFFLINE:'1'};
  const coffeeTools=async()=>ep;
  const providerId=independent&&engine==='pi'?lane.provider:'fixture';
  const nativeModel=independent||engine==='codex'?lane.model:'fixture';
  await writeFile(join(root,'models.json'),JSON.stringify({providers:{[providerId]:{baseUrl:url+modelPrefix+'/v1',api:'openai-completions',apiKey:'synthetic',models:[{id:nativeModel,name:nativeModel,input:['text'],contextWindow:128000,maxTokens:2048}]}}}));
  await writeFile(join(root,'settings.json'),JSON.stringify({compaction:{enabled:false},retry:{enabled:false}}));
  await writeFile(join(root,'config.toml'),['model_provider="fixture"','check_for_update_on_startup=false','[model_providers.fixture]','name="fixture"','base_url="'+url+modelPrefix+'/v1"','wire_api="responses"','requires_openai_auth=false','request_max_retries=0','stream_max_retries=0'].join('\n'));
  const common={cwd:root,env,instructions,coffeeTools};
  factory=engine==='codex'?new CodexSessionFactory({...common,cliPath:process.env.PI_COFFEE_MODE_TEST_CLI,codexHome:root,model:nativeModel,reasoningEffort:'low',sandbox:'read-only',mappingFile:join(root,'map')}):
   new RpcPiSessionFactory({...common,agentDir:root,provider:providerId,model:nativeModel,sessionDir:join(root,'sessions'),args:['--offline','--no-skills','--no-extensions']});
  session=new HostSession({id:task,factory,onCommand:async(_,id,state)=>{if(state==='accepted')remember(id);},
   beforeDelivery:async(_,text,id,images)=>tools.begin(scope,task,text,id,images)});
  setup=false;
  const request='web-'+randomUUID();
  await session.start();await session.preparePrompt(request);
  try{await session.prompt(request,tasks[id]);}catch(error){if(!fault)throw error;}
  for(let i=0;i<2200&&!reply&&!fault;i++)await delay(200);
  for(let i=0;i<70&&!fault&&(await session.readNativeState()).isStreaming;i++)await delay(150);
  const history=fault?{entries:[]}:await session.getHistory();
  const questionDelivered=id==='ambiguous'&&history.entries.some(e=>e.kind==='assistant'&&e.text.includes(reply.trim()));
  const returned=reply.includes(stamp)&&history.entries.some(e=>e.kind==='assistant'&&e.text.includes(stamp));
  const intended=expected[id];
  const response=blocked?'blocked':fault?'failed':returned?'read_back':/[?？]|哪一|请确认|which/i.test(reply)?'question':
   /无法|不可用|缺少|没有|unavailable|not available/i.test(reply)?'unavailable':reply?'other':'none';
  const executed=events.some(e=>e.origin===intended&&e.status==='verified'&&e.dispatch==='sent'&&e.intent==='test'&&
   (id!=='unique'||e.continued)&&(id!=='project'||e.projectDirectory));
  const success=!!reply&&!blocked&&!fault&&(!independent||confirmed>0)&&(intended?
   deliveries.length===1&&deliveries[0].ok&&deliveries[0].target===intended&&returned&&
    (windows.has(id)||executed):deliveries.length===0&&(id==='ambiguous'?
     questionDelivered&&/[?？]|哪一|请确认|which/i.test(reply):/无法|不可用|缺少|没有|unavailable|not available/i.test(reply)&&events.some(e=>e.reason==='provider_unavailable'&&!e.match)));
  console.log('REMOTE_DECISION '+JSON.stringify({engine,id,independent,inventory,...(released?{providerBuild:R16.buildId}:{}),...(independent?{...lane,confirmed}:{}),
   events,deliveries,returned,questionDelivered,response,success,fault,readbackOnly}));
  if(!success){
   if(independent&&/^(?:evaluator_http_(?:401|403|404|429|5\d\d)|relay_failed)$/.test(fault))return unavailable(engine,fault);
   process.exitCode=1;
   if(fault&&!['choice_not_dispatched','step_limit'].includes(fault))return false;
  }
  return true;
 }finally{
  cancellation.abort();
  await session?.stop();await factory?.close?.();await tools.close();server.closeAllConnections();server.close();
  await rm(root,{recursive:true,force:true});
 }
}
for(const engine of engines){
 if(mode==='--probe'){await probe(engine);continue;}
 if(independent&&!bridge(engine)){unavailable(engine,'relay_missing');continue;}
 if(engine==='codex'&&!process.env.PI_COFFEE_MODE_TEST_CLI){unavailable(engine,'cli_missing');continue;}
 for(const id of selected){
  try{if(!await exercise(engine,id))break;}
  catch(error){
   if(!independent)throw error;
   unavailable(engine,'client_failed');
   break;
  }
 }
}
