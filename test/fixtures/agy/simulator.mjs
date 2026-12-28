// Private ACP v1 stdio endpoint. Only the isolated client owns Go credentials.
import {request} from 'node:http';
import {once} from 'node:events';
import {subscribe} from 'node:diagnostics_channel';
import {appendFileSync} from 'node:fs';
import {lstat} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {basename, dirname, join} from 'node:path';
import {createInterface} from 'node:readline';
import {scopedSessions, bindingTag} from './sessions.mjs';
import {connectMcp} from './mcp.mjs';

const {HOME:home, AGY_SIMULATION:scenario} = process.env;
if (!['protocol', 'version-mismatch', 'protocol-mismatch', 'signed-out', 'loopback', 'online'].includes(scenario)
    || !home || basename(home) !== 'home'
    || !basename(dirname(home)).startsWith('coffee-agy-')) process.exit(2);
const agentInfo = {name:'pi-coffee-agy-simulator', version:'1.0.0'};
const record = event => appendFileSync(join(home, 'events.ndjson'), JSON.stringify(event) + '\n', {mode:0o600});
// Count HTTP attempts independently of ACP turns. Never capture URL, headers
// or body. Readiness and session setup never need a model connection.
for (const channel of ['undici:request:create', 'http.client.request.start']) {
  subscribe(channel, () => record({method:'upstream/http'}));
}
if (process.argv[2] === '--version') {
  record({method:'--version'});
  console.log(scenario === 'version-mismatch' ? '1.5.20' : '1.5.19');
  process.exit(0);
}
if (process.argv[2] !== 'acp') process.exit(2);

const send = frame => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...frame}) + '\n');
let initialized = false;
const sessions = scopedSessions(home);
const modelEnabled = scenario === 'loopback' || scenario === 'online';
let active, discover;
let running, pendingPermission;
let approveInspection = process.env.AGY_APPROVE_INSPECTION === '1';
const update = update => send({method:'session/update', params:{sessionId:active, update}});
const model = 'deepseek-v4.1-flash';
const selected = {model, thought_level:'medium'};
const options = !modelEnabled ? {} : scenario === 'loopback'
  ? {model:[model, 'simulated-alt'], thought_level:['medium','high']} : {model:[model]};
const configuration = () => ({
  configOptions:Object.entries(options).map(([id, values]) => ({
    id, category:id, name:id, type:'select', currentValue:selected[id],
    options:values.map(value => ({name:value, value})),
  })),
});
const chunk = (role, text) => ({sessionUpdate:role + '_message_chunk', content:{type:'text', text}});
function replay(row) {
  for (const turn of row.turns) {
    update(chunk('user', turn.text));
    for (const event of turn.updates) update(event);
  }
}

function requestPermission(toolCall, signal) {
  signal.throwIfAborted();
  if (pendingPermission) throw Error('Already waiting for permission');
  const id = randomUUID();
  return new Promise(resolve => {
    const cancel = () => finish('cancelled');
    const finish = choice => {
      if (pendingPermission?.id !== id) return;
      signal.removeEventListener('abort', cancel);
      pendingPermission = undefined;
      record({method:'session/permission', choice, binding:bindingTag(active), call:bindingTag(toolCall.toolCallId)});
      resolve(choice);
    };
    pendingPermission = {id, finish};
    signal.addEventListener('abort', cancel, {once:true});
    send({id, method:'session/request_permission', params:{sessionId:active, toolCall, options:[
      {optionId:'allow', kind:'allow_once', name:'Allow once'},
      {optionId:'deny', kind:'reject_once', name:'Deny once'},
    ]}});
  });
}

// A local read-only display check. Model-directed Coffee Tools are separate.
async function inspectWorkspace(emit, signal) {
  const toolCallId = randomUUID();
  const tool = {toolCallId, title:'inspect_workspace', status:'in_progress'};
  emit({sessionUpdate:'tool_call', ...tool});
  if (approveInspection) {
    approveInspection = false;
    const decision = await requestPermission(tool, signal);
    if (decision !== 'allow') {
      emit({sessionUpdate:'tool_call_update', toolCallId, status:'failed', rawOutput:decision});
      return decision;
    }
  }
  signal.throwIfAborted();
  record({method:'workspace/inspect', binding:bindingTag(active)});
  const chat = basename(dirname(process.cwd())) === 'chats';
  const valid = chat ? (await lstat('.')).isDirectory() : (await lstat('.git')).isDirectory();
  emit({sessionUpdate:'tool_call_update', toolCallId, status:valid ? 'completed' : 'failed',
    rawOutput:valid ? (chat ? 'chat' : 'work') : 'unknown'});
  if (!valid) throw Error('Unexpected synthetic workspace');
}

