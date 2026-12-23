// Actual Browser/Web/Host with synthetic Pi RPC; no model or production task.
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';import {join,resolve} from 'node:path';import {homedir} from 'node:os';import {chromium} from 'playwright';
import {HostServer} from '../dist/src/host/server.js';import {WebServer} from '../dist/src/web/server.js';import {Workspaces} from '../dist/src/host/workspaces.js';import {RpcPiSessionFactory} from '../dist/src/host/pi-adapter.js';
const evidence=process.env.EVIDENCE_DIR||join(homedir(),'.cache/pi-coffee/verify/recent-'+Date.now());await mkdir(evidence,{recursive:true});const root=await mkdtemp(join(evidence,'fixture-'));
const workspaces=new Workspaces(join(root,'projects'));await workspaces.createChatConversation('a');await workspaces.createChatConversation('b');
const factory=new RpcPiSessionFactory({cwd:root,sessionDir:join(root,'sessions'),cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),cwdForSession:async id=>(await workspaces.lookup(id)).cwd});
const longReply='LATEST_A '+ '测'.repeat(5549)+'\n\n**END_OF_REPLY**';
const olderReply='EARLY_REPLY '+ '测'.repeat(4500)+'\n\n**END_EARLY**';
const hugeReply='HUGE_REPLY '+ '文'.repeat(45000)+'\nHUGE_END';
// A second conversation has several long messages in one native page.
// Use synthetic mixed-language text throughout, including Unicode at boundaries.
const series=Array.from({length:5},(_,i)=>({
 kind:'assistant',id:'b-'+i,sourceMessageKey:'native-message:b-'+i,
 text:'REPLY_'+i+' '+ '消息🌱 ok '.repeat(820+i*90)+'\n\n**TAIL_'+i+'**'
}));
const lastPage=Array.from({length:91},(_,i)=>({
 kind:'assistant',id:'a-'+i,text:i===90?longReply:i===50?olderReply:i===49?hugeReply:'OLDER_A_'+i
}));
let completeReads=0;
const sessions=new Map(),create=factory.create.bind(factory);
factory.create=async options=>{
 const s=await create(options);sessions.set(options.sessionId,s);
 const original=s.getHistory.bind(s);s.getHistory=async()=>{completeReads++;return original();};
 s.getHistoryBinding=()=>options.sessionId;
 s.getHistoryPage=async cursor=>({
  entries:options.sessionId==='b'?[...series,{kind:'assistant',id:'b',text:'LATEST_B'}]:
    cursor?[{kind:'user',id:'oldest',text:'OLDEST_A'}]:lastPage,
  leafId:'unused',olderCursor:options.sessionId==='a'&&!cursor?'native-next':null,coverage:'recent'
 });
 return s;
};
const host=new HostServer({port:0,token:'fixture',factory,workspaces});await host.start();const web=new WebServer({port:0,hostUrl:`ws://127.0.0.1:${host.address().port}/host`,hostToken:'fixture',allowUnauthenticated:true,defaultUser:'fixture'});await web.start();
let browser,release;const errors=[],commands=[];const assert=(value,message)=>{if(!value)throw Error(message);};
try{
 browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});const page=await browser.newPage({viewport:{width:1280,height:900}});page.setDefaultTimeout(6000);page.on('pageerror',e=>errors.push(e.message));page.on('websocket',ws=>ws.on('framesent',({payload})=>commands.push(JSON.parse(String(payload)).type)));
 page.on('download',()=>errors.push('Viewing history unexpectedly started a download'));
 await page.goto('http://127.0.0.1:'+web.address().port);await page.locator('.login-coffee').waitFor({state:'hidden',timeout:5000});await page.locator('[data-session-id="a"] .session-main').click();await page.locator('#thread').filter({hasText:'LATEST_A'}).waitFor();assert(completeReads===0,'Open loaded complete native history');
 const scroller = page.locator('#scroller');
 await scroller.evaluate(node => { node.scrollTop = (node.scrollHeight - node.clientHeight) / 2; });
 await page.waitForFunction(() => {
   const node = document.querySelector('#scroller');
   return node.scrollTop > 100 && node.scrollHeight - node.clientHeight - node.scrollTop > 100;
 });
 const earlier=Promise.withResolvers();
 await page.route(/\/api\/conversations\/b\/recent-content\?/,async route=>{
  const response=await route.fetch();
  if((await response.json()).entry.id==='b-2')await earlier.promise;
  await route.fulfill({response});
 });
 await page.locator('[data-session-id="b"] .session-main').click();
 await page.locator('#thread').filter({hasText:'LATEST_B'}).waitFor();
 await page.locator('#prompt').fill('draft while reading');
 for(let i=series.length-1;i>=0;i--){
   const row=page.locator('#thread .msg.assistant').filter({hasText:'REPLY_'+i+' '});
   if(i===2){
    // The preceding preview is just above a reader who has stopped scrolling.
    // Its eventual growth must not move the line being read.
    await row.scrollIntoViewIfNeeded();
    await row.locator('.recent-content:disabled').waitFor();
    const reading=page.locator('#thread .msg.assistant').filter({hasText:'REPLY_3 '});
    await reading.evaluate(n=>{
     const scroller=document.querySelector('#scroller');
     scroller.scrollTop+=n.getBoundingClientRect().top-scroller.getBoundingClientRect().top+24;
    });
    const top=()=>reading.evaluate(n=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(n.getBoundingClientRect().top)))));
    const before=await top();
    earlier.resolve();
    await row.locator('strong').filter({hasText:'TAIL_2'}).waitFor();
    assert(Math.abs(await top()-before)<2,'Earlier original shifted the reading position');
   }else await row.scrollIntoViewIfNeeded();
   await row.locator('strong').filter({hasText:'TAIL_'+i}).waitFor();
   assert(await row.locator('.body').evaluate((n,expected)=>n.textContent.replace(/\s/g,'')===expected.replace(/[\s*]/g,''),series[i].text),'Middle or end of reply lost');
 }
 assert(await page.locator('#prompt').inputValue()==='draft while reading','Reading long originals replaced an active draft');
 assert(completeReads===0,'Loading individual replies requested a full native history');
 await page.unroute(/\/api\/conversations\/b\/recent-content\?/);

 await page.locator('[data-session-id="a"] .session-main').click();
 await page.locator('#thread').filter({hasText:'LATEST_A'}).waitFor();
 const downloads=await page.getByRole('button',{name:'下载完整内容',exact:true}).count();
 assert(!downloads,'Long answer cut off on reopen: only a JSON download is offered');
 await page.locator('#thread strong').filter({hasText:'END_OF_REPLY'}).first().waitFor();
 await page.waitForFunction(() => {
   const node = document.querySelector('#scroller');
   return node.scrollHeight > node.clientHeight && node.scrollHeight - node.clientHeight - node.scrollTop <= 2;
 });
 // Late content growth (for example, a decoded image) follows the new tail.
 await page.locator('#thread').evaluate(node => {
   const image = document.createElement('div');
   image.id = 'late-image';
   image.style.height = '300px';
   node.append(image);
 });
 await page.waitForFunction(() => {
   const node = document.querySelector('#scroller');
   return node.scrollHeight - node.clientHeight - node.scrollTop <= 2;
 });
 await page.locator('#late-image').evaluate(node => node.remove());
 await page.getByRole('button',{name:'加载更早记录',exact:true}).click();await page.locator('.recent-history-pages').filter({hasText:'OLDER_A_11'}).waitFor();assert(await page.locator('.recent-history-pages .msg').count()<=40,'Unbounded older DOM');
 const oldAnswer=page.locator('.recent-history-pages .msg.assistant').filter({hasText:'EARLY_REPLY'});
 await oldAnswer.scrollIntoViewIfNeeded();
 await oldAnswer.locator('strong').filter({hasText:'END_EARLY'}).waitFor();
 const huge=page.locator('.recent-history-pages .msg.assistant').filter({hasText:'HUGE_REPLY'});
 await huge.scrollIntoViewIfNeeded();
 const expand=huge.getByRole('button',{name:'展开全文',exact:true});
 await expand.waitFor();
 await page.mouse.move(0,0);
 await page.waitForTimeout(250);
 assert(await expand.evaluate(button=>getComputedStyle(button.parentElement).opacity!=='0'),'Manual reading control hidden until hover');
 await expand.click();
 const body=page.locator('.recent-history-pages .bounded-text-content').filter({hasText:'HUGE_END'});
 await body.waitFor();
 assert(await body.evaluate(n=>new TextEncoder().encode(n.textContent).length<=8192),'Large entry was mounted without a bound');
 await page.locator('.recent-history-pages [data-text-page="first"]').click();
 await page.locator('.recent-history-pages .bounded-text-content').filter({hasText:'HUGE_REPLY'}).waitFor();
 // The sidebar can report a reserved prompt before Pi has started it.
 // Establish the native precondition, then verify the same running instance
 // after navigation. Never retry the input to satisfy this precondition.
 const live=sessions.get('a');
 const started=Promise.withResolvers();
 const unsubscribe=live.onEvent(event=>{if(event.type==='agent_start')started.resolve();});
 const timer=setTimeout(()=>started.reject(Error('Pi did not start the held prompt')),12000);
 try{
  await page.locator('#prompt').fill('hold: synthetic live task');
  await page.locator('#send:not([disabled])').click();
  await started.promise;
 }finally{clearTimeout(timer);unsubscribe();}
 assert((await live.getState()).isStreaming,'Pi was not running before browsing');
 await page.locator('[data-session-id="a"] .sidebar-running-cat').waitFor();
 assert(await page.locator('#thread').innerText().then(x=>x.includes('LATEST_A')&&x.includes('OLDER_A_11')),'Older view replaced the live latest area');
 const gate=new Promise(r=>release=r);let pending=false;await page.route(/\/api\/conversations\/a\/recent-page\?/,async route=>{pending=true;await gate;await route.continue().catch(()=>{});});
 await page.getByRole('button',{name:'加载更早记录',exact:true}).click();for(let i=0;i<100&&!pending;i++)await page.waitForTimeout(10);assert(pending,'Delayed read did not start');await page.locator('[data-session-id="b"] .session-main').click();await page.locator('#thread').filter({hasText:'LATEST_B'}).waitFor();release();await page.waitForTimeout(150);assert(!await page.locator('#thread').innerText().then(x=>x.includes('OLDER_A')),'Late page repainted another conversation');
 assert(sessions.get('a')===live,'Browsing replaced the original native session');
 assert((await sessions.get('a').getState()).isStreaming,'Browsing interrupted native task');assert(!commands.includes('abort'),'Browsing sent abort');assert(commands.filter(type=>type==='prompt').length===1,'Browsing replayed an input');assert(errors.length===0,JSON.stringify(errors));
 const result={pass:true,returnToLatest:true,recentOpenWithoutCompleteRead:true,boundedOlderPage:true,inlineOriginal:true,seriesRead:series.length,draftPreserved:true,nativeStartObserved:true,liveLatestRetained:true,lateResponseFenced:true,noAbort:true,errors};await writeFile(join(evidence,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}catch(error){console.error(error);process.exitCode=1;}
finally{release?.();await browser?.close();await web.close();await host.close();await rm(root,{recursive:true,force:true});}
