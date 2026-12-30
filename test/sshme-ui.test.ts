// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {it,expect,vi,afterEach} from 'vitest';
import {initSshme,parseSshme} from '../public/sshme.js';
afterEach(()=>vi.unstubAllGlobals());
const tick=()=>new Promise(r=>setTimeout(r,0));
const input=(id:string)=>document.getElementById(id) as HTMLInputElement;
function setup({fail=false,changed=false,listing={runners:[]},requestId='web-sshme-fixture'}:{
 fail?:boolean;changed?:boolean;listing?:{runners:unknown[];resumeToken?:unknown;supportsContinuous?:boolean;supportsResources?:boolean};requestId?:string
}={}){
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');this.dispatchEvent(new Event('close'));};
 const calls:any[]=[],ready=vi.fn(),resumed=vi.fn();let current=!changed;
 vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
  if(url==='/api/client-address')return {ok:true,json:async()=>({address:'192.168.1.10',suggestedHost:'192.168.1.10'})};
  expect(url).toBe('/api/sshme');const body=JSON.parse(init.body);calls.push(body);
  const data=body.action==='list'?listing : body.action==='save'?{runner:{...body.runner,password:undefined,id:'id-1',hasPassword:true},desktopRevision:'from-save'}:fail?{error:'Windows 连接失败'}:body.action==='resume_testing'?{ok:true}:{prompt:'Safe model request without credentials.',requestId};
  return {ok:!(['sshme','resume_testing'].includes(body.action)&&fail),json:async()=>data};
 }));
 const controller=initSshme({onOpen:vi.fn(),isCurrent:()=>current,onReady:ready,onResumed:resumed});return {controller,calls,ready,resumed,setCurrent:(value:boolean)=>{current=value;}};
}
it('recognizes only the built-in command, case-insensitively',()=>{
 expect(parseSshme('/SSHME 安装软件')).toBe('安装软件');expect(parseSshme('/sshme')).toBe('');expect(parseSshme('/sshmenu x')).toBeNull();expect(parseSshme('解释 /sshme')).toBeNull();
});
it('prefills the observed IP, sends only after save/connect, and clears the password field',async()=>{
 const {controller,calls,ready}=setup();await controller.open({request:'Install editor',context:'task-a',conversationId:'task-a'});
 expect(input('sshme-host').value).toBe('192.168.1.10');expect(ready).not.toHaveBeenCalled();
 input('sshme-username').value='tester';input('sshme-password').value='fixture-only-secret';
 document.getElementById('sshme-form')!.dispatchEvent(new Event('submit',{cancelable:true}));await tick();
 expect(calls.every(c=>c.conversationId==='task-a')).toBe(true);expect(calls.map(c=>c.action)).toEqual(['list','save','sshme']);expect(ready).toHaveBeenCalledWith('Safe model request without credentials.','task-a','web-sshme-fixture');
 expect(input('sshme-password').value).toBe('');expect(document.body.textContent).not.toContain('fixture-only-secret');
});
it.each([{fail:true},{changed:true}])('does not deliver after failed connection or conversation change: %j',async options=>{
 const {controller,ready}=setup(options);await controller.open({request:'Install editor',context:'task-a',conversationId:'task-a'});
 input('sshme-username').value='tester';document.getElementById('sshme-form')!.dispatchEvent(new Event('submit',{cancelable:true}));await tick();expect(ready).not.toHaveBeenCalled();
});
it('closing the dialog does not send the request',async()=>{
 const {controller,ready}=setup();await controller.open({request:'Install editor',context:'task-a',conversationId:'task-a'});input('sshme-password').value='temporary';(document.getElementById('sshme-close') as HTMLButtonElement).click();expect(ready).not.toHaveBeenCalled();expect(input('sshme-password').value).toBe('');
});

it.each(['switch','close'])('never dispatches when the user changes context during the SSH test: %s',async action=>{
 const {controller,calls,ready,setCurrent}=setup();let finish:(value:any)=>void=()=>{};
 const original=globalThis.fetch;
 vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
  if(init?.body&&JSON.parse(String(init.body)).action==='sshme')return await new Promise(resolve=>{finish=resolve;});
  return original(url,init);
 }));
 await controller.open({request:'Install editor',context:'task-a',conversationId:'task-a'});input('sshme-username').value='tester';
 document.getElementById('sshme-form')!.dispatchEvent(new Event('submit',{cancelable:true}));await tick();
 expect(calls.some(c=>c.action==='save')).toBe(true);
 if(action==='close')(document.getElementById('sshme-close') as HTMLButtonElement).click();
 else setCurrent(false);
 finish({ok:true,json:async()=>({requestId:'web-sshme-stale',prompt:'Stale request must not run'})});await tick();expect(ready).not.toHaveBeenCalled();
});

it.each(['windows','linux','macos'])('saves the selected local-computer OS through the independent endpoint: %s',async platform=>{
 const {controller,calls}=setup();await controller.open({request:'Check system',context:{proof:{desktopForTurn:true,desktopRevision:'from-upload'}},conversationId:'task-a'});
 input('sshme-platform').value=platform;input('sshme-platform').dispatchEvent(new Event('input'));input('sshme-username').value='tester';
 const help=input('sshme-help').textContent!;
 expect(help).toContain('仅本次请求');
 expect(help.includes('桌面助手查看和操作应用')).toBe(platform==='windows');
 document.getElementById('sshme-form')!.dispatchEvent(new Event('submit',{cancelable:true}));await tick();
 expect(calls.find(c=>c.action==='save').runner.platform).toBe(platform);
 const request=calls.find(c=>c.action==='sshme');
 if(platform==='windows')expect(request).toMatchObject({desktopForTurn:true,desktopRevision:'from-save'});
 else{
  expect(request).not.toHaveProperty('desktopForTurn');
  expect(request).not.toHaveProperty('desktopRevision');
 }
 expect(document.getElementById('sshme-dialog')!.textContent).not.toContain('配置测试服务器');
});

