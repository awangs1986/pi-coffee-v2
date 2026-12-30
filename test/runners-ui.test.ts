// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {it,expect,vi,afterEach} from 'vitest';
import {initRunners} from '../public/runners.js';
afterEach(()=>vi.unstubAllGlobals());
const tick=()=>new Promise(r=>setTimeout(r,0));
it('renders only matching desktop event facts and notes, cancelling outdated or closed queries',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
 HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');this.dispatchEvent(new Event('close'));};
 const calls:{body:object;signal:AbortSignal;reply:(payload:unknown)=>void}[]=[];
 vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
  const body=JSON.parse(init.body);
  if(body.action==='list')return {ok:true,json:async()=>({runners:[]})};
  if(url!=='/api/runners')throw Error('unexpected endpoint');
  return new Promise(resolve=>calls.push({body,signal:init.signal,reply:payload=>resolve({ok:true,json:async()=>payload})}));
 }));
 initRunners({onOpen:vi.fn()});
 document.getElementById('runners-btn')!.click();await tick();
 const id='3ebf9901-d1bb-4dd6-b963-4c6437b21fb8';
 const input=document.getElementById('runner-report-id') as HTMLInputElement;
 const output=document.getElementById('runner-report-result')!;
 const submit=()=>document.getElementById('runner-report-form')!.dispatchEvent(new Event('submit',{cancelable:true}));
 input.value='not an event';submit();expect(calls).toHaveLength(0);
 input.value=id.toUpperCase();submit();submit();
 expect(calls[0].signal.aborted).toBe(true);
 expect(calls[1].body).toEqual({action:'desktopReport',eventId:id});
 const report={eventId:id,system:{code:'window_not_found',route:'background',path:'private'},notes:[{actual:'<img src=x>',secret:'private'}]};
 calls[1].reply({report});await tick();
 calls[0].reply({report:null});await tick();
 expect(output.textContent).toContain('window_not_found');
 expect(output.textContent).toContain('Agent 补报 1');
 expect(output.textContent).toContain('<img src=x>');
 expect(output.querySelector('img')).toBeNull();
 expect(output.textContent).not.toContain('private');
 submit();calls[2].reply({report:{...report,eventId:'other'}});await tick();
 expect(output.textContent).not.toContain('window_not_found');
 submit();document.getElementById('runners-close')!.click();
 expect(calls[3].signal.aborted).toBe(true);
 calls[3].reply({report});await tick();
 expect(input.value).toBe('');
 expect(output.textContent).toBe('');
});
it('opens from the Logo menu, saves/tests/edits/deletes without exposing a saved password',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');this.dispatchEvent(new Event('close'));};
 const calls:any[]=[],rows:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{const body=JSON.parse(init.body);calls.push(body);let data:any={};
  if(body.action==='list')data={runners:rows};
  if(body.action==='save'){const {password,...r}=body.runner;const row={...r,id:r.id??'runner-1',hasPassword:Boolean(password)||Boolean(rows[0]?.hasPassword)};rows.splice(0,1,row);data={runner:row};}
  if(body.action==='test')data={ok:true,message:'连接成功'};
  if(body.action==='delete')rows.splice(0);
  return {ok:true,json:async()=>structuredClone(data)};
 }));
 initRunners({onOpen:vi.fn()});
 const click=(id:string)=>(document.getElementById(id) as HTMLButtonElement).click();
 click('runners-btn');await tick();expect(document.getElementById('runners-dialog')!.hasAttribute('open')).toBe(true);
 expect(document.getElementById('runner-desktop')).toBeNull();
 const fill=(id:string,value:string)=>{(document.getElementById(id) as HTMLInputElement).value=value;};
 fill('runner-name','Test <server>');fill('runner-host','localhost');fill('runner-username','tester');fill('runner-password','fixture-secret');
 document.getElementById('runner-form')!.dispatchEvent(new Event('submit',{cancelable:true}));await tick();
 expect(calls.find(c=>c.action==='save')).not.toHaveProperty('desktopAllowed');
 expect(document.getElementById('runner-platform')).toBeNull();expect(calls.find(c=>c.action==='save').runner.platform).toBe('windows');expect(calls.find(c=>c.action==='save').runner.password).toBe('fixture-secret');expect(document.body.textContent).not.toContain('fixture-secret');expect((document.getElementById('runner-password') as HTMLInputElement).value).toBe('');
 expect(document.querySelector('#runners-list server')).toBeNull();expect(document.querySelector('#runners-list')!.textContent).toContain('Test <server>');
 (document.querySelector('[data-runner-action="test"]') as HTMLButtonElement).click();await tick();expect(document.getElementById('runners-status')!.textContent).toBe('连接成功');
 expect((document.getElementById('runner-password') as HTMLInputElement).value).toBe('');
 fill('runner-name','Changed');document.getElementById('runner-form')!.dispatchEvent(new Event('submit',{cancelable:true}));await tick();expect(calls.filter(c=>c.action==='save').at(-1).runner.id).toBe('runner-1');expect(rows).toHaveLength(1);
 (document.querySelector('[data-runner-action="delete"]') as HTMLButtonElement).click();await tick();expect(calls.at(-2)).toMatchObject({action:'delete',id:'runner-1'});expect(document.querySelector('#runners-list')!.textContent).toContain('尚未配置');
});

