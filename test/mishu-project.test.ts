import {it,expect} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {loadMishu} from '../src/host/mishu-roster.js';

const api = loadMishu(true,false).plugin;
it.runIf(process.env.PI_COFFEE_TEST_MISHU_PROJECTS==='1'||api?.core.projectPlan)('keeps one authenticated R2 goal on lost replies, rejects conflicts and prevents cross-account disclosure',async()=>{
 const root=await mkdtemp(join(tmpdir(),'mishu-project-'));
 const users=new Map(['a','b'].map(user=>[user,new Workspaces(join(root,user))]));
 const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('No native work for registration');}};
 const host=new HostServer({port:0,token:'local',factory,mishuEnabled:true,requireUser:true,
  scopeForUser:async user=>({factory,workspaces:users.get(user)})});
 try{
  await host.start();
  const call=(body:object,user='a')=>fetch('http://127.0.0.1:'+host.address().port+'/api/mishu',{
   method:'POST',headers:{authorization:'Bearer local','x-pi-coffee-user':user,'content-type':'application/json'},body:JSON.stringify(body)});
  const info=await (await call({action:'capabilities'})).json();
  expect(info).toMatchObject({enabled:true,projects:true,cancel:false});
  for(const user of users.keys()){
   const menu=await (await call({action:'openRoster'},user)).json();
   const r=await call({action:'commitRoster',operationId:'one',expectedRevision:0,selectedIds:[],rosterToken:menu.rosterToken},user);
   expect(r.status).toBe(200);
  }
  const goal={action:'submitGoal',operationId:'demo-1',expectedRevision:1,text:'核对本次发布记录'};
  const first=await call(goal);
  expect(first.status).toBe(200);
  const read={action:'goalStatus',operationId:goal.operationId};
  const receipt=await (await call(read)).json();
  expect(receipt).toMatchObject({operationId:'demo-1',text:goal.text,state:'registered'});
  expect(await first.json()).toEqual(receipt);
  expect(await (await call(goal)).json()).toEqual(receipt);
  expect((await call({...goal,text:'变更目标'})).status).toBe(409);
  expect((await call({...goal,actor:'administrator'})).status).toBe(409);
  expect((await call(read,'b')).status).toBe(409);
  expect((await call({...goal,operationId:'late',expectedRevision:0})).status).toBe(409);
  expect((await (await call({action:'openRoster'})).json()).goals).toEqual([receipt]);
 }finally{await host.close();await rm(root,{recursive:true,force:true});}
},45000);

