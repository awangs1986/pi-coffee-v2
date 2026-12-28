// Real Chromium + stable Web and Host with a controlled loopback Pi RPC stream.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,cp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {artifacts} from './lib/artifacts.mjs';
import {HostServer} from '../dist/src/host/server.js';
import {WebServer} from '../dist/src/web/server.js';
import {Workspaces} from '../dist/src/host/workspaces.js';
import {RpcPiSessionFactory} from '../dist/src/host/pi-adapter.js';
import {BrowserRouter} from '../dist/src/web/browser-router.js';
import {prepareBrowser} from '../dist/src/web/browser-preview.js';

const root=await mkdtemp(join(tmpdir(),'browser-rollout-'));
const generation=async n=>{
 const dir=join(root,'public'+n);
 await cp('dist/public',dir,{recursive:true});
 const sourceCommit=String(n).repeat(40),version='2.0.'+n;
 await writeFile(join(dir,'release-manifest.json'),JSON.stringify({sourceCommit,version}));
 await writeFile(join(dir,'app.js'),'\nwindow.probeGeneration='+n+';\n',{flag:'a'});
 return prepareBrowser(dir,{role:'browser',sourceCommit,version,assets:await artifacts(dir)});
};
let web,host,browser;
try{
 const [a,b]=await Promise.all([generation(1),generation(2)]);
 const router=new BrowserRouter(a);
 const workspaces=new Workspaces(join(root,'registry'));
 await workspaces.createChatConversation('a');
 const fixture=join(root,'rpc.mjs'),gate=join(root,'resume'),log=join(root,'starts');
 const code=(await readFile('test/fixtures/fake-pi-rpc.mjs','utf8'))
  .replace("import './github-env-probe.mjs';","import {existsSync} from 'node:fs';")
  .replace(/setImmediate\(\(\) => \{\s*streaming = true;\s*send\(\{ type: "agent_start" \}\);\s*appendEntry\(.*?\);\s*send\(\{\s*type: "message_update",/,
   'setImmediate(async()=>{ streaming=true;send({type:"agent_start"});'+
   'appendFileSync('+JSON.stringify(log)+',"start");appendEntry({role:"user",content:[{type:"text",text:command.message}]});'+
   'send({type:"message_update",usage:{},assistantMessageEvent:{type:"text_delta",contentIndex:0,delta:"part-one "}});'+
   'while(!existsSync('+JSON.stringify(gate)+'))await new Promise(r=>setTimeout(r,25));send({type:"message_update",')
  .replaceAll('process.env.FAKE_PI_FIXED_REPLY ?? `echo: ${command.message}`','"part-one part-two"')
  .replace('delta: "part-one part-two"','delta: "part-two"');
 assert(code.includes(JSON.stringify(gate)));
 await writeFile(fixture,code);
 await mkdir(join(root,'sessions'));
 const factory=new RpcPiSessionFactory({cwd:root,sessionDir:join(root,'sessions'),cliPath:fixture,cwdForSession:async id=>(await workspaces.lookup(id)).cwd});
 host=new HostServer({port:0,token:'fixture',factory,workspaces});
 await host.start();
 web=new WebServer({browser:router,port:0,hostUrl:'ws://127.0.0.1:'+host.address().port+'/host',hostToken:'fixture',defaultUser:'fixture'});
 await web.start();
 const url='http://127.0.0.1:'+web.address().port;
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
 async function open(n){
  const page=await browser.newPage({viewport:{width:1440,height:960}});
  page.setDefaultTimeout(10000);
  await page.goto(url);
  await page.waitForFunction(v=>window.probeGeneration===v,n);
  await page.locator('.login-coffee').waitFor({state:'hidden'});
  await page.locator('[data-session-id="a"] .session-main').click();
  await page.waitForFunction(()=>!document.querySelector('#prompt').disabled);
  return page;
 }
 const old=await open(1);
 await old.locator('#prompt').fill('rollout');
 await old.locator('#send').click();
 await old.waitForFunction(()=>document.querySelector('#thread').innerText.includes('part-one'));
 await old.locator('#prompt').fill('draft');
 await old.evaluate(()=>{
  window.blank=[];
  window.anchor=document.querySelector('#scroller').scrollTop;
  const thread=document.querySelector('#thread');
  window.original=thread;
  const monitor=()=>{
   if(!thread.isConnected||!thread.innerText.includes('part-one')||!thread.getBoundingClientRect().height||
      document.querySelector('.login-coffee')?.getClientRects().length)window.blank.push([thread.isConnected,thread.innerText.includes('part-one'),thread.getBoundingClientRect().height,document.querySelector('.login-coffee')?.getClientRects().length]);
   requestAnimationFrame(monitor);
  };monitor();
 });
 const cdp=await old.context().newCDPSession(old);
 await cdp.send('Page.setWebLifecycleState',{state:'frozen'});
 router.activate(b,a.id);
 const fresh=await open(2);
 await cdp.send('Page.setWebLifecycleState',{state:'active'});
 await old.bringToFront();
 const lazy=async(page,id)=>page.evaluate(async build=>{
  const base='/assets/'+build+'/';
  await Promise.all([import(base+'vendor/diffs.js'),import(base+'completion-speech-module.js')]);
  const worker=new Worker(base+'workers/conversation-sync.js',{type:'module'});
  const response=await fetch(base+'workers/conversation-sync.js');
  worker.terminate();
  return response.ok&&document.querySelector('meta[name="coffee-build"]').content===build;
 },id);
 assert(await lazy(old,a.id));
 assert(await old.evaluate(()=>window.anchor===document.querySelector('#scroller').scrollTop));
 await writeFile(gate,'resume');
 await old.waitForFunction(()=>document.querySelector('#thread').innerText.includes('part-two'));
 router.rollback(b.id);
 await open(1);
 assert(await lazy(fresh,b.id));
 assert(await lazy(old,a.id));
 assert.equal(await readFile(log,'utf8'),'start');
 assert.equal(await old.locator('#prompt').inputValue(),'draft');
 assert.deepEqual(await old.evaluate(()=>({blank:window.blank.slice(0,3),same:window.original===document.querySelector('#thread'),
  nav:performance.getEntriesByType('navigation').length,focus:document.activeElement.id})),{blank:[],same:true,nav:1,focus:'prompt'});
 console.log('PASS Chromium A/B/A, frozen tab, lazy Diff/speech/worker, draft and focus, one Pi RPC request');
}finally{
 await browser?.close();await web?.close();await host?.close();await rm(root,{recursive:true,force:true});
}
