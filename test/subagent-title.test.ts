import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';
import { conversationTitle } from '../public/subagent-title.js';
import { CodexSubagents } from '../plugin/runtime/codex/subagents.js';
import { PiSubagents } from '../plugin/runtime/pi/subagents.js';
import { HostSession } from '../src/host/session.js';
import type { AgentSession } from '../src/host/agent-adapter.js';

it('keeps the real title button, restores the latest name and isolates cursor replay and navigation', () => {
  const {window} = new JSDOM('<button title="点击重命名">新对话</button>');
  const button = window.document.querySelector('button')!;
  const title = conversationTitle(button);
  const update = (cursor:number,count:unknown,sessionId='a') => title.update({cursor,sessionId,event:{count}});
  title.opened({sessionId:'a',engine:'codex',cursor:4,state:{runningSubagents:2}});
  title.render('a','名称');
  update(4,42);
  expect(button.textContent).toBe('2');
  expect(button.title).toContain('名称');
  expect(button.title).toContain('正在运行 2 个子代理');
  expect(button.getAttribute('aria-label')).toContain('Codex');
  expect(button.classList.contains('running-subagents')).toBe(true);
  title.render('a','最新名称');
  update(5,0);
  expect(button.textContent).toBe('最新名称');
  expect(button.title).toBe('点击重命名');
  expect(button.hasAttribute('aria-label')).toBe(false);
  update(6,12);
  title.reset();
  update(7,1);
  expect(button.textContent).toBe('最新名称');
  title.opened({sessionId:'a',cursor:12,state:{runningSubagents:2}});
  title.render('a','最新名称');
  title.render('b','另一个对话');
  update(13,5);
  expect(button.textContent).toBe('另一个对话');
  title.opened({sessionId:'b',cursor:0,state:{runningSubagents:1}});
  title.render('b','另一个对话');
  update(1,'2','b');
  expect(button.textContent).toBe('另一个对话');
  expect(button.classList.contains('running-subagents')).toBe(false);
  window.close();
});

it('only counts live Codex children and ignores failed dispatches, duplicates and stale turns', () => {
  const updates:number[]=[];
  const activity=new CodexSubagents(count=>updates.push(count));
  const dispatch=(id:string,status:string,senderThreadId='p')=>activity.parent('item/completed',{
    threadId:'p',turnId:'parent-turn',item:{type:'collabAgentToolCall',id,status,senderThreadId,
      agentsStates:{a:{status:'running'},b:{status:'pendingInit'},c:{status:'shutdown'},d:{status:'errored'}}},
  },'p');
  dispatch('other','completed','other');
  dispatch('fail','failed');
  activity.child('other','thread/started','active',false,undefined);
  expect(updates).toEqual([]);
  dispatch('run','completed');
  activity.child('a','turn/started',undefined,false,'new-turn');
  activity.child('a','turn/completed',undefined,false,'stale-turn');
  activity.child('a','thread/closed',undefined,false,undefined);
  activity.child('a','thread/status/changed','active',false,undefined);
  dispatch('run','completed');
  activity.child('new','thread/started','active',true,undefined);
  activity.parent('turn/completed',{threadId:'p',turn:{id:'parent-turn',status:'interrupted'}},'p');
  dispatch('stale','completed');
  expect(updates).toEqual([1,0,1,0]);
});

it('sends absolute snapshots through Host and clears on structured child completion',async()=>{
  let emit!:(event:unknown)=>void;
  const activity=new CodexSubagents(count=>emit({type:'subagent_count',count}));
  const adapter={
    onEvent(listener:typeof emit){emit=listener;return ()=>{};},
    getState:async()=>({isStreaming:false,messageCount:0}),
    async stop(){}
  } as unknown as AgentSession;
  const session=new HostSession({id:'a',factory:{create:async()=>adapter,list:async()=>[],delete:async()=>false}});
  const frames:any[]=[];
  const sink={send:(frame:unknown)=>frames.push(frame)};
  const item=(id:string,kind:string,agentThreadId:string)=>activity.parent('item/completed',{
    threadId:'a',item:{id,type:'subAgentActivity',kind,agentThreadId},
  },'a');
  try{
    await session.start();
    session.attach(sink);
    item('1','started','a');
    item('2','started','child1');
    item('3','started','child2');
    item('4','completed','child1');
    item('2','started','child1');
    session.detach(sink);
    expect(session.currentState.runningSubagents).toBe(1);
    session.attach(sink);
    item('5','interrupted','child2');
    expect(frames.filter(f=>f.type==='event').map(f=>f.event)).toEqual(
      [1,2,1,0].map(count=>({type:'subagent_count',count})));
    expect(session.currentState.runningSubagents).toBe(0);
  }finally{await session.stop();}
});

it('counts only Pi foreground child progress, never tool starts, queued tasks or old updates',()=>{
  const updates:number[]=[];
  const pi=new PiSubagents(count=>updates.push(count));
  const start=(id:string)=>pi.observe({type:'tool_execution_start',toolCallId:id,toolName:'subagent'});
  const progress=(id:string,...status:string[])=>pi.observe({type:'tool_execution_update',toolCallId:id,
    toolName:'subagent',partialResult:{details:{progress:status.map((status,index)=>({status,index}))}}});
  start('a');start('b');
  progress('other','running');
  progress('a','pending','detached');
  expect(updates).toEqual([]);
  progress('a','running','running');
  progress('a','running','running');
  progress('b','running');
  progress('a','completed','running');
  pi.observe({type:'tool_execution_end',toolCallId:'a',toolName:'subagent'});
  progress('a','running','running');
  pi.observe({type:'agent_settled'});
  progress('b','running');
  expect(updates).toEqual([2,3,2,1,0]);
});