it.runIf(process.env.PI_COFFEE_TEST_MISHU_PROJECTS==='1'||api?.core.projectPlan)('routes one explicitly approved plan through both existing sessions once, and holds uncertain delivery',async()=>{
 const root=await mkdtemp(join(tmpdir(),'mishu-two-'));
 const workspaces=new Workspaces(join(root,'work'));
 const received:string[]=[], runs=new Map<string,string>();
 const factory:any={
  list:async()=>[],delete:async()=>false,supportsDispatchCorrelation:async()=>true,
  readRunEvidence:async(id:string,runId:string)=>runs.get(id)===runId?
   {supported:true,freshness:'current',state:'reply-available',binding:'pi:'+id+':test',runId}:
   {supported:true,freshness:'unknown',state:'uncertain'},
  create:async({sessionId:id}:{sessionId:string})=>{
   let send:(event:any)=>void;
   return {
    getHistory:async()=>({entries:[],leafId:null}),getState:async()=>({messageCount:0,isStreaming:false}),
    onEvent:(cb:any)=>{send=cb;return ()=>{};},abort:async()=>{},stop:async()=>{},
    prompt:async(text:string,_images:unknown,c?:{runId:string})=>{
     received.push(id+'/'+text);
     if(text.includes('中断'))throw Error('lost receipt');
     if(c)runs.set(id,c.runId);
     send({type:'run_started'});
     if(id==='desk'&&text.includes('失败')){
       send({type:'message_end',id:'progress',text:'已开始',message:{role:'assistant'}});
       send({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'test failure'}});
       send({type:'agent_settled',aborted:false});
       return {nativeRunId:'turn-failed'};
     }
     send({type:'message_completed',id:'result-'+id,text:'完成核对'});
     send({type:'run_completed',status:text.includes('失败')?'failed':'completed'});
     if(id==='desk')return {nativeRunId:'turn-29'};
    }
   };
  }
 };
 const host=new HostServer({port:0,token:'local',factory,mishuEnabled:true,workspaces});
 try{
  await workspaces.createChatConversation('dev');
  await workspaces.createChatConversation('desk','codex');
  await workspaces.setNativeBinding('desk',{state:'bound',id:'thread-abc'});
  await host.start();
  const request=async(body:object)=>fetch('http://127.0.0.1:'+host.address().port+'/api/mishu',{
   method:'POST',headers:{authorization:'Bearer local','content-type':'application/json'},body:JSON.stringify(body)});
  const ok=async(body:object)=>{const result=await request(body);expect(result.status).toBe(200);return result.json();};
  const roster=await ok({action:'openRoster'});
  await ok({action:'commitRoster',operationId:'roster',expectedRevision:0,selectedIds:['dev','desk'],rosterToken:roster.rosterToken});
  const submit={action:'submitGoal',operationId:'one',expectedRevision:1,text:'上线核对\n交给dev：核对清单\n交给desk：整理证据'};
  const goal=await ok(submit);
  expect(goal.tasks.map((t:any)=>t.id)).toEqual(['dev','desk']);
  expect(received).toEqual([]);
  const dispatch={action:'dispatchGoal',operationId:'one',expectedRevision:1};
  expect((await request({...dispatch,role:'admin'})).status).toBe(409);
  await ok(dispatch);
  const status=await ok({action:'goalStatus',operationId:'one'});
  expect(status.state).toBe('completed');
  expect(status.tasks.every((t:any)=>t.timeline.length>=2 && t.result?.includes(t.assignment))).toBe(true);
  expect((await ok({action:'goalStatus',operationId:'one'})).reportId).toBe(status.reportId);
  expect(status.reportId).toBeTruthy();
  expect(status.tasks.map((t:any)=>t.engine)).toEqual(['pi','codex']);
  expect(status.tasks[0].assignment).toBe(runs.get('dev'));
  expect(status.tasks[1]).toMatchObject({nativeRunId:'turn-29',session:'thread-abc'});
  expect(received).toHaveLength(2);
  await ok(dispatch);
  expect(received).toHaveLength(2);
  await ok({...submit,operationId:'two',text:'清点\n交给dev：中断后只查询'});
  const uncertain=await ok({...dispatch,operationId:'two'});
  expect(uncertain.state).toBe('uncertain');
  expect(uncertain.tasks[0].state).toBe('uncertain');
  await ok({...dispatch,operationId:'two'});
  expect(received).toHaveLength(3);
  await ok({...submit,operationId:'three',text:'完整性检查\n交给desk：失败时列原因\n交给dev：核对第二项'});
  const failed=await ok({...dispatch,operationId:'three'});
  expect(failed.state).toBe('failed');
  expect(failed.tasks[1].state).toBe('not_sent');
  expect((await ok({action:'goalStatus',operationId:'one'})).reportId).toBe(status.reportId);
  const updated=await ok({action:'openRoster'});
  await ok({action:'commitRoster',operationId:'revoke',expectedRevision:1,selectedIds:['desk'],rosterToken:updated.rosterToken});
  expect((await request(dispatch)).status).toBe(409);
  expect(received).toHaveLength(4);
  expect((await ok({action:'goalStatus',operationId:'one'})).tasks).toEqual([]);
 }finally{await host.close();await rm(root,{recursive:true,force:true});}
},45000);
