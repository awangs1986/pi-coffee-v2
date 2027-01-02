import './github-env-probe.mjs';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, watch } from "node:fs";
import { join } from "node:path";
import {spawn} from "node:child_process";
import readline from "node:readline";
import { randomUUID } from "node:crypto";

if(process.argv.includes('login') && process.argv.includes('status')) {
  console.error('Logged in using ChatGPT');
  process.exit(0);
}

// Stand-in for `codex app-server` (JSON-RPC over stdio, no "jsonrpc" field).
// Threads persist in $CODEX_HOME/fake-threads.json so a second process can
// list and resume them, like Codex's rollout files. A turn runs one command,
// streams two text deltas and completes; with an approval policy other than
// "never" the command first asks the client for approval.
const home = process.env.CODEX_HOME ?? ".";
mkdirSync(home, { recursive: true });
appendFileSync(join(home, "started-pids"), process.pid + "\n");
const store = join(home, "fake-threads.json");
const threads = existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : {};
const save = id => {if(threads[id]){const dir=join(home,'rollouts');mkdirSync(dir,{recursive:true});const file=join(dir,id+'.jsonl');if(!existsSync(file))writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id,cwd:threads[id].cwd,base_instructions:{text:threads[id].baseInstructions??'NATIVE_BASE_ORIGINAL'}}})+'\n');}const disk=existsSync(store)?JSON.parse(readFileSync(store,'utf8')):{};if(threads[id])disk[id]=threads[id];else delete disk[id];writeFileSync(store,JSON.stringify(disk));};
let counter = 0;
const uid = (prefix) => `${prefix}-${process.pid}-${++counter}`;
const now = () => Math.floor(Date.now() / 1000);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ method, params });
// Ordering fixtures advance only when their public HTTP/WS assertions have
// observed the preceding phase. No machine-speed assumption decides an outcome.
function waitTrackingGate(name) {
  const file=join(home,name);
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>finish(Error('Tracking fixture gate timed out: '+name)),30000);
    const watcher=watch(home,()=>{if(existsSync(file))finish();});
    function finish(error){clearTimeout(timer);watcher.close();if(error)reject(error);else resolve();}
    watcher.on('error',finish);
    if(existsSync(file))finish();
  });
}
const pendingServerRequests = new Map();
let nextServerId = 1000;
const settings = new Map(); // threadId -> { approvalPolicy }
const active = new Map();   // threadId -> { turnId, interrupted }
const createdHere=new Set();
// Account meters as `account/rateLimits/read` reports them (ChatGPT login);
// FAKE_CODEX_NO_LIMITS mimics an API-key login that has none.
const rateLimits = process.env.FAKE_CODEX_NO_LIMITS ? null : {
  primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1788265323 },
  secondary: { usedPercent: 61, windowDurationMins: 10080, resetsAt: 1788765541 },
  planType: "plus",
};

function threadView(thread, withTurns) {
  return {
    id: thread.id, sessionId: thread.id, forkedFromId: null, parentThreadId: null, preview: thread.preview ?? "",
    ephemeral: false, historyMode: "paginated", modelProvider: "openai", model: thread.model ?? "gpt-fake",
    reasoningEffort: thread.effort ?? null, createdAt: thread.createdAt, updatedAt: thread.updatedAt, recencyAt: thread.updatedAt,
    status: { type: active.has(thread.id) || thread.activeExternally || (process.env.FAKE_CODEX_BACKGROUND_FILE && existsSync(process.env.FAKE_CODEX_BACKGROUND_FILE)) ? "active" : "idle" }, path: join(home,"rollouts",thread.id+".jsonl"), cwd: thread.cwd, cliVersion: "fake", originator: "pi_coffee",
    source: thread.source ?? "appServer", threadSource: null, agentNickname: null, agentRole: null, gitInfo: null, name: thread.name ?? null,
    turns: withTurns ? thread.turns : [],
  };
}

async function askApproval(threadId, turnId, itemId, command) {
  const id = nextServerId++;
  return new Promise((resolve) => {
    pendingServerRequests.set(id, resolve);
    send({ id, method: "item/commandExecution/requestApproval", params: { kind: "command", threadId, turnId, itemId, startedAtMs: Date.now(), approvalId: null, environmentId: null, command, cwd: "/", reason: "fake needs approval" } });
  });
}

