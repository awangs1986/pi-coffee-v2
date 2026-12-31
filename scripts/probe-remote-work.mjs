// Chromium → Web → Host → Coffee Tools. Only the native response and
// final SSH transport are fixtures. Never open a network SSH connection.
import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';
import {HostServer} from '../dist/src/host/server.js';
import {WebServer} from '../dist/src/web/server.js';
import {RunnerManager} from '../dist/src/host/runners.js';
import {Workspaces} from '../dist/src/host/workspaces.js';
import {RpcPiSessionFactory} from '../dist/src/host/pi-adapter.js';

const root=await mkdtemp(join(tmpdir(),'remote-work-')),source=join(root,'src');
const assert=(condition,reason)=>{if(!condition)throw Error(reason);};
const token=randomUUID(),user='fixture',secret=()=>randomBytes(20).toString('hex');
async function capture(page,step){
 if(!process.env.EVIDENCE_DIR)return;
 await mkdir(process.env.EVIDENCE_DIR,{recursive:true});
 await page.screenshot({path:join(process.env.EVIDENCE_DIR,step+'.png'),mask:[page.locator('input[type=password]')]});
}
const once=secret(),saved=secret(),override=secret(),deliveries=[],receivers=[],errors=[];
const plain='请通过 SSH 在 ops@independent.test 上查看主机名。';
const clean=text=>![once,saved,override].some(s=>text.includes(s));
let host,web,browser,managingSaved=false;
async function stop(){await web?.close();await host?.close();}
async function service(task){
 const workspaces=new Workspaces(join(root,'store'));
 if(!task){
  await mkdir(source);
  const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@localhost',...args],{cwd:source,stdio:'pipe'});
  git('init','-b','main');await writeFile(join(source,'README'),'fixture');git('add','.');git('commit','-m','fixture');
  task=(await workspaces.createConversation((await workspaces.registerProject('demo',source)).id)).id;
 }
 const runners=new RunnerManager(join(root,'runners')),sshme=new RunnerManager(join(root,'personal'),'sshme');
 const factory=new RpcPiSessionFactory({cwd:root,sessionDir:join(root,'sessions'),cliPath:resolve('test/fixtures/fake-pi-rpc.mjs')});
 const create=factory.create.bind(factory);
 factory.create=async options=>{
  const session=await create(options),ep=await host.coffeeForTask(user,task);
  const prompt=session.prompt.bind(session);
  const call=async(tool,args)=>{
   const response=await fetch(ep.url,{method:'POST',headers:{authorization:'Bearer '+ep.token,'content-type':'application/json'},
    body:JSON.stringify({tool,args,callId:randomBytes(32).toString('hex')})});
   const raw=await response.text();assert(clean(raw),'secret in registry');return JSON.parse(raw);
  };
  session.prompt=async(text,...args)=>{
   assert(clean(text),'secret in prompt');
   // Check verbatim delivery to the native adapter before any login exists.
   // This fixture cannot establish autonomous model behavior or real SSH.
   if(!deliveries.length){
    assert(text===plain,'ordinary SSH request was rewritten');
    deliveries.push(text);
    return prompt(text,...args);
   }
   const index=deliveries.length-1;
   const {connections}=await call('search',{query:'connections'});
   assert(connections?.length===1&&connections[0].name==='Saved'&&connections[0].scope==='conversation'&&!('host' in connections[0]),'wrong retained login');
   if(index===2){
    const chosen=await call('search',{query:'runner.inspect',intent:'test',platform:'linux'});
    assert(chosen.matches[0]?.target===connections[0].target&&chosen.matches[0].locked===true,
     'Web test choice was not preserved on restart');
   }
   const targets=index===0?['T1',connections[0].target]:index===1?['T1']:[connections[0].target];
   for(const target of targets){
    const found=await call('search',{query:'runner.exec',target,intent:'maintain'});
    const result=await call('call',{handle:found.matches[0].handle,arguments:{command:'hostname',environment:'posix'}});
    assert(result.status==='verified','unexpected SSH result');
   }
   deliveries.push(text);
   return prompt(text,...args);
  };
  return session;
 };
 host=new HostServer({port:0,token,host:'127.0.0.1',factory,requireUser:true,
  scopeForUser:()=>({factory,workspaces,runners,sshme}),mishuEnabled:false});
 host.coffee.temporary.run=async(row,password)=>{
  receivers.push(row.host+':'+(password===once?'once':password===saved?'saved':password===override?'override':'unexpected'));
  return {code:0,stdout:row.host,stderr:''};
 };
 await host.start();
 web=new WebServer({port:0,host:'127.0.0.1',hostUrl:'ws://127.0.0.1:'+host.address().port+'/host',hostToken:token,
  defaultUser:user,allowUnauthenticated:true,publicDir:resolve('public')});
 await web.start();
 const page=await browser.newPage({viewport:{width:420,height:815}});
 page.setDefaultTimeout(8000);
 page.on('pageerror',()=>errors.push('pageerror'));
 page.on('console',message=>{if(!clean(message.text()))errors.push('private text in console');});
 page.on('request',r=>{
  if(new URL(r.url()).pathname!=='/api/runners')return;
  const action=r.postDataJSON()?.action;
  if(!['list','temporary'].includes(action)&&
     !(managingSaved&&['connection_settings','change_connection','forget_connection'].includes(action)))
   errors.push('unexpected connection management request');
 });
 page.on('response',r=>{
  if(new URL(r.url()).pathname==='/api/runners'&&!r.ok())errors.push('runner HTTP '+r.status());
 });
 page.on('websocket',ws=>ws.on('framesent',({payload})=>{if(!clean(String(payload)))errors.push('secret in WS');}));
 await page.goto('http://127.0.0.1:'+web.address().port);
 const session=page.locator('[data-session-id="'+task+'"]').first();
 if(!await session.isVisible())await page.setViewportSize({width:1380,height:860});
 await session.click();
 await page.waitForFunction(()=>!document.querySelector('#prompt')?.disabled);
 return {task,page};
}
async function send(page){
 const count=deliveries.length;
 await page.locator('#send').click();
 await page.waitForFunction(()=>document.querySelector('#prompt')?.value==='');
 for(let i=0;i<120&&deliveries.length===count;i++)await new Promise(r=>setTimeout(r,50));
 assert(deliveries.length===count+1,'expected one native submission for turn '+(count+1));
 await page.waitForFunction(()=>!document.querySelector('#stop')?.offsetWidth);
 assert(clean(await page.evaluate(()=>JSON.stringify([document.body.innerText,localStorage,sessionStorage]))),'secret in browser storage');
}
const runnerResponse=(page,action)=>page.waitForResponse(r=>r.request().method()==='POST'&&
 new URL(r.url()).pathname==='/api/runners'&&r.request().postDataJSON()?.action===action);