it('can forget an assistance credential in its own dialog without a model request',async()=>{
 const {controller,calls,ready}=setup();let original=globalThis.fetch;
 vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
  if(init?.body&&JSON.parse(String(init.body)).action==='list')return {ok:true,json:async()=>({runners:[{id:'saved',host:'192.168.1.10',port:22,username:'tester',platform:'macos',hasPassword:true}]})};
  return original(url,init);
 }));
 await controller.open({request:'Check system',context:'task-a',conversationId:'task-a'});expect(input('sshme-platform').value).toBe('macos');
 (document.getElementById('sshme-forget') as HTMLButtonElement).click();await tick();
 expect(calls).toContainEqual({action:'delete',id:'saved',conversationId:'task-a'});expect(ready).not.toHaveBeenCalled();
 expect(document.getElementById('sshme-forget')!.hidden).toBe(true);
});

const savedWindows={id:'saved-id',host:'192.0.2.19',port:2022,username:'tester',platform:'windows',workdir:'D:/test',hasPassword:true};
const work={conversationId:'task-a',request:'',context:{workspaceKind:'project',activeId:'task-a'}};
const managedListing={runners:[savedWindows],resumeToken:'single-use-decision'};
const submit=()=>input('sshme-form').dispatchEvent(new Event('submit',{cancelable:true}));

it.each([undefined,null,'','web-regular','web-sshme-',123])('refuses a missing or invalid SSHME request ID (%j) without sending a plain prompt',async requestId=>{
 const {controller,ready}=setup({listing:managedListing});
 const original=globalThis.fetch;
 vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
  if(init?.body&&JSON.parse(String(init.body)).action==='sshme'){
   return {ok:true,json:async()=>({prompt:'Do not send',...(requestId===undefined?{}:{requestId})})};
  }
  return original(url,init);
 }));
 await controller.open({...work,request:'Check files'});
 submit();await tick();
 expect(ready).not.toHaveBeenCalled();expect(input('sshme-dialog').hasAttribute('open')).toBe(true);
 expect(input('sshme-status').textContent).toContain('协助凭据无效');
});

it('preserves this task’s saved Windows login over the browser IP suggestion',async()=>{
 const {controller,calls}=setup({listing:managedListing});
 await controller.open({...work,request:'Read my file'});
 expect(input('sshme-host').value).toBe(savedWindows.host);
 expect(input('sshme-platform').value).toBe('windows');
 expect(input('sshme-port').value).toBe('2022');
 expect(input('sshme-username').value).toBe('tester');
 expect(input('sshme-status').textContent).toContain('核对');
 expect(input('sshme-help').textContent).toContain('/sshme');
 expect(input('sshme-help').textContent).toContain('暂停');
 expect(calls).toHaveLength(1);
 submit();await tick();
 expect(calls[1].runner).toMatchObject({id:'saved-id',host:'192.0.2.19',platform:'windows',username:'tester',workdir:'D:/test',clearPassword:false});
 expect(calls[2]).toMatchObject({action:'sshme',desktopForTurn:true,desktopRevision:'from-save'});
 expect(JSON.stringify(calls)).not.toContain('single-use-decision');
});

it.each(['chat','project'])('lets a bare /sshme send one explicit request on a saved %s connection',async workspaceKind=>{
 const {controller,calls,ready}=setup({listing:managedListing});
 await controller.open({...work,context:{...work.context,workspaceKind}});
 const request=input('sshme-request'),send=input('sshme-connect');
 expect(request.tagName).toBe('TEXTAREA');
 expect(request.disabled).toBe(false);
 expect(input('sshme-host').disabled).toBe(false);
 expect(send.hidden).toBe(false);
 expect(send.textContent).toContain('发送');
 request.value='   ';request.dispatchEvent(new Event('input'));
 expect(send.disabled).toBe(true);
 submit();await tick();expect(calls.map(c=>c.action)).toEqual(['list']);
 request.value='  检查编辑器\n并汇报  ';request.dispatchEvent(new Event('input'));
 expect(send.disabled).toBe(false);
 send.click();send.click();await tick();
 expect(calls.map(c=>c.action)).toEqual(['list','save','sshme']);
 expect(calls[1].runner).toMatchObject({host:savedWindows.host,clearPassword:false});
 expect(calls[2]).toMatchObject({request:'  检查编辑器\n并汇报  ',desktopForTurn:true,desktopRevision:'from-save'});
 expect(ready).toHaveBeenCalledTimes(1);
 expect(request.value).toBe('');
});

it('keeps the edited request when clearing login and never sends a nested slash command',async()=>{
 const {controller,calls,ready}=setup({listing:managedListing});
 await controller.open({...work,request:'检查页面'});
 const request=input('sshme-request');
 expect(request.value).toBe('检查页面');
 request.value='检查弹窗';request.dispatchEvent(new Event('input'));
 input('sshme-forget').click();await tick();
 expect(request.value).toBe('检查弹窗');
 request.value='/sshme 检查弹窗';request.dispatchEvent(new Event('input'));
 submit();await tick();
 expect(calls.map(c=>c.action)).toEqual(['list','delete']);
 expect(ready).not.toHaveBeenCalled();
});