async function prompt(params, run) {
  const {signal} = run.controller;
  const row = await sessions.load(active);
  signal.throwIfAborted();
  const turn = {input:params.prompt.map(block => block.text).join('\n'), text:params.prompt[0].text, updates:[], answer:''};
  const emit = event => { turn.updates.push(event); update(event); };
  if (process.env.AGY_INSPECT_WORKSPACE === '1') {
    const rejection = await inspectWorkspace(emit, signal);
    if (rejection) {
      await sessions.append(row, {...turn, status:rejection});
      return rejection;
    }
  }
  signal.throwIfAborted();
  const receipt = {method:'model/result', mode:scenario, provider:'opencode-go',
    requested:selected.model, binding:bindingTag(active)};
  const messages = row.turns.filter(item => !item.status)
    .flatMap(item => [{role:'user', content:item.input}, {role:'assistant', content:item.answer}]);
  messages.push({role:'user', content:turn.input});
  const tool = await discover?.(signal);
  const seen = new Set();
  for (let step = 0; step <= 1; step++) {
    signal.throwIfAborted();
    const available = step === 0 ? tool : undefined;
    const before = turn.answer.length;
    const packet = await exchange({route:row.route, messages, tools:available ? [available.schema] : undefined},
      signal, text => { turn.answer += text; emit(chunk('agent', text)); });
    if (packet.error) {
      const failure = packet.error;
      run.finalizing = true;
      if (failure !== 'cancelled') emit({sessionUpdate:'tool_call', toolCallId:randomUUID(),
        title:'OpenCode Go', status:'failed', rawOutput:failure});
      await sessions.append(row, {...turn, status:failure});
      record({...receipt, outcome:failure});
      return failure;
    }
    record({...receipt, returned:packet.returned, deltas:packet.deltas, outcome:packet.outcome,
      inputTokens:packet.inputTokens, outputTokens:packet.outputTokens});
    if (packet.outcome === 'stop') {
      run.finalizing = true;
      await sessions.append(row, turn);
      return;
    }
    const call = packet.call;
    const toolCallId = call.id;
    const allowed = available && call.function.name === available.schema.function.name && !seen.has(toolCallId);
    seen.add(toolCallId);
    const info = {toolCallId, title:allowed ? call.function.name : 'blocked_native_tool', status:'in_progress'};
    emit({sessionUpdate:'tool_call', ...info});
    let args;
    try { args = JSON.parse(call.function.arguments); } catch { /* Invalid input never dispatches. */ }
    let report;
    if (!allowed) report = {status:'refused', reason:'tool_not_allowed'};
    else if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) {
      report = {status:'refused', reason:'invalid_arguments'};
    } else {
      const choice = await requestPermission(info, signal);
      if (choice !== 'allow') report = {status:'refused', reason:choice};
      else {
        try { signal.throwIfAborted(); report = await available.invoke(args); }
        catch { report = {status:'error', reason:signal.aborted ? 'cancelled' : 'effect_unknown'}; }
      }
    }
    const ok = report.status === 'observed';
    const content = JSON.stringify(report);
    emit({sessionUpdate:'tool_call_update', toolCallId, status:ok ? 'completed' : 'failed', rawOutput:content});
    record({method:'coffee/result', binding:bindingTag(active), call:bindingTag(toolCallId),
      ...(ok ? {operation:bindingTag(report.operationId)} : {}),
      outcome:ok ? 'observed' : report.reason});
    if (!ok || signal.aborted) {
      const status = signal.aborted || report.reason === 'cancelled' ? 'cancelled' : 'deny';
      await sessions.append(row, {...turn, status});
      return status;
    }
    messages.push({role:'assistant', content:turn.answer.slice(before), tool_calls:[call]},
      {role:'tool', tool_call_id:toolCallId, content});
  }
}

