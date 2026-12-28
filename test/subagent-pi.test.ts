import { expect, it } from 'vitest';
import { PiSubagents } from '../plugin/runtime/pi/subagents.js';
import type { SubagentDetail } from '../src/shared/protocol.js';

function fixture(){
  let now=100_000;
  const updates:{count:number;rows:SubagentDetail[]}[]=[];
  const tracker=new PiSubagents((count,rows)=>updates.push({count,rows}),()=>now);
  const tool=(id:string)=>({
    start:()=>tracker.observe({type:'tool_execution_start',toolName:'subagent',toolCallId:id}),
    update:(details:unknown)=>tracker.observe({type:'tool_execution_update',toolName:'subagent',toolCallId:id,partialResult:{details}}),
    end:(details:unknown,isError=false)=>tracker.observe({type:'tool_execution_end',toolName:'subagent',toolCallId:id,result:{details},isError}),
  });
  return {tracker,updates,tool,advance:(by:number)=>{now+=by;}};
}

it('projects per-child cumulative usage and elapsed time without mirroring task, transcript or invocation fields',()=>{
  const {tracker,updates,tool,advance}=fixture();
  const call=tool('private-call');
  call.start();
  const child={index:4,agent:'worker',status:'running',durationMs:2500,tokens:110,model:'provider/flash-4.1',
    task:'private-task',sessionName:'private-session',sessionFile:'private-path',recentOutput:['private-text']};
  call.update({progress:[child,{index:0,status:'pending'},{index:2,status:'detached'}]});
  expect(updates).toHaveLength(1);
  expect(tracker.details).toEqual([{id:'pi-1',status:'running',name:'worker',model:'provider/flash-4.1',tokens:110,startedAt:97500}]);
  advance(500);
  call.update({progress:[child]});
  expect(updates).toHaveLength(1);
  call.update({progress:[{...child,durationMs:3000,tokens:127}]});
  expect(updates).toHaveLength(2);
  expect(updates[0].rows[0].tokens).toBe(110);
  expect(tracker.count).toBe(1);
  expect(tracker.details[0].tokens).toBe(127);
  advance(1500);
  call.end({results:[{index:4,agent:'worker',model:'provider/actual',requestedModel:'private-request',
    usage:{input:100,output:49,cacheRead:4000,cacheWrite:100},progressSummary:{tokens:149,durationMs:4000},exitCode:0}]});
  expect(tracker.count).toBe(0);
  expect(tracker.details).toEqual([{id:'pi-1',name:'worker',status:'completed',model:'provider/actual',tokens:149,startedAt:97500,endedAt:101500}]);
  expect(JSON.stringify(updates)).not.toContain('private');
  tracker.observe({type:'agent_settled'});
  call.update({progress:[child]});
  expect(tracker.details[0].endedAt).toBe(101500);
  tracker.observe({type:'agent_start'});
  expect(tracker.details).toEqual([]);
  expect(updates.at(-1)).toEqual({count:0,rows:[]});
});

it('pairs indices with their own calls, rejects stale or malformed metadata and stops active rows on interruption',()=>{
  const {tracker,tool,advance}=fixture();
  const a=tool('a'),b=tool('b');
  a.start();b.start();
  a.update({progress:[{index:0,status:'running',model:'scope/a',inputTokens:3,outputTokens:4}]});
  b.update({progress:[{index:0,status:'running',model:'https://secret',agent:'<secret>',tokens:-1,durationMs:Infinity}]});
  expect(tracker.count).toBe(2);
  const [first,second]=tracker.details;
  expect(first.id).not.toBe(second.id);
  expect(first.tokens).toBe(7);
  expect(second.model).toBeUndefined();
  expect(second.name).toBeUndefined();
  expect(second.tokens).toBeUndefined();
  a.end({results:[{index:0,exitCode:1,progressSummary:{durationMs:1}}]},true);
  advance(200);
  tracker.observe({type:'agent_interrupted'});
  expect(tracker.details.find(x=>x.id===first.id)).toMatchObject({status:'failed',model:'scope/a',tokens:7});
  expect(tracker.details.find(x=>x.id===second.id)).toMatchObject({status:'stopped',endedAt:100200});
  expect(tracker.count).toBe(0);
});

it('uses workflow child identities and activity, skipping unlaunched and uncollected jobs',()=>{
  const {tracker,tool}=fixture(),w=tool('workflow');
  w.start();
  w.update({mode:'workflow',workflowChildren:{version:1,parentToolCallId:'workflow',children:[
    {childId:'queued',state:'pending'},{childId:'async',state:'running',runId:'background'},
    {childId:'other',state:'detached'},{childId:'secret-key',state:'running',agent:'research',model:'flash',activity:{tokens:1,durationMs:500}},
  ]}});
  expect(tracker.count).toBe(1);
  expect(tracker.details[0]).toMatchObject({name:'research',model:'flash',tokens:1,startedAt:99500});
  const id=tracker.details[0].id;
  w.end({mode:'workflow',workflowChildren:{version:1,parentToolCallId:'workflow',children:[
    {childId:'secret-key',state:'completed',agent:'research'},{childId:'async',state:'running'},
  ]},results:[
    {workflowKey:'secret-key',index:0,usage:{input:42,output:4},exitCode:0,progressSummary:{durationMs:500}},
    {workflowKey:'other-result',index:0,model:'large',exitCode:1,progressSummary:{durationMs:300,tokens:24}},
  ]});
  expect(tracker.count).toBe(0);
  expect(tracker.details).toHaveLength(2);
  expect(tracker.details.find(x=>x.id===id)).toMatchObject({tokens:46,status:'completed',model:'flash'});
  expect(tracker.details.find(x=>x.id!==id)).toMatchObject({tokens:24,status:'failed',model:'large'});
  expect(JSON.stringify(tracker.details)).not.toContain('secret-key');
});

