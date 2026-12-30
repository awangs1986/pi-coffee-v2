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
const clean=text=>![once,saved,override].some(s=>text.includes(s));
let host,web,browser;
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
   const index=deliveries.length;
   assert(clean(text),'secret in prompt');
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
try{
 browser=await chromium.launch({headless:true});
 const {task,page}=await service();
 const {hostBackendCommit,webBackendCommit,frontendCommit}=await (await page.request.get(new URL('/api/release',page.url()).href)).json();
 const editor=page.locator('#prompt'),notice=page.locator('#work-ssh-retention');
 async function privateLogin(scope,host,password){
  await page.waitForFunction(()=>!document.querySelector('#work-ssh-btn')?.hidden);
  const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/runners'&&
   r.request().postDataJSON()?.action==='connection_settings');
  await page.locator('#work-ssh-btn').evaluate(button=>button.click());
  const reply=await response;
  assert(reply.ok(),'settings HTTP '+reply.status());
  await page.locator('#work-ssh-scope').selectOption(scope);
  if(scope!=='once')await page.locator('#work-ssh-name').fill('Saved');
  await page.locator('#work-ssh-host').fill(host);
  await page.locator('#work-ssh-username').fill('ops');
  await page.locator('#work-ssh-password').fill(password);
  await page.locator('#work-ssh-save').click();
  if(scope==='conversation'){
   await page.locator('#work-ssh-list [data-forget]').waitFor();
   await page.locator('#work-ssh-tests summary').click();
   await page.locator('#work-ssh-test-platform').selectOption('linux');
   await page.locator('#work-ssh-test-target').selectOption({index:1});
   await page.locator('#work-ssh-test-save').click();
   await page.locator('#work-ssh-test-list').getByText(/本对话.*Linux.*Saved/).waitFor();
   assert(receivers.length===0&&deliveries.length===0,'saving choice started a test or sent a prompt');
   await capture(page,'01-selection');
   await page.locator('#work-ssh-close').click();
  }
  await page.locator('#work-ssh-dialog').waitFor({state:'hidden'});
  await page.waitForFunction(()=>document.querySelector('#work-ssh-form')?.hidden);
 }
 const initial='请在这两台机器查看状态。';
 await editor.fill(initial);
 await privateLogin('conversation','saved.test',saved);
 await privateLogin('once','once.test',once);
 assert(await editor.inputValue()===initial,'private login changed original text');
 await page.setViewportSize({width:420,height:815});
 assert(await notice.evaluate(e=>e.scrollWidth<=e.clientWidth),'retention overflows narrow screen');
 if(process.env.EVIDENCE_DIR){
  await mkdir(process.env.EVIDENCE_DIR,{recursive:true});
  await notice.screenshot({path:join(process.env.EVIDENCE_DIR,'mixed.png')});
 }
 await capture(page,'02-once');
 await send(page);
 await privateLogin('once','saved.test',override);
 await editor.fill('只用一次查看状态');
 assert((await notice.innerText()).includes('不保存登录'),'single-use override promoted');
 await capture(page,'03-override');
 await send(page);
 await page.close();await stop();
 const next=await service(task);
 await next.page.locator('#prompt').fill('继续刚才那个。');
 await send(next.page);
 await capture(next.page,'04-restored');
 assert(deliveries.length===3&&deliveries[0]===initial,'unexpected message');
 assert(receivers.join(',')==='once.test:once,saved.test:saved,saved.test:override,saved.test:saved','wrong login after restart');
 assert(!errors.length,'browser error');
 console.log('REMOTE_WORK '+JSON.stringify({browser:browser.version(),hostBackendCommit,webBackendCommit,frontendCommit,messages:deliveries.length,receivers:receivers.length,
  retained:1,choiceAfterRestart:'linux',oldCredentialAfterRestart:true,plaintextInPrompt:false,errors:errors.length}));
}finally{await browser?.close();await stop();await rm(root,{recursive:true,force:true});}
