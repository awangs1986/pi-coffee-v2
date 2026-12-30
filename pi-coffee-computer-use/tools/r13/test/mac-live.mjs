// Runs only in an isolated directory on the selected Mac. No input emulation.
// A real child SSH worker equivalent connected to the same stdio channel.
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {readFile,stat,mkdtemp,mkdir} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {createDesktopProvider} from '../provider/index.mjs';
import {createChannel} from '../provider/transport.mjs';
import {setupDevice} from '../device/mac-setup.mjs';
const {PC_LAB_ROOT:dir,CUA:driver}=process.env;
assert.ok(process.platform==='darwin'&&dir&&isAbsolute(dir)&&isAbsolute(driver));
const executable=join(dir,'out/CoffeeLab.app/Contents/MacOS/CoffeeLab');
assert.ok((await stat(executable)).isFile());
assert.equal((await setupDevice({action:'status'})).state,'ready');
const root=await mkdtemp(join(dir,'trial-')),data=join(root,'documents');
await mkdir(data,{mode:0o700});
const doc=join(data,'A.txt'),expectedText='PI Coffee · '+randomUUID().slice(-8)+' 中文';
const hash=createHash('sha256').update(expectedText).digest('hex');
const stop=[],reminders=[];
const proof={},extensions=[];
const binding={scope:'local-fixture',task:randomUUID(),turn:randomUUID(),generation:'1',engine:'codex',runtimeId:randomUUID(),
 target:{purpose:'testing',revision:'1'.repeat(64),alias:'test'},signal:new AbortController().signal,current:async()=>true};
const grant={platform:'macos',mode:'control',grantId:randomUUID(),runnerRoot:root,current:binding.current,
 posixPolicy:{allowReconnect:true,apps:{'Coffee Twin':{executable,cwd:data,args:[data]}}},
 saveTarget:async(_,id)=>id==='save'?{path:doc,expectedText}:undefined};
const api=await createDesktopProvider({root,resolve:async()=>grant,onReminder:async()=>reminders.push(true),
 onStop:async(_,r)=>stop.push({confirmed:r.confirmed,displayReturned:r.displayReturned}),
 connect:async({valid,signal,authorized})=>{
  const worker=spawn(process.execPath,[fileURLToPath(new URL('../device/worker.mjs',import.meta.url))],{stdio:['pipe','pipe','ignore']});
  return {driver,...createChannel(worker,{valid,signal,authorized})};
 }});
