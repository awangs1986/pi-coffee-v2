import { expect, it, vi } from 'vitest';
import { CodexSubagents } from '../plugin/runtime/codex/subagents.js';
import { CodexAppServer, type Obj } from '../plugin/runtime/codex/rpc.js';
import { CodexSessionFactory } from '../src/host/codex-adapter.js';
import { HostSessionRegistry } from '../src/host/session.js';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';

it('routes a real adapter process through the Host without replacing the parent usage or title',async()=>{
 const root=await mkdtemp(join(tmpdir(),'subagent-parent-'));
 const factory=new CodexSessionFactory({cwd:join(root,'cwd'),codexHome:join(root,'codex'),
   cliPath:process.execPath,commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')]});
 const registry=new HostSessionRegistry({factory,idleTimeoutMs:0});
 try{
  const {session}=await registry.open('parent');
  const frames:any[]=[];
  session.attach({send:frame=>frames.push(frame)});
  session.reservePrompt('one');await session.prompt('one','fixture:child-totals');
  await expect.poll(()=>frames.some(frame=>frame.event?.type==='agent_settled')).toBe(true);
  const active=frames.filter(f=>f.event?.type==='subagent_count'&&f.event.count===1);
  expect(active.at(-1).event.subagents).toMatchObject([{model:'gpt-6.1-terra',thinkingLevel:'high',name:'reviewer',tokens:4156,status:'running'}]);
  const state=session.currentState;
  expect(state.runningSubagents).toBe(0);
  expect(state.subagents).toMatchObject([{model:'gpt-6.1-terra',thinkingLevel:'high',tokens:4156,status:'completed'}]);
  expect(state.subagents![0].endedAt!-state.subagents![0].startedAt!).toBe(61234);
  session.reservePrompt('two');await session.prompt('two','hi');
  await expect.poll(()=>frames.filter(frame=>frame.event?.type==='agent_settled').length).toBe(2);
  expect(session.currentState.subagents).toEqual([]);
 }finally{await registry.close();await factory.close();await rm(root,{recursive:true,force:true,maxRetries:3});}
});

function routing() {
  // Real app-server demultiplexer, without a CLI, account, or history read.
  const server = new CodexAppServer({ cliPath: '', cwd: '.', env: {}, args: [] });
  const changes = vi.fn();
  const children = new CodexSubagents(changes);
  const other = new CodexSubagents(vi.fn());
  const notification = vi.fn((method: string, params: Obj) => children.parent(method, params, 'parent'));
  server.subscribe('parent', { children, notification, request: () => false, exit() {} });
  server.subscribe('other', { children: other, notification() {}, request: () => false, exit() {} });
  const send = (method: string, params: Obj) => server['onLine'](JSON.stringify({ method, params }));
  const usage = (threadId: string, turnId: string, totalTokens: number) =>
    send('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: { totalTokens }, last: { totalTokens: 7 } } });
  return { send, usage, changes, children, other, notification };
}

it('routes only the confirmed child metadata, preserves zero, and replaces cumulative usage without double counting', () => {
  const { send, usage, changes, children, other, notification } = routing();
  const threadId = 'private-child-id';
  send('thread/started', { thread: { id: threadId, parentThreadId: 'parent', status: { type: 'active' },
    model: 'gpt-6.3-astra', agentNickname: 'River', preview: 'sensitive', name: 'sensitive', cwd: '/private' } });
  send('turn/started', { threadId, turn: { id: 'turn-a', startedAt: 1_770_000_000, items: [{ text: 'sensitive' }] } });
  usage(threadId, 'turn-a', 0);
  expect(children.details[0]).toMatchObject({ status: 'running', name: 'River', model: 'gpt-6.3-astra',
    startedAt: 1_770_000_000_000, tokens: 0 });
  const prior = children.details;
  changes.mockClear();
  usage(threadId, 'turn-a', 325);
  usage(threadId, 'turn-a', 325);
  usage(threadId, 'turn-a', 180);
  usage(threadId, 'turn-a', -1);
  usage(threadId, 'turn-a', Number.MAX_SAFE_INTEGER + 1);
  usage('unknown-thread', 'turn-a', 1200);
  send('item/agentMessage/delta', { threadId, delta: 'sensitive' });
  expect(notification).not.toHaveBeenCalled();
  expect(changes).toHaveBeenCalledTimes(1);
  expect(changes).toHaveBeenCalledWith(1, [expect.objectContaining({ tokens: 325 })]);
  expect(other.details).toEqual([]);
  expect(prior[0].tokens).toBe(0);
  usage('parent', 'turn-a', 10000);
  send('model/rerouted', { threadId, turnId: 'turn-a', toModel: 'gpt-6.1-terra' });
  send('turn/completed', { threadId, turn: { id: 'turn-a', status: 'completed', startedAt: 1_770_000_000, completedAt: 1_770_000_005, durationMs: 5162 } });
  send('thread/closed', { threadId });
  expect(children.count).toBe(0);
  expect(children.details).toEqual([expect.objectContaining({ id: prior[0].id, status: 'completed',
    model: 'gpt-6.1-terra', tokens: 325, endedAt: 1_770_000_005_162 })]);
  expect(JSON.stringify(changes.mock.calls)).not.toMatch(/sensitive|private|turn-a/);
  send('turn/started', { threadId: 'parent', turn: { id: 'next' } });
  expect(children.details).toEqual([]);
  expect(changes).toHaveBeenLastCalledWith(0, []);
});

it('uses structured activity names and models, never the child thread id, prompt, or parent token total', () => {
  const { send, usage, children } = routing();
  const activity = (id: string, kind: string) => send('item/completed', { threadId: 'parent', turnId: 't1',
    item: { type: 'subAgentActivity', kind, id, agentThreadId: 'child-secret', agentPath: '/root/review',
      model: kind === 'started' ? 'gpt-6.3-astra' : null, startedAtMs: 1_770_000_010_100, completedAtMs: 1_770_000_011_200 } });
  send('turn/started', { threadId: 'parent', turn: { id: 't1' } });
  activity('x', 'started');
  activity('x', 'started');
  send('item/completed', { threadId: 'parent', turnId: 't1', item: { type: 'collabAgentToolCall', id: 'spawn',
    tool: 'spawnAgent', senderThreadId: 'parent', receiverThreadIds: ['child-secret'], prompt: 'sensitive',
    model: 'requested-model', status: 'completed', agentsStates: { 'child-secret': { status: 'running', message: 'sensitive' } } } });
  usage('parent', 't1', 1400);
  expect(children.details).toEqual([expect.objectContaining({ name: 'review', model: 'gpt-6.3-astra', status: 'running' })]);
  expect(children.details[0].tokens).toBeUndefined();
  expect(JSON.stringify(children.details)).not.toMatch(/secret|sensitive/);
  send('turn/completed', { threadId: 'parent', turn: { id: 't1', status: 'completed' } });
  activity('end', 'completed');
  expect(children.details[0]).toMatchObject({ startedAt: 1_770_000_010_100, endedAt: 1_770_000_011_200, status: 'completed' });
});

it('prefers resolved child effort, tracks settings, and never borrows parent or sibling values', () => {
  const {send,children,other}=routing();
  const spawn=(id:string,child:string,model:string,reasoningEffort:string)=>send('item/completed',{
    threadId:'parent',item:{type:'collabAgentToolCall',id,tool:'spawnAgent',senderThreadId:'parent',
      receiverThreadIds:[child],status:'completed',model,reasoningEffort,agentsStates:{[child]:{status:'running'}}}});
  spawn('a','alpha','Requested','low');
  expect(children.details[0]).toMatchObject({model:'Requested',thinkingLevel:'low'});
  send('item/completed',{threadId:'parent',item:{id:'b',type:'subAgentActivity',kind:'started',
    agentThreadId:'alpha',agentPath:'/root/review',model:'gpt-6.3-astra',reasoningEffort:'HIGH'}});
  spawn('late','alpha','Requested','low');
  send('thread/started',{thread:{id:'beta',parentThreadId:'parent',status:{type:'active'},
    model:'Provider/Model-B',reasoningEffort:'persistent'}});
  send('thread/settings/updated',{threadId:'parent',threadSettings:{model:'parent-only',effort:'ultra'}});
  expect(children.details).toMatchObject([{model:'gpt-6.3-astra',thinkingLevel:'high'},
    {model:'Provider/Model-B',thinkingLevel:'persistent'}]);
  send('thread/settings/updated',{threadId:'beta',threadSettings:{model:'Provider/Model-B',effort:'xhigh'}});
  expect(children.details[1].thinkingLevel).toBe('xhigh');
  send('thread/settings/updated',{threadId:'beta',threadSettings:{model:'Provider/Model-B',effort:null}});
  expect(children.details[1].thinkingLevel).toBeUndefined();
  send('model/rerouted',{threadId:'alpha',toModel:'gpt-6.1-terra'});
  expect(children.details[0]).toMatchObject({model:'gpt-6.1-terra'});
  expect(children.details[0].thinkingLevel).toBeUndefined();
  expect(other.details).toEqual([]);
});

it('does not mix unresolved spawn effort into a different resolved model or expose free-form effort',()=>{
  const {send,children,changes}=routing();
  send('item/completed',{threadId:'parent',item:{type:'collabAgentToolCall',id:'spawn',tool:'spawnAgent',
    senderThreadId:'parent',receiverThreadIds:['alpha'],status:'completed',model:'Requested',
    reasoningEffort:'high',agentsStates:{alpha:{status:'running'}}}});
  send('thread/started',{thread:{id:'alpha',parentThreadId:'parent',status:{type:'active'},model:'Actual'}});
  expect(children.details[0].thinkingLevel).toBeUndefined();
  send('thread/settings/updated',{threadId:'alpha',threadSettings:{model:'Actual',effort:'sensitive'}});
  expect(children.details[0].thinkingLevel).toBeUndefined();
  expect(JSON.stringify(changes.mock.calls)).not.toContain('sensitive');
});

it('does not let previous turns, interrupted work, or delayed child completion replace a newer run', () => {
  const { send, usage, children } = routing();
  const threadId = 'child';
  send('thread/started', { thread: { id: threadId, parentThreadId: 'parent', status: { type: 'idle' }, model: 'model-a' } });
  expect(children.details).toEqual([]);
  send('turn/started', { threadId, turn: { id: 'one' } });
  usage(threadId, 'one', 125);
  send('turn/completed', { threadId, turn: { id: 'one', status: 'failed' } });
  expect(children.details[0].status).toBe('failed');
  send('turn/started', { threadId, turn: { id: 'two' } });
  send('thread/settings/updated', { threadId, threadSettings: { model: 'model-b' } });
  usage(threadId, 'two', 156);
  usage(threadId, 'one', 555);
  send('turn/completed', { threadId, turn: { id: 'one', status: 'failed' } });
  send('model/rerouted', { threadId, turnId: 'one', toModel: 'wrong' });
  expect(children.details[0]).toMatchObject({ status: 'running', model: 'model-b', tokens: 156 });
  send('turn/completed', { threadId: 'parent', turn: { id: 'p', status: 'interrupted' } });
  expect(children.count).toBe(0);
  expect(children.details[0].status).toBe('stopped');
  send('thread/status/changed', { threadId, status: { type: 'active' } });
  expect(children.count).toBe(0);
  children.reset();
  expect(children.details).toEqual([]);
});

it('bounds details without capping the active count and keeps foreground rows ahead of recent completions', () => {
  const children = new CodexSubagents(vi.fn());
  for (let i = 0; i < 65; i++) children.child(String(i), 'thread/started', 'active', true, undefined);
  expect(children.details).toHaveLength(64);
  expect(children.count).toBe(65);
  children.child('0', 'thread/closed', undefined, false, undefined);
  expect(children.details.every(x => x.status === 'running')).toBe(true);
  const last = children.details.at(-1)!.id;
  children.child('64', 'thread/closed', undefined, false, undefined);
  expect(children.count).toBe(63);
  expect(children.details.at(-1)).toMatchObject({ id: last, status: 'stopped' });
});

it('accepts the final usage of a stopped thread only for its last child turn while the row is visible', () => {
  const { send, usage, children } = routing();
  const threadId = 'late';
  send('thread/started', { thread: { id: threadId, parentThreadId: 'parent', status: { type: 'active' } } });
  send('turn/started', { threadId, turn: { id: 'child-1' } });
  send('thread/status/changed', { threadId, status: { type: 'idle' } });
  send('turn/completed', { threadId, turn: { id: 'child-1', status: 'failed' } });
  send('thread/closed', { threadId });
  usage(threadId, 'unrelated', 3000);
  expect(children.details[0].tokens).toBeUndefined();
  usage(threadId, 'child-1', 91);
  expect(children.details[0]).toMatchObject({ status: 'failed', tokens: 91 });
  send('turn/started', { threadId: 'parent', turn: { id: 'new' } });
  usage(threadId, 'child-1', 3000);
  expect(children.details).toEqual([]);
});

it('guards the gap between a renewed active notification and the new turn start', () => {
  const { send, usage, children } = routing();
  const threadId = 'renewed';
  send('thread/started', { thread: { id: threadId, parentThreadId: 'parent', status: { type: 'active' } } });
  send('turn/started', { threadId, turn: { id: 'one' } });
  send('turn/completed', { threadId, turn: { id: 'one', status: 'completed' } });
  send('thread/status/changed', { threadId, status: { type: 'active' } });
  usage(threadId, 'one', 1212);
  send('turn/completed', { threadId, turn: { id: 'one', status: 'completed' } });
  expect(children.count).toBe(1);
  expect(children.details[0].tokens).toBeUndefined();
  send('turn/started', { threadId, turn: { id: 'two' } });
  usage(threadId, 'two', 100);
  expect(children.details[0].tokens).toBe(100);
});
