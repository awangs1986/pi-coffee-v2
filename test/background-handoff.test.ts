import {it,expect} from 'vitest';
import {HostSessionRegistry} from '../src/host/session.js';
import {setTimeout as delay} from 'node:timers/promises';

it.each(['codex','pi'])('keeps the original %s executor for live child, goal and unknown background after parent completion',async engine=>{
 let emit,creates=0,stops=0,dispatches=0;
 const background={known:true,active:0};
 const factory={async create(){
  creates++;
  return {
   getState:async()=>({isStreaming:false,messageCount:2}),
   executionIdentity:()=>({engine,nativeId:'original',state:'connected'}),
   onEvent:listener=>{emit=listener;return ()=>{};},
   backgroundState:async()=>({...background}),
   async prompt(){
    dispatches++;emit({type:'agent_start'});
    emit({type:'subagent_count',count:1,subagents:[{id:'child',status:'running'}]});
    emit({type:'agent_settled'});
   },
   stop:async()=>{stops++;},
  };
 }};
 const owner=new HostSessionRegistry({factory,idleTimeoutMs:15});
 try{
  const session=await owner.connect('parent');
  const sink={send(){}};
  session.attach(sink);
  session.reservePrompt('turn');await session.prompt('turn','start');
  session.detach(sink);
  await delay(90);
  expect(stops).toBe(0);
  const before=session.backgroundHandoff();
  expect(before).toMatchObject({known:true,children:1});
  for(let i=0;i<2;i++){
   const recovered=await owner.connect('parent');expect(recovered).toBe(session);
   recovered.attach(sink);recovered.detach(sink);
   emit({type:'subagent_count',count:1,subagents:[{id:'child',status:'running',tokens:10+i}]});
  }
  expect(session.backgroundHandoff().runs).toEqual(before.runs);
  emit({type:'goal_updated',goal:{status:'active',objective:'work'}});
  emit({type:'subagent_count',count:0,subagents:[{id:'child',status:'completed'}]});
  await delay(70);expect(stops).toBe(0);
  expect(session.backgroundHandoff()).toMatchObject({children:0,goal:true});
  background.known=false;
  emit({type:'goal_updated',goal:{status:'complete'}});
  await delay(70);expect(stops).toBe(0);
  background.known=true;background.active=1;
  await delay(70);expect(stops).toBe(0);
  background.active=0;
  await expect.poll(()=>stops).toBe(1);
  expect({creates,dispatches}).toEqual({creates:1,dispatches:1});
 }finally{await owner.close();}
});
