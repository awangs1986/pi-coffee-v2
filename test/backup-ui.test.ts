// @vitest-environment jsdom
import {it,expect,vi,afterEach} from 'vitest';
import {initBackupControls} from '../public/backup.js';
afterEach(()=>{document.body.replaceChildren();vi.restoreAllMocks();});
it('shows true capture age and unavailable engines and never offers ordinary users capture',async()=>{
 let user='alice';const request=vi.fn(async()=>({scope:user,canManage:false,managedScopes:[],excludedEngines:['claude','cursor','grok','antigravity'],tasks:[{taskId:'pi-task',engine:'pi',state:'protected',coverage:'complete',checkpointId:'sealed-point',captureAt:'2026-10-23T00:00:00Z',ageMs:25*60*60*1000,stale:true},{taskId:'codex-task',engine:'codex',state:'unprotected',coverage:'unavailable',checkpointId:null,captureAt:null,ageMs:null,reason:'Native writer coverage is not verified'}]}));
 const panel=initBackupControls({context:()=>({user}),request});await panel.open();
 expect(document.body.textContent).toContain('sealed-point');expect(document.body.textContent).toContain('25 小时');expect(document.body.textContent).toContain('超过 24 小时');expect(document.body.textContent).toContain('Native writer coverage is not verified');expect(document.body.textContent).toContain('Claude / Cursor / Grok');
 expect([...document.querySelectorAll('button')].some(b=>b.textContent==='生成检查点')).toBe(false);
 let release!:(value:unknown)=>void;request.mockImplementationOnce(()=>new Promise(r=>release=r));
 const pending=panel.open();user='bob';release({scope:'alice',canManage:false,tasks:[{taskId:'private-alice',engine:'pi',state:'protected',coverage:'complete',checkpointId:'private-point',captureAt:'2026-10-23T00:00:00Z',ageMs:0}]});await pending;
 expect(document.body.textContent).not.toContain('private-point');
});
it('shows encrypted repository coverage and honest failed jobs without exposing administration to readers',async()=>{
 const panel=initBackupControls({context:()=>({user:'bob'}),request:async()=>({scope:'bob',canManage:false,tasks:[],repository:{configured:true,enabled:true,backend:{name:'restic',version:'0.19.1'},points:[{taskId:'saved',captureAt:'2026-10-23T00:00:00Z',ageMs:26*3600000,stale:true}],jobs:[{id:'failed-job',state:'failed',verification:'none',errorCode:'destination_unavailable',startedAt:'2026-10-24T00:00:00Z'}]}})});await panel.open();
 expect(document.body.textContent).toContain('Restic 0.19.1');expect(document.body.textContent).toContain('failed-job');expect(document.body.textContent).toContain('destination_unavailable');expect(document.body.textContent).toContain('26 小时');
 expect([...document.querySelectorAll('button')].some(b=>b.textContent?.includes('导出离线'))).toBe(false);
});
it('shows independent daily schedule, persistent alerts and separate checkpoint/job times to its reader',async()=>{
 const panel=initBackupControls({context:()=>({user:'bob'}),request:async()=>({scope:'bob',canManage:false,tasks:[],schedule:{configured:true,schedule:{revision:'v1',timeZone:'America/Toronto',hour:4,minute:0},workerState:'overdue',lastCheckedAt:'2026-10-23T04:00:00Z',coverage:{state:'stale',unprotected:[],stale:['task'],points:[{taskId:'task',captureAt:'2026-10-22T04:00:00Z'}]},alerts:[{kind:'point-stale',message:'Checkpoint is older than 24 hours',openedAt:'2026-10-23T04:00:00Z'}],runs:[{date:'2026-10-23',state:'partial',finishedAt:'2026-10-23T04:10:00Z'}]}})});await panel.open();
 expect(document.body.textContent).toContain('04:00');expect(document.body.textContent).toContain('America/Toronto');expect(document.body.textContent).toContain('2026-10-22T04:00:00Z');expect(document.body.textContent).toContain('2026-10-23T04:10:00Z');expect(document.body.textContent).toContain('point-stale');expect(document.body.textContent).toContain('超过 2 分钟');
 expect([...document.querySelectorAll('button')].some(b=>b.textContent==='保存每日计划')).toBe(false);
});

it('uses the original Backup operation id, without offering legacy writes in plugin mode',async()=>{
 const id='acf22c80-084b-4a42-950d-616b1fdb1da8';
 const request=vi.fn(async(body?:unknown)=>body?{schemaVersion:1,operationId:id,state:'unknown'}:
  {scope:'fixtureadmin',canManage:true,plugin:{available:true,version:'2.0.0-rc.1'},tasks:[]});
 const panel=initBackupControls({context:()=>({user:'fixtureadmin'}),request});
 await panel.open();
 expect(document.body.textContent).toContain('2.0.0-rc.1');
 const input=document.querySelector<HTMLInputElement>('[aria-label="备份操作号"]')!;
 input.value=id;
 document.querySelector<HTMLButtonElement>('[data-backup-lookup]')!.click();
 await vi.waitFor(()=>expect(document.body.textContent).toContain('unknown'));
 expect(request.mock.calls.at(-1)?.[0]).toEqual({action:'plugin-status',operationId:id});
 expect(document.body.textContent).not.toContain('生成检查点');
});

