import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createReports} from '../provider/reports.mjs';

const task={scope:'account-1',task:'task-1'};
async function setup(t){
  const root=await mkdtemp(join(tmpdir(),'r11-reports-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
  return {root,store:createReports(root)};
}
test('a failed lookup is traceable after restart even without a device or operation id',async t=>{
  const {root,store}=await setup(t);
  const result=await store.record(task,{name:'desktop.inspect'},
    {status:'error',phase:'discovery',reason:'desktop_unavailable',result:{dispatch:'not_sent'}});
  assert.ok(result.eventId);
  const [event]=await createReports(root).list(task);
  assert.equal(event.eventId,result.eventId);
  assert.equal(event.system.tool,'desktop.inspect');
  assert.equal(event.system.code,'desktop_unavailable');
  assert.equal(event.system.phase,'discovery');
  assert.equal(event.system.dispatch,'not_sent');
  assert.deepEqual(event.notes,[]);
});

const request={operationId:'activation-1',name:'desktop.run'};
const refused={status:'refused',reason:'stale_view',result:{dispatch:'not_sent'}};

test('an agent can append its hypothesis to a retained failure without duplicating it or editing the device facts',async t=>{
  const {store}=await setup(t);
  const {eventId}=await store.record(task,request,refused);
  const note={eventId,expected:'激活窗口',actual:'视图失效',cause:'可能观察间隔过长',confidence:'suspected'};
  assert.deepEqual(await store.report(task,note),{eventId});
  await store.report(task,note);
  await store.report(task,{eventId,outcome:'已重新观察',evidence:'已读取新视图'});
  const [row]=await store.list(task);
  assert.equal(row.notes.length,2);
  assert.equal(row.notes[0].cause,note.cause);
  assert.equal(row.notes[1].outcome,'已重新观察');
  assert.equal(row.system.code,'stale_view');
  await assert.rejects(store.report(task,{...note,system:{status:'ok'}}),/invalid_report/);
});

test('successful calls stay out of diagnostics unless the agent reports a business failure for that task',async t=>{
  const {store,root}=await setup(t);
  const ok={status:'ok',result:{status:'delivered',dispatch:'sent'}};
  assert.equal(await store.record(task,request,ok),undefined);
  assert.deepEqual(await store.list(task),[]);
  const payload={operationId:request.operationId,expected:'应出现文件',actual:'目录未变化'};
  for(const other of [{...task,scope:'another'},{...task,task:'other'}]){
    await assert.rejects(store.report(other,payload),/report_not_found/);
  }
  await assert.rejects(store.report(task,{...payload,operationId:'made-up'}),/report_not_found/);
  const {eventId}=await createReports(root).report(task,payload);
  const [event]=await store.list(task);
  assert.equal(event.eventId,eventId);
  assert.equal(event.kind,'business');
  assert.equal(event.system.status,'ok');
  assert.equal(event.system.dispatch,'sent');
  assert.equal(event.notes[0].actual,payload.actual);
});

test('parallel redelivery and concurrent notes preserve one immutable failure and its follow-up operation',async t=>{
  const {store,root}=await setup(t);
  const second=createReports(root);
  const records=await Promise.all([store.record(task,request,refused),second.record(task,request,refused)]);
  const eventId=records[0].eventId;
  assert.equal(eventId,records[1].eventId);
  const next={...request,operationId:'new-check'};
  const resolved={status:'ok',result:{status:'observed'}};
  await second.record(task,next,resolved);
  await assert.rejects(store.report(task,{eventId,outcome:'done',resolutionOperationId:'fake'}),/report_not_found/);
  await Promise.all([
    store.report(task,{eventId,outcome:'observed',resolutionOperationId:next.operationId}),
    second.report(task,{eventId,cause:'outdated view'}),
  ]);
  const rows=await store.list(task);
  assert.equal(rows.length,1);
  assert.equal(rows[0].notes.length,2);
  assert.ok(rows[0].notes.some(n=>n.resolutionOperationId==='new-check'));
  assert.equal(rows[0].system.code,'stale_view');
});

test('the diagnostic export excludes controls, paths, command lines, credentials and oversized content',async t=>{
  const {store}=await setup(t);
  const {eventId}=await store.record(task,{...request,arguments:{value:'PRIVATE_INPUT'}},{
    ...refused,image:{data:'PRIVATE_IMAGE'},result:{title:'PRIVATE_TITLE',id:'C:\\test\\PRIVATE_ID'}});
  const cases=['读取 C:\\Users\\A\\private file failed','path /home/sample/key failed','https://secret?password=alpha',
    'Authorization: Bearer TESTVALUE','token：neverwrite','ssh device anything','sk-testkey987654',
    '密码是 nevercommit','powershell.exe -NoProfile Get-Process','\\\\work\\share\\doc','cmd /c echo hello'];
  for(const value of cases)await store.report(task,{eventId,cause:value});
  await store.report(task,{eventId,cause:'损'.repeat(3200),evidence:'看到了错误代码'});
  const result=await store.list(task);
  const text=JSON.stringify(result);
  assert.doesNotMatch(text,/PRIVATE_|private file|home|alpha|TESTVALUE|neverwrite|anything|testkey|nevercommit|Get-Process|share|hello/);
  assert.match(text,/看到了错误代码/);
  assert.ok(result[0].notes.every(n=>n.cause.length<=512));
});

test('filter by task, event, original operation or code and separate expected denials, stops and failures',async t=>{
  const {store}=await setup(t);
  const one=await store.record(task,request,refused);
  await store.record(task,{...request,operationId:'stop'},{status:'stopped',reason:'user_stopped'});
  await store.record(task,{...request,operationId:'denied'},{...refused,reason:'view_only'});
  await store.record(task,{...request,operationId:'unknown'},{status:'effect_unknown',reason:'pending_receipt',
    result:{id:'422a8ca8-979e-4d68-a4c0-218aeb7afad0',dispatch:'unknown'}});
  const [event]=await store.list(task,{eventId:one.eventId});
  assert.deepEqual(await store.list(task,{code:'stale_view'}),[event]);
  assert.deepEqual(await store.list(task,{operationId:request.operationId}),[event]);
  assert.equal((await store.list(task,{operationId:'stop'}))[0].kind,'stop');
  assert.equal((await store.list(task,{operationId:'denied'}))[0].kind,'permission');
  assert.deepEqual(await store.list({...task,scope:'other'}),[]);
  const [last]=await store.list(task,{operationId:'unknown'});
  assert.equal(last.system.status,'effect_unknown');
  assert.equal(last.system.deviceOperationId,'422a8ca8-979e-4d68-a4c0-218aeb7afad0');
  assert.equal(last.system.dispatch,'unknown');
});

test('an authorization refusal is retained verbatim without credentials',async t=>{
  const {store}=await setup(t);
  const code='desktop_authorization_unavailable';
  await store.record(task,{...request,operationId:'task-1'},{...refused,reason:code});
  const [event]=await store.list(task);
  assert.equal(event.system.code,code);
  assert.equal(event.kind,'permission');
  assert.equal(event.system.operationId,'task-1');
});

test('each task has bounded report history, and successful traffic does not evict failures',async t=>{
  const {store}=await setup(t);
  for(let i=0;i<65;i++)await store.record(task,{...request,operationId:'error-'+i},refused);
  for(let i=0;i<33;i++)await store.record(task,{...request,operationId:'ok-'+i},{status:'ok'});
  const events=await store.list(task);
  assert.equal(events.length,64);
  assert.equal(events[0].system.operationId,'error-1');
  const input={operationId:'error-64',cause:'first explanation'};
  await store.report(task,input);
  for(let i=0;i<16;i++)await store.report(task,{operationId:'error-64',outcome:'update '+i});
  const [event]=await store.list(task,{operationId:'error-64'});
  assert.equal(event.notes.length,16);
  assert.equal(event.notes[0].cause,'first explanation');
  assert.equal(event.notes.at(-1).outcome,'update 15');
  await assert.rejects(store.report(task,{operationId:'ok-0',cause:'test'}),/report_not_found/);
});
