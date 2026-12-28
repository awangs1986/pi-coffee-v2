import './mishu-windows.js';
import {createServer} from 'node:http';
import {join, resolve} from 'node:path';
import {CodexSessionFactory} from '../../src/host/codex-adapter.js';
import {mkdir, writeFile} from 'node:fs/promises';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {NativeAgentFactory} from '../../src/host/native/factory.js';
import {RpcPiSessionFactory} from '../../src/host/pi-adapter.js';
import {resolveHostPiExtensions} from '../../src/host/pi-extensions.js';
import {HostServer} from '../../src/host/server.js';
import {Workspaces} from '../../src/host/workspaces.js';

// Respond only to the current turn's projected style, never to previous
// messages, fixture names, user prompts, or the sequence of test turns.
export function greetByExpression(request: any) {
  const context = JSON.stringify(request.messages.at(-1));
  const style = context.match(/【本轮表达】称呼「([^」]+)」，语气(亲切|正式|简洁)/u);
  if (!style) return '早上好。';
  return style[1] + (style[2] === '正式' ? '，祝您早安。' : style[2] === '简洁' ? '，早。' : '，早上好呀！');
}

// Isolated, local model with no provider credentials. Only answer from the
// projected record in this request, never from a preselected expected reply.
type Reply = string | {tool:string;args:object} | {status:number;error:string} | undefined;
export async function setupRosterPi(root: string, user?: string, respond?: (request: any) => Reply | Promise<Reply>, codexHome?: string, initialReply = '已通过 17 项检查，等待验收。',
  goalWork?: (store:Workspaces)=>Promise<import('../../src/host/workspaces.js').Conversation>) {
  const trace: string[] = [], requests: any[] = [], reads: string[] = [], starts: string[] = [];
  const provider = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const request = JSON.parse(raw);
    trace.push('provider'); requests.push(request);
    const hasFacts = request.messages.some((m: any) => JSON.stringify(m).includes('已通过 17 项检查') && JSON.stringify(m).includes('仅是资料'));
    const content = await respond?.(request) ?? (hasFacts ? '海港已通过 17 项检查，等待验收。' : '没有可核实的工作记录。');
    if (typeof content==='object' && 'error' in content) {
      res.writeHead(content.status, {'content-type':'application/json'});
      res.end(JSON.stringify({error:{message:content.error,type:'invalid_request_error'}}));
      return;
    }
    res.writeHead(200, {'content-type': 'text/event-stream'});
    const frame = {id: 'roster-test', object: 'chat.completion.chunk', created: 1, model: request.model};
    const chunk = (delta: object, finish_reason: string | null) =>
      'data: ' + JSON.stringify({...frame, choices: [{index: 0, delta, finish_reason}]}) + '\n\n';
    const delta = typeof content === 'string' ? {role:'assistant',content}
      : {role:'assistant',tool_calls:[{index:0,id:'call-'+requests.length,type:'function',
        function:{name:content.tool,arguments:JSON.stringify(content.args)}}]};
    res.end(chunk(delta, null) + chunk({}, typeof content === 'string'?'stop':'tool_calls') + 'data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  const workspaces = new Workspaces(join(root, 'projects'));
  const sessionDir = join(root, 'sessions'), agentDir = join(root, 'pi-home');
  let host: HostServer;
  const close = async () => {
    await host?.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  };
  try {
    const target = goalWork ? await goalWork(workspaces) : await workspaces.createChatConversation();
    const other = await workspaces.createChatConversation();
    const native = SessionManager.create(target.cwd, sessionDir, {id: target.id});
    native.appendSessionInfo('海港');
    native.appendMessage({role: 'user', content: '完成海港接口检查', timestamp: Date.now()});
    native.appendMessage({role: 'assistant', content: [{type: 'text', text: initialReply}],
      api: 'openai-completions', provider: 'fixture', model: 'fixture',
      usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
      stopReason: 'stop', timestamp: Date.now()});
    await mkdir(agentDir, {recursive: true});
    const models = ['fixture', 'fixture-large'].map(id => ({
      id, name: id, reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 1024,
    }));
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({providers: {fixture: {
      baseUrl: 'http://127.0.0.1:' + (provider.address() as {port: number}).port + '/v1',
      api: 'openai-completions', apiKey: 'synthetic', models,
    }}}));
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({retry: {enabled: false}, compaction: {enabled: false}}));
    const pi = new RpcPiSessionFactory({
      agentDir, sessionDir, provider: 'fixture', model: 'fixture', providerOnly: 'fixture',
      allowedModels: ['fixture/fixture', 'fixture/fixture-large'], args: ['--no-extensions', '--offline'],
      extensions: resolveHostPiExtensions({PI_COFFEE_SUBAGENTS: 'off', PI_COFFEE_LSP: 'off',
        PI_COFFEE_WEB: 'off', PI_COFFEE_HANDOFF: 'off', PI_COFFEE_XAI_OAUTH: 'off', PI_COFFEE_GOALPLUS: goalWork?'on':'off'}),
      cwdForSession: async id => workspaces.file(id, ''),
      extensionsForSession: async id => (await host.mishuRuntime(user, id)).extensions,
      envForSession: async id => ({...await workspaces.runtimeEnvironment(id), ...(await host.mishuRuntime(user, id)).env}),
    });
    const codex = {
      cliPath: process.execPath, commandArgs: [resolve('test/fixtures/fake-codex-app-server.mjs')], codexHome,
      model: 'gpt-fake', env: {FAKE_MISHU_BRAIN: '1'}, instructions: async () => 'PRIVATE_WORK_PROMPT',
    };
    const factory = new NativeAgentFactory({pi, workspaces, agentIds: codexHome ? ['pi', 'codex'] : ['pi'],
      ...(codexHome ? {
        codex: {command: process.execPath, args: [resolve('test/fixtures/fake-codex.mjs')]},
        legacyCodex: new CodexSessionFactory({...codex, cwd:root}),
        codexSessionOptions: (id:string) => ({...codex, mappingFile:join(root,'mapping',id+'.json')}),
      } : {}),
    });
    const read = factory.readHistory.bind(factory), create = factory.create.bind(factory);
    const run = factory.readRunEvidence.bind(factory);
    factory.readRunEvidence = async (id, runId) => {trace.push('work:' + id); return run(id, runId);};
    factory.readHistory = async id => {trace.push('history:' + id); reads.push(id); return read(id);};
    factory.create = async options => {trace.push('start:' + options.sessionId); starts.push(options.sessionId); return create(options);};
    const runtime:{mode:'normal'|'emergency'} = {mode:'normal'};
    host = new HostServer({port: 0, token: 'fixture', workspaces, factory, mishuEnabled: true, runtimeStatus:()=>runtime,
      ...(user ? {requireUser: true, scopeForUser: (name: string) => {
        if (name !== user) throw Error('Unknown test account');
        return {workspaces, factory};
      }} : {}),
    });
    await host.start();
    return {host, workspaces, requests, close, targetId: target.id, otherId: other.id, reads, starts, trace, runtime};
  } catch (error) {await close(); throw error;}
}