it('keeps the manual operation id for lookup after the Web response is lost',async()=>{
 const request=vi.fn(async(body?:any)=>{
  if(body?.action==='plugin-run')throw Error('disconnected');
  return body?{state:'succeeded',operationId:body.operationId,verification:'snapshot-read',bytesAdded:37}:
    {scope:'alice',canManage:true,managedScopes:['alice','empty'],plugin:{available:true,manualAll:true,version:'test'},tasks:[]};
 });
 await initBackupControls({context:()=>({user:'fixtureadmin'}),request}).open();
 const start=document.querySelector<HTMLButtonElement>('[data-backup-run]')!;
 start.click();
 const input=document.querySelector<HTMLInputElement>('[aria-label="备份操作号"]')!;
 expect(input.value).toMatch(/^[a-f0-9-]{36}$/);
 await vi.waitFor(()=>expect(document.body.textContent).toContain('原号'));
 expect(request.mock.calls[1][0]).toEqual({action:'plugin-run',operationId:input.value,selection:{kind:'account',scope:'alice'}});
 expect(start.disabled).toBe(true);
 document.querySelector<HTMLButtonElement>('[data-backup-lookup]')!.click();
 await vi.waitFor(()=>expect(document.body.textContent).toContain('37'));
 expect(start.disabled).toBe(false);
 expect(request.mock.calls.filter(([x])=>x?.action==='plugin-run')).toHaveLength(1);
});

it('shows disabled independent schedules with original dates and offers no legacy scheduler writes',async()=>{
 const request=vi.fn(async(body?:any)=>body?{
  configured:true,enabled:false,schedule:{timeZone:'UTC',hour:12,minute:15},
  coverage:{state:'unknown',points:[{kind:'account',captureAt:'2026-01-01T00:00:00Z',stale:true}]},
 }:{scope:'alice',canManage:true,managedScopes:['alice','empty'],plugin:{available:true,version:'test'},tasks:[]});
 await initBackupControls({context:()=>({user:'fixtureadmin'}),request}).open();
 const daily=[...document.querySelectorAll('button')].find(b=>b.textContent==='查看每日计划')!;
 daily.click();
 await vi.waitFor(()=>expect(document.body.textContent).toContain('每日计划已停用'));
 expect(request.mock.calls.at(-1)?.[0]).toEqual({action:'plugin-schedule-status',scope:'alice'});
 expect(document.body.textContent).toContain('空账号');
 expect(document.body.textContent).toContain('2026-01-01T00:00:00Z');
 expect(document.body.textContent).toContain('已过期');
 expect(document.body.textContent).not.toContain('保存每日计划');
});

it('sends the opening login rather than the selected archive scope for backup reads and submissions',async()=>{
 const headers:string[]=[];
 vi.stubGlobal('fetch',async(_url:string,init:RequestInit)=>{
  headers.push(new Headers(init.headers).get('x-coffee-expected-scope')??'');
  const input=init.body&&JSON.parse(String(init.body));
  return Response.json(input?{operationId:input.operationId,state:'running'}:
   {scope:'__legacy_default__',canManage:true,managedScopes:['alice'],plugin:{available:true,version:'fixture'},tasks:[]});
 });
 const panel=initBackupControls({context:()=>({user:'gitea-1'})});
 try{
  await panel.open();
  document.querySelector<HTMLButtonElement>('[data-backup-run]')!.click();
  await vi.waitFor(()=>expect(headers).toEqual(['gitea-1','gitea-1']));
 }finally{panel.close();vi.unstubAllGlobals();}
});

it('resumes an explicitly unsent backup with its original id and selection only on a new user action',async()=>{
 const runs:any[]=[];
 const request=vi.fn(async(body?:any)=>{
  if(!body)return {scope:'alice',canManage:true,managedScopes:['alice','empty'],plugin:{available:true,version:'test'},tasks:[]};
  runs.push(body);
  return runs.length===1?{operationId:body.operationId,state:'pending',dispatch:'not_sent',canResume:true}:
   {operationId:body.operationId,state:'running',dispatch:'sent'};
 });
 await initBackupControls({context:()=>({user:'fixtureadmin'}),request}).open();
 const start=document.querySelector<HTMLButtonElement>('[data-backup-run]')!;
 const choice=document.querySelector<HTMLSelectElement>('[aria-label="手动备份范围"]')!;
 start.click();
 await vi.waitFor(()=>expect(start.textContent).toContain('按原号继续'));
 expect(runs).toHaveLength(1);
 expect(runs[0]).toEqual({action:'plugin-run',operationId:expect.stringMatching(/^[a-f0-9-]{36}$/),selection:{kind:'account',scope:'alice'}});
 choice.selectedIndex=1;choice.dispatchEvent(new Event('change'));
 expect(start.disabled).toBe(true);
 choice.selectedIndex=0;choice.dispatchEvent(new Event('change'));
 expect(start.disabled).toBe(false);
 start.click();start.click();
 await vi.waitFor(()=>expect(document.body.textContent).toContain('running'));
 expect(runs).toEqual([runs[0],runs[0]]);
 expect(start.disabled).toBe(true);
});