async function mishuCall(config,input){
  const child=spawn(config.command,config.args,{env:{...process.env,...config.env},stdio:['pipe','pipe','ignore']});
  const lines=readline.createInterface({input:child.stdout});let next=0;const waiting=new Map();
  lines.on('line',line=>{const message=JSON.parse(line),callback=waiting.get(message.id);if(callback){waiting.delete(message.id);callback(message.result);}});
  const request=(method,params)=>new Promise(resolve=>{const id=++next;waiting.set(id,resolve);child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});
  try{await request('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'fixture',version:'1'}});return await request('tools/call',{name:'mishu',arguments:input});}
  finally{child.stdin.end();child.kill();lines.close();}
}

async function runTurn(thread, input, options) {
  const guidance=[thread.baseInstructions,process.env.FAKE_DEVELOPER_INSTRUCTIONS].filter(Boolean).join('\n');writeFileSync(join(home,'fake-guidance.json'),JSON.stringify(guidance));
  const turnId = options.turnId ?? uid("turn");
  const state = { turnId, interrupted: false };
  active.set(thread.id, state);
  const text = input.filter((part) => part.type === "text").map((part) => part.text).join("\n");
  const images = input.filter((part) => part.type === "image").length;
  const turn = { id: turnId, items: [], itemsView: "full", status: "inProgress", error: null, startedAt: now(), completedAt: null, durationMs: null };
  thread.turns.push(turn);
  if (!thread.preview) thread.preview = text;
  thread.updatedAt = now();
  if (options.model) thread.model = options.model;
  if (options.effort) thread.effort = options.effort;
  save(thread.id);
  if(text==='fixture:stop-before-receipt')await waitTrackingGate('allow-start-other');
  notify("turn/started", { threadId: thread.id, turn: { ...turn, items: [] } });
  // Only the first turn is submitted by the Web client. Later turns start
  // inside the app-server without a second prompt or new user authorization.
  const remoteGoal=thread.goal?.status==='active'&&thread.goal.objective==='fixture:remote-continuation';
  const step=options.goalStep??(text==='fixture:manual-after-goal'?4:0);
  if(remoteGoal&&step===1&&existsSync(join(home,'noisy-goal'))){
    await waitTrackingGate('repeat-goal-start');
    notify('turn/started',{threadId:thread.id,turn:{...turn,items:[]}});
    notify('turn/completed',{threadId:thread.id,turn:{...thread.turns.at(-2),items:[]}});
    notify('thread/goal/updated',{threadId:thread.id,turnId,goal:{...thread.goal,tokensUsed:42}});
  }
  if(remoteGoal)await waitTrackingGate('finish-remote-'+step);
  if(text==='fixture:stop-before-notification')await waitTrackingGate('allow-start-other');
  if(text==='fixture:child-totals'){
    const child=uid('worker'),id=uid('turn');
    notify('thread/started',{thread:{id:child,parentThreadId:thread.id,status:{type:'active'}}});
    notify('item/completed',{threadId:thread.id,turnId,item:{type:'subAgentActivity',kind:'started',id:uid('item'),
      agentThreadId:child,agentPath:'/root/reviewer',model:'gpt-6.1-terra',reasoningEffort:'high'}});
    notify('turn/started',{threadId:child,turn:{id,startedAt:now()-61}});
    notify('thread/tokenUsage/updated',{threadId:child,turnId:id,tokenUsage:{total:{totalTokens:4156},last:{totalTokens:5}}});
    notify('turn/completed',{threadId:child,turn:{id,status:'completed',startedAt:now()-61,durationMs:61234}});
    notify('thread/closed',{threadId:child});
  }
  if(text==='fixture:late-completion'){
    notify('turn/completed',{threadId:thread.id,turn:{id:'previous-turn',status:'completed',items:[]}});
    await waitTrackingGate('release-current-turn');
  }
  const user = { type: "userMessage", id: uid("item"), clientId: null, content: input };
  turn.items.push(user);
  notify("item/started", { item: user, threadId: thread.id, turnId, startedAtMs: Date.now() });
  notify("item/completed", { item: user, threadId: thread.id, turnId, completedAtMs: Date.now() });

  if(text==='fixture:generate-image'){
    const image={type:'imageGeneration',id:uid('image'),status:'completed',savedPath:join(home,'generated_images',thread.id,'exec-live-picture.png'),result:'PRIVATE_BASE64_IMAGE_BODY',failure:null};
    turn.items.push(image);save(thread.id);notify('item/completed',{threadId:thread.id,turnId,item:image});
  }

  if(text.startsWith('mishu-call:')||text.startsWith('mishu-hold:')){
    const config=settings.get(thread.id)?.config?.mcp_servers?.coffee_mishu;
    const input=JSON.parse(text.slice(text.indexOf(':')+1));
    const tool={type:'mcpToolCall',id:uid('item'),server:'coffee_mishu',tool:'mishu',arguments:input,status:'inProgress'};
    notify('item/started',{item:tool,threadId:thread.id,turnId});
    const result=config?.enabled&&config.default_tools_approval_mode==='approve'?await mishuCall(config,input):{isError:true,content:[{type:'text',text:'MISHU tool absent'}]};
    Object.assign(tool,{status:result.isError?'failed':'completed',result});turn.items.push(tool);notify('item/completed',{item:tool,threadId:thread.id,turnId});
    if(text.startsWith('mishu-hold:'))await waitTrackingGate('allow-mishu-terminal');
  }
  const preparing=text.startsWith('Prepare a handoff for a NEW independent fork')||text.startsWith('[PI Coffee Handoff Fork]')||text.startsWith('Prepare a handoff for manual Codex')||text.startsWith('[PI Coffee manual Codex handoff');
  if(text.startsWith('Prepare a handoff for manual Codex')){
    if(process.env.FAKE_MANUAL_HANDOFF==='fail'){
      turn.status='failed';turn.error={message:'fixture handoff generation failed'};active.delete(thread.id);save(thread.id);notify('turn/completed',{threadId:thread.id,turn});return;
    }
    if(process.env.FAKE_MANUAL_HANDOFF==='hold')while(!state.interrupted)await new Promise(resolve=>setTimeout(resolve,20));
  }
  if(preparing&&process.env.FAKE_FORK_DEFAULT_MODEL)appendFileSync(join(home,'fork-preparation-turns.jsonl'),JSON.stringify({model:options.model,effort:options.effort})+'\n');
  if(preparing&&process.env.FAKE_FORK_FAIL===(text.startsWith('[PI Coffee Handoff Fork]')?'seed':'summary')&&(!process.env.FAKE_FORK_FAIL_ONCE||!existsSync(join(home,'preparation-failed-once')))){writeFileSync(join(home,'preparation-failed-once'),'1');turn.status='failed';turn.error={message:'fixture preparation rejection'};active.delete(thread.id);save(thread.id);notify('turn/completed',{threadId:thread.id,turn});return;}
  if(preparing&&process.env.FORK_POLICY_ASSERT){
    const policy=settings.get(thread.id);
    if(policy?.sandbox!=='read-only'||policy?.approvalPolicy!=='never'||policy?.config?.['features.shell_tool']!==false||policy?.config?.mcp_servers?.fixture_external?.enabled!==false){
      turn.status='failed';turn.error={message:'Handoff attempted without native preparation restrictions'};active.delete(thread.id);save(thread.id);notify('turn/completed',{threadId:thread.id,turn});return;
    }
  }
  if (text.startsWith("fail")) {
    turn.status = "failed";
    turn.error = { message: "fake upstream failure", codexErrorInfo: null, additionalDetails: null, misalignment: null };
    active.delete(thread.id);
    save(thread.id);
    notify("turn/completed", { threadId: thread.id, turn: { ...turn, items: [] } });
    return;
  }

  if(text==='fixture:exit-running'||text==='fixture:exit-question'){
    if(text==='fixture:exit-question'){
      send({id:uid('lost-question'),method:'item/tool/requestUserInput',params:{threadId:thread.id,turnId,
        questions:[{id:'color',question:'Choose a color',options:[{label:'Blue',description:'blue'}]}]}});
    }
    await waitTrackingGate('exit-app-server');
    process.exit(3);
  }
  let questionAnswer='';
  if(text==='ask async structured'||text==='ask async failure'||text==='ask async batch'){
    const item={type:'agentMessage',id:'async-question-'+turnId,text:'Choose a color',delivery:'async',questions:[{title:'Choose a color',options:['Blue','Red']}]};
    turn.items.push(item);save(thread.id);
    notify('item/started',{threadId:thread.id,turnId,item});
    notify('item/completed',{threadId:thread.id,turnId,item});
    if(text==='ask async batch'){
      await new Promise(resolve=>setTimeout(resolve,5));
      const second={...item,id:item.id+'-second',text:'Pick size',questions:[{title:'Pick size',options:['Small','Large']}]};
      turn.items.push(second);save(thread.id);notify('item/completed',{threadId:thread.id,turnId,item:second});
    }
  }
  if(text==='ask structured'){
    const id='question-'+uid('request');
    const answer=await new Promise(resolve=>{pendingServerRequests.set(id,resolve);send({id,method:'item/tool/requestUserInput',params:{threadId:thread.id,turnId,questions:[{id:'color',question:'Choose a color',options:[{label:'Blue',description:'A blue result'}]}]}});});
    questionAnswer=' '+(answer.answers?.color?.answers?.[0] ?? 'MISSING');
  }
  if(text==='run synthetic read')notify('item/completed',{threadId:thread.id,turnId,item:{type:'agentMessage',id:'native-progress-'+turnId,text:'PARTIAL_NOT_DONE'}});
  if (text.startsWith("run ")) {
    const command = text.slice(4);
    const item = { type: "commandExecution", id: uid("item"), pluginId: null, scriptPath: null, command, cwd: thread.cwd, processId: null, source: "agent", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null };
    notify("item/started", { item, threadId: thread.id, turnId, startedAtMs: Date.now() });
    let approved = true;
    if ((settings.get(thread.id)?.approvalPolicy ?? "never") !== "never") {
      const decision = await askApproval(thread.id, turnId, item.id, command);
      approved = decision === "accept" || decision === "acceptForSession";
      if(process.env.TRACKING_END_STATUS==='exit')process.exit(0);
    }
    if (approved) {
      notify("item/commandExecution/outputDelta", { threadId: thread.id, turnId, itemId: item.id, delta: "ran: " });
      notify("item/commandExecution/outputDelta", { threadId: thread.id, turnId, itemId: item.id, delta: `${command}\n` });
    }
    const done = { ...item, status: approved ? "completed" : "declined", aggregatedOutput: approved ? `ran: ${command}\n` : null, exitCode: approved ? 0 : null, durationMs: 5 };
    turn.items.push(done);
    notify("item/completed", { item: done, threadId: thread.id, turnId, completedAtMs: Date.now() });
  }
  if (text.startsWith("edit ")) {
    const path = text.slice(5);
    const item = { type: "fileChange", id: uid("item"), changes: [{ path, kind: "update", diff: `@@ -1 +1 @@\n-old\n+new\n` }], status: "inProgress" };
    notify("item/started", { item, threadId: thread.id, turnId, startedAtMs: Date.now() });
    const done = { ...item, status: "completed" };
    turn.items.push(done);
    notify("item/completed", { item: done, threadId: thread.id, turnId, completedAtMs: Date.now() });
    notify("turn/diff/updated", { threadId: thread.id, turnId, diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n` });
  }

  if(text==='run delayed final tracking with progress'){
    notify('item/completed',{threadId:thread.id,turnId,item:{type:'agentMessage',id:'progress-'+turnId,text:'PROGRESS_ONE_OF_THREE',phase:'commentary'}});
  }
  if(text.startsWith('run delayed final tracking'))await waitTrackingGate('allow-final');
  await new Promise((resolve) => setTimeout(resolve, 20));
  if(text==='ask async failure'){
    turn.status='failed';turn.error={message:'fixture failure during question pause'};
    active.delete(thread.id);save(thread.id);notify('turn/completed',{threadId:thread.id,turn:{...turn,items:[]}});return;
  }
  if (state.interrupted) {
    turn.status = "interrupted";
    active.delete(thread.id);
    save(thread.id);
    notify("turn/completed", { threadId: thread.id, turn: { ...turn, items: [] } });
    if(remoteGoal&&existsSync(join(home,'late-goal'))){
      await waitTrackingGate('next-remote-'+step);
      await runTurn(thread,[{type:'text',text:'late continuation'}],{turnId:uid('late-goal'),goalStep:step+1});
    }
    return;
  }
  const reply = text==='report speech instructions' ? JSON.stringify({threadId:thread.id,mode:options.collaborationMode.mode,model:thread.model,effort:thread.effort,instructions:options.collaborationMode.settings.developer_instructions??(options.collaborationMode.mode==='plan'?'NATIVE_PLAN':'NATIVE_DEFAULT'),acquisitions:thread.modeAcquisitions??0}) : text==='report planning mode' ? `mode=${options.collaborationMode?.mode??'unset'}` : (text.startsWith('Prepare a handoff for a NEW independent fork')||text.startsWith('Prepare a handoff for manual Codex')) ? 'Goal: finish the patch. Pending: run tests; preserve the user question.\n[FORK_HANDOFF_READY]' : (text.startsWith('[PI Coffee Handoff Fork]')||text.startsWith('[PI Coffee manual Codex handoff')) ? 'Ready; waiting for the user.\n[FORK_READY]' : text === 'report model settings' ? `model=${thread.model};effort=${thread.effort}` : `echo: ${text}${questionAnswer}${images > 0 ? ` (+${images} image)` : ""}`;
  const instructions = options.collaborationMode?.settings?.developer_instructions ?? '';
  const note = process.env.FAKE_MISHU_BRAIN && instructions.match(/\n【任务记忆】([^\r\n]+)/u)?.[1];
  const answer = process.env.FAKE_MISHU_BRAIN
    ? 'Codex ' + thread.model + (note ? ' 查到' + JSON.parse(note).value : instructions.includes('已通过 17 项检查') && instructions.includes('仅是资料')
      ? ' 读到 17 项检查已通过。' : ' 无本轮证据。') : reply;
  const message = { type: "agentMessage", id: uid("item"), text: answer, phase: text.startsWith('run delayed final tracking')?'final_answer':null, memoryCitation: null, delivery: null, questions: null };
  notify("item/started", { item: { ...message, text: "" }, threadId: thread.id, turnId, startedAtMs: Date.now() });
  const half = Math.ceil(answer.length / 2);
  notify("item/agentMessage/delta", { threadId: thread.id, turnId, itemId: message.id, delta: answer.slice(0, half) });
  if(text==='fixture:hold-first-delta')await waitTrackingGate('allow-remaining-deltas');
  notify("item/agentMessage/delta", { threadId: thread.id, turnId, itemId: message.id, delta: answer.slice(half) });
  turn.items.push(message);
  notify("item/completed", { item: message, threadId: thread.id, turnId, completedAtMs: Date.now() });
  notify("thread/tokenUsage/updated", { threadId: thread.id, turnId, tokenUsage: { total: { totalTokens: 30, inputTokens: 20, cachedInputTokens: 5, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 }, last: { totalTokens: 30, inputTokens: 20, cachedInputTokens: 5, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 }, modelContextWindow: 1000 } });
  if(text.startsWith('run delayed final tracking')){
    await waitTrackingGate('allow-terminal');
    if(process.env.TRACKING_END_STATUS==='lost-final')process.exit(0);
  }
  turn.status = ["failed","interrupted"].includes(process.env.TRACKING_END_STATUS)?process.env.TRACKING_END_STATUS:"completed";
  if (process.env.FAKE_MISHU_BRAIN && existsSync(join(home,'turn-error.json'))) {
    turn.status='failed';
    turn.error=JSON.parse(readFileSync(join(home,'turn-error.json'),'utf8'));
  }
  turn.completedAt = now();
  active.delete(thread.id);
  save(thread.id);
  // Codex refreshes the account meters as the turn's usage lands, before the turn closes.
  if (rateLimits) {
    rateLimits.primary.usedPercent += 10;
    notify("account/rateLimits/updated", { rateLimits });
  }
  notify("turn/completed", { threadId: thread.id, turn: { ...turn, items: [] } });
  if(remoteGoal&&!state.interrupted&&step<3){
    await waitTrackingGate('next-remote-'+step);
    if(thread.goal?.status==='active')await runTurn(thread,[{type:'text',text:'goal continuation'}],
     {turnId:uid('goal-auto'),goalStep:step+1});
  }
  if(process.env.FAKE_MISHU_BRAIN && thread.goal?.status==='active' && existsSync(join(home,'goal-block'))) {
    thread.goal={...thread.goal,status:'blocked'};save(thread.id);
    notify('thread/goal/updated',{threadId:thread.id,turnId,goal:thread.goal});
  }
  if(text==='fixture:complete-goal'&&thread.goal){
    thread.goal={...thread.goal,status:'complete',tokensUsed:30,timeUsedSeconds:2};save(thread.id);
    notify('thread/goal/updated',{threadId:thread.id,turnId,goal:thread.goal});
  }
}

const probes=new Map();
let pendingMode,dropRestore=process.env.FAKE_MODE_NOTICES==='drop-first';
const modeTrace=(event)=>{if(process.env.FAKE_MODE_TRACE)appendFileSync(process.env.FAKE_MODE_TRACE,JSON.stringify(event)+'\n')};
let experimentalApi = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === undefined && message.id !== undefined) {
    const resolve = pendingServerRequests.get(message.id);
    if (resolve) { pendingServerRequests.delete(message.id); resolve(message.result?.decision ?? message.result); }
    return;
  }
  const { id, method, params = {} } = message;
  if (process.env.FAKE_MISHU_BRAIN && ['thread/start','thread/resume','turn/start','thread/goal/get','thread/goal/set'].includes(method))
    appendFileSync(join(home,'mishu-input.jsonl'),JSON.stringify({method,params})+'\n');
  const disk=existsSync(store)?JSON.parse(readFileSync(store,'utf8')):{};for(const [key,thread] of Object.entries(disk))if(!active.has(key))threads[key]=thread;
  const reply = (result) => send({ id, result });
  const fail = (text) => send({ id, error: { code: -32000, message: text } });
  if(process.env.FAKE_GUI_MCP&&['thread/start','thread/resume'].includes(method)){
    const defs=params.config?.mcp_servers;
    if(defs?.windowTests?.enabled!==false||defs?.coffee_desktop?.enabled!==false||defs?.alias?.enabled!==false||
        defs?.fixture_external?.enabled===false||!process.env.COFFEE_TOOLS_URL&&defs?.coffee_tools?.enabled!==false)
      return fail('unexpected desktop route');
    if(!params.ephemeral)appendFileSync(join(home,'gui-checks.log'),method+'\n');
  }
  switch (method) {
    case "initialize": experimentalApi = params.capabilities?.experimentalApi === true; return reply({ userAgent: "fake", codexHome: home, platformFamily: "unix", platformOs: "linux" });
    case "initialized": return;
    case "account/read": return reply(rateLimits ? { account: { type: "chatgpt", email: "vm-owner@example.com", planType: rateLimits.planType }, requiresOpenaiAuth: true } : { account: null, requiresOpenaiAuth: false });
    case "getAuthStatus": return reply({ authMethod: rateLimits ? "chatgpt" : "apiKey", requiresOpenaiAuth: true });
    case "account/rateLimits/read":
      if (!rateLimits) return fail("rate limits unavailable for this auth method");
      return reply({ rateLimits });
    case "thread/list": {
      if (process.env.FAKE_CODEX_HANG_LIST) return;
      // Model a busy rollout scan while the native metadata index remains readable.
      if (existsSync(join(home, "rollout-scan-unavailable")) && params.useStateDbOnly !== true) return fail("Rollout scan unavailable");
      const all = Object.values(threads).filter((thread) => params.cwd === undefined || thread.cwd === params.cwd).map((thread) => threadView(thread, false));
      const limit = Math.max(1, params.limit ?? 25);
      const offset = params.cursor ? Number(params.cursor) : 0;
      const data = all.slice(offset, offset + limit);
      return reply({ data, nextCursor: offset + limit < all.length ? String(offset + limit) : null, backwardsCursor: null });
    }
    case "thread/start": {
      if(params.ephemeral){
        const thread={id:randomUUID(),cwd:params.cwd,model:params.model,turns:[]};
        probes.set(thread.id,thread);
        modeTrace({kind:'probe',id:thread.id,sandbox:params.sandbox,approval:params.approvalPolicy});
        return reply({thread:{...threadView(thread,false),ephemeral:true},model:thread.model});
      }
      if(process.env.FAKE_PREPARATION_HANG_METHOD==='thread/start')return;
      if(params.config?.mcp_servers?.coffee_mishu&&!params.config.mcp_servers.coffee_mishu.command)return fail('failed to load configuration: invalid transport in `mcp_servers.coffee_mishu`');
      if(process.env.RUNNER_ARGS_LOG)writeFileSync(process.env.RUNNER_ARGS_LOG,JSON.stringify(params));
      writeFileSync(join(home,"fake-context.json"),JSON.stringify(params.config??{}));
      writeFileSync(join(home,"fake-guidance.json"),JSON.stringify(params.developerInstructions??""));
      const thread = { id: randomUUID(), cwd: params.cwd, createdAt: now(), updatedAt: now(), turns: [], model: params.model ?? "gpt-fake", effort: params.config?.model_reasoning_effort };
      if (process.env.FAKE_MISHU_BRAIN && existsSync(join(home,'refuse-model'))) thread.model = 'unexpected-model';
      threads[thread.id] = thread;
      createdHere.add(thread.id);
      settings.set(thread.id, { approvalPolicy: params.approvalPolicy ?? "never",sandbox:params.sandbox,config:params.config,developerInstructions:params.developerInstructions });
      save(thread.id);
      const ready = () => {
        reply({ thread: threadView(thread, true), model: thread.model, modelProvider: "openai", serviceTier: null, disabledPluginIds: [], cwd: thread.cwd, instructionSources: [], approvalPolicy: params.approvalPolicy ?? "never", approvalsReviewer: "user", sandbox: { type: params.sandbox==='read-only' ? "readOnly" : "dangerFullAccess" }, reasoningEffort: null });
        return notify("thread/started", { thread: threadView(thread, false) });
      };
      if (process.env.FAKE_MISHU_BRAIN && existsSync(join(home,'hold-brain')))
        return void waitTrackingGate('release-brain').then(ready,()=>fail('Brain preparation timed out'));
      return ready();
    }
    case "thread/resume": {
      if(existsSync(join(home,"capture-history-requests")))writeFileSync(join(home,"resume-request.json"),JSON.stringify(params));
      if(params.config?.mcp_servers?.coffee_mishu&&!params.config.mcp_servers.coffee_mishu.command)return fail('failed to load configuration: invalid transport in `mcp_servers.coffee_mishu`');
      if(process.env.RUNNER_ARGS_LOG)writeFileSync(process.env.RUNNER_ARGS_LOG,JSON.stringify(params));
      writeFileSync(join(home,"fake-context.json"),JSON.stringify(params.config??{}));
      writeFileSync(join(home,"fake-guidance.json"),JSON.stringify(params.developerInstructions??""));
      const thread = threads[params.threadId];
      if (!thread) return fail("no such thread");
      if(process.env.FAKE_CODEX_EMPTY_NOT_DURABLE&&!createdHere.has(thread.id)&&!thread.turns.length)return fail('no rollout found for thread id '+thread.id);
      // Native resume applies configuration overrides; ignoring them masks
      // accidental model resets when the Host is reconstructed.
      if(params.baseInstructions!==undefined)thread.baseInstructions=params.baseInstructions;
      if (params.model) thread.model = params.model;
      if (params.config?.model_reasoning_effort) thread.effort = params.config.model_reasoning_effort;
      save(thread.id);
      settings.set(thread.id, { approvalPolicy: params.approvalPolicy ?? "never",sandbox:params.sandbox,config:params.config,developerInstructions:params.developerInstructions });
      return reply({ thread: threadView(thread, params.excludeTurns!==true), model: thread.model, modelProvider: "openai", serviceTier: null, disabledPluginIds: [], cwd: thread.cwd, instructionSources: [], approvalPolicy: params.approvalPolicy ?? "never", approvalsReviewer: "user", sandbox: { type: params.sandbox==='read-only' ? "readOnly" : "dangerFullAccess" }, reasoningEffort: null, collaborationMode: null, turnsBackwardsCursor: null, itemsBackwardsCursor: null });
    }
    case "thread/fork": {
      const source=threads[params.threadId];if(!source)return fail('no such thread');
      const thread={...structuredClone(source),id:randomUUID(),cwd:params.cwd,createdAt:now(),updatedAt:now()};threads[thread.id]=thread;save(thread.id);return reply({thread:threadView(thread,true)});
    }
    case "thread/read": {
      if(existsSync(join(home,"capture-handoff-reads")))appendFileSync(join(home,"handoff-reads.jsonl"),JSON.stringify(params)+"\n");
      const thread = threads[params.threadId];
      // Another process (the "terminal") may have finished its turn meanwhile: pick up the flag from disk.
      if (thread && existsSync(store)) {
        const onDisk = JSON.parse(readFileSync(store, "utf8"))[thread.id];
        if (onDisk) thread.activeExternally = onDisk.activeExternally;
      }
      if(!thread)return fail("no such thread");
      if(process.env.FAKE_CODEX_EMPTY_NOT_DURABLE&&!createdHere.has(thread.id)&&!thread.turns.length)return fail('no rollout found for thread id '+thread.id);
      const view=threadView(thread,params.includeTurns===true);
      if(process.env.FAKE_CODEX_COLD_READ&&existsSync(join(home,'cold-source'))&&readFileSync(join(home,'cold-source'),'utf8')===thread.id)view.status={type:'notLoaded'};
      return reply({thread:view});
    }
    case "thread/name/set": {
      const thread = threads[params.threadId];
      if (!thread) return fail("no such thread");
      thread.name = params.name; save(thread.id);
      reply({});
      return notify("thread/name/updated", { threadId: thread.id, threadName: params.name });
    }
    case "thread/delete": {
      if (!threads[params.threadId]) return fail("no such thread");
      delete threads[params.threadId]; save(params.threadId);
      reply({});
      return notify("thread/deleted", { threadId: params.threadId });
    }
    case "thread/turns/list": {
      if(existsSync(join(home,"capture-history-requests")))appendFileSync(join(home,"history-requests.jsonl"),JSON.stringify(params)+"\n");
      const volumeFile=join(home,'fork-evidence-volume.json');
      if(existsSync(volumeFile)){
        const volume=JSON.parse(readFileSync(volumeFile,'utf8'));
        if(volume.threadId===params.threadId){
          const offset=Number(params.cursor??0),end=Math.min(volume.turns,offset+(params.limit??20)),output='v'.repeat(volume.bytesPerTurn);
          const data=Array.from({length:end-offset},(_,n)=>{const i=offset+n;if(volume.images)return {id:'image-turn-'+i,status:'completed',items:[{id:'image-'+i,type:'userMessage',content:[{type:'text',text:'turn '+i},{type:'image',url:output}]}]};return {id:'volume-turn-'+i,status:'completed',items:[{id:'volume-tool-'+i,type:'commandExecution',status:i===volume.activeIndex?'inProgress':'completed',exitCode:0,command:'fixture',aggregatedOutput:output}]};});
          if(offset>0&&volume.overlap&&data.length)data[0].id='volume-turn-'+(offset-1);
          return reply({data,nextCursor:end<volume.turns?(volume.stuck?'5':String(end)):null});
        }
      }
      const thread = threads[params.threadId];
      if (!thread) return fail("no such thread");
      // Native Codex 0.156.1 materializes history only after the first user turn.
      if(process.env.FAKE_CODEX_EMPTY_LINEAGE&&!thread.turns.length)return fail(`invalid paginated history lineage for ${thread.id}: missing source rollout`);
      if (thread.turns.length === 0) return fail(`thread ${thread.id} is not materialized yet; thread/turns/list is unavailable before first user message`);
      const limit = Math.max(1, params.limit ?? 25);
      const offset = params.cursor ? Number(params.cursor) : 0;
      const ordered = params.sortDirection === "desc" ? [...thread.turns].reverse() : thread.turns;
      const data = ordered.slice(offset, offset + limit).map((turn) => ({ ...turn, items: params.itemsView === "full" ? turn.items : [] }));
      return reply({ data, nextCursor: offset + limit < ordered.length ? String(offset + limit) : null, backwardsCursor: null });
    }
    case "thread/unsubscribe": {
      if(probes.delete(params.threadId))modeTrace({kind:'dispose',id:params.threadId});
      return reply({});
    }
    case "thread/goal/get": {
      if(process.env.FAKE_MISHU_BRAIN && existsSync(join(home,'goal-unsupported')))
        return send({id,error:{code:-32601,message:'Method not found'}});
      return reply({goal:threads[params.threadId].goal??null});
    }
    case "thread/goal/set": {
      if(params.origin!=='user')return fail('explicit user provenance required');
      const t=threads[params.threadId];t.goal={...(t.goal??{status:'active'}),...(params.objective?{objective:params.objective}:{}),...(params.status?{status:params.status}:{})};save(params.threadId);
      notify('thread/goal/updated',{threadId:params.threadId,turnId:null,goal:t.goal});
      if(process.env.FAKE_MISHU_BRAIN && existsSync(join(home,'goal-lost')))return fail('goal response lost');
      if(process.env.FAKE_MISHU_BRAIN && existsSync(join(home,'goal-auto')))
        void runTurn(t,[{type:'text',text:t.goal.objective}],{turnId:uid('goal-auto')});
      return reply({goal:t.goal});
    }
    case "thread/goal/clear": {if(params.origin!=='user')return fail('explicit user provenance required');delete threads[params.threadId].goal;save(params.threadId);notify('thread/goal/cleared',{threadId:params.threadId});return reply({});}
    case "thread/compact/start": {
      reply({});
      const item = { type: "contextCompaction", id: uid("item") };
      setTimeout(()=>{notify("item/completed", { item, threadId: params.threadId, turnId: "compact", completedAtMs: Date.now() });notify("turn/completed",{threadId:params.threadId,turn:{id:"compact",status:"completed"}});},80);return;
    }
    case "mcpServerStatus/list":
      if(params.serverName==='coffee_tools'&&process.env.COFFEE_TOOLS_URL){
        const names=['search','target','exec','transfer','status','inspect','run','report','select'];
        if(existsSync(join(home,'coffee-tools-incomplete')))names.pop();
        return reply({data:[{name:'coffee_tools',tools:Object.fromEntries(names.map(name=>[name,{name}])),toolsError:null}],nextCursor:null});
      }
      if(existsSync(join(home,'mishu-resource-catalog-unavailable'))&&params.detail!=='toolsAndAuthOnly')return fail('Unrelated MCP resource inventory unavailable');if(existsSync(join(home,'mishu-inventory-unavailable')))return reply({data:[],nextCursor:null});return reply({data:settings.get(params.threadId)?.config?.mcp_servers?.coffee_mishu?.enabled?[{name:'coffee_mishu',tools:{mishu:{}},toolsError:null}]:[],nextCursor:null});
    case "config/read": return reply({config:{features:Object.fromEntries(["computer_use","browser_use","remote_control"].map(key=>[key,process.env.FAKE_FORCE_NATIVE_GUI==="yes"||!process.argv.includes("features."+key+"=false")])),mcp_servers:{fixture_external:{command:"/bin/false",enabled:true},...(process.env.FAKE_GUI_MCP?{windowTests:{command:"npx",args:["@playwright/mcp"]},coffee_desktop:{enabled:true},coffee_tools:{command:"/bin/false",enabled:true},alias:{command:"/bin/false",enabled_tools:["remote_control"]}}:{})},model:"gpt-fake-mini",developer_instructions:process.env.FAKE_DEVELOPER_INSTRUCTIONS}});
    case "skills/list": {
      if(params.forceReload!==true)return fail("skills discovery must refresh");
      const entries=existsSync(join(home,"fake-skills.json"))?JSON.parse(readFileSync(join(home,"fake-skills.json"),"utf8")):[];
      if(existsSync(join(home,'hold-skills'))){
        if(existsSync(join(home,'external-during-skills'))){
          const threadId=Object.values(threads).find(t=>params.cwds.includes(t.cwd)).id;
          writeFileSync(join(home,'start-waiting'),'external');
          notify('turn/started',{threadId,turn:{id:'external-turn'}});
        }
        writeFileSync(join(home,'skills-waiting'),'1');
        void waitTrackingGate('allow-skills').then(()=>reply({data:entries.filter(e=>params.cwds.includes(e.cwd))}));
        return;
      }
      return reply({data:entries.filter(e=>params.cwds.includes(e.cwd))});
    }
    case "model/list":
      if(existsSync(join(home,"fake-hang-model-list")))return;
      return reply({ data: [
        ...(process.env.FAKE_FORK_DEFAULT_MODEL?[{id:'gpt-6.1-sol',model:'gpt-6.1-sol',displayName:'Sol',defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium',description:''}],inputModalities:['text']}]:[]),
        { id: "gpt-fake", model: "gpt-fake", serviceTiers:[{id:"fast",name:"Fast",description:"Fixture tier"}], displayName: "Fake", description: "", hidden: false, isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }, { reasoningEffort: "medium", description: "" }, { reasoningEffort: "high", description: "" }], inputModalities: ["text", "image"] },
        ...(process.env.FAKE_ASTRA63_CATALOG?[{id:'gpt-5.6-luna',model:'gpt-5.6-luna',hidden:false,isDefault:false,supportedReasoningEfforts:[]}]:[]),
        ...(process.env.FAKE_ASTRA63_CATALOG?[{id:'gpt-6.3-astra',model:'gpt-6.3-astra',hidden:false,isDefault:false,defaultReasoningEffort:'medium',supportedReasoningEfforts:['low','medium','high','xhigh','max','ultra','persistent'].map(reasoningEffort=>({reasoningEffort,description:''}))}]:[]),
        { id: "gpt-fake-mini", model: "gpt-fake-mini", displayName: "Fake mini", description: "", hidden: false, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [], inputModalities: ["text"] },
      ], nextCursor: null });
    case "review/start": {
      if(params.delivery!=='inline')return fail('Review must not create a detached thread');
      const thread=threads[params.threadId];if(!thread)return fail('no such thread');
      const turnId=uid('review');
      reply({turn:{id:turnId,status:'inProgress'},reviewThreadId:thread.id});
      void runTurn(thread,[{type:'text',text:'NATIVE_REVIEW:'+params.target.type+':'+thread.model}],{turnId});return;
    }
    case 'thread/settings/update': {
      const ephemeral=probes.has(params.threadId);
      const thread=probes.get(params.threadId)??threads[params.threadId];if(!thread)return fail('no such thread');
      const mode=params.collaborationMode;
      if(!mode)return reply({});
      const builtin=mode.settings.developer_instructions==null;
      modeTrace({kind:'settings',id:thread.id,ephemeral,builtin});
      if(!ephemeral){thread.modeAcquisitions=(thread.modeAcquisitions??0)+1;save(thread.id);}
      const instructions=mode.settings.developer_instructions??(mode.mode==='plan'?'NATIVE_PLAN':'NATIVE_DEFAULT');
      const emit=(id=thread.id,model=mode.settings.model,value=instructions)=>notify('thread/settings/updated',{threadId:id,threadSettings:{collaborationMode:{...mode,settings:{...mode.settings,model,developer_instructions:value}}}});
      if(process.env.FAKE_MODE_NOTICES==='coalesce'){
        // The RPC is acknowledged before the listener samples the latest state.
        // An immediate undo can therefore produce no changed notification.
        reply({});
        if(pendingMode){clearTimeout(pendingMode);pendingMode=undefined;return;}
        pendingMode=setTimeout(()=>{pendingMode=undefined;emit()},40);return;
      }
      if(process.env.FAKE_MODE_NOTICES==='noise'){
        emit('different-thread',mode.settings.model,'FOREIGN');
        emit(thread.id,'different-model','FOREIGN');
      }
      if(builtin&&dropRestore){dropRestore=false;return reply({});}
      if(process.env.FAKE_MODE_NOTICES==='silence')return reply({});
      emit();
      return reply({});
    }
    case "turn/start": {
      modeTrace({kind:'turn',id:params.threadId,context:params.additionalContext});
      if (params.collaborationMode && !experimentalApi) return fail("turn/start.collaborationMode requires experimentalApi capability");
      writeFileSync(join(home,"fake-service-tier.json"),JSON.stringify(params.serviceTier??null));
      writeFileSync(join(home,"fake-input.json"),JSON.stringify(params.input));
      const thread = threads[params.threadId];
      if (!thread) return fail("no such thread");
      if (active.has(thread.id)) return fail("turn already active");
      const turnId = uid("turn");
      const acknowledge=()=>reply({ turn: { id: turnId, items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null } });
      const launch=()=>runTurn(thread,params.input,{turnId,model:params.model,effort:params.effort,collaborationMode:params.collaborationMode});
      if(params.input[0]?.text?.startsWith('fixture:stop-before-')){
        const child=uid('worker');
        notify('thread/started',{thread:{id:child,parentThreadId:thread.id,status:{type:'active'}}});
        notify('turn/started',{threadId:child,turn:{id:uid('child-turn')}});
        writeFileSync(join(home,'start-waiting'),JSON.stringify({threadId:thread.id,turnId}));
        void waitTrackingGate('allow-start-id').then(async()=>{
          if(params.input[0].text==='fixture:stop-before-unknown')return reply({turn:{}});
          if(params.input[0].text==='fixture:stop-before-notification'){
            void launch();await waitTrackingGate('allow-start-other');acknowledge();
          }else{acknowledge();void launch();}
        });
        return;
      }
      if(params.input.some(part=>part.type==='text'&&part.text==='fixture:receipt-before-start')){
        void waitTrackingGate('release-receipt-response').then(acknowledge).then(()=>waitTrackingGate('release-receipt-turn')).then(launch);
      }else{acknowledge();void launch();}
      return;
    }
    case "turn/steer": {
      const state = active.get(params.threadId);
      if(existsSync(join(home,'hold-skills')))appendFileSync(join(home,'steer-log'),JSON.stringify(params)+'\n');
      if (!state) return fail("no active turn");
      if(params.expectedTurnId!==state.turnId)return fail('unexpected steering target');
      if(params.input[0]?.text==='fixture:wrong-steer-receipt')return reply({turnId:'different-turn'});
      state.steered = params.input;
      return reply({ turnId: state.turnId });
    }
    case "turn/interrupt": {
      const state = active.get(params.threadId);
      if(existsSync(join(home,'start-waiting'))||existsSync(join(home,'mismatched-stop'))){
        appendFileSync(join(home,'interrupt-log'),JSON.stringify(params)+'\n');
        if(params.turnId!==state?.turnId)return fail('unexpected interrupt target');
        if(existsSync(join(home,'mismatched-stop')))return reply({turnId:'different-turn'});
      }
      if (state) state.interrupted = true;
      return reply({});
    }
    default:
      return fail(`unknown method ${method}`);
  }
});
process.stdin.on("end", () => process.exit(0));