it('does not prepare an edited request if the active conversation changes during save',async()=>{
 const {controller,calls,ready,setCurrent}=setup({listing:managedListing});
 await controller.open(work);
 input('sshme-request').value='检查应用';
 submit();setCurrent(false);await tick();
 expect(calls.map(c=>c.action)).toEqual(['list','save']);
 expect(ready).not.toHaveBeenCalled();
});

it('switches only this Work task once without saving, clearing or sending the empty request',async()=>{
 const {controller,calls,ready,resumed}=setup({listing:managedListing});
 await controller.open(work);
 expect(input('sshme-connect').disabled).toBe(true);
 submit();await tick();expect(calls.map(c=>c.action)).toEqual(['list']);
 const resume=input('sshme-resume-testing');expect(resume.hidden).toBe(false);
 resume.click();resume.click();await tick();
 expect(calls).toEqual([{action:'list',conversationId:'task-a'},{action:'resume_testing',id:'saved-id',resumeToken:'single-use-decision',conversationId:'task-a'}]);
 expect(ready).not.toHaveBeenCalled();expect(resumed).toHaveBeenCalledTimes(1);
 expect(input('sshme-dialog').hasAttribute('open')).toBe(false);
});

it.each(['chat','no-account','no-token','empty-token','wrong-type','unknown'])('keeps the testing-target action unavailable for %s',async kind=>{
 const listing={runners:kind==='no-account'?[]:[savedWindows],resumeToken:kind==='no-token'?undefined:kind==='empty-token'?'   ':kind==='wrong-type'?true:'grant'};
 const {controller,calls,ready,resumed}=setup({listing});
 await controller.open({...work,context:{...work.context,workspaceKind:kind==='chat'?'chat':kind==='unknown'?undefined:'project'}});
 const button=input('sshme-resume-testing');expect(button.hidden).toBe(true);
 button.dispatchEvent(new Event('click'));submit();await tick();
 expect(calls.map(c=>c.action)).toEqual(['list']);expect(ready).not.toHaveBeenCalled();expect(resumed).not.toHaveBeenCalled();
});

it('never reuses a failed resume token or acts after the conversation changes',async()=>{
 const {controller,calls,setCurrent,resumed}=setup({listing:managedListing,fail:true});
 await controller.open(work);
 const button=input('sshme-resume-testing');
 setCurrent(false);button.click();expect(calls).toHaveLength(1);
 setCurrent(true);button.click();await tick();button.click();await tick();
 expect(calls.map(c=>c.action)).toEqual(['list','resume_testing']);
 expect(resumed).not.toHaveBeenCalled();expect(input('sshme-dialog').hasAttribute('open')).toBe(true);
});

it('keeps blocked web-sshme delivery explicit and never retries it as an ordinary prompt',async()=>{
 const {controller,calls,ready}=setup({listing:managedListing,requestId:'web-sshme-one'});
 ready.mockReturnValue(false);
 await controller.open({...work,request:'Read my file'});
 submit();await tick();
 expect(ready).toHaveBeenCalledTimes(1);
 expect(ready.mock.calls[0][2]).toBe('web-sshme-one');
 expect(input('sshme-status').textContent).toContain('/sshme');
 expect(input('sshme-dialog').hasAttribute('open')).toBe(true);
 expect(calls.map(c=>c.action)).toEqual(['list','save','sshme']);
});