it('shows provider unavailability without a dedicated desktop permission or pairing step',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
 const row={id:'test',name:'test',host:'win.invalid',username:'fixture',port:22,workdir:'',platform:'windows',desktopAllowed:true,desktopVersion:'v1'};
 const calls:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
  const body=JSON.parse(init.body);calls.push(body);

  return {ok:true,json:async()=>structuredClone({runners:[row],runner:row,deviceDesktopReady:false})};
 }));
 initRunners({onOpen:vi.fn()});
 document.getElementById('runners-btn')!.click();await tick();
 expect(document.getElementById('runner-desktop')).toBeNull();
 expect(document.getElementById('runners-status')!.textContent).toContain('SSH 仍可使用');
 expect(calls).toEqual([{action:'list'}]);
 expect(document.getElementById('runners-dialog')!.textContent).not.toMatch(/桌面授权|手动关联桌面|允许 PI Coffee 操作/);
 expect(document.getElementById('runners-dialog')!.textContent).not.toMatch(/下一轮消息|收到测试服务器提示/);
 expect(document.getElementById('sshme-dialog')!.textContent).not.toContain('自动配对桌面');
});

it('adds a scoped login privately and hands a once-only key to the active Work without saving or sending text',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
 HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');this.dispatchEvent(new Event('close'));};
 const calls:any[]=[],once=vi.fn(()=>true);
 vi.stubGlobal('fetch',vi.fn(async(url,options)=>{
  expect(url).toBe('/api/runners');
  expect(options.cache).toBe('no-store');
  expect(options.headers['x-coffee-expected-scope']).toBe('alice');
  calls.push(JSON.parse(options.body));
  return {ok:true,json:async()=>({connections:[],editToken:'current',scopes:['conversation','project','account']})};
 }));
 const {initWorkConnections}=await import('../public/work-connections.js');
 initWorkConnections({context:()=>({id:'task-a',owner:'alice'}),onOpen:vi.fn(),onOnce:once});
 const get=(id:string)=>document.getElementById('work-ssh-'+id) as HTMLInputElement;
 const set=(id:string,value:string)=>{get(id).value=value;get(id).dispatchEvent(new Event('change'));};
 const fill=()=>{
  set('host','build.test');set('username','ops');set('platform','linux');
 };
 get('btn').click();await tick();
 expect(get('scope')?.value).toBe('conversation');
 fill();set('scope','project');set('name','构建');set('password','private-synthetic');
 get('save').click();get('save').click();await tick();
 expect(calls).toEqual([
  {action:'connection_settings',conversationId:'task-a'},
  {action:'add_connection',conversationId:'task-a',scope:'project',editToken:'current',
   connection:{host:'build.test',port:22,platform:'linux',username:'ops',password:'private-synthetic',name:'构建'}},
  {action:'connection_settings',conversationId:'task-a'},
 ]);
 expect(get('password').value).toBe('');
 expect(get('scope').value).toBe('conversation');
 expect(JSON.stringify([localStorage,sessionStorage,document.documentElement.outerHTML])).not.toContain('private-synthetic');
 fill();set('scope','once');set('method','key');
 get('save').click();await tick();
 expect(once).toHaveBeenCalledWith({host:'build.test',port:22,platform:'linux',username:'ops',keyOnly:true});
 expect(calls).toHaveLength(3);
 expect(get('dialog').hasAttribute('open')).toBe(false);
});