async function exchange(body, signal, onDelta) {
  const req = request({socketPath:join(home, 'go.sock'), method:'POST', path:'/turn', agent:false, signal});
  req.on('error', () => {}); // A late abort after 'response' closes its reader.
  const ready = once(req, 'response');
  req.end(JSON.stringify({...body, model:selected.model,
    ...(selected.thought_level === 'high' ? {effort:'high'} : {})}));
  let failure = 'stream_failed';
  try {
    const [response] = await ready;
    const lines = createInterface({input:response});
    const close = () => lines.close();
    response.once('error', close);
    response.once('aborted', close);
    signal.addEventListener('abort', close, {once:true});
    for await (const line of lines) {
      signal.throwIfAborted();
      const packet = JSON.parse(line);
      if (packet.error) { failure = packet.error; break; }
      if (packet.delta) onDelta(packet.delta);
      if (packet.outcome === 'stop' || packet.outcome === 'tool_calls') return packet;
    }
  } catch { /* Preserve only a bounded public reason. */ }
  finally { req.destroy(); }
  return {error:signal.aborted ? 'cancelled' : failure};
}
async function handle({jsonrpc, id, method, params, result:response}) {
  const fail = (code, message) => send({id, error:{code, message}});
  const result = value => send({id, result:value});
  if (jsonrpc !== '2.0') return fail(-32600, 'Invalid request');
  if (!method) {
    if (pendingPermission && id === pendingPermission.id) {
      const answer = response?.outcome;
      pendingPermission.finish(answer?.outcome === 'selected' && ['allow','deny'].includes(answer.optionId)
        ? answer.optionId : 'cancelled');
    }
    return;
  }
  if (method === 'session/cancel') {
    if (running && !running.finalizing && active && params?.sessionId === active) running.controller.abort();
    return;
  }
  if (id == null) return;
  if (running) return fail(-32002, 'Turn in progress');
  if (method === 'initialize') {
    if (initialized || params?.protocolVersion !== 1) return fail(-32602, 'Expected ACP v1');
    initialized = true;
    record({method, implementation:agentInfo.name, revision:agentInfo.version});
    return result({protocolVersion:scenario === 'protocol-mismatch' ? 2 : 1, agentInfo, authMethods:[],
      agentCapabilities:{loadSession:true, sessionCapabilities:{list:{}}, mcpCapabilities:{http:true}}});
  }
  if (!initialized) return fail(-32002, 'Not initialized');
  if (scenario === 'signed-out') {
    record({method:method === 'session/list' ? method : 'unsupported', rejected:true});
    return fail(-32000, 'Authentication required');
  }
  if (method === 'session/list') {
    if (params?.cwd !== undefined && params.cwd !== process.cwd()) return fail(-32602, 'Wrong workspace');
    const rows = await sessions.list();
    record({method, bindings:rows.map(row => bindingTag(row.sessionId))});
    return result({sessions:rows});
  }
  if (method === 'session/new' || method === 'session/load') {
    if (active || params?.cwd !== process.cwd() || !Array.isArray(params.mcpServers) ||
        (params.mcpServers.length && basename(dirname(process.cwd())) !== 'checkouts')) {
      return fail(-32602, 'Invalid session setup');
    }
    if (method === 'session/new') active = await sessions.create();
    else {
      try {
        const row = await sessions.load(params.sessionId);
        active = row.sessionId;
        replay(row);
      }
      catch {
        record({method, rejected:true});
        return fail(-32001, 'Bound session unavailable');
      }
    }
    discover = await connectMcp(params.mcpServers, active);
    if (await discover?.()) record({method:'coffee/discovered', setup:method, binding:bindingTag(active)});
    record({method, binding:bindingTag(active)});
    return result({...(method === 'session/new' ? {sessionId:active} : {}), ...configuration()});
  }
  if (method === 'session/set_config_option') {
    const {sessionId, configId, value} = params ?? {};
    if (!active || sessionId !== active || !Object.hasOwn(options, configId) || !options[configId].includes(value)
        || (process.env.AGY_REJECT_HIGH === '1' && value === 'high')) {
      record({method, rejected:true});
      return fail(-32602, 'Setting rejected');
    }
    selected[configId] = value;
    record({method, binding:bindingTag(active)});
    return result(configuration());
  }
  if (method === 'session/prompt') {
    record({method});
    if (!modelEnabled || !active || params?.sessionId !== active || !Array.isArray(params.prompt)
        || !params.prompt.length || params.prompt.some(block => block.type !== 'text' || typeof block.text !== 'string')) {
      return fail(-32602, 'Unsupported prompt');
    }
    const run = running = {controller:new AbortController()};
    // Leave the input reader free for nested permission replies and Stop.
    void prompt(params, run).catch(() => run.controller.signal.aborted ? 'cancelled' : 'state_failed')
      .then(failure => {
        running = undefined;
        const outcome = failure ?? 'end_turn';
        record({method:'session/terminal', outcome, binding:bindingTag(active)});
        if (failure === 'deny') return result({stopReason:'refusal'});
        if (failure === 'cancelled') return result({stopReason:'cancelled'});
        return failure ? fail(-32003, failure) : result({stopReason:'end_turn'});
      });
    return;
  }
  record({method:'unsupported'});
  return fail(-32601, 'Unsupported method');
}

for await (const line of createInterface({input:process.stdin})) {
  let request;
  try { request = JSON.parse(line); }
  catch { send({id:null, error:{code:-32700, message:'Parse error'}}); continue; }
  try { await handle(request); }
  catch { send({id:request?.id ?? null, error:{code:-32603, message:'Simulator state unavailable'}}); }
}