it('keeps a blocked confirmation as an /sshme draft in the actual composer and requires reconfirmation',()=>actualComposer(false));
it('submits one ordinary WebSocket frame through the actual composer without renewing an expired ticket',()=>actualComposer(true));
it('uploads one ordinary file with a stale personal ticket through the actual composer',()=>actualComposer(true,true));
async function actualComposer(plain:boolean,file=false){
 vi.useFakeTimers();
 try{
  document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
  HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
  HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');this.dispatchEvent(new Event('close'));};
  vi.stubGlobal('matchMedia',()=>({matches:false,addEventListener(){}}));
  Element.prototype.scrollTo=vi.fn();
  const conversation={id:'task-a',workspaceKind:'project',engine:'codex',creationState:'ready',projectId:'p',branch:'task',cwd:'/fixture',createdAt:'2026-09-28T00:00:00Z'};
  sessionStorage.setItem('pi-coffee.active.v2',conversation.id);
  const frames:any[]=[],sockets:any[]=[],requests:any[]=[];
  const relation=crypto.randomUUID();
  class Socket{
   static OPEN=1;readyState=1;onopen:any;onmessage:any;
   constructor(){sockets.push(this);queueMicrotask(()=>this.onopen?.());}
   close(){}send(raw:string){frames.push(JSON.parse(raw));}
   receive(frame:unknown){this.onmessage?.({data:JSON.stringify(frame)});}
  }
  vi.stubGlobal('WebSocket',Socket);
  const json=(data:any)=>({ok:true,status:200,json:async()=>data});
  vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
   const body=init?.body?JSON.parse(init.body):null;
   if(url==='/auth/me')return json({auth:false});
   if(url==='/api/me')return json(null);
   if(url==='/api/engines')return json({engines:[{id:'codex',name:'Codex',available:true},{id:'pi',name:'Pi',available:true}]});
   if(url==='/api/client-address')return json({suggestedHost:'192.0.2.8'});
   if(url==='/api/sshme'){
    requests.push(body);
    if(plain&&body.action==='resume_sshme')return json({active:true,multiResource:true,
      id:'home',relation,continuation:'private-page-ticket',expiresInMs:1});
    if(body.action==='list')return json(managedListing);
    if(body.action==='save')return json({runner:savedWindows,desktopRevision:'revision'});
    if(body.action==='resume_testing')return json({ok:true});
    return json({requestId:'web-sshme-ready',prompt:'Read my file'});
   }
   if(file&&String(url).includes('/prepare-upload?'))return json({sessionId:'upload',files:Object.fromEntries(Object.keys(body.files).map(id=>[id,'upload-token']))});
   if(body?.action==='files')return json({url:'http://vm.example',scope:'task-a',token:'fixture',files:[]});
   if(body?.action==='status')return json({state:'synced',branch:'task'});
   if(body?.action==='changes')return json({sessionId:conversation.id,scope:'branch',branch:'task',files:[],patch:'',checks:[],checkpointPaths:[]});
   if(body)return json({});
   return json({projects:[{id:'p',name:'demo',branch:'main'}],conversations:[conversation],sidebar:{assignments:{},collapsed:[]},vmId:'vm-1',
    sshmeActive:plain?[conversation.id]:[],capabilities:{chatWorkspaces:true,sshmeResume:plain,sshmePlainInput:plain}});
  }));
  await import('../public/app.js');await vi.advanceTimersByTimeAsync(40);
  const socket=sockets.at(-1);
  socket.receive({type:'opened',sessionId:conversation.id,engine:'codex',state:{}});
  socket.receive({type:'history',sessionId:conversation.id,entries:[]});
  await vi.advanceTimersByTimeAsync(40);
  const composer=input('composer'),prompt=input('prompt');
  const send=async(text:string)=>{
   prompt.value=text;composer.dispatchEvent(new Event('submit',{cancelable:true}));await vi.advanceTimersByTimeAsync(30);
  };
  if(plain){
   expect(input('sshme-session').hidden).toBe(false);
   if(file){
    socket.receive({type:'transfer',sessionId:conversation.id,scope:'task-a',url:location.origin,token:'file-grant'});
    vi.stubGlobal('XMLHttpRequest',class{
     status=200;upload={};onload:any;responseText=JSON.stringify({path:'../attachments/plain.txt',sha256:'c'.repeat(64)});
     open(){}send(){queueMicrotask(()=>this.onload());}
    });
    const picker=input('file');
    Object.defineProperty(picker,'files',{configurable:true,value:[new File(['note'],'plain.txt',{type:'text/plain'})]});
    picker.dispatchEvent(new Event('change'));await vi.advanceTimersByTimeAsync(20);
    await send('read it');
    // WebCrypto digest completion is independent of the mocked clock.
    await vi.waitFor(()=>expect(frames.filter(f=>f.type==='prompt')).toHaveLength(1),{timeout:3000});
    const prompts=frames.filter(f=>f.type==='prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0].text).toBe('read it\n\n[已上传到工作目录的文件]\n- ../attachments/plain.txt (4 B)');
    expect(prompts[0].requestId).not.toContain('sshme');
    expect(prompts[0]).not.toHaveProperty('sshmeRelation');
    expect(requests.map(x=>x.action)).toEqual(['resume_sshme']);
    expect(input('sshme-session').hidden).toBe(false);
    return;
   }
   await send('HI');
   expect(requests.map(x=>x.action)).toEqual(['resume_sshme']);
   expect(frames.filter(f=>f.type==='prompt')).toMatchObject([{text:'HI',sshmeRelation:relation}]);
   expect(frames.find(f=>f.type==='prompt').requestId).not.toContain('sshme');
   expect(JSON.stringify([frames,localStorage,sessionStorage])).not.toContain('private-page-ticket');
   expect(JSON.stringify([localStorage,sessionStorage])).not.toContain(relation);
   expect(prompt.value).toBe('');
   return;
  }
  await send('/sshme');
  expect(input('sshme-dialog').hasAttribute('open')).toBe(true);
  input('sshme-resume-testing').click();await vi.advanceTimersByTimeAsync(30);
  expect(requests.map(x=>x.action)).toEqual(['list','resume_testing']);
  expect(input('sshme-dialog').hasAttribute('open'),input('sshme-status').textContent!).toBe(false);
  expect(prompt.value).toBe('');
  await send('/sshme');
  expect(input('sshme-connect').hidden).toBe(false);
  input('sshme-request').value='Read my file';
  input('sshme-request').dispatchEvent(new Event('input'));
  composer.addEventListener('submit',e=>{e.preventDefault();e.stopImmediatePropagation();},{capture:true,once:true});
  submit();await vi.advanceTimersByTimeAsync(20);
  expect(prompt.value).toBe('/sshme Read my file');
  expect(requests.find(x=>x.action==='sshme').request).toBe('Read my file');
  expect(input('sshme-dialog').hasAttribute('open')).toBe(true);
  input('sshme-close').click();
  await send(prompt.value);
  expect(frames.filter(f=>f.type==='prompt')).toHaveLength(0);
  expect(requests.map(x=>x.action)).toEqual(['list','resume_testing','list','save','sshme','list']);
  submit();await vi.advanceTimersByTimeAsync(20);
  expect(frames.filter(f=>f.type==='prompt')).toMatchObject([{requestId:'web-sshme-ready',text:'Read my file'}]);
 }finally{
  vi.clearAllTimers();vi.useRealTimers();vi.resetModules();
  history.replaceState(null,'','/');localStorage.clear();sessionStorage.clear();
 }
}

it('allows a separate explicit Work switch after forgetting the SSH login',async()=>{
 const {controller,calls}=setup({listing:{runners:[],resumeToken:'pending',pausedWithoutLogin:true}});
 await controller.open(work);
 const resume=input('sshme-resume-testing');
 expect(resume.hidden).toBe(false);
 resume.click();await tick();
 expect(calls.at(-1)).toEqual({action:'resume_testing',id:null,resumeToken:'pending',conversationId:'task-a'});
});