it('requires a current original-id receipt after reopening and never retries from lookup alone',async()=>{
 const operationId='acf22c80-084b-4a42-950d-616b1fdb1da8';
 const ready={operationId,state:'pending',dispatch:'not_sent',canResume:true};
 const runs:any[]=[];
 let receipt=ready,user='gitea-1';
 const request=vi.fn(async(body?:any,_signal?:AbortSignal,owner?:string)=>{
  if(!body)return {scope:'__legacy_default__',canManage:true,managedScopes:['alice','empty'],plugin:{available:true,version:'test'},tasks:[]};
  if(body.action==='plugin-run'){
   runs.push({body,owner});
   return {operationId,state:'unknown'};
  }
  expect(body).toEqual({action:'plugin-status',operationId});
  return receipt;
 });
 const panel=initBackupControls({context:()=>({user}),request});
 await panel.open();panel.close();await panel.open();
 const start=document.querySelector<HTMLButtonElement>('[data-backup-run]')!;
 const lookup=document.querySelector<HTMLButtonElement>('[data-backup-lookup]')!;
 const input=document.querySelector<HTMLInputElement>('[aria-label="备份操作号"]')!;
 const choice=document.querySelector<HTMLSelectElement>('[aria-label="手动备份范围"]')!;
 input.value=operationId;input.dispatchEvent(new Event('input'));
 const query=async(next:typeof ready)=>{
  receipt=next;
  lookup.click();
  expect(start.disabled).toBe(true);
  await vi.waitFor(()=>expect(lookup.disabled).toBe(false));
 };
 await query(ready);
 expect(start.textContent).toContain('按原号继续');
 for(const other of [{state:'unknown'},{dispatch:'sent'},{canResume:false},{operationId:'different'}]){
  await query({...ready,...other});
  expect(start.disabled).toBe(true);
  start.click();
 }
 await query(ready);
 expect(runs).toEqual([]);
 choice.selectedIndex=1;choice.dispatchEvent(new Event('change'));
 user='gitea-2';start.click();
 expect(runs).toEqual([]);
 user='gitea-1';start.click();
 await vi.waitFor(()=>expect(document.body.textContent).toContain('unknown'));
 expect(runs).toEqual([{owner:'gitea-1',body:{action:'plugin-run',operationId,selection:{kind:'account',scope:'empty'}}}]);
 expect(start.disabled).toBe(true);
});

it('allows correcting the range after the server rejects a guess for an imported operation id',async()=>{
 const operationId='3788089c-8040-429b-aa41-72642d72946e',runs:any[]=[];
 const request=async(body?:any)=>{
  if(!body)return {scope:'alice',canManage:true,managedScopes:['alice','empty'],plugin:{available:true,version:'test'},tasks:[]};
  if(body.action==='plugin-status')return {operationId,state:'pending',dispatch:'not_sent',canResume:true};
  runs.push(body);
  if(body.selection.scope!=='empty')throw Error('operation_conflict');
  return {operationId,state:'succeeded'};
 };
 const panel=initBackupControls({context:()=>({user:'fixtureadmin'}),request});
 await panel.open();
 document.querySelector<HTMLInputElement>('[aria-label="备份操作号"]')!.value=operationId;
 const lookup=document.querySelector<HTMLButtonElement>('[data-backup-lookup]')!;
 const start=document.querySelector<HTMLButtonElement>('[data-backup-run]')!;
 const choice=document.querySelector<HTMLSelectElement>('[aria-label="手动备份范围"]')!;
 lookup.click();
 await vi.waitFor(()=>expect(start.disabled).toBe(false));
 start.click();
 await vi.waitFor(()=>expect(lookup.disabled).toBe(false));
 expect(start.disabled).toBe(true);
 lookup.click();
 await vi.waitFor(()=>expect(lookup.disabled).toBe(false));
 choice.selectedIndex=1;choice.dispatchEvent(new Event('change'));
 start.click();
 expect(runs).toEqual(['alice','empty'].map(scope=>({action:'plugin-run',operationId,selection:{kind:'account',scope}})));
});
