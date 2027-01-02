// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {it,expect,vi,afterEach} from 'vitest';
import {initRunners} from '../public/runners.js';
import {bindOnceLogin} from '../public/temporary-ssh.js';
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

it('removes the Work SSH manager and help, keeping the dedicated test and SSHME forms',()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 expect(document.querySelector('#work-ssh-btn,#work-ssh-dialog,#work-ssh-tests,#work-ssh-form')).toBeNull();
 expect(document.body.textContent).not.toContain('Work 的 SSH 连接');
 expect(document.querySelector('#runners-btn')).not.toBeNull();
 expect(document.querySelector('#runners-dialog #runner-workdir')).not.toBeNull();
 expect(document.querySelector('#sshme-dialog #sshme-password')).not.toBeNull();
});

it('updates or revokes only existing SSH credentials in the current Work scope',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
 const login={scope:'project',target:'saved',name:'Builder',username:'ops',host:'build.invalid',port:22,hasPassword:true};
 let entries=[login],work={id:'task-a',owner:'alice',epoch:1},revision=0;
 const writes:object[]=[];
 vi.stubGlobal('confirm',()=>true);
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
  const body=JSON.parse(init.body);
  if(body.action==='list')return Response.json({runners:[]});
  expect(init.headers['x-coffee-expected-scope']).toBe('alice');
  expect(body.conversationId).toBe('task-a');
  if(body.action==='connection_settings')return Response.json({connections:entries,editToken:'edit-'+(++revision)});
  writes.push(body);
  if(body.action==='forget_connection')entries=[];
  return Response.json({ok:true});
 }));
 initRunners({onOpen:vi.fn(),workContext:()=>work});
 document.getElementById('runners-btn')!.click();await tick();
 const section=document.getElementById('runner-saved-logins')!;
 const button=(action:string)=>section.querySelector<HTMLButtonElement>('[data-saved-login="'+action+'"]')!;
 expect(section.hidden).toBe(false);
 expect(section.textContent).toContain('本项目');
 expect(section.querySelector('input')!.value).toBe('');
 section.querySelector('input')!.value='replacement-fixture';
 button('change_connection').click();await tick();
 expect(writes).toEqual([{action:'change_connection',conversationId:'task-a',scope:'project',
  target:'saved',editToken:'edit-1',password:'replacement-fixture'}]);
 expect(section.querySelector('input')!.value).toBe('');
 work={...work,epoch:2};
 button('forget_connection').click();await tick();
 expect(writes).toHaveLength(1);
 work={...work,epoch:1};
 button('forget_connection').click();await tick();
 expect(writes[1]).toEqual({action:'forget_connection',conversationId:'task-a',scope:'project',
  target:'saved',editToken:'edit-2'});
 expect(section.hidden).toBe(true);
 expect(document.querySelector('#work-ssh-btn,#work-ssh-dialog')).toBeNull();
});

function privateInput(){
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 const attach=vi.fn(()=>true),notify=vi.fn(),fetch=vi.fn();
 vi.stubGlobal('fetch',fetch);
 let owner:string|undefined='a';
 const editor=bindOnceLogin({scope:()=>owner,attach,notify});
 const field=(id:string)=>document.querySelector<HTMLInputElement>('#once-login-'+id)!;
 const open=()=>{
  field('btn').click();
  field('host').value='build.test';field('username').value='ops';field('password').value='synthetic-login';
 };
 editor.refresh();
 return {attach,notify,fetch,editor,field,open,change:(next?:string)=>{owner=next;}};
}

it('attaches only one-use credentials, clearing passwords when selecting an SSH key',()=>{
 const {attach,fetch,editor,field,open}=privateInput();
 open();
 field('method').value='key';field('method').dispatchEvent(new Event('change'));
 expect(field('password').value).toBe('');
 field('attach').click();field('attach').click();
 expect(attach).toHaveBeenCalledTimes(1);
 expect(attach).toHaveBeenCalledWith({host:'build.test',port:22,username:'ops',platform:'linux',keyOnly:true});
 expect(editor.editing()).toBe(false);
 expect(field('btn').getAttribute('aria-expanded')).toBe('false');
 expect(fetch).not.toHaveBeenCalled();
});

it('cancels private fields without saving, selecting a test machine or modifying the message',()=>{
 const {attach,field,open,fetch,editor}=privateInput();
 const prompt=document.getElementById('prompt') as HTMLTextAreaElement;
 prompt.value='请用 SSH 查看主机名';
 open();field('cancel').click();
 expect(field('password').value).toBe('');
 expect(field('host').value).toBe('');
 expect(editor.editing()).toBe(false);
 expect(prompt.value).toBe('请用 SSH 查看主机名');
 expect(JSON.stringify([localStorage,sessionStorage,document.body.innerHTML])).not.toContain('synthetic-login');
 expect(attach).not.toHaveBeenCalled();expect(fetch).not.toHaveBeenCalled();
});

it('drops a stale private form even if the conversation changed immediately before submit',()=>{
 const {attach,field,open,change,editor,fetch}=privateInput();
 open();change('b');field('attach').click();
 expect(editor.editing()).toBe(false);
 expect(field('password').value).toBe('');
 open();change();editor.refresh();
 expect(field('btn').hidden).toBe(true);
 expect(field('password').value).toBe('');
 expect(editor.editing()).toBe(false);
 expect(attach).not.toHaveBeenCalled();expect(fetch).not.toHaveBeenCalled();
});

it('keeps the dedicated Linux SSH destination when its verified desktop pair is withdrawn',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
 const row={id:'test',name:'test',host:'linux.invalid',username:'fixture',port:22,workdir:'/tmp',platform:'linux'};
 const calls:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
  calls.push(JSON.parse(init.body));
  return {ok:true,json:async()=>({runners:[row],deviceDesktopReady:false})};
 }));
 initRunners({onOpen:vi.fn()});
 document.getElementById('runners-btn')!.click();await tick();
 expect((document.getElementById('runner-platform') as HTMLSelectElement)?.value).toBe('linux');
 document.getElementById('runner-form')!.dispatchEvent(new Event('submit',{cancelable:true}));await tick();
 expect(calls[1]).toMatchObject({action:'save',runner:row});
 expect(document.getElementById('runners-status')!.textContent).toContain('SSH 仍可使用');
});