it('confirms the assistance duration and prepares each follow-up for the same tab, user and task only',async()=>{
 const {controller,ready}=setup({listing:{...managedListing,supportsContinuous:true}});
 const api=globalThis.fetch,calls:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
  const b=init?.body?JSON.parse(String(init.body)):null;
  if(!b||b.action==='list')return api(url,init);
  calls.push(b);
  return {ok:true,json:async()=>b.action==='save'?{runner:savedWindows,desktopRevision:'desktop',sessionRevision:'initial'}:
   b.action==='end_sshme'?{ok:true}:{prompt:b.request,requestId:'web-sshme-'+calls.length,continuation:'tab-only'}};
 }));
 const context={...work.context,user:'one'};
 const active={activeId:'task-a',user:'one'};
 await controller.open({...work,request:'检查',context});
 expect(input('sshme-duration').value).toBe('session');
 expect(input('sshme-help').textContent).toContain('连续');
 submit();await tick();
 expect(calls[0]).toMatchObject({action:'save',continuous:true});
 expect(calls[1]).toMatchObject({action:'sshme',sessionRevision:'initial',desktopRevision:'desktop'});
 expect(controller.hasSession(active)).toBe(true);
 expect(controller.hasSession({...active,user:'two'})).toBe(false);
 expect(controller.hasSession({...active,activeId:'task-b'})).toBe(false);
 controller.renderSession(active);
 expect(input('sshme-session').hidden).toBe(false);
 for(const text of ['继续','再继续'])await controller.follow({...context,text,proof:{manifest:'',images:[]}});
 expect(ready).toHaveBeenCalledTimes(3);
 expect(calls.slice(2).map(x=>x.request)).toEqual(['继续','再继续']);
 expect(calls[2]).toMatchObject({continuation:'tab-only',id:'saved-id',conversationId:'task-a'});
 expect(calls[2]).not.toHaveProperty('desktopRevision');
 input('sshme-end').click();await tick();
 expect(calls.at(-1)).toEqual({action:'end_sshme',conversationId:'task-a',continuation:'tab-only'});
 expect(controller.hasSession(active)).toBe(false);
 expect(input('sshme-session').hidden).toBe(true);
 expect(ready).toHaveBeenCalledTimes(3);
});

it('supports explicit one-turn assistance on a Host with continuity and never upgrades saved logins',async()=>{
 const {controller,calls}=setup({listing:{...managedListing,supportsContinuous:true}});
 await controller.open({...work,request:'只点一次'});
 input('sshme-duration').value='once';
 input('sshme-duration').dispatchEvent(new Event('change'));
 expect(input('sshme-help').textContent).toContain('仅本次请求');
 submit();await tick();
 expect(calls[1]).not.toHaveProperty('continuous');
 expect(calls[2]).not.toHaveProperty('sessionRevision');
 expect(controller.hasSession(work.context)).toBe(false);
});

it('never retries a rejected continuation as a normal message, nor sends after a user change',async()=>{
 const {controller,ready}=setup({listing:{...managedListing,supportsContinuous:true}});
 const api=globalThis.fetch;
 let complete:(r:any)=>void=()=>{};
 vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
  const b=init?.body?JSON.parse(String(init.body)):null;
  if(!b||b.action==='list')return api(url,init);
  if(b.continuation)return new Promise(resolve=>{complete=resolve;});
  return {ok:true,json:async()=>b.action==='save'?{runner:savedWindows,desktopRevision:'desktop',sessionRevision:'initial'}:
    {prompt:b.request,requestId:'web-sshme-first',continuation:'tab-only'}};
 }));
 const context={...work.context,user:'owner',text:'继续',proof:{manifest:'',images:[]}};
 await controller.open({...work,request:'请帮我',context});
 submit();await tick();
 const stale=controller.follow(context);
 complete({ok:false,json:async()=>({error:'authorization expired'})});
 await stale;
 expect(ready).toHaveBeenCalledTimes(1);
 const changed=controller.follow(context);controller.reset();
 complete({ok:true,json:async()=>({prompt:'继续',requestId:'web-sshme-next'})});
 await changed;
 expect(controller.hasSession(context)).toBe(false);
 expect(ready).toHaveBeenCalledTimes(1);
});

it('does not fabricate an association or resubmit unverified attachments when the page association fails',async()=>{
 const {controller,ready}=setup({listing:{...managedListing,supportsContinuous:true,supportsResources:true} as any});
 const base=globalThis.fetch;
 vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
  const b=init?.body?JSON.parse(String(init.body)):null;
  if(!b||b.action==='list')return base(url,init);
  if(b.action==='associate')throw Error('disconnected');
  return {ok:true,json:async()=>b.action==='save'?{runner:savedWindows,desktopRevision:'desktop',sessionRevision:'initial'}:
    {prompt:b.request,requestId:'web-sshme-work-first',continuation:'only-this-page'}};
 }));
 const context={...work.context,user:'alice'};
 await controller.open({...work,context,request:'检查文件'});
 submit();await tick();
 await controller.follow({...context,text:'用这份附件',proof:{manifest:'file',files:[{}]}});
 expect(ready).toHaveBeenCalledTimes(1);
 await controller.follow({...context,text:'总结当前工作',proof:{manifest:'',images:[]}});
 expect(ready).toHaveBeenCalledTimes(2);
 expect(ready.mock.calls[1][2]).toBeUndefined();
});

