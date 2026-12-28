// Real Browser/controller with synthetic HTTP/WS. No account or model call.
import {createServer} from 'node:http';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {join,resolve,extname} from 'node:path';
import {WebSocketServer} from 'ws';
import {chromium} from 'playwright';
import {once} from 'node:events';
const tasks=['a','b'].map(id=>({id,engine:'codex',workspaceKind:'chat',name:id,cwd:'/fixture/'+id,creationState:'ready',createdAt:new Date().toISOString()})),creates=[],prompts=[],errors=[],evidence=[],commands=[],compactions=[];let delayed;
const models=[{provider:'codex',id:'gpt-6.1-sol'},{provider:'codex',id:'gpt-6-luna'}];
const goals=new Map();let activeSocket;
const reply=(res,value)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value));};
const server=createServer(async(req,res)=>{
 const path=new URL(req.url,'http://fixture').pathname;
 if(path==='/auth/me')return reply(res,{auth:true,user:'synthetic-chat'});
 if(path==='/api/me')return reply(res,null);
 if(path==='/api/engines')return reply(res,{chatEngines:['pi','codex'],contextResetEngines:['pi','codex'],clearChatContext:true,engines:[{id:'pi',available:true},{id:'codex',available:true,modelCatalog:true}]});
 if(path==='/api/workspace'){
  let raw='';for await(const chunk of req)raw+=chunk;const input=raw?JSON.parse(raw):{};
  if(input.action==='conversation'){creates.push(input);const task={...input,cwd:'/synthetic/chats/'+input.id,branch:'',createdAt:new Date().toISOString(),creationState:'ready'};tasks.push(task);return reply(res,task);}
  if(input.action)return reply(res,{state:'local',files:[]});
  return reply(res,{projects:[],conversations:tasks,capabilities:{chatWorkspaces:true},sidebar:{showGroups:false,assignments:{},collapsed:[]}});
 }
 if(path==='/api/conversations/a/native-export'){res.writeHead(200,{'content-type':'text/markdown'});return res.end('# Full export\nOldest message\nLatest message');}
 if(path.startsWith('/api/'))return reply(res,{});
 const file=path==='/'||/^\/conversations\/[\w-]+$/.test(path)?'index.html':path.slice(1);
 if(!/^[\w.-]+$/.test(file)){res.writeHead(404);return res.end();}
 try{const content=await readFile(join(resolve('public'),file));res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'}[extname(file)]||'application/octet-stream'});res.end(content);}catch{res.writeHead(404);res.end();}
});
const wss=new WebSocketServer({server,path:'/ws'});
wss.on('connection',socket=>{
 activeSocket=socket;
 const send=frame=>socket.send(JSON.stringify({v:1,...frame}));
 const values=()=>({models,current:{provider:'codex',id:socket.model||'gpt-6.1-sol'},thinkingLevel:'medium',thinkingLevels:['medium'],context:{preset:'272k'}});
 socket.on('message',raw=>{
  const frame=JSON.parse(String(raw));
  if(frame.type==='list_sessions')send({type:'sessions',sessions:tasks});
  if(frame.type==='get_model_catalog')send({type:'model_catalog',requestId:frame.requestId,engine:'codex',...values()});
  if(frame.type==='open'){socket.task=frame.sessionId;send({type:'opened',engine:'codex',sessionId:frame.sessionId,state:{},capabilities:{commands:true,models:true,stats:true,stop:true,followUp:true,rename:true,compact:true}});send({type:'history',sessionId:frame.sessionId,entries:[]});}
  if(frame.type==='get_commands')send({type:'commands',commands:[{name:'cat-skills:tdd',source:'skill',invocation:'$cat-skills:tdd'}]});
  if(frame.type==='get_stats')send({type:'stats',requestId:frame.requestId,sessionId:socket.task,stats:{contextUsage:{tokens:1000,contextWindow:272000},tokens:{input:0,output:0,total:0}}});
  if(frame.type==='get_models')send({type:'models',requestId:frame.requestId,sessionId:socket.task,...values()});
  if(frame.type==='set_model'){socket.model=frame.id;send({type:'ack',operation:frame.type,requestId:frame.requestId});}
  if(frame.type==='set_thinking')send({type:'ack',operation:frame.type,requestId:frame.requestId});
  if(frame.type==='compact'){compactions.push(frame);send({type:'event',sessionId:socket.task,event:{type:'context_operation',active:true,mode:frame.mode}});}
  if(frame.type==='abort')send({type:'event',sessionId:socket.task,event:{type:'context_operation',active:false,success:false,mode:'handoff',message:'Cancelled'}});
  if(frame.type==='agent_command'){
   commands.push(frame);const task=socket.task;
   const answer=()=>{
    if(frame.args==='pause'||frame.args==='resume')goals.set(task,{...goals.get(task),status:frame.args==='pause'?'paused':'active'});
    else if(frame.args==='clear')goals.delete(task);
    else if(frame.args)goals.set(task,{objective:frame.args,status:'active',tokensUsed:1200,tokenBudget:50000});
    const goal=goals.get(task)||null;
    if(frame.args)send({type:'event',sessionId:task,event:{type:'goal_updated',goal}});
    send({type:'agent_command_result',requestId:frame.requestId,sessionId:task,name:frame.name,text:JSON.stringify({goal})});
   };if(frame.args==='delayed')delayed=answer;else answer();
  }
  if(frame.type==='prompt'){prompts.push({model:socket.model,...frame});send({type:'ack',operation:'prompt',requestId:frame.requestId});server.emit('fixture-prompt');}
 });
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let browser;
try{
 browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
 const page=await browser.newPage();
 const capture=async(label,selector)=>{
  if(!process.env.EVIDENCE_DIR)return;
  await mkdir(process.env.EVIDENCE_DIR,{recursive:true});
  await page.locator(selector).screenshot({path:join(process.env.EVIDENCE_DIR,label+'.png')});
 };
 page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(6000);
 await page.goto('http://127.0.0.1:'+server.address().port);await page.locator('[data-session-id="a"] .session-main').click();
 await page.locator('#prompt').fill('/goal Finish tests');await page.locator('#send').click();await page.locator('#native-command-result h2').filter({hasText:'Codex /goal'}).waitFor();
 if(commands.filter(c=>c.args).length!==1||prompts.length)throw Error('Goal became a prompt');await page.locator('#native-command-result').getByRole('button',{name:'关闭',exact:true}).click();
 await page.locator('#goal-state').filter({hasText:'进行中'}).waitFor();
 activeSocket.send(JSON.stringify({v:1,type:'event',sessionId:'a',event:{type:'agent_settled'}}));
 if(await page.locator('#goal-status').isHidden())throw Error('A turn boundary hid the persistent goal');
 await page.getByRole('button',{name:'暂停',exact:true}).click();await page.locator('#goal-state').filter({hasText:'已暂停'}).waitFor();
 await page.getByRole('button',{name:'继续',exact:true}).click();await page.locator('#goal-state').filter({hasText:'进行中'}).waitFor();
 await page.reload();await page.locator('#goal-state').filter({hasText:'进行中'}).waitFor();
 // Measure the text itself. An expanding objective box can mask a large gap.
 const showGoal=async goal=>{
  activeSocket.send(JSON.stringify({v:1,type:'event',sessionId:'a',event:{type:'goal_updated',goal}}));
  await page.waitForFunction(text=>document.querySelector('#goal-objective').textContent===text,goal.objective);
 };
 const strip=page.locator('#goal-status');
 await page.setViewportSize({width:1920,height:900});
 await showGoal({status:'complete',objective:'按计划完成检查并定时汇报进度',timeUsedSeconds:10796});
 const gap=await strip.evaluate(node=>{
  const text=document.createRange();
  text.selectNodeContents(node.querySelector('#goal-objective'));
  return node.querySelector('#goal-usage').getBoundingClientRect().left-text.getBoundingClientRect().right;
 });
 await capture('goal-complete','#goal-status');
 if(gap<0||gap>12)throw Error('Unexpected gap after goal text: '+gap+'px');
 await showGoal({...goals.get('a'),objective:'长目标内容'.repeat(100)});
 for(const width of [1280,390]){
  await page.setViewportSize({width,height:844});
  const fits=await strip.evaluate(node=>{
   const objective=node.querySelector('#goal-objective');
   return node.scrollWidth<=node.clientWidth+1&&objective.clientWidth>0&&objective.scrollWidth>objective.clientWidth&&
    [...node.querySelectorAll('.goal-label, .goal-usage, button')].every(el=>!el.clientWidth||el.scrollWidth<=el.clientWidth+1);
  });
  if(!fits)throw Error('Long goal displaced its controls at '+width);
 }
 evidence.push({completedGoalGapPx:gap,longGoalFits:true});
 await showGoal(goals.get('a'));
 await page.setViewportSize({width:390,height:844});
 const layout=await page.locator('#goal-status').evaluate(node=>({width:node.getBoundingClientRect().width,height:node.getBoundingClientRect().height,scroll:node.scrollWidth,client:node.clientWidth}));
 if(layout.scroll>layout.client+1||layout.height>60)throw Error('Goal strip overflowed mobile composer');
 const sendChild=(cursor,rows)=>activeSocket.send(JSON.stringify({v:1,type:'event',sessionId:'a',cursor,
  event:{type:'subagent_count',count:rows.length,subagents:rows,subagentsAt:Date.now()}}));
 const child={id:'codex-1',name:'reviewer',model:'gpt-6.3-astra',thinkingLevel:'high',status:'running',startedAt:Date.now()-65000,tokens:1002};
 sendChild(1,[child]);
 await page.locator('#subagent-toggle').filter({hasText:'gpt-6.3-astra high'}).click();
 await page.locator('[data-field=model]').filter({hasText:'gpt-6.3-astra high'}).waitFor();
 await capture('mobile-tasks','.composer-wrap');
 sendChild(2,[child,{...child,id:'codex-2',name:'tester',thinkingLevel:'low'}]);
 await page.locator('[data-field=model]').filter({hasText:'gpt-6.3-astra low'}).waitFor();
 if(await page.locator('#subagent-details').evaluate(node=>node.scrollWidth>node.clientWidth+1))throw Error('Mobile child panel overflow');
 await page.locator('#goal-details').click();
 const goalMenu=page.locator('#native-command-result');
 const action=name=>goalMenu.getByRole('button',{name,exact:true});
 await action('暂停').click();await action('继续').waitFor();
 await capture('mobile-goal','#native-command-result .modal');
 await action('继续').click();await action('暂停').waitFor();
 await action('关闭').click();
 await page.setViewportSize({width:1280,height:800});
 await capture('desktop-tasks','.composer-wrap');
 await page.locator('#prompt').fill('/goal');
 await page.locator('#slash [data-goal-action=pause]').click();
 await page.locator('#goal-state').filter({hasText:'已暂停'}).waitFor();
 if(await page.locator('#prompt').inputValue())throw Error('Picked goal command left in the prompt');
 await page.locator('#prompt').fill('/goal');await page.locator('#send').click();
 await action('继续').waitFor();
 await capture('desktop-goal','#native-command-result .modal');
 await action('取消目标').click();
 await goalMenu.locator('pre').filter({hasText:'没有设置目标'}).waitFor();
 await page.locator('#goal-status').waitFor({state:'hidden'});
 await action('关闭').click();
 if(!await page.locator('#subagent-details').isVisible()||prompts.length||
    commands.filter(c=>c.args).map(c=>c.args).join(',')!=='Finish tests,pause,resume,pause,resume,pause,clear')
  throw Error('Goal action leaked to another row, repeated or became a prompt');
 sendChild(3,[]);
 evidence.push({goalPicker:true,goalActions:true,goalClear:true,perChildEffort:true,goalAndChildrenIndependent:true});

 evidence.push({persistentGoal:true,pauseResumeWithoutPrompt:true,goalRestoredAfterReload:true,mobileGoalLayout:layout});
 await page.locator('#prompt').fill('/logout');await page.locator('#send').click();if(await page.locator('#prompt').inputValue()!=='/logout'||prompts.length)throw Error('Unsupported command lost draft or sent prompt');
 await page.locator('#prompt').fill('/export');const downloading=page.waitForEvent('download');await page.locator('#send').click();const download=await downloading;const exported=await readFile(await download.path(),'utf8');if(!exported.includes('Oldest message'))throw Error('Export was not downloaded');
 await page.locator('#prompt').fill('/goal delayed');await page.locator('#send').click();
 for(let i=0;i<50&&!delayed;i++)await page.waitForTimeout(10);if(!delayed)throw Error('Delayed request absent');
 await page.locator('#prompt').fill('/rename');await page.locator('#send').click();await page.locator('#modal-title').filter({hasText:'重命名'}).waitFor();delayed();await page.locator('#native-command-result').waitFor();
 if(!await page.locator('#modal-title').innerText().then(text=>text.includes('重命名')))throw Error('Command result replaced an existing dialog');await page.locator('#native-command-result').getByRole('button',{name:'关闭',exact:true}).click();await page.locator('#modal-cancel').click();delayed=undefined;
 await page.locator('#prompt').fill('/goal delayed');await page.locator('#send').click();await page.waitForFunction(()=>document.querySelector('#prompt').value==='/goal delayed');
 for(let i=0;i<50&&!delayed;i++)await page.waitForTimeout(10);if(!delayed)throw Error('Delayed request absent');
 await page.locator('[data-session-id="b"] .session-main').click();delayed();await page.waitForTimeout(100);if(await page.locator('#native-command-result').count())throw Error('Late native result painted another task');
 // Only the context-menu button chooses Handoff; cancellation and task switching cannot submit it.
 await page.locator('#task-details-btn').click();await page.locator('#sp-compact').click();await page.locator('#modal-title').filter({hasText:'交接压缩'}).waitFor();
 await page.locator('#modal-cancel').click();if(compactions.length)throw Error('Cancelled Handoff submitted');
 await page.locator('#task-details-btn').click();await page.locator('#sp-compact').click();
 await page.evaluate(()=>{history.pushState({},'', '/conversations/a');window.dispatchEvent(new PopStateEvent('popstate'));});await page.locator('#modal-ok').click();await page.waitForTimeout(50);
 if(compactions.length)throw Error('Task-switch confirmation submitted Handoff');
 await page.locator('#prompt').fill('/compact');await page.locator('#send').click();await page.locator('#modal-title').filter({hasText:'压缩上下文？'}).waitFor();await page.locator('#modal-ok').click();
 await page.waitForFunction(()=>document.querySelector('#send').disabled);if(compactions.length!==1||compactions[0].mode)throw Error('/compact started custom Handoff');
 await page.locator('#stop').click();
 await page.locator('#task-details-btn').click();await page.locator('#sp-compact').click();await page.locator('#modal-ok').click();
 for(let i=0;i<50&&compactions.length<2;i++)await page.waitForTimeout(10);
 if(compactions.length!==2||compactions[1].mode!=='handoff'||compactions[1].acceptDrift!==true)throw Error('Context-menu Handoff dispatch missing');
 await page.locator('#stop').click();
 evidence.push({manualHandoffConfirmed:true,cancelAndTaskSwitchFenced:true,nativeSlashCompactionPreserved:true});
 evidence.push({goalWithoutPrompt:true,unsupportedDraftRetained:true,exportDownload:true,lateResponseFenced:true,existingDialogPreserved:true});
 await page.locator('#prompt').fill('/tdd fix the focused regression');
 await page.waitForFunction(()=>!document.querySelector('#send').disabled);
 const skillSent=once(server,'fixture-prompt',{signal:AbortSignal.timeout(6000)});
 await page.locator('#prompt').press('Enter');await skillSent;
 if(prompts.length!==1||prompts[0].text!=='$cat-skills:tdd fix the focused regression')throw Error('Pasted slash alias did not reach the native Skill prompt path');
 evidence.push({pastedSlashSkill:true,nativeSkillNameRetained:true});
 if(errors.length)throw Error(JSON.stringify(errors));
 const result={passed:true,evidence,errors};console.log(JSON.stringify(result));
 if(process.env.EVIDENCE_DIR){await mkdir(process.env.EVIDENCE_DIR,{recursive:true});await writeFile(join(process.env.EVIDENCE_DIR,'codex-commands.json'),JSON.stringify(result));}
}finally{await browser?.close();for(const socket of wss.clients)socket.terminate();await new Promise(resolve=>wss.close(resolve));server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