it('keeps child effort tied to its model across progress, workflow activity and final receipts',()=>{
  const {tracker,tool,updates}=fixture(),call=tool('children');
  call.start();
  call.update({thinking:'max',model:'parent-only',progress:[
    {index:0,agent:'a',status:'running',model:'Provider/Model-A',thinking:'HIGH'},
    {index:1,agent:'b',status:'running',model:'provider/model:custom:low'},
    {index:2,agent:'c',status:'running',model:'Third',thinking:'sensitive',thinkingCeiling:'high'},
  ]});
  expect(tracker.details).toMatchObject([{model:'Provider/Model-A',thinkingLevel:'high'},
    {model:'provider/model:custom',thinkingLevel:'low'},{model:'Third'}]);
  expect(tracker.details[2].thinkingLevel).toBeUndefined();
  call.end({results:[
    {index:0,exitCode:0},
    {index:1,exitCode:0,model:'Different'},
    {index:2,exitCode:0,progress:{thinking:'off'},progressSummary:{tokens:8}},
  ]});
  expect(tracker.details.find(row=>row.name==='a')).toMatchObject({model:'Provider/Model-A',thinkingLevel:'high'});
  expect(tracker.details.find(row=>row.name==='b')?.thinkingLevel).toBeUndefined();
  expect(tracker.details.find(row=>row.name==='c')).toMatchObject({model:'Third',thinkingLevel:'off',tokens:8});
  expect(JSON.stringify(updates)).not.toMatch(/sensitive|parent-only/);
  const w=tool('w');
  w.start();
  w.update({mode:'workflow',workflowChildren:{version:1,parentToolCallId:'w',children:[
    {childId:'a',state:'running',agent:'same',model:'Model',thinking:'xhigh',activity:{tokens:1}},
    {childId:'b',state:'running',agent:'same',activity:{model:'Model',thinking:'medium'}},
  ]}});
  expect(tracker.details.slice(0,2)).toMatchObject([{model:'Model',thinkingLevel:'xhigh'},{model:'Model',thinkingLevel:'medium'}]);
});

it('does not invent activity from preflight failures, detached, management or background replies',()=>{
  const {tracker,tool}=fixture();
  const fail={index:0,exitCode:1,usage:{input:0,output:0}};
  const row={...fail,progressSummary:{durationMs:500,tokens:10}};
  for(const details of [{results:[fail]},{results:[{...row,detached:true}]},{mode:'management',results:[row]},
    {background:true,results:[row]},{asyncId:'detached-id',results:[row]}]){
    const a=tool('a');a.start();a.end(details);
  }
  expect(tracker.details).toEqual([]);
});

it('keeps native duration on batched completion and replaces a zero-count snapshot with the compact receipt',()=>{
  const {tracker,updates,tool}=fixture(),call=tool('batch');
  call.start();
  call.update({progress:[{index:2,status:'running'}]});
  call.update({progress:[{index:2,status:'completed',durationMs:3000}]});
  expect(tracker.details[0]).toMatchObject({startedAt:97000,endedAt:100000});
  call.end({results:[{index:2,agent:'helper',exitCode:0,usage:{input:120,output:2},model:'model'}]});
  expect(updates.map(u=>u.count)).toEqual([1,0,0]);
  expect(tracker.details).toEqual([{id:'pi-1',name:'helper',status:'completed',model:'model',tokens:122,
    startedAt:97000,endedAt:100000}]);
  const snapshot=tracker.details;
  snapshot[0].name='external';
  expect(tracker.details[0].name).toBe('helper');
});

it('bounds retained rows while preserving the full live count and the newest terminal details',()=>{
  const {tracker,tool}=fixture(),call=tool('a');
  const children=Array.from({length:70},(_,index)=>({index,status:'running',tokens:index}));
  call.start();call.update({progress:children});
  expect(tracker.count).toBe(70);
  expect(tracker.details).toHaveLength(64);
  call.update({progress:children.map(c=>({...c,status:c.index===0?'running':'completed'}))});
  expect(tracker.count).toBe(1);
  expect(tracker.details).toHaveLength(64);
  expect(tracker.details[0].status).toBe('running');
  expect(tracker.details.some(x=>x.tokens===69)).toBe(true);
  expect(tracker.details.some(x=>x.tokens===1)).toBe(false);
});