it('associates ordinary Work text without turning summaries into personal requests',async()=>{
 const {controller,ready}=setup({listing:{...managedListing,supportsContinuous:true,supportsResources:true} as any});
 const base=globalThis.fetch,actions:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
  const b=init?.body?JSON.parse(String(init.body)):null;
  if(!b||b.action==='list')return base(url,init);
  actions.push(b);
  return {ok:true,json:async()=>b.action==='save'?{runner:savedWindows,desktopRevision:'desktop',sessionRevision:'initial'}:
    b.action==='associate'?{requestId:'web-sshme-continue-id'}:
    {prompt:b.request,requestId:'web-sshme-work-first',continuation:'only-this-page'}};
 }));
 const context={...work.context,user:'alice'};
 await controller.open({...work,context,request:'检查文件'});
 expect(input('sshme-resume-testing').hidden).toBe(true);
 expect(input('sshme-help').textContent).not.toContain('测试机将保持暂停');
 submit();await tick();
 for(const text of ['HI','总结当前工作','在测试机验证'])await controller.follow({...context,text,proof:{manifest:'',images:[]}});
 expect(actions.map(a=>a.action)).toEqual(['save','sshme','associate','associate','associate']);
 expect(actions[1].multiResource).toBe(true);
 expect(ready.mock.calls.map(a=>a[0])).toEqual(['检查文件','HI','总结当前工作','在测试机验证']);
 expect(JSON.stringify(ready.mock.calls)).not.toContain('only-this-page');
});

it.each([
 {kind:'chat',supportsResources:true,visible:false},
 {kind:'project',supportsResources:false,visible:false},
 {kind:'project',supportsResources:true,visible:true},
])('shows the one-request test option only in supported Work contexts: %j',async({kind,supportsResources,visible})=>{
 const {controller}=setup({listing:{...managedListing,supportsResources}});
 const style=document.createElement('style');
 style.textContent=readFileSync('public/app.css','utf8');
 document.head.append(style);
 const opening=controller.open({...work,context:{...work.context,workspaceKind:kind}});
 const field=input('sshme-borrow-field');
 expect(getComputedStyle(field).display).toBe('none');
 await opening;
 expect(field.hidden).toBe(!visible);
 expect(getComputedStyle(field).display).toBe(visible?'flex':'none');
 if(visible){
  expect(getComputedStyle(field).flexDirection).toBe('row');
  expect(getComputedStyle(input('sshme-borrow')).width).not.toBe('100%');
 }
 expect(input('sshme-borrow').checked).toBe(false);
});

it('does not infer a personal test from continuous availability',async()=>{
 const {controller,calls}=setup({listing:{...managedListing,supportsResources:true}});
 await controller.open({...work,request:'Run here'});
 const box=input('sshme-borrow');
 expect(box.checked).toBe(false);
 box.checked=true;
 submit();await tick();
 expect(calls.filter(b=>b.action==='sshme')[0]).toMatchObject({multiResource:true,temporaryTest:true});
 expect(calls.find(b=>b.action==='save')).not.toHaveProperty('temporaryTest');
});
it('allows editing while suggestions hang and keeps typed credentials separate from a late login',async()=>{
 const {controller,ready}=setup();
 const list=Promise.withResolvers<any>();
 vi.stubGlobal('fetch',vi.fn((url)=>url==='/api/client-address'?new Promise(()=>{}):list.promise));
 const loading=controller.open(work);
 for(const field of ['request','platform','host','port','username','password'])
  expect(input('sshme-'+field).disabled).toBe(false);
 input('sshme-host').value='linux.invalid';
 input('sshme-host').dispatchEvent(new Event('input',{bubbles:true}));
 input('sshme-username').value='operator';
 input('sshme-request').value='Read version';
 submit();
 expect(ready).not.toHaveBeenCalled();
 list.resolve({ok:true,json:async()=>managedListing});
 await loading;
 expect(input('sshme-host').value).toBe('linux.invalid');
 expect(input('sshme-username').value).toBe('operator');
 expect(input('sshme-platform').value).toBe('linux');
 expect(input('sshme-port').value).toBe('22');
 expect(input('sshme-connect').disabled).toBe(false);
 expect(ready).not.toHaveBeenCalled();
});

it('keeps a draft through failed settings reads and retries only the original task listing',async()=>{
 const {controller,ready}=setup();
 const actions:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
  if(url==='/api/client-address')throw Error('offline');
  actions.push(JSON.parse(String(init?.body)));
  if(actions.length===1)throw Error('timeout');
  return {ok:true,json:async()=>({runners:[]})};
 }));
 await controller.open(work);
 const draft=input('sshme-request');
 expect(draft.disabled).toBe(false);
 draft.value='Read logs';
 draft.dispatchEvent(new Event('input'));
 expect(input('sshme-connect').disabled).toBe(true);
 submit();
 expect(actions).toHaveLength(1);
 input('sshme-reload').click();
 await tick();
 expect(draft.value).toBe('Read logs');
 expect(input('sshme-connect').disabled).toBe(false);
 expect(actions).toEqual(Array(2).fill({conversationId:'task-a',action:'list'}));
 expect(ready).not.toHaveBeenCalled();
});

