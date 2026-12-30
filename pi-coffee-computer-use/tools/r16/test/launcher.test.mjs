import test from 'node:test';
import assert from 'node:assert/strict';
import {createLauncher} from '../windows/launcher.mjs';

const path='C:\\Work\\notes.txt',exe='C:\\Apps\\Viewer.exe';
function fixture({mode='control',running=false,allowLaunch=true}={}){
 const state={started:0,registered:[],tabs:running?['other.txt']:[],running,doc:null};
 const row={pid:78,window_id:99,app_name:'Viewer'};
 const guard={birth:async()=> '010',guard:async()=>({birth:'010',owner:0})};
 const launcher=createLauncher({mode,allowLaunch,current:async()=>true,guard,
  saveTarget:async()=>state.doc,resolve:async()=>({exe,instances:state.running?[{pid:78,birth:'010'}]:[]}),
  start:async(command,args)=>{
   assert.equal(command,exe);
   state.started++;
   const transfer=state.running;
   state.running=true;
   if(args.length){assert.deepEqual(args,[path]);state.tabs.push('notes.txt')}
   return transfer?90:78;
  },
  tracker:{register:async pid=>{state.registered.push(pid);return {pid,birth:pid===78?'010':'020'}}},
  call:async name=>{
   if(name==='list_windows')return {windows:state.running?[{...row,title:state.tabs.at(-1)||'Viewer'}]:[]};
   assert.equal(name,'get_window_state');
   return {...row,elements:state.tabs.map((label,i)=>({role:'TabItem',label,selected:i===state.tabs.length-1}))};
  }});
 const desktop=launcher.wrap({
  inspect:async({window})=>state.running&&['Viewer','notes.txt'].includes(window)?
    {status:'observed',windowId:'existing',access:'view',_target:{...row,birth:'010',document:state.tabs.at(-1),index:state.tabs.length-1}}:
    {status:'refused',reason:'window_not_found',dispatch:'not_sent'},
  run:async()=>assert.fail('unexpected desktop input')
 });
 return {state,desktop,launcher};
}

test('an installed application needs fresh control, starts once, and is then reused',async()=>{
 const {desktop,state}=fixture();
 const initial=await desktop.inspect({window:'Viewer'});
 assert.equal(initial.access,'view');
 assert(!JSON.stringify(initial).includes('Apps'));
 const control=await desktop.inspect({window:initial.windowId,requestControl:true});
 const request={base:control.view,steps:[{op:'launch',ref:control.launchRef}]};
 assert.equal((await desktop.run(request)).status,'verified');
 assert.equal((await desktop.run(request)).dispatch,'not_sent');
 assert.equal((await desktop.inspect({window:'Viewer'})).windowId,'existing');
 assert.equal(state.started,1);
 assert.deepEqual(state.registered,[78]);
});

test('newly visible app, injected arguments and background-only mode never launch',async()=>{
 for(const reason of ['appeared','injected','background']){
  const {desktop,state}=fixture({mode:reason==='background'?'background':'control'});
  const initial=await desktop.inspect({window:'Viewer'});
  const control=await desktop.inspect({window:initial.windowId,requestControl:true});
  if(reason==='appeared')state.running=true;
  const step={op:'launch',ref:control.launchRef,...(reason==='injected'?{args:['--unsafe']}:{})};
  assert.equal((await desktop.run({base:control.view,steps:[step]})).dispatch,'not_sent');
  assert.equal(state.started,0);
 }
});

test('document handoff proves the new selected tab without claiming the old user process',async()=>{
 const {launcher,desktop,state}=fixture({running:true});
 const result=await launcher.openDocument(path);
 assert.equal(result.transition,true);
 assert.equal(result.pid,78);
 assert.equal(result.document,'notes.txt');
 assert.deepEqual(state.tabs,['other.txt','notes.txt']);
 assert.deepEqual(state.registered,[90]);
 assert.equal((await desktop.inspect({window:'notes.txt'}))._target.path,path);
 await assert.rejects(launcher.openDocument(path),e=>e.notSent===true);
 assert.equal(state.started,1);
});

test('control alone permits existing windows but no launch ticket, document activation or forged launch',async()=>{
 const {desktop,state,launcher}=fixture({allowLaunch:false});
 const observation=await desktop.inspect({window:'Viewer'});
 assert.equal(observation.reason,'window_not_found');
 assert.equal(observation.canLaunch,undefined);
 const injected=await desktop.run({base:'injected',steps:[{op:'launch',ref:'injected'}]});
 assert.equal(injected.dispatch,'not_sent');
 await assert.rejects(launcher.openDocument(path),{message:'launch_not_authorized',notSent:true});
 state.running=true;
 assert.equal((await desktop.inspect({window:'Viewer'})).windowId,'existing');
 assert.equal(state.started,0);
});
