import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { initSubagentBar } from '../public/subagent-bar.js';
import { CodexSubagents } from '../plugin/runtime/codex/subagents.js';
import { PiSubagents } from '../plugin/runtime/pi/subagents.js';
import { HostSession } from '../src/host/session.js';
import type { AgentSession } from '../src/host/agent-adapter.js';

it('preserves the title and prevents replay or switching from reviving the taskbar',()=>{
 const {window}=new JSDOM(readFileSync('public/index.html','utf8'));
 const doc=window.document,button=doc.querySelector<HTMLButtonElement>('#title')!;
 const root=doc.querySelector<HTMLElement>('#subagent-bar')!,toggle=doc.querySelector<HTMLButtonElement>('#subagent-toggle')!;
 const bar=initSubagentBar(root);
 const update=(cursor:number,count:unknown,sessionId='a')=>bar.update({cursor,sessionId,event:{count}});
 try{
  button.textContent='会话名称';
  bar.opened({sessionId:'a',cursor:4,state:{runningSubagents:2}});
  update(4,42);
  expect(root.hidden).toBe(false);
  expect(toggle.textContent).toContain('2 个运行中');
  expect(button.textContent).toBe('会话名称');
  expect(button.title).toBe('点击重命名');
  toggle.click();
  expect(root.textContent).toContain('仅上报了数量');
  update(5,0);
  expect(root.hidden).toBe(true);
  bar.opened({sessionId:'b',cursor:0,state:{runningSubagents:1}});
  update(6,10);
  expect(toggle.textContent).toContain('1 个运行中');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  bar.reset();
  update(7,1,'b');
  expect(root.hidden).toBe(true);
 }finally{window.close();}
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

it('projects only the latest public child fields in live frames and reopen snapshots',async()=>{
 let emit!:(event:unknown)=>void;
 const row={id:'pi-1',status:'running',name:'reviewer',model:'model-a',thinkingLevel:'high',startedAt:5000,tokens:0};
 const privateRow={...row,prompt:'private-text',apiKey:'private-key'};
 const adapter={
   onEvent(listener:typeof emit){emit=listener;return ()=>{};},
   getState:async()=>({isStreaming:false,messageCount:0,runningSubagents:1,subagents:[privateRow]}),
   async stop(){}
 } as unknown as AgentSession;
 const session=new HostSession({id:'a',factory:{create:async()=>adapter,list:async()=>[],delete:async()=>false}});
 const frames:any[]=[];
 try{
  await session.start();
  expect(session.currentState.subagents).toEqual([row]);
  const sink={send:(frame:unknown)=>frames.push(frame)};
  session.attach(sink);
  emit({type:'subagent_count',count:1,subagents:[{...privateRow,tokens:327},privateRow,{...privateRow,id:''}],raw:'private-output'});
  const detail={...row,tokens:327};
  expect(session.currentState.subagents).toEqual([detail]);
  expect(session.currentState.subagentsAt).toEqual(expect.any(Number));
  const event=frames.findLast(f=>f.type==='event')?.event;
  expect(event).toMatchObject({type:'subagent_count',count:1,subagents:[detail],subagentsAt:expect.any(Number)});
  expect(JSON.stringify(event)).not.toContain('private');
  emit({type:'subagent_count',count:1,subagents:[{...privateRow,thinkingLevel:'arbitrary private-text'}]});
  expect(session.currentState.subagents?.[0].thinkingLevel).toBeUndefined();
  emit({type:'subagent_count',count:0,subagents:[{...row,status:'completed',endedAt:6200}]});
  expect(session.currentState.subagents?.[0].status).toBe('completed');
  emit({type:'subagent_count',count:0});
  expect(session.currentState.subagents).toBeUndefined();
 }finally{await session.stop();}
});

it('keeps identically named agents distinguishable and never parses a label as markup',()=>{
 const {window}=new JSDOM(readFileSync('public/index.html','utf8'));
 const root=window.document.querySelector<HTMLElement>('#subagent-bar')!;
 const bar=initSubagentBar(root);
 try{
  const now=Date.now();
  const child={name:'review',status:'completed',model:'<img src=x>',startedAt:now-3678000,endedAt:now};
  bar.opened({sessionId:'a',cursor:1,state:{subagents:[{...child,id:'pi-4'},{...child,id:'pi-2'}]}});
  root.querySelector<HTMLButtonElement>('button')!.click();
  expect(Array.from(root.querySelectorAll('tbody th'),node=>node.textContent)).toEqual(['review #4','review #2']);
  expect(root.querySelector('img')).toBeNull();
  expect(root.textContent).toContain('01:01:18');
 }finally{bar.reset();window.close();}
});

it('shows child model and effort in summaries and individual rows, including changes and missing telemetry',()=>{
 const {window}=new JSDOM(readFileSync('public/index.html','utf8'));
 const root=window.document.querySelector<HTMLElement>('#subagent-bar')!;
 const bar=initSubagentBar(root);
 try{
  const child={id:'codex-1',name:'review',model:'gpt-6.3-astra',thinkingLevel:'high',status:'running'};
  bar.opened({sessionId:'a',cursor:1,state:{runningSubagents:1,subagents:[child]}});
  const summary=root.querySelector<HTMLButtonElement>('#subagent-toggle')!;
  expect(summary.textContent).toContain('gpt-6.3-astra high');
  summary.click();
  const models=()=>Array.from(root.querySelectorAll('[data-field=model]'),x=>x.textContent);
  expect(models()).toEqual(['gpt-6.3-astra high']);
  const second={...child,id:'codex-2',thinkingLevel:'low'};
  bar.update({sessionId:'a',cursor:2,event:{count:2,subagents:[child,second]}});
  expect(models()).toEqual(['gpt-6.3-astra high','gpt-6.3-astra low']);
  expect(summary.textContent).toContain('gpt-6.3-astra high / low');
  bar.update({sessionId:'a',cursor:3,event:{count:1,subagents:[{...child,model:'other',thinkingLevel:undefined}]}});
  expect(models()).toEqual(['other']);
  expect(summary.textContent).toContain('other');
  bar.opened({sessionId:'b',cursor:0,state:{runningSubagents:1}});
  expect(summary.textContent).not.toContain('other');
 }finally{bar.reset();window.close();}
});