it('restores an active Work across pages and sends explicit /sshme without reopening the connection form',async()=>{
 const {controller,ready}=setup();
 const calls:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
  expect(url).toBe('/api/sshme');
  expect(init.headers['x-coffee-expected-scope']).toBe('alice');
  const b=JSON.parse(init.body);calls.push(b);
  return {ok:true,json:async()=>b.action==='resume_sshme'?
   {active:true,id:'device',continuation:'new-page-ticket',relation:'active-session',expiresInMs:600000,multiResource:true}:
   {requestId:'web-sshme-work-next',prompt:b.request}};
 }));
 const context={...work.context,restore:true,active:true,connection:1,user:'alice',text:'/sshme 读文件',proof:{manifest:'',images:[]}};
 controller.renderSession(context);
 controller.renderSession(context);
 await tick();
 expect(controller.hasSession(context)).toBe(true);
 expect(input('sshme-session').hidden).toBe(false);
 expect(input('sshme-dialog').hasAttribute('open')).toBe(false);
 await controller.open({...work,context,request:'读文件'});
 expect(calls.map(x=>x.action)).toEqual(['resume_sshme','continue_sshme']);
 expect(calls[1]).toMatchObject({id:'device',request:'读文件',continuation:'new-page-ticket'});
 expect(ready).toHaveBeenCalledExactlyOnceWith('读文件',context,'web-sshme-work-next');
 expect(input('sshme-dialog').hasAttribute('open')).toBe(false);
 expect(JSON.stringify(ready.mock.calls)).not.toContain('new-page-ticket');
 expect(JSON.stringify([localStorage,sessionStorage])).not.toContain('new-page-ticket');
});

it('ignores late recovery for a closed account and never sends an explicit request as ordinary text',async()=>{
 const {controller,ready}=setup();
 const pending=Promise.withResolvers<any>();
 vi.stubGlobal('fetch',vi.fn(()=>pending.promise));
 const context={...work.context,active:true,restore:true,connection:1,user:'alice'};
 controller.renderSession(context);
 controller.reset();
 pending.resolve({ok:true,json:async()=>({active:true,relation:'old',continuation:'old-page-ticket',id:'old',multiResource:true,expiresInMs:600000})});
 await tick();
 expect(controller.hasSession(context)).toBe(false);
 expect(ready).not.toHaveBeenCalled();
});

it('sends an optional project directory only as part of an explicit, resumable project setup',async()=>{
 const {controller,ready}=setup();
 const calls:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
  if(url==='/api/client-address')return {ok:true,json:async()=>({})};
  const b=JSON.parse(init.body);calls.push(b);
  return {ok:true,json:async()=>b.action==='list'?{runners:[savedWindows],supportsResources:true,supportsContinuous:true,supportsResume:true}:
   b.action==='save'?{runner:{...savedWindows,workdir:b.runner.workdir},desktopRevision:'desktop',sessionRevision:'initial'}:
   {prompt:b.request,requestId:'web-sshme-work-home',continuation:'token',relation:'current',expiresInMs:600000}};
 }));
 await controller.open({...work,request:'调试工程'});
 expect(input('sshme-project-field').hidden).toBe(false);
 expect(input('sshme-project').value).toBe('');
 input('sshme-project').value='D:/My Project';
 input('sshme-project').dispatchEvent(new Event('input'));
 submit();await tick();
 expect(calls[1].runner.workdir).toBe('D:/My Project');
 expect(calls[2]).toMatchObject({resumable:true,projectDirectory:'D:/My Project',multiResource:true});
 expect(ready).toHaveBeenCalledTimes(1);
});

it.each(['renew','revoked','scope'])('rechecks an expired ticket without losing ordinary Work or crossing accounts (%s)',async fault=>{
 const {controller,ready}=setup();
 const requests:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
  const b=JSON.parse(init.body);
  requests.push(b);
  if(requests.length===1)return Response.json({active:true,id:'home',relation:'current',continuation:'first',expiresInMs:1,multiResource:true});
  if(fault==='scope')return Response.json({error:'登录已改变'},{status:403});
  if(fault==='revoked')return Response.json({active:false});
  if(b.action==='resume_sshme')return Response.json({active:true,id:'home',relation:'current',continuation:'second',expiresInMs:600000,multiResource:true});
  return Response.json({requestId:'web-sshme-continue-renewed'});
 }));
 const value={...work.context,active:true,restore:true,connection:1,user:'alice',text:'普通任务',proof:{manifest:'',images:[]}};
 controller.renderSession(value);
 await controller.follow(value);
 expect(requests[1]).toMatchObject({action:'resume_sshme',relation:'current'});
 if(fault==='scope'){expect(ready).not.toHaveBeenCalled();return;}
 expect(ready).toHaveBeenCalledTimes(1);
 if(fault==='renew'){
  expect(requests.at(-1)).toMatchObject({action:'associate',continuation:'second'});
  expect(ready.mock.calls[0][2]).toBe('web-sshme-continue-renewed');
 }else expect(ready.mock.calls[0][2]).toBeUndefined();
});

it('silently refreshes a refused page ticket for the same Work relationship and submits exactly once',async()=>{
 const {controller,ready}=setup();
 const requests:any[]=[];
 let pages=0;
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
  const b=JSON.parse(init.body);
  requests.push(b);
  if(b.action==='resume_sshme')return Response.json({active:true,id:'home',relation:'current',
    continuation:++pages===1?'retired-page':'fresh-page',expiresInMs:600000,multiResource:true});
  if(b.continuation==='retired-page')return Response.json({code:'sshme_page_expired',error:'page changed'},{status:409});
  return Response.json({requestId:'web-sshme-continue-new'});
 }));
 const value={...work.context,active:true,restore:true,connection:1,user:'alice',text:'继续',proof:{manifest:'',images:[]}};
 controller.renderSession(value);
 await controller.follow(value);
 expect(requests.map(x=>x.action)).toEqual(['resume_sshme','associate','resume_sshme','associate']);
 expect(requests[2].relation).toBe('current');
 expect(requests[3].continuation).toBe('fresh-page');
 expect(ready).toHaveBeenCalledTimes(1);
 expect(ready.mock.calls[0][2]).toBe('web-sshme-continue-new');
});

