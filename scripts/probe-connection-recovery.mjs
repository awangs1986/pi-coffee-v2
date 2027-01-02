// Real Chromium + real app.js + synthetic HTTP/WS. No native CLI or model call.
// Run after npm run build; set BROWSER_EXECUTABLE for an installed Chromium.
import {createServer} from 'node:http';
import {once} from 'node:events';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve,extname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {WebSocketServer} from 'ws';
import {chromium} from 'playwright';
const root=resolve('public'),tasks=['a','b','c'].map(id=>({id,name:'Synthetic '+id,engine:'codex',workspaceKind:'project',createdAt:'2026-10-06T00:00:00Z'}));
const models=new Map([['a','gpt-6.1-sol'],['b','gpt-6-luna']]);
const frames=[];
let forkResponse=null,holdPong=false,connections=0;
let holdModels=false;
let lostPromptId;
let receiptReads=0;
const reply=(res,data)=>{res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
const identity={auth:true,user:'synthetic-model-preview-user'};
const server=createServer(async(req,res)=>{
  const path=new URL(req.url,'http://localhost').pathname;
  if(path==='/auth/me'){reply(res,identity);return;}
  if(path==='/api/me'){reply(res,null);return;}
  if(path==='/api/engines'){reply(res,{engines:[{id:'codex',available:true}],forkModes:{codex:['native']}});return;}
  if(path==='/api/workspace'){let raw='';for await(const chunk of req)raw+=chunk;const body=raw?JSON.parse(raw):{};if(body.action==='fork'){forkResponse=res;server.emit('fixture-fork');return;}if(['files','changes'].includes(body.action)){reply(res,{state:'local',files:[]});return;}if(body.action==='grant'){res.writeHead(404);res.end('{}');return;}reply(res,{projects:[],conversations:tasks,sidebar:{assignments:{},collapsed:[]}});return;}
  if(path==='/api/conversations/a/commands'){
    const id=new URL(req.url,'http://localhost').searchParams.get('requestId');
    if(lostPromptId&&id===lostPromptId){
      receiptReads++;
      reply(res,{userScope:identity.user,conversationId:'a',bindingEpoch:'binding-a',commands:[{requestId:id,bindingEpoch:'binding-a',state:'accepted'}]});
      return;
    }
  }
  if(path.startsWith('/api/')){res.writeHead(404);res.end('{}');return;}
  const file=path==='/'||path.startsWith('/conversations/')?'index.html':path.slice(1);
  if(file!=='workers/conversation-sync.js'&&!/^[\w.-]+$/.test(file)){res.writeHead(404);res.end();return;}
  try{const body=await readFile(join(root,file));res.writeHead(200,{'Content-Type':{'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'}[extname(file)]||'application/octet-stream'});res.end(body);}catch{res.writeHead(404);res.end();}
});
const wsServer=new WebSocketServer({server,path:'/ws'});
const modelFrame=id=>({v:1,type:'models',models:[{provider:'codex',id:models.get(id)}],current:{provider:'codex',id:models.get(id)},thinkingLevel:'medium',thinkingLevels:['medium']});
wsServer.on('connection',ws=>{connections++;ws.on('message',raw=>{
  const f=JSON.parse(String(raw));if(f.type==='ping'){if(!holdPong)ws.send(JSON.stringify({v:1,type:'pong',nonce:f.nonce}));server.emit('fixture-ping',f.nonce);}frames.push({type:f.type,sessionId:f.sessionId});
  if(f.type==='prompt'&&ws.taskId==='a'){
    lostPromptId=f.requestId;
    ws.terminate();
    return;
  }
  if(f.type==='list_sessions')ws.send(JSON.stringify({v:1,type:'sessions',sessions:tasks}));
  if(f.type==='open'){
    ws.taskId=f.sessionId;
    ws.send(JSON.stringify({v:1,type:'opened',engine:'codex',sessionId:f.sessionId,capabilities:{models:true,tools:true,stop:true},state:{isStreaming:false}}));
    ws.send(JSON.stringify({v:1,type:'history',sessionId:f.sessionId,entries:[{kind:'user',text:'Synthetic history '+f.sessionId}]}));
  }
  if(f.type==='get_models'&&models.has(ws.taskId)&&!holdModels)ws.send(JSON.stringify({...modelFrame(ws.taskId),requestId:f.requestId}));
});});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let browser;
const evidence=process.env.EVIDENCE_DIR||join(tmpdir(),'coffee-connection-probe-'+Date.now());await mkdir(evidence,{recursive:true});
try{
  browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
  const context=await browser.newContext({viewport:{width:1280,height:800}});
  const errors=[];
  context.on('page',tab=>tab.on('pageerror',error=>errors.push(error.stack||error.message)));
  const page=await context.newPage();
  const pongs=new Set();
  page.on('websocket',socket=>socket.on('framereceived',({payload})=>{
    const frame=JSON.parse(String(payload));
    if(frame.type==='pong')pongs.add(frame.nonce);
  }));
  const base='http://127.0.0.1:'+server.address().port;
  const expectModel=async id=>{try{await page.waitForFunction(expected=>document.querySelector('#agent-name')?.textContent===expected,id,{timeout:5000});}catch{throw Error(JSON.stringify({expected:id,actual:await page.locator('#agent-name').textContent(),path:new URL(page.url()).pathname,frames:frames.slice(-20),errors}));}};
  await page.clock.install();
  await page.goto(base);await page.locator('#session-list [data-session-id="a"]').click();await expectModel('gpt-6.1-sol');
  await page.locator('#session-list [data-session-id="b"]').click();await expectModel('gpt-6-luna');
  holdModels=true;await page.locator('#session-list [data-session-id="a"]').click();await expectModel('gpt-6.1-sol');
  await page.waitForFunction(()=>document.querySelector('#send')?.title==='发送');
  if(!await page.locator('#agent-model-row').isDisabled())throw Error('Cached model enabled a missing authoritative catalog');
  holdModels=false;
  for(const ws of wsServer.clients)if(ws.taskId==='a'&&ws.readyState===1)ws.send(JSON.stringify(modelFrame('a')));
  await page.locator('#session-list [data-session-id="a"] .more').click();
  await page.getByRole('button',{name:'Fork（分叉）',exact:true}).click();
  const fork=once(server,'fixture-fork');await page.locator('#fork-confirm').click();await fork;
  const count=connections;
  const ping=once(server,'fixture-ping');await page.clock.runFor(16000);
  const [nonce]=await ping;
  // The server send event does not mean Chromium has received the pong.
  // Let real I/O finish before jumping past the virtual heartbeat deadline.
  for(let i=0;i<100&&!pongs.has(nonce);i++)await new Promise(resolve=>setTimeout(resolve,20));
  if(!pongs.has(nonce))throw Error('Matching heartbeat reply did not reach Chromium');
  await page.clock.runFor(10000);
  if(connections!==count)throw Error('Heartbeat interrupted a healthy Fork');
  if(!await page.locator('#send').isDisabled())throw Error('Fork operation lock was lost');
  forkResponse.writeHead(400,{'content-type':'application/json'});forkResponse.end(JSON.stringify({error:'synthetic rejected fork'}));forkResponse=null;
  await page.clock.runFor(100);await page.locator('#fork-cancel').click();
  await page.locator('#prompt').fill('Synthetic preserved draft');
  holdPong=true;await page.clock.runFor(15000);await page.clock.runFor(11000);
  await page.clock.runFor(2000);
  if(connections<=count)throw Error('Silent transport did not reconnect');
  if(await page.locator('#prompt').inputValue()!=='Synthetic preserved draft')throw Error('Reconnect lost draft');
  holdPong=false;
  await page.locator('#prompt').fill('Synthetic lost acknowledgement');
  await page.locator('#send').click();
  await page.waitForFunction(()=>document.querySelector('#prompt')?.value==='');
  await page.clock.runFor(2500);
  await page.waitForFunction(()=>!document.querySelector('#prompt')?.disabled);
  for(let attempt=0;!receiptReads&&attempt<50;attempt++)await new Promise(resolve=>setTimeout(resolve,50));
  if(!receiptReads)throw Error('The browser Worker did not fetch the accepted prompt receipt');
  await page.clock.runFor(22000);
  if(await page.getByText('请求交付状态尚不确定',{exact:false}).count())throw Error('A durable Host acceptance still showed a resend recovery card');
  if(frames.filter(frame=>frame.type==='prompt').length!==1)throw Error('Lost acknowledgement replayed a prompt');
  const receipt=page.locator('#prompt-receipt');
  await page.getByText('Host 已收到',{exact:true}).waitFor({timeout:3000});
  const activeSocket=[...wsServer.clients].find(ws=>ws.taskId==='a'&&ws.readyState===1);
  if(!activeSocket)throw Error('No reopened task socket');
  const nativeReceipt={v:1,type:'native_prompt_accepted',sessionId:'a',bindingEpoch:'binding-a'};
  activeSocket.send(JSON.stringify({...nativeReceipt,requestId:'other-request'}));
  await page.clock.runFor(100);
  if((await receipt.textContent())!=='Host 已收到')throw Error('Unrelated native receipt changed the status');
  activeSocket.send(JSON.stringify({...nativeReceipt,requestId:lostPromptId}));
  await page.getByText('Codex 已接收',{exact:true}).waitFor({timeout:3000});
  const peer=await context.newPage();
  await peer.goto(base+'/conversations/a');
  await peer.locator('#thread').filter({hasText:'Synthetic history a'}).waitFor();
  await peer.locator('#prompt').fill('Independent tab draft');
  await page.bringToFront();
  await page.evaluate(()=>{window.dispatchEvent(new Event('pageshow'));document.dispatchEvent(new Event('resume'));});
  await page.clock.runFor(2000);
  if(frames.filter(frame=>frame.type==='prompt').length!==1)throw Error('A second viewer or wake event replayed a command');
  if(await peer.locator('#prompt').inputValue()!=='Independent tab draft')throw Error('Wake changed a different tab draft');
  await peer.close();
  if(errors.length)throw Error(JSON.stringify(errors));
  const result={pass:true,transport:'synthetic HTTP/WS',browser:browser.version(),cachedCatalogLocked:true,forkSurvivesHeartbeat:true,silenceReconnects:true,draftPreserved:true,workerReceiptConfirmed:true,nativeAdmissionSeparated:true,twoTabWakeNoReplay:true,errors};
  await writeFile(join(evidence,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify({...result,evidence}));
}finally{
  await browser?.close();for(const ws of wsServer.clients)ws.terminate();await new Promise(resolve=>wsServer.close(resolve));
  forkResponse?.destroy();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
}