it('chooses a project test machine without copying a private password, executing or changing other platforms',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
 HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');this.dispatchEvent(new Event('close'));};
 const calls:any[]=[],target='S0123456789abcdef',mine='Sabcd456789abcdef';
 const settings={editToken:'edit',scopes:['conversation','project','account'],
  connections:[{name:'Mine',scope:'conversation',target:mine},{name:'Builder',scope:'project',target}].map(row=>({
   ...row,host:'build.test',port:22,platform:'linux',username:'builder',hasPassword:true
  }))};
 vi.stubGlobal('fetch',vi.fn(async(_url,options)=>{
  calls.push(JSON.parse(options.body));
  return {ok:true,json:async()=>({...settings,testChoices:{version:'current',
   choices:calls.length===1?[]:[{scope:'project',platform:'linux',target}]}})};
 }));
 const {initWorkConnections}=await import('../public/work-connections.js');
 initWorkConnections({context:()=>({id:'task-a',owner:'alice'}),onOpen:vi.fn()});
 const get=(id:string)=>document.getElementById('work-ssh-'+id) as HTMLInputElement;
 const set=(id:string,value:string)=>{get(id).value=value;get(id).dispatchEvent(new Event('change'));};
 get('btn').click();await tick();
 expect(get('test-scope')?.value).toBe('conversation');
 set('test-scope','project');set('test-platform','linux');
 expect(get('test-target').textContent).not.toContain('Mine');
 expect(get('test-target').textContent).toContain('Builder');
 set('password','never-copy-this');set('test-target',target);
 get('test-save').click();await tick();
 expect(calls.map(row=>row.action)).toEqual(['connection_settings','select_target','connection_settings']);
 expect(calls[1]).toEqual({action:'select_target',conversationId:'task-a',version:'current',editToken:'edit',
  choice:{scope:'project',action:'set',platform:'linux',target}});
 expect(get('password').value).toBe('');
 expect(get('test-list').textContent).toMatch(/本项目.*Linux.*Builder/);
});

it('allows explicit cleanup of a retired login and never replays a write after a lost response',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
 HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');this.dispatchEvent(new Event('close'));};
 const calls:any[]=[],target='S0123456789abcdef';
 vi.stubGlobal('fetch',vi.fn(async(_url,options)=>{
  const body=JSON.parse(options.body);calls.push(body);
  if(body.action!=='connection_settings')throw Error('reply lost');
  return {ok:true,json:async()=>({connections:[],cleanup:calls.length===1?[{scope:'project',target}]:[],
   scopes:['conversation','project','account'],editToken:'current'})};
 }));
 const {initWorkConnections}=await import('../public/work-connections.js');
 initWorkConnections({context:()=>({id:'task-a',owner:'alice'}),onOpen:vi.fn()});
 const btn=document.getElementById('work-ssh-btn')!,list=document.getElementById('work-ssh-list')!;
 btn.click();await tick();
 expect(list.textContent).toMatch(/本项目.*重试清理/);
 expect(calls).toHaveLength(1);
 list.querySelector('button')!.click();await tick();
 expect(calls[1]).toEqual({action:'forget_connection',conversationId:'task-a',scope:'project',target,editToken:'current'});
 expect(document.getElementById('work-ssh-status')!.textContent).toContain('未能确认');
 document.getElementById('work-ssh-close')!.click();btn.click();await tick();
 expect(list.textContent).toBe('');
 expect(calls.map(c=>c.action)).toEqual(['connection_settings','forget_connection','connection_settings']);
});

it('manages only the open Work’s saved SSH connections, invalidates stale selections and clears secrets',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
 HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');this.dispatchEvent(new Event('close'));};
 const target='S0123456789abcdef',body:any[]=[];
 let owner='alice';
 vi.stubGlobal('fetch',vi.fn(async(url,opts)=>{
  expect(url).toBe('/api/runners');
  expect(opts.headers['x-coffee-expected-scope']).toBe('alice');
  body.push(JSON.parse(opts.body));
  return {ok:true,json:async()=>({ok:true,editToken:'edit',scopes:['conversation','project','account'],
   connections:[{target,scope:'project',name:'Linux',username:'ops',host:'first.test',platform:'linux',port:22,hasPassword:true}]})};
 }));
 const {initWorkConnections}=await import('../public/work-connections.js');
 const refresh=initWorkConnections({context:()=>({id:'task-a',owner}),onOpen:vi.fn()});
 const button=document.getElementById('work-ssh-btn')!;
 const dialog=document.getElementById('work-ssh-dialog')!;
 button.click();await tick();
 expect(body).toEqual([{action:'connection_settings',conversationId:'task-a'}]);
 expect(dialog.textContent).toContain('ops@first.test');
 expect(document.getElementById('work-ssh-list')!.textContent).toMatch(/项目.*已保存密码/);
 const input=dialog.querySelector<HTMLInputElement>('#work-ssh-list input')!;
 input.value='new-synthetic';
 dialog.querySelector<HTMLButtonElement>('[data-change]')!.click();await tick();
 expect(input.value).toBe('');
 expect(body[1]).toEqual({action:'change_connection',conversationId:'task-a',target,password:'new-synthetic',scope:'project',editToken:'edit'});
 expect(dialog.textContent).not.toContain('new-synthetic');
 const old=dialog.querySelector<HTMLButtonElement>('[data-forget]')!;
 owner='bob';refresh();old.click();await tick();
 expect(dialog.hasAttribute('open')).toBe(false);
 expect(dialog.textContent).not.toContain('ops@first.test');
 expect(body.some(row=>row.action==='forget_connection')).toBe(false);
});