it('never sends a renewed association to a replacement relationship or retries a general conflict',async()=>{
 for(const stale of [false,true]){
  const {controller,ready}=setup();
  const actions:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
   const b=JSON.parse(init.body);
   actions.push(b.action);
   if(b.action==='resume_sshme')return Response.json({active:true,id:'home',relation:actions.length===1?'first':'replacement',
    continuation:'page',expiresInMs:600000,multiResource:true});
   return Response.json({error:'conflict',code:stale?'sshme_page_expired':'attachment_changed'},{status:409});
  }));
  const value={...work.context,active:true,restore:true,connection:1,user:'alice',text:'继续',proof:{manifest:'file',files:[{}],images:[]}};
  controller.renderSession(value);
  await controller.follow(value);
  expect(actions).toEqual(stale?['resume_sshme','associate','resume_sshme']:['resume_sshme','associate']);
  expect(ready).not.toHaveBeenCalled();
 }
});

it('recovers long Work access after a transient ticket lookup without replaying any prompt',async()=>{
 const {controller,ready}=setup(),actions:string[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
  const b=JSON.parse(init.body);actions.push(b.action);
  if(actions.length===1)throw new DOMException('busy','TimeoutError');
  if(b.action==='resume_sshme')return Response.json({active:true,id:'home',relation:'current',continuation:'ticket',expiresInMs:600000,multiResource:true});
  return Response.json({requestId:'web-sshme-continue-once'});
 }));
 const value={...work.context,active:true,restore:true,connection:1,user:'alice',text:'继续',proof:{manifest:'',images:[]}};
 controller.renderSession(value);
 await tick();
 expect(controller.hasSession(value)).toBe(true);
 await controller.follow(value);
 expect(actions).toEqual(['resume_sshme','resume_sshme','associate']);
 expect(ready).toHaveBeenCalledExactlyOnceWith(value.text,value,'web-sshme-continue-once');
});

it('preserves long Work access and the draft after an uncertain association without replaying it',async()=>{
 const {controller,ready}=setup(),actions:string[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
  const b=JSON.parse(init.body);actions.push(b.action);
  if(b.action==='resume_sshme')return Response.json({active:true,id:'home',relation:'current',continuation:'ticket',expiresInMs:600000,multiResource:true});
  throw new DOMException('busy','TimeoutError');
 }));
 const value={...work.context,active:true,restore:true,connection:1,user:'alice',text:'继续',proof:{manifest:'',images:[]}};
 controller.renderSession(value);
 await controller.follow(value);
 expect(actions).toEqual(['resume_sshme','associate']);
 expect(ready).not.toHaveBeenCalled();
 expect(controller.hasSession(value)).toBe(true);
});

it.each(['project','chat'])('sends ordinary %s text immediately when page recovery hangs, fails or expires',async workspaceKind=>{
 const {controller,ready}=setup();
 const calls:string[]=[];
 const pending=Promise.withResolvers<Response>();
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
  const body=JSON.parse(init.body);calls.push(body.action);
  if(calls.length===1)return pending.promise;
  throw new DOMException('offline','TimeoutError');
 }));
 const value={...work.context,workspaceKind,user:'alice',connection:1,active:true,restore:true,
  plainInput:true,followUp:true,proof:{manifest:'',images:[]}};
 controller.renderSession(value);
 const first=controller.follow({...value,text:'HI'});
 await tick();
 expect(ready.mock.calls.map(c=>c[0])).toEqual(['HI']);
 pending.reject(new DOMException('offline','TimeoutError'));
 await first;await tick();
 for(const text of ['总结','解释代码','在测试机跑一次'])await controller.follow({...value,text});
 expect(calls).toEqual(['resume_sshme']);
 expect(ready.mock.calls.map(c=>c[0])).toEqual(['HI','总结','解释代码','在测试机跑一次']);
 for(const call of ready.mock.calls)expect(call[2]).toBeUndefined();
});

it('sends ordinary Work attachments once without a ticket and keeps the next personal lookup usable',async()=>{
 const {controller,ready}=setup(),calls:string[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
  const body=JSON.parse(init.body);calls.push(body.action);
  if(calls.length===1)return Response.json({active:true,id:'home',relation:'original',
   continuation:'expired-page-ticket',expiresInMs:1,multiResource:true});
  throw new DOMException('unavailable','TimeoutError');
 }));
 const value={...work.context,active:true,restore:true,user:'alice',connection:1,
  plainInput:true,followUp:true,text:'在本项目测试',proof:{manifest:'',images:[]}};
 controller.renderSession(value);await tick();
 await controller.follow(value);
 expect(calls).toEqual(['resume_sshme']);
 expect(ready).toHaveBeenCalledExactlyOnceWith(value.text,value,undefined,'original');
 expect(JSON.stringify(ready.mock.calls)).not.toContain('expired-page-ticket');
 for(const proof of [{images:[{type:'image'}]},{manifest:'attachment',files:[{}]}])
  await controller.follow({...value,proof});
 expect(calls).toEqual(['resume_sshme']);
 expect(ready).toHaveBeenCalledTimes(3);
 for(const args of ready.mock.calls.slice(1))expect(args.slice(2)).toEqual([undefined,undefined]);
 await controller.follow({...value,text:'继续协助'});
 expect(ready).toHaveBeenLastCalledWith('继续协助',expect.anything(),undefined,'original');
 await controller.open({conversationId:value.activeId,request:'继续',context:{...value,followUp:false,text:'/sshme 继续'}});
 expect(ready).toHaveBeenCalledTimes(4);
});
