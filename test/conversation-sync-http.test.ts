import {afterEach,describe,expect,it,vi} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {HostServer} from '../src/host/server.js';
import {HostSession} from '../src/host/session.js';
import {WebServer} from '../src/web/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {ConversationIndex} from '../src/host/conversation-index.js';
const roots:string[]=[];const servers:any[]=[];
afterEach(async()=>{for(const server of servers.splice(0).reverse())await server.close();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function root(){const path=await mkdtemp(join(tmpdir(),'conversation-sync-'));roots.push(path);return path;}
function fake() {
 const listeners=new Set<(event:any)=>void>();const state={isStreaming:false,messageCount:0};
 const session:any={getState:async()=>({...state}),getHistory:vi.fn(async()=>({entries:[],leafId:null})),onEvent:(listener:any)=>{listeners.add(listener);return()=>listeners.delete(listener);},stop:vi.fn(async()=>{}),abort:vi.fn(async()=>{}),backgroundState:async()=>({known:true,active:0}),emit:(event:any)=>{if(event.type==='run_started')state.isStreaming=true;if(event.type==='run_completed')state.isStreaming=false;for(const listener of listeners)listener(event);}};
 session.prompt=vi.fn(async()=>{session.emit({type:'run_started',runId:'native-turn'});});session.steer=vi.fn(async()=>{});
 const factory:any={create:vi.fn(async()=>session),list:vi.fn(async()=>[]),delete:vi.fn(async()=>true),capabilities:async()=>({followUp:true})};return {session,factory};
}
async function socket(host:HostServer,user?:string){const ws=new WebSocket(`ws://127.0.0.1:${host.address().port}/host`,{headers:{authorization:'Bearer secret',...(user?{'x-pi-coffee-user':user}:{})}});const frames:any[]=[];ws.on('message',data=>frames.push(JSON.parse(data.toString())));await once(ws,'open');return {ws,frames};}
async function primeV2(host:HostServer,factory:any,entries:any[]=[],binding='verified'){
 factory.readHistory=async()=>({history:{entries,leafId:entries.at(-1)?.id??null},binding,sourceGeneration:'generation',sourceFreshness:'current',checkedAt:new Date().toISOString()});
 // This is fixture initialization, not a latency assertion. Use the suite's
 // bounded polling budget on slow shared runners and show transport failures.
 await expect.poll(async()=>{
  const response=await fetch(`http://127.0.0.1:${host.address().port}/api/conversations/c/page`,{headers:{authorization:'Bearer secret'}});
  const page=await response.json();
  return {status:response.status,freshness:page.sourceFreshness};
 },{timeout:Math.max(3000,Math.min(60000,Number(process.env.PI_COFFEE_TEST_TIMEOUT_MS)||3000))})
   .toEqual({status:200,freshness:'current'});
}
describe('read-only sync seam',()=>{
 it('preserves explicit file references in a bounded authoritative answer page',async()=>{
  const {factory}=fake(),host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:await root()});
  servers.push(host);await host.start();
  const text='x'.repeat(8180)+' [original](../artifacts/report.zip)\n'+'y'.repeat(15000);
  await primeV2(host,factory,[{id:'answer',kind:'assistant',text}]);
  const r=await fetch('http://127.0.0.1:'+host.address().port+'/api/conversations/c/page',{headers:{authorization:'Bearer secret'}});
  const [entry]=(await r.json()).entries;
  expect(entry.contentTruncated).toBe(true);expect(entry.text).not.toContain('report.zip');
  expect(entry.fileReferences).toContainEqual({path:'../artifacts/report.zip',label:'original',image:false});
 });
 it('serves compact dialogue pages and contiguous payload-free tool changes, while detailed retains evidence',async()=>{
  const {factory,session}=fake(),host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:await root()});servers.push(host);await host.start();
  const entries=[{id:'answer',kind:'assistant',text:'RESULT'},...Array.from({length:60},(_,i)=>({id:'tool-'+i,kind:'tool',name:'bash',args:{command:'PRIVATE_COMMAND'},result:'PRIVATE_OUTPUT'}))];
  await primeV2(host,factory,entries);
  const read=async(path:string)=>{const response=await fetch(`http://127.0.0.1:${host.address().port}/api/conversations/c/${path}`,{headers:{authorization:'Bearer secret'}});expect(response.status).toBe(200);return response.json();};
  const compact=await read('page?displayMode=compact');
  expect(compact.entries.map((entry:any)=>entry.id)).toEqual(['answer']);
  expect(JSON.stringify(compact)).not.toContain('PRIVATE_');
  expect((await read('page?displayMode=detailed')).entries.some((entry:any)=>entry.kind==='tool')).toBe(true);
  const {ws,frames}=await socket(host);ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',syncProtocol:2,displayMode:'compact'}));
  try{
   await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true));
   expect(JSON.stringify(frames.find(f=>f.type==='history'))).not.toContain('PRIVATE_');
   session.emit({type:'tool_update',id:'new-tool',name:'bash',result:'SECRET_LIVE_OUTPUT'});
   await vi.waitFor(()=>expect(frames.some(f=>f.type==='sync_changed')).toBe(true));
   const changes=await read(`changes?displayMode=compact&bindingEpoch=${compact.bindingEpoch}&afterRevision=${compact.baseRevision}`);
   expect(BigInt(changes.throughRevision)).toBeGreaterThan(BigInt(compact.baseRevision));
   expect(JSON.stringify(changes)).not.toContain('SECRET_LIVE_OUTPUT');
   expect(changes.operations.at(-1).type).toBe('setMetadata');
   session.emit({type:'tool_update',id:'new-tool',name:'bash',result:'PRIVATE_ERROR',isError:true});
   await vi.waitFor(async()=>{const failure=await read(`changes?displayMode=compact&bindingEpoch=${compact.bindingEpoch}&afterRevision=${changes.throughRevision}`);expect(BigInt(failure.throughRevision)).toBeGreaterThan(BigInt(changes.throughRevision));expect(failure.operations.every((op:any)=>op.type==='setMetadata'&&Object.keys(op.payload).length===0)).toBe(true);expect(JSON.stringify(failure)).not.toContain('PRIVATE_ERROR');});
  }finally{if(ws.readyState!==WebSocket.CLOSED){ws.close();await once(ws,'close');}}
 });
 it('switches a running legacy view to detailed without restarting execution or losing interactive events',async()=>{
  const {factory,session}=fake();session.getHistory.mockResolvedValue({entries:[{id:'u',kind:'user',text:'MAKE SCRIPT'},{id:'t',kind:'tool',name:'bash',args:{command:'RAW_COMMAND'},result:'RAW_OUTPUT'},{id:'a',kind:'assistant',text:'```bash\necho result\n```'}],leafId:'a'});
  const host=new HostServer({port:0,token:'secret',factory});servers.push(host);await host.start();const {ws,frames}=await socket(host);
  ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',displayMode:'compact'}));
  try{
   await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true));expect(JSON.stringify(frames)).not.toContain('RAW_');
   session.emit({type:'run_started',runId:'run'});session.emit({type:'tool_execution_update',toolCallId:'t',partialResult:{content:[{type:'text',text:'RAW_LIVE'}]}});
   session.emit({type:'tool_execution_end',toolCallId:'t',isError:true,result:{content:[{type:'text',text:'RAW_FAILURE'}]}});
   session.emit({type:'error',message:'Agent connection failed'});
   session.emit({type:'extension_ui_request',id:'question',method:'select',title:'Choose',options:['A','B']});
   await vi.waitFor(()=>expect(frames.some(f=>f.event?.id==='question')).toBe(true));expect(JSON.stringify(frames)).not.toContain('RAW_LIVE');expect(JSON.stringify(frames)).not.toContain('RAW_FAILURE');expect(frames.some(f=>f.event?.type==='display_notice')).toBe(false);expect(frames.some(f=>f.event?.message==='Agent connection failed')).toBe(true);
   ws.send(JSON.stringify({v:1,type:'set_display_mode',mode:'detailed',requestId:'display-1'}));
   await vi.waitFor(()=>expect(frames.some(f=>f.type==='ack'&&f.requestId==='display-1')).toBe(true));
   expect(frames.filter(f=>f.type==='history').at(-1).entries.some((entry:any)=>entry.result==='RAW_OUTPUT')).toBe(true);
   expect(factory.create).toHaveBeenCalledTimes(1);expect(session.stop).not.toHaveBeenCalled();expect(session.abort).not.toHaveBeenCalled();
   expect(session.prompt).not.toHaveBeenCalled();
  }finally{if(ws.readyState!==WebSocket.CLOSED){ws.close();await once(ws,'close');}}
 });
 it('rejects invalid projection and cross-mode cursors while hiding failed tools only in compact mode',async()=>{
  const {factory}=fake(),host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:await root()});servers.push(host);await host.start();
  await primeV2(host,factory,[...Array.from({length:45},(_,i)=>({id:'a-'+i,kind:'assistant',text:'answer '+i})),{id:'error',kind:'tool',name:'bash',isError:true,result:'PRIVATE_ERROR_BODY'}]);
  const read=(path:string)=>fetch(`http://127.0.0.1:${host.address().port}/api/conversations/c/${path}`,{headers:{authorization:'Bearer secret'}});
  expect((await read('page?displayMode=typo')).status).toBe(400);
  const compact=await (await read('page?displayMode=compact')).json();expect(compact.entries.every((entry:any)=>entry.kind==='assistant')).toBe(true);const detailed=await (await read('page?displayMode=detailed')).json();expect(detailed.entries.at(-1)).toMatchObject({kind:'tool',isError:true,result:'PRIVATE_ERROR_BODY'});expect(JSON.stringify(compact)).not.toContain('PRIVATE_ERROR_BODY');
  expect((await read('page?displayMode=detailed&cursor='+encodeURIComponent(compact.olderCursor))).status).toBe(409);
  expect((await read(`content?displayMode=compact&entityId=error&entityRevision=1&bindingEpoch=${compact.bindingEpoch}`)).status).toBe(400);
 });
 it('keeps Pi answer deltas without transmitting embedded tool arguments or reasoning',async()=>{
  const {factory,session}=fake();const host=new HostServer({port:0,token:'secret',factory});servers.push(host);await host.start();const {ws,frames}=await socket(host);ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',displayMode:'compact'}));
  try{await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true));
   const message={role:'assistant',content:[{type:'text',text:'PUBLIC_ANSWER'},{type:'toolCall',name:'bash',arguments:{command:'PRIVATE_COMMAND'}},{type:'thinking',thinking:'PRIVATE_REASONING'}]};
   session.emit({type:'message_update',message,assistantMessageEvent:{type:'text_delta',delta:'PUBLIC_ANSWER',partial:message}});
   await vi.waitFor(()=>expect(JSON.stringify(frames)).toContain('PUBLIC_ANSWER'));expect(JSON.stringify(frames)).not.toContain('PRIVATE_');
  }finally{if(ws.readyState!==WebSocket.CLOSED){ws.close();await once(ws,'close');}}
 });
 it('keeps prompt delivery independent of a stalled display read and discards its timed-out result',async()=>{
  const {factory,session}=fake();let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});let reads=0;
  session.getHistory.mockImplementation(async()=>{if(++reads>1)await gate;return {entries:[],leafId:null};});
  const host=new HostServer({port:0,token:'secret',factory,metadataTimeoutMs:40});servers.push(host);await host.start();const {ws,frames}=await socket(host);
  ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',displayMode:'compact'}));
  try{
   await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true));
   ws.send(JSON.stringify({v:1,type:'set_display_mode',mode:'detailed',requestId:'display-1'}));await vi.waitFor(()=>expect(reads).toBe(2));
   ws.send(JSON.stringify({v:1,type:'set_display_mode',mode:'compact',requestId:'display-2'}));
   ws.send(JSON.stringify({v:1,type:'prompt',text:'deliver while reading',requestId:'prompt-1'}));
   await vi.waitFor(()=>expect(session.prompt).toHaveBeenCalledTimes(1));
   expect(frames.some(f=>f.type==='ack'&&f.requestId==='prompt-1')).toBe(true);
   await vi.waitFor(()=>expect(frames.some(f=>f.code==='display_read_timeout'&&f.requestId==='display-1')).toBe(true));
   expect(frames.some(f=>f.code==='display_busy'&&f.requestId==='display-2')).toBe(true);expect(reads).toBe(2);
   release();await new Promise(resolve=>setTimeout(resolve,20));
   expect(frames.filter(f=>f.type==='history')).toHaveLength(1);
   expect(frames.some(f=>f.type==='ack'&&f.requestId==='display-1')).toBe(false);
   ws.send(JSON.stringify({v:1,type:'set_display_mode',mode:'compact',requestId:'display-3'}));
   await vi.waitFor(()=>expect(frames.some(f=>f.type==='ack'&&f.requestId==='display-3')).toBe(true));
  }finally{release();if(ws.readyState!==WebSocket.CLOSED){ws.close();await once(ws,'close');}}
 });
 it('does not replace live dialogue with a display snapshot captured before a new event',async()=>{
  const {factory,session}=fake();let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});let reads=0;
  session.getHistory.mockImplementation(async()=>{if(++reads>1)await gate;return {entries:[],leafId:null};});
  const host=new HostServer({port:0,token:'secret',factory,metadataTimeoutMs:5000});servers.push(host);await host.start();const {ws,frames}=await socket(host);
  ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',displayMode:'compact'}));
  try{
   await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true));
   ws.send(JSON.stringify({v:1,type:'set_display_mode',mode:'detailed',requestId:'display-race'}));await vi.waitFor(()=>expect(reads).toBe(2));
   session.emit({type:'message_delta',id:'live',delta:'New live answer'});
   await vi.waitFor(()=>expect(frames.some(f=>f.event?.delta==='New live answer')).toBe(true));release();
   await vi.waitFor(()=>expect(frames.some(f=>f.code==='display_stale'&&f.requestId==='display-race')).toBe(true));
   expect(frames.filter(f=>f.type==='history')).toHaveLength(1);
  }finally{release();if(ws.readyState!==WebSocket.CLOSED){ws.close();await once(ws,'close');}}
 });
 it('rejects an unavailable explicit conversation instead of creating a native session',async()=>{
  const {factory}=fake();const workspaces=new Workspaces(await root());
  const host=new HostServer({port:0,token:'secret',factory,workspaces});servers.push(host);await host.start();
  const {ws,frames}=await socket(host);ws.send(JSON.stringify({v:1,type:'open',sessionId:'missing',nativeProtocol:1,syncProtocol:2}));
  try{await vi.waitFor(()=>expect(frames.some(f=>f.type==='error')).toBe(true));expect(factory.create).not.toHaveBeenCalled();}
  finally{ws.close();await once(ws,'close');}
 });
 it('rechecks freshness after native connection startup yields to a source audit',async()=>{
  const {factory,session}=fake();const dir=await root();
  const host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:dir});servers.push(host);await host.start();
  await primeV2(host,factory,[{id:'old',kind:'assistant',text:'OLDER_REPLY'}]);
  factory.create=async()=>{
   factory.readHistory=async()=>({history:{entries:[],leafId:null},binding:'verified',sourceFreshness:'unknown'});
   await vi.waitFor(async()=>{
    const response=await fetch(`http://127.0.0.1:${host.address().port}/api/conversations/c/page`,{headers:{authorization:'Bearer secret'}});
    expect((await response.json()).sourceFreshness).toBe('unknown');
   },{timeout:3000});return session;
  };
  session.getHistory.mockResolvedValue({entries:[{id:'new',kind:'assistant',text:'LATEST_NATIVE_REPLY'}],leafId:'new'});
  const {ws,frames}=await socket(host);ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',syncProtocol:2}));
  try{await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true),{timeout:4000});
   expect(frames.find(f=>f.type==='history').entries.some((entry:any)=>entry.text==='LATEST_NATIVE_REPLY')).toBe(true);
  }finally{if(ws.readyState!==WebSocket.CLOSED){ws.close();await once(ws,'close');}}
 });

 it('does not serve an old verified index as current history when native audit is now unsupported',async()=>{
  const dir=await root(),{factory,session}=fake();
  const old={id:'old',kind:'assistant',text:'OLDER_REPLY'},latest={id:'latest',kind:'assistant',text:'LATEST_NATIVE_REPLY'};
  const index=new ConversationIndex({root:dir,userScope:'',factory,auditIntervalMs:0});
  await index.reconcile('b',[old],{binding:'native-b',checkedAt:new Date().toISOString(),sourceFreshness:'current'});await index.close();
  factory.readHistory=async()=>({history:{entries:[],leafId:null},binding:'native-b',sourceFreshness:'unknown',sourceGeneration:'unknown'});
  session.getHistory.mockResolvedValue({entries:[old,latest],leafId:'latest'});
  const host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:dir});servers.push(host);await host.start();
  const {ws,frames}=await socket(host);ws.send(JSON.stringify({v:1,type:'open',sessionId:'b',syncProtocol:2}));
  try{await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true));
   expect(frames.find(f=>f.type==='history').entries.some((entry:any)=>entry.text==='LATEST_NATIVE_REPLY')).toBe(true);
  }finally{if(ws.readyState!==WebSocket.CLOSED){ws.close();await once(ws,'close');}}
 });

 it('authenticates every HTTP read and forwards only the verified user, preserving query strings',async()=>{
  const factories:any={};const host=new HostServer({port:0,token:'secret',requireUser:true,factory:fake().factory,conversationIndexRoot:await root(),scopeForUser:async user=>{const f=fake().factory;f.readHistory=async()=>({history:{entries:[{id:'native',kind:'assistant',text:'private '+user}],leafId:'native'},binding:user,sourceGeneration:'1',sourceFreshness:'current',checkedAt:new Date().toISOString()});factories[user]=f;return {factory:f};}});servers.push(host);await host.start();
  const web=new WebServer({port:0,hostUrl:`ws://127.0.0.1:${host.address().port}/host`,hostToken:'secret',auth:{handle:async()=>false,principalOf:(req:any)=>req.headers.cookie?{user:req.headers.cookie}:undefined} as any});servers.push(web);await web.start();
  const base=`http://127.0.0.1:${web.address().port}/api/conversations/c`;
  expect((await fetch(base+'/meta')).status).toBe(401);
  for(const user of ['alice','bob']){await fetch(base+'/meta',{headers:{cookie:user,'x-pi-coffee-user':'mallory'}});await vi.waitFor(async()=>{const response=await fetch(base+'/page?limitBytes=2048',{headers:{cookie:user}});expect(response.status).toBe(200);const page=await response.json();expect(page.userScope).toBe(user);expect(page.entries[0]?.text).toBe('private '+user);expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(2048);});expect(factories[user].create).not.toHaveBeenCalled();expect(factories[user].list).not.toHaveBeenCalled();}
  expect(factories.mallory).toBeUndefined();
  expect((await fetch(`http://127.0.0.1:${host.address().port}/api/conversations/c/meta`)).status).toBe(401);
 });
 it('v2 open never calls full-history RPC and publishes only bounded committed body hints',async()=>{
  const dir=await root(),{factory,session}=fake();session.getHistory.mockImplementation(()=>new Promise(()=>{}));
  const index=new ConversationIndex({root:dir,userScope:'',factory,auditIntervalMs:0});await index.reconcile('c',Array.from({length:100},(_,i)=>({id:'m'+i,kind:'assistant',text:'a'.repeat(225000)})),{checkedAt:new Date().toISOString(),sourceFreshness:'current'});await index.close();
  const host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:dir});servers.push(host);await host.start();await primeV2(host,factory,Array.from({length:100},(_,i)=>({id:'m'+i,kind:'assistant',text:'a'.repeat(225000)})));const {ws,frames}=await socket(host);ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',syncProtocol:2}));await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true));
  const history=frames.find(f=>f.type==='history');expect(history).toMatchObject({syncProtocol:2,sourceFreshness:'current'});expect(history.entries.length).toBeLessThanOrEqual(40);expect(Buffer.byteLength(JSON.stringify(history))).toBeLessThanOrEqual(65536);expect(session.getHistory).not.toHaveBeenCalled();
  session.emit({type:'run_started',runId:'r'});session.emit({type:'message_delta',id:'new',delta:'hello'});session.emit({type:'tool_update',id:'tool',name:'tool',args:{},result:'large'.repeat(10000)});
  await vi.waitFor(()=>expect(frames.filter(f=>f.type==='sync_changed').length).toBeGreaterThanOrEqual(3));expect(frames.some(f=>f.type==='event'&&['message_delta','tool_update'].includes(f.event.type))).toBe(false);
  session.emit({type:'message_start',message:{role:'user',content:[{type:'text',text:'Pi user before settle'}]}});
  session.emit({type:'tool_execution_start',toolCallId:'pi-tool',toolName:'read',args:{path:'README.md'}});
  session.emit({type:'tool_execution_update',toolCallId:'pi-tool',partialResult:{content:[{type:'text',text:'Pi tool before settle'}]}});
  await vi.waitFor(async()=>{const page=await (await fetch(`http://127.0.0.1:${host.address().port}/api/conversations/c/page`,{headers:{authorization:'Bearer secret'}})).json();expect(page.runState).toBe('running');expect(page.entries.some(e=>e.kind==='user'&&e.text==='Pi user before settle')).toBe(true);expect(page.entries.find(e=>e.id==='pi-tool')?.result).toBe('Pi tool before settle');});
  const hint=frames.filter(f=>f.type==='sync_changed').at(-1);const response=await fetch(`http://127.0.0.1:${host.address().port}/api/conversations/c/changes?bindingEpoch=${hint.bindingEpoch}&afterRevision=${history.baseRevision}`,{headers:{authorization:'Bearer secret'}});const changes=await response.json();expect(BigInt(changes.headRevision)).toBeGreaterThanOrEqual(BigInt(hint.headRevision));expect(changes.operations.some(o=>o.entityId==='new')).toBe(true);
  const contentBase=`http://127.0.0.1:${host.address().port}/api/conversations/c/content?entityId=new&entityRevision=1`;
  const wrongEpoch=await fetch(contentBase+'&bindingEpoch=wrong',{headers:{authorization:'Bearer secret'}});expect(wrongEpoch.status).toBe(409);expect(await wrongEpoch.json()).not.toHaveProperty('text');
  const wrongRevision=await fetch(contentBase+`0&bindingEpoch=${hint.bindingEpoch}`,{headers:{authorization:'Bearer secret'}});expect(wrongRevision.status).toBe(409);expect(await wrongRevision.json()).not.toHaveProperty('text');
  ws.close();await once(ws,'close');expect(session.abort).not.toHaveBeenCalled();expect(session.stop).not.toHaveBeenCalled();
 });
 it('fences v2 commands and keeps command receipts after disconnect without redelivery',async()=>{
  const {factory,session}=fake();const dir=await root();const seed=new ConversationIndex({root:dir,userScope:'',factory,auditIntervalMs:0});await seed.reconcile('c',[],{checkedAt:new Date().toISOString(),sourceFreshness:'current'});await seed.close();const host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:dir});servers.push(host);await host.start();await primeV2(host,factory);const {ws,frames}=await socket(host);ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',syncProtocol:2}));await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true));const epoch=frames.find(f=>f.type==='opened').bindingEpoch;
  ws.send(JSON.stringify({v:1,type:'prompt',requestId:'wrong',text:'do not deliver',conversationId:'other',bindingEpoch:epoch}));await vi.waitFor(()=>expect(frames.some(f=>f.type==='error'&&f.requestId==='wrong')).toBe(true));expect(session.prompt).not.toHaveBeenCalled();
  session.respondUi=vi.fn();
  for(const control of [{type:'abort'},{type:'ui_response',id:'question',confirmed:true}]){
    const requestId='old-'+control.type;
    ws.send(JSON.stringify({v:1,...control,requestId,conversationId:'c',bindingEpoch:'retired-epoch'}));
    await vi.waitFor(()=>expect(frames.find(f=>f.type==='error'&&f.requestId===requestId)?.message).toContain('identity changed'));
  }
  expect(session.abort).not.toHaveBeenCalled();
  expect(session.respondUi).not.toHaveBeenCalled();
  const prompt={v:1,type:'prompt',requestId:'same-request',text:'once',conversationId:'c',bindingEpoch:epoch};ws.send(JSON.stringify(prompt));await vi.waitFor(()=>expect(session.prompt).toHaveBeenCalledTimes(1));expect(frames.find(f=>f.type==='ack'&&f.requestId===prompt.requestId)).toMatchObject({conversationId:'c',bindingEpoch:epoch});
  const base=`http://127.0.0.1:${host.address().port}/api/conversations/c/commands?requestId=same-request`;await vi.waitFor(async()=>expect((await (await fetch(base,{headers:{authorization:'Bearer secret'}})).json()).commands[0].state).toBe('running'));
  session.emit({type:'run_completed'});ws.send(JSON.stringify(prompt));await vi.waitFor(()=>expect(frames.some(f=>f.type==='error'&&f.requestId===prompt.requestId)).toBe(true));expect(session.prompt).toHaveBeenCalledTimes(1);ws.close();await once(ws,'close');
 });
 it('preserves a queued request ID through edit, native delivery and settlement',async()=>{
  const {factory,session}=fake();const dir=await root();const seed=new ConversationIndex({root:dir,userScope:'',factory,auditIntervalMs:0});await seed.reconcile('c',[],{checkedAt:new Date().toISOString(),sourceFreshness:'current'});await seed.close();const host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:dir});servers.push(host);await host.start();await primeV2(host,factory);const {ws,frames}=await socket(host);ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',syncProtocol:2}));await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true));const bindingEpoch=frames.find(f=>f.type==='opened').bindingEpoch;
  const send=(frame:any)=>ws.send(JSON.stringify({v:1,conversationId:'c',bindingEpoch,...frame}));send({type:'prompt',requestId:'first',text:'first'});await vi.waitFor(()=>expect(session.prompt).toHaveBeenCalledTimes(1));send({type:'prompt',mode:'follow_up',requestId:'queued-stable',text:'queued'});await vi.waitFor(()=>expect(frames.some(f=>f.type==='ack'&&f.requestId==='queued-stable')).toBe(true));const item=frames.filter(f=>f.type==='queue_state').at(-1).items[0];expect(item.requestId).toBe('queued-stable');send({type:'queue_action',id:item.id,revision:item.revision,requestId:'edit',action:'edit',text:'edited'});await vi.waitFor(()=>expect(frames.some(f=>f.type==='ack'&&f.requestId==='edit')).toBe(true));session.emit({type:'run_completed'});await vi.waitFor(()=>expect(session.prompt).toHaveBeenCalledTimes(2));expect(session.prompt.mock.calls[1][0]).toBe('edited');
  const response=await fetch(`http://127.0.0.1:${host.address().port}/api/conversations/c/commands?requestId=queued-stable`,{headers:{authorization:'Bearer secret'}});expect((await response.json()).commands[0]).toMatchObject({requestId:'queued-stable',state:'running'});ws.close();await once(ws,'close');
 });
 it.each(['accepted','delivering','targeted admission'])('public Stop bypasses a suspended %s receipt and never delivers the late prompt',async(state)=>{
  const {factory,session}=fake();const dir=await root();const seed=new ConversationIndex({root:dir,userScope:'',factory,auditIntervalMs:0});await seed.reconcile('c',[],{checkedAt:new Date().toISOString(),sourceFreshness:'current'});await seed.close();
  const original=ConversationIndex.prototype.command;let release!:()=>void,blocked=false;const gate=new Promise<void>(resolve=>release=resolve);const spy=vi.spyOn(ConversationIndex.prototype,'command').mockImplementation(async function(id,requestId,next,mode){if(requestId==='suspended'&&next===(state==='targeted admission'?'accepted':state)){blocked=true;await gate;}return original.call(this,id,requestId,next,mode);});
  try{
    const host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:dir});servers.push(host);await host.start();await primeV2(host,factory);const {ws,frames}=await socket(host);ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',syncProtocol:2}));await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true));const bindingEpoch=frames.find(f=>f.type==='opened').bindingEpoch;
    const send=(frame:any)=>ws.send(JSON.stringify({v:1,conversationId:'c',bindingEpoch,...frame}));send({type:'prompt',requestId:'suspended',text:'must never deliver'});await vi.waitFor(()=>expect(blocked).toBe(true));send({type:'prompt',requestId:'queued-before-stop',text:'also must never deliver'});if(state==='targeted admission'){
     send({type:'abort',requestId:'wrong-stop',promptRequestId:'queued-before-stop'});
     await vi.waitFor(()=>expect(frames.find(f=>f.requestId==='wrong-stop')).toMatchObject({type:'error'}));
     expect(session.abort).not.toHaveBeenCalled();
     expect(frames.some(f=>f.type==='ack'&&f.requestId==='suspended')).toBe(false);
     send({type:'abort',requestId:'urgent-stop',promptRequestId:'suspended',preserveQueue:true});
    }else send({type:'abort',requestId:'urgent-stop'});
    await vi.waitFor(()=>expect(session.abort).toHaveBeenCalledTimes(1));expect(frames.some(f=>f.type==='ack'&&f.requestId==='urgent-stop')).toBe(true);expect(session.prompt).not.toHaveBeenCalled();
    release();await vi.waitFor(()=>expect(frames.some(f=>f.type==='error'&&f.requestId==='suspended')).toBe(true));await vi.waitFor(()=>expect(frames.some(f=>f.type==='error'&&f.requestId==='queued-before-stop')).toBe(true));expect(session.prompt).not.toHaveBeenCalled();ws.close();await once(ws,'close');
  }finally{release();spy.mockRestore();}
 });
 it('reopens the retained indexed transcript when the same native binding drops a delivered user message',async()=>{
  const {factory,session}=fake(),host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:await root()});servers.push(host);await host.start();
  const user={kind:'user',id:'user-A',text:'Execute A exactly'},compact={kind:'note',id:'compact',text:'Context compressed'},answer={kind:'assistant',id:'answer',text:'Executed A'};
  const binding='codex:original:verified-branch';
  let nativeId='original';session.executionIdentity=()=>({engine:'codex',nativeId,state:'connected'});
  await primeV2(host,factory,[user,compact,answer],binding);
  const first=await socket(host);first.ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',syncProtocol:2}));
  await vi.waitFor(()=>expect(first.frames.find(f=>f.type==='history')?.entries.find((e:any)=>e.id===user.id)?.text).toBe(user.text));
  first.ws.close();await once(first.ws,'close');
  const incomplete=[compact,answer];
  factory.readHistory=async()=>({history:{entries:incomplete,leafId:answer.id},binding,sourceGeneration:'missing-A',sourceFreshness:'current',checkedAt:new Date().toISOString()});
  session.getHistory.mockResolvedValue({entries:incomplete,leafId:answer.id});
  await expect.poll(async()=>{
   const r=await fetch('http://127.0.0.1:'+host.address().port+'/api/conversations/c/page',{headers:{authorization:'Bearer secret'}});
   return (await r.json()).retainedUserHistory;
  },{timeout:6000}).toBe(true);
  const reopened=await socket(host);reopened.ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',syncProtocol:2}));
  await vi.waitFor(()=>expect(reopened.frames.find(f=>f.type==='history')).toMatchObject({syncProtocol:2,sourceFreshness:'unknown',entries:expect.arrayContaining([expect.objectContaining(user)])}));
  expect(session.prompt).not.toHaveBeenCalled();reopened.ws.close();await once(reopened.ws,'close');
  // Same task ID now points to a different native source which cannot yet be audited.
  nativeId='replacement';
  factory.readHistory=async()=>({history:{entries:[],leafId:null},binding:'codex:replacement',sourceGeneration:'unknown',sourceFreshness:'unknown',checkedAt:new Date().toISOString()});
  session.getHistory.mockResolvedValue({entries:[{kind:'assistant',id:'new',text:'New binding'}],leafId:'new'});
  const changed=await socket(host);changed.ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',syncProtocol:2}));
  await vi.waitFor(()=>expect(changed.frames.find(f=>f.type==='history')?.entries.map((e:any)=>e.id)).toEqual(['new']));
  expect(changed.frames.find(f=>f.type==='opened').syncProtocol).toBeUndefined();
  const page=await (await fetch('http://127.0.0.1:'+host.address().port+'/api/conversations/c/page',{headers:{authorization:'Bearer secret'}})).json();
  expect(page.entries).toEqual(expect.arrayContaining([expect.objectContaining(user)]));expect(page.retainedUserHistory).toBeUndefined();
  changed.ws.close();await once(changed.ws,'close');
 });
 it('declines cold v2 enrollment for unsupported legacy source and preserves readable native history',async()=>{
  const {factory,session}=fake();factory.readHistory=async()=>({history:{entries:[],leafId:null},binding:'old-codex',sourceGeneration:'unknown',sourceFreshness:'unknown',checkedAt:new Date().toISOString()});session.getHistory.mockResolvedValue({entries:[{kind:'assistant',id:'native-old',text:'Existing Codex response_item history'}],leafId:'native-old'});
  const host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:await root()});servers.push(host);await host.start();const {ws,frames}=await socket(host);ws.send(JSON.stringify({v:1,type:'open',sessionId:'old-codex',syncProtocol:2}));await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true));expect(frames.find(f=>f.type==='opened').syncProtocol).toBeUndefined();expect(frames.find(f=>f.type==='history').entries[0].text).toBe('Existing Codex response_item history');expect(session.abort).not.toHaveBeenCalled();ws.close();await once(ws,'close');
 });
 it('rollback disables v2 and preserves existing durable display files',async()=>{
  const dir=await root(),{factory}=fake();const index=new ConversationIndex({root:dir,userScope:'',factory,auditIntervalMs:0});await index.reconcile('c',[{id:'keep',kind:'assistant',text:'keep'}]);const before=await index.meta('c');await index.close();
  const host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:dir,syncProtocolV2:false});servers.push(host);await host.start();const {ws,frames}=await socket(host);ws.send(JSON.stringify({v:1,type:'open',sessionId:'c',syncProtocol:2}));await vi.waitFor(()=>expect(frames.some(f=>f.type==='history')).toBe(true));expect(frames.find(f=>f.type==='opened').syncProtocol).toBeUndefined();ws.close();await once(ws,'close');
  const reopened=new ConversationIndex({root:dir,userScope:'',factory,auditIntervalMs:0});expect((await reopened.meta('c')).bindingEpoch).toBe(before.bindingEpoch);expect((await reopened.page('c')).entries[0].text).toBe('keep');await reopened.close();
 });
});
describe('legacy snapshot handoff regression',()=>{
 it('does not lose completion emitted while exportHistory is suspended',async()=>{
  const {factory,session}=fake();let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);let exporting=false;
  const host=new HostSession({id:'c',factory,onHistory:async()=>{exporting=true;await gate;},externalPollMs:0});await host.start();session.emit({type:'agent_start'});
  const opening=host.prepare();await vi.waitFor(()=>expect(exporting).toBe(true));session.emit({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'finished'}]}});session.emit({type:'agent_settled'});release();const result=await opening;
  expect(result.history.entries).toEqual([]);expect(result.replay.filter(f=>f.type==='event'&&(f.event as any).type==='message_end')).toHaveLength(1);await host.stop();
 });
 it('Stop reaches native abort even when cancellation receipt persistence never resolves',async()=>{
  const {factory,session}=fake();const onCommand=vi.fn(async(_id:string,_request:string,state:string)=>{if(state==='cancelled')await new Promise(()=>{});});const host=new HostSession({id:'stop',factory,onCommand});await host.start();session.emit({type:'run_started'});await host.enqueue('follow_up','pending',undefined,'queued');await host.abort();expect(session.abort).toHaveBeenCalledTimes(1);expect(onCommand.mock.calls.some(call=>call[2]==='cancelled')).toBe(true);await host.stop();
 });
 it.each(['queued prompt','promoted steer','prepare ledger'])('Stop fences %s suspended before native delivery',async(kind)=>{
  const {factory,session}=fake();let release!:()=>void,blocked=false;const gate=new Promise<void>(resolve=>release=resolve);
  const host=new HostSession({id:'fenced-stop',factory,onCommand:async(_id,requestId,state)=>{if(kind!=='prepare ledger'&&requestId==='queued'&&state==='delivering'){blocked=true;await gate;}},onRun:async(_id,state)=>{if(kind==='prepare ledger'&&state==='running'){blocked=true;await gate;}}});
  await host.start();session.emit({type:'run_started'});await host.enqueue('follow_up','must not start',undefined,'queued');
  let promotion:Promise<unknown>|undefined;
  if(kind==='promoted steer'){const item=host.queueFrame.items[0];promotion=host.changeQueue({...item,action:'promote'}).catch(error=>error);}else session.emit({type:'run_completed'});
  await vi.waitFor(()=>expect(blocked).toBe(true));await host.abort();expect(session.abort).toHaveBeenCalledTimes(1);expect(host.queueFrame.items).toEqual([]);expect(session.prompt).not.toHaveBeenCalled();expect(session.steer).not.toHaveBeenCalled();
  release();await promotion;await new Promise(resolve=>setTimeout(resolve,20));expect(session.prompt).not.toHaveBeenCalled();expect(session.steer).not.toHaveBeenCalled();await host.stop();
 });
 it('retries history when completion races the history read itself',async()=>{
  const {factory,session}=fake();let reads=0;session.getHistory.mockImplementation(async()=>{if(++reads===1){session.emit({type:'message_end',message:{role:'assistant'}});return {entries:[],leafId:null};}return {entries:[{kind:'assistant',id:'a',text:'complete'}],leafId:'a'};});
  const host=new HostSession({id:'c',factory});const result=await host.prepare();expect(reads).toBe(2);expect(result.history.entries).toHaveLength(1);expect(result.replay).toEqual([]);await host.stop();
 });
});