let session;
async function call(name,args,id=randomUUID()){
 const r=await session.invoke({name:'desktop.'+name,operationId:id,arguments:args,signal:binding.signal});
 if(r.status!=='ok'&&r.reason!=='ambiguous_window')throw Error(name+' '+r.status+' '+r.reason+' '+r.result?.dispatch);
 return {...r.result,image:r.image};
}
const inspect=(window,edit=false,option={})=>call('inspect',{window,requestControl:edit,...option});
async function act(view,steps,id){
 assert.equal(view.access,'control');
 return call('run',{base:view.view,steps},id);
}
function control(view,name){
 const choices=view.controls.filter(c=>c.name===name&&c.enabled);
 assert.equal(choices.length,1,name);
 return choices[0];
}
async function openLab(){
 const name='Coffee Twin',empty=await inspect(name);
 assert.equal(empty.reason,'app_not_running');
 const offered=await inspect(name,true);
 const launched=await act(offered,[{op:'launch',ref:offered.launchRef}]);
 assert.equal(launched.status,'verified');
 const s=await inspect(name);
 assert.equal(s.reason,'ambiguous_window');assert.equal(s.windowCount,2);
 const windows={};
 for(const {id} of s.windows){
  const seen=await inspect(id);
  const label=seen.controls.find(c=>/^Station [AB]$/.test(c.name))?.name;
  assert.ok(label);windows[label.at(-1)]=id;
 }
 assert.ok(windows.A&&windows.B&&windows.A!==windows.B);
 return windows;
}
async function closeLab(id){
 const view=await inspect(id,true);
 const result=await act(view,[{op:'invoke',ref:control(view,'Finish').id}]);
 assert.equal(result.effect,'window_closed');
 const summary=await session.checkResources();
 assert.equal(summary.counts.exited,1);
 assert.equal(summary.counts.running+summary.counts.unknown,0);
}
async function events(letter){return (await readFile(join(data,letter+'.jsonl'),'utf8')).trim().split('\n').map(s=>JSON.parse(s));}
const count=(records,event)=>records.filter(r=>r.event===event).length;
try{
 session=await api.open(binding);
 const {A,B}=await openLab();
 for(const [enabled,name] of [[process.env.PC_V2,'mac-http-live'],[process.env.PC_INTERRUPT,'mac-interrupt-live']]){
  if(enabled)try{await import('./'+name+'.mjs')}catch(error){extensions.push(error)}
 }
 const status=await call('status',{});
 proof.version=status.assistantVersion;proof.driver=status.driverVersion;
 proof.ambiguousSelected=true;
 assert.equal((await session.checkResources()).counts.running,1);
 const v=await inspect(A,true);
 proof.set=(await act(v,[{op:'set',ref:control(v,'Note').id,value:expectedText}])).effect;
 assert.equal(proof.set,'value_readback');
 const other=await inspect(B);
 assert.ok(!control(other,'Note').value);
 proof.otherUnchanged=true;
 const save=await inspect(A,true);
 const written=await act(save,[{op:'invoke',ref:control(save,'Write').id}],'save');
 assert.equal(written.fileEvidence?.sha256,hash);
 assert.equal(written.progress,'waiting_reopen');
 assert.equal(await readFile(doc,'utf8'),expectedText);
 const aEvents=await events('A');
 assert.equal(count(aEvents,'write'),1);
 assert.equal(aEvents.find(r=>r.event==='write').sha256,hash);
 proof.save=written.fileEvidence.state;
 const firstFrame=await inspect(B,true,{image:true});
 const png=Buffer.from(firstFrame.image.data,'base64');
 const scale=png.readUInt32BE(16)/420;
 assert.ok([1,2].includes(scale));assert.equal(png.readUInt32BE(20),350*scale);
 proof.retina=scale;
 if(!firstFrame.focused)assert.equal((await act(firstFrame,[{op:'activate'}])).effect,'focused');
 async function gesture(op,x,y,point,to){
  const region={x:x*scale,y:y*scale,width:336*scale,height:92*scale};
  const v=await inspect(B,true,{image:true,region});
  assert.ok(v.visual.canWatch,v.visual.clickReason);
  const img=Buffer.from(v.image.data,'base64');
  assert.equal(img.readUInt32BE(16),region.width);assert.equal(img.readUInt32BE(20),region.height);
  const step={op,frame:v.frame,x:(point[0]-x)*scale,y:(point[1]-y)*scale,
    ...(to?{toX:(to[0]-x)*scale,toY:(to[1]-y)*scale,durationMs:540}:{})};
  const result=await act(v,[step,{op:'waitChange'}]);
  assert.equal(result.effect,'region_changed');
  assert.notEqual(result.image?.data,v.image.data);
  proof[op]=[region.width,region.height];
 }
 await gesture('click',42,169,[210,215]);
 await gesture('drag',42,250,[97,295],[323,295]);
 const bEvents=await events('B');
 for(const event of ['press','click','drag','drop'])assert.equal(count(bEvents,event),1,event);
 assert.equal(count(bEvents,'write'),0);
 proof.events={press:1,click:1,drag:1,drop:1};
 await closeLab(A);
 await session.close();
 proof.firstExit=true;
 session=await api.open({...binding,turn:randomUUID()});
 const reopened=await openLab();
 const newView=await inspect(reopened.A);
 const edit=control(newView,'Note');
 assert.equal(edit.value,expectedText);
 assert.equal(await session.verifyReopenedText('save',{openedPath:doc,ref:edit.id}),true);
 proof.receipt=(await session.receipt('save')).result.progress;
 assert.equal(proof.receipt,'reopened');
 await closeLab(reopened.A);
 const all=await events('A');
 assert.equal(count(all,'write'),1);
 assert.equal(count(all,'exit'),2);assert.equal(count(all,'finish'),2);
 proof.secondExit=true;proof.reminded=reminders.length>0;
 assert.equal(proof.reminded,true);
}finally{
 await session?.close();
 await api.shutdown();
 console.log('MAC-LIVE '+JSON.stringify({...proof,stop}));
}
assert.ok(stop.length===2&&stop.every(x=>x.confirmed&&x.displayReturned));
if(extensions.length)throw new AggregateError(extensions,'optional Mac integration failed');