try{
 browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
 const {task,page}=await service();
 const {hostBackendCommit,webBackendCommit,frontendCommit}=await (await page.request.get(new URL('/api/release',page.url()).href)).json();
 const editor=page.locator('#prompt'),notice=page.locator('#work-ssh-retention');
 await page.setViewportSize({width:1380,height:860});
 await page.locator('#once-login-btn').waitFor();
 await page.locator('#brand-menu-btn').click();
 await page.locator('#brand-menu').waitFor();
 assert(!await page.locator('#work-ssh-btn,#work-ssh-dialog,#work-ssh-form,#work-ssh-tests').count()&&
  !(await page.locator('body').textContent()).includes('Work 的 SSH 连接'),'legacy Work SSH management UI remains');
 await capture(page,'01-work-menu');
 managingSaved=true;
 const settings=runnerResponse(page,'connection_settings');
 await page.locator('#runners-btn').click();
 await page.locator('#runners-dialog #runner-workdir').waitFor();
 assert((await settings).ok(),'saved credential settings unavailable');
 await page.locator('#runners-close').click();
 managingSaved=false;
 await editor.fill('/sshme');
 await page.locator('#send').click();
 await page.locator('#sshme-dialog #sshme-password').waitFor();
 await page.locator('#sshme-close').click();
 assert(!receivers.length&&!deliveries.length,'opening settings started work');
 await editor.fill(plain);
 await send(page);
 assert(deliveries[0]===plain&&!receivers.length,'ordinary request needed login registration');

 // Seed prior-version state through the existing API outside the page.
 // The new Browser must neither require the old editors nor delete this login.
 const projectSettings=async(action,args={},current=page)=>{
  const {origin}=new URL(current.url());
  const response=await current.request.post(origin+'/api/runners',{headers:{origin,'x-coffee-expected-scope':user},
   data:{action,conversationId:task,...args}});
  assert(response.ok(),'fixture '+action+' returned '+response.status());
  return response.json();
 };
 const scope='conversation';
 await projectSettings('add_connection',{scope,editToken:(await projectSettings('connection_settings')).editToken,
  connection:{host:'saved.test',port:22,platform:'linux',username:'ops',password:saved,name:'Saved'}});
 const {connections,editToken,testChoices}=await projectSettings('connection_settings');
 const selected=await projectSettings('select_target',{editToken,version:testChoices.version,
  choice:{scope,action:'set',platform:'linux',target:connections[0].target}});
 assert(selected.status==='verified'&&selected.dispatch==='not_sent','fixture selection failed');

 async function privateLogin(host,password){
  await page.locator('#once-login-btn').click();
  await page.locator('#once-login-host').fill(host);
  await page.locator('#once-login-username').fill('ops');
  await page.locator('#once-login-password').fill(password);
  await page.locator('#once-login-attach').click();
  await page.locator('#once-login-form').waitFor({state:'hidden'});
  assert(!await page.locator('#once-login-password').inputValue(),'password retained in private form');
 }
 const initial='请在这两台机器查看状态。';
 await editor.fill(initial);
 await privateLogin('once.test',once);
 assert(await editor.inputValue()===initial,'private login changed original text');
 await page.setViewportSize({width:420,height:815});
 assert(await notice.evaluate(e=>e.scrollWidth<=e.clientWidth),'retention overflows narrow screen');
 if(process.env.EVIDENCE_DIR){
  await mkdir(process.env.EVIDENCE_DIR,{recursive:true});
  await notice.screenshot({path:join(process.env.EVIDENCE_DIR,'mixed.png')});
 }
 await capture(page,'02-once');
 await send(page);
 await privateLogin('saved.test',override);
 await editor.fill('只用一次查看状态');
 assert((await notice.innerText()).includes('不保存登录'),'single-use override promoted');
 await capture(page,'03-override');
 await send(page);
 await page.close();await stop();
 const next=await service(task);
 await next.page.locator('#prompt').fill('继续刚才那个。');
 await send(next.page);
 await capture(next.page,'04-restored');
 assert(deliveries.length===4&&deliveries[1]===initial,'unexpected message');
 assert(receivers.join(',')==='once.test:once,saved.test:saved,saved.test:override,saved.test:saved','wrong login after restart');
 managingSaved=true;
 await next.page.locator('#brand-menu-btn').click();
 await next.page.locator('#runners-btn').click();
 const logins=next.page.locator('#runner-saved-logins');
 await logins.locator('summary').click();
 await logins.locator('input[type=password]').fill(override);
 const update=runnerResponse(next.page,'change_connection');
 await logins.locator('[data-saved-login=change_connection]').click();
 assert((await update).ok(),'existing credential update failed');
 await next.page.waitForFunction(()=>document.querySelector('#runner-saved-status')?.textContent==='已更新。');
 next.page.once('dialog',dialog=>dialog.accept());
 const revoke=runnerResponse(next.page,'forget_connection');
 await logins.locator('[data-saved-login=forget_connection]').click();
 assert((await revoke).ok(),'existing credential revoke failed');
 await logins.waitFor({state:'hidden'});
 assert(!(await projectSettings('connection_settings',{},next.page)).connections.length,'revoked login still listed');
 managingSaved=false;
 assert(receivers.length===4&&deliveries.length===4,'credential control dispatched work');
 assert(!errors.length,'browser error: '+errors.join(', '));
 console.log('REMOTE_WORK '+JSON.stringify({browser:browser.version(),hostBackendCommit,webBackendCommit,frontendCommit,messages:deliveries.length,receivers:receivers.length,
  workMenuRemoved:true,plainTextUnchanged:true,retained:1,choiceAfterRestart:'linux',oldCredentialAfterRestart:true,credentialUpdatedAndRevoked:true,plaintextInPrompt:false,errors:errors.length}));
}finally{await browser?.close();await stop();await rm(root,{recursive:true,force:true});}