it('provides a revision-bound whole-answer digest with bounded assistant pages without reading a native session',async()=>{
 const {createHash}=await import('node:crypto');const {factory}=fake();const answer='A'.repeat(20000)+' END';
 const host=new HostServer({port:0,token:'secret',factory,conversationIndexRoot:await root()});servers.push(host);await host.start();
 await primeV2(host,factory,[{id:'answer',kind:'assistant',sourceMessageKey:'native-message:answer',text:answer}]);
 const response=await fetch(`http://127.0.0.1:${host.address().port}/api/conversations/c/page`,{headers:{authorization:'Bearer secret'}});const page=await response.json();
 expect(page.entries[0]).toMatchObject({sourceMessageKey:'native-message:answer',contentTruncated:true,contentDigest:createHash('sha256').update(answer).digest('hex')});expect(page.entries[0].text.length).toBeLessThan(8192);
 expect(factory.create).not.toHaveBeenCalled();
});

it('Web recovers one broken Host socket while reading a page without repeating authorization failures',async()=>{
 const {createServer}=await import('node:http');
 const calls:string[]=[];
 const upstream=createServer((req,res)=>{
  calls.push(String(req.method)+' '+req.url);
  if(calls.length===1){req.socket.destroy();return;}
  if(calls.length===2){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({conversationId:'sample',entries:[]}));return;}
  res.writeHead(401);res.end();
 });
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const addr=upstream.address();if(!addr||typeof addr==='string')throw Error('missing test address');
 const web=new WebServer({port:0,allowUnauthenticated:true,defaultUser:'alice',hostToken:'fixture',hostUrl:'ws://127.0.0.1:'+addr.port+'/host'});
 try{
  await web.start();
  const path='/api/conversations/sample/page?limitBytes=5000';
  const get=()=>fetch('http://127.0.0.1:'+web.address().port+path);
  const response=await get();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({conversationId:'sample',userScope:'alice'});
  const denied=await get();
  expect(denied.status).toBe(502);
  expect(await denied.json()).toMatchObject({error:'Host route authorization unavailable'});
  expect(calls).toEqual(['GET '+path,'GET '+path,'GET '+path]);
 }finally{await web.close();upstream.closeAllConnections();await new Promise<void>(resolve=>upstream.close(()=>resolve()));}
});

it('keeps an uncertain first Pi prompt scoped and rejects changed input under its ID', async () => {
  const home = await root();
  const scopes = new Map<string, {factory: any; workspaces: Workspaces}>();
  const received: string[] = [];
  for (const user of ['alice', 'bob']) {
    const workspaces = new Workspaces(join(home, user, 'projects'));
    await workspaces.createChatConversation('shared-task', 'pi');
    const {factory, session} = fake();
    session.prompt = async (text: string) => {
      received.push(user + ':' + text);
      throw Error('Native reply channel closed');
    };
    scopes.set(user, {factory, workspaces});
  }
  const launch = async () => {
    const host = new HostServer({port: 0, token: 'secret', requireUser: true, factory: fake().factory,
      scopeForUser: user => scopes.get(user)!});
    servers.push(host);
    await host.start();
    return host;
  };
  let host = await launch();
  const submit = async (user: string, text: string) => {
    const {ws, frames} = await socket(host, user);
    try {
      ws.send(JSON.stringify({v: 1, type: 'open', sessionId: 'shared-task'}));
      await expect.poll(() => frames.some(frame => frame.type === 'history')).toBe(true);
      ws.send(JSON.stringify({v: 1, type: 'prompt', requestId: 'first', text}));
      await expect.poll(() => frames.some(f => f.type === 'error' && f.requestId === 'first')).toBe(true);
      return frames.filter(f => f.requestId === 'first');
    } finally {
      ws.close();
      await once(ws, 'close');
    }
  };
  const read = async (user: string) => {
    const url = 'http://127.0.0.1:' + host.address().port + '/api/conversations/shared-task/commands?requestId=first';
    const response = await fetch(url, {headers: {authorization: 'Bearer secret', 'x-pi-coffee-user': user}});
    expect(response.status).toBe(200);
    return (await response.json()).commands;
  };
  expect((await submit('alice', 'original'))[0]).toMatchObject({type: 'ack'});
  const receipt = await read('alice');
  expect(receipt).toMatchObject([{requestId: 'first', state: 'uncertain'}]);
  expect(JSON.stringify(receipt)).not.toMatch(/original|digest|nativeRunId/i);
  expect(await read('bob')).toEqual([]);
  await host.close();
  host = await launch();
  expect((await submit('alice', 'different'))[0]).toMatchObject({type: 'error', message: expect.stringContaining('different input')});
  expect((await submit('alice', 'original'))[0]).toMatchObject({type: 'error', message: expect.stringContaining('already accepted')});
  expect(await read('alice')).toEqual(receipt);
  expect((await submit('bob', 'other'))[0]).toMatchObject({type: 'ack'});
  expect(received).toEqual(['alice:original', 'bob:other']);
}, 20000);
