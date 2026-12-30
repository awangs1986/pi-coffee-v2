import test from 'node:test';
import assert from 'node:assert/strict';
import {createDesktop} from '../device/desktop.mjs';
const rows=[{pid:22,window_id:31,title:'Lab',app_name:'Writer',bounds:{x:9,y:1,width:340,height:270}},
 {pid:33,window_id:32,title:'Lab',app_name:'Writer',bounds:{x:57,y:76,width:340,height:270}}];
function fixture(config={}){
 const state={typed:'',revision:'a',focus:true,actions:[],windows:rows,token:'t:0',marker:0,changed:false,current:true,...config};
 const desktop=createDesktop({mode:state.mode??'control',current:async()=>state.current,
  processIdentity:async pid=>pid+state.revision, focus:async()=>state.focus,
  launch:state.launch,canLaunch:state.canLaunch,fallbackCapture:state.fallbackCapture,crop:state.crop,call:async(name,args)=>{
   if(name==='list_windows')return {windows:state.windows};
   if(name==='list_apps')return {apps:state.windows.map(e=>({pid:e.pid,name:e.app_name}))};
   if(name==='get_window_state')return {window_id:args.window_id,pid:args.pid,window_bounds:rows[0].bounds,
    elements:[{role:'text',label:'Note',element_token:state.token,value:state.typed,enabled:true},{role:'button',label:'Write',element_token:'t:1',enabled:true,actions:['click']}],
    observations:[{role:'label',label:'Result '+state.marker}],...state.picture};
   state.actions.push({name,args});
   if(state.fail)throw Error('response_lost');
   if(name==='set_value'&&!state.ignored)state.typed=args.value;
   if(state.changed)state.marker++;
   return {effect:'unverifiable'};
  }});
 const inspect=(window,extra={})=>desktop.inspect({window,...extra});
 const run=(base,...steps)=>desktop.run({base,steps});
 return {inspect,run,state,async select(extra={}){
  const options=await inspect('Writer');
  const id=options.windows[0].id;
  await inspect(id);
  return inspect(id,{requestControl:true,...extra});
 }};
}
test('two titles need a returned id, control follows observation and a recycled process cannot inherit it',async()=>{
 const f=fixture(),choices=await f.inspect('Lab');
 assert.equal(choices.reason,'ambiguous_window');
 const id=choices.windows[0].id;
 assert.equal((await f.inspect(id,{requestControl:true})).reason,'inspect_first');
 const v=await f.select();
 assert.equal(v.access,'control');
 assert.equal(v.controls[0].name,'Note');
 f.state.revision='replacement';
 const later=await f.run(v.view,{op:'set',ref:v.controls[0].id,value:'hello'});
 assert.equal(later.dispatch,'not_sent');
 assert.equal(f.state.actions.length,0);
});
test('writes use the freshly observed semantic token and actual value readback, not a delivery notice',async()=>{
 for(const ignored of [true,false]){
  const f=fixture({ignored,mode:'background'}),v=await f.select();
  const step={op:'set',ref:v.controls[0].id,value:'测试 41'};
  const r=await f.run(v.view,step);
  assert.equal(r.status,ignored?'effect_unknown':'verified');
  assert.equal((await f.run(v.view,step)).dispatch,'not_sent');
  assert.deepEqual(f.state.actions,[{name:'set_value',args:{element_token:'t:0',value:'测试 41',delivery_mode:'background'}}]);
 }
});
test('a delivered click needs a new result; the same state and missing replies never cause a second click',async()=>{
 for(const variant of ['changed','unchanged','fail']){
  const f=fixture({[variant]:true}),v=await f.select();
  const before=v.controls.find(c=>c.name==='Result 0');
  assert.ok(before);
  const r=await f.run(v.view,{op:'invoke',ref:v.controls[1].id});
  assert.equal(r.status,variant==='changed'?'delivered':'effect_unknown');
  assert.equal(r.canReplay,false);
  assert.equal(f.state.actions.length,1);
 }
});
test('only the active control mode may promote a target and a success reply requires a focus witness',async()=>{
 for(const mode of ['background','control']){
  const f=fixture({mode,focus:false}),v=await f.select();
  const r=await f.run(v.view,{op:'activate'});
  assert.equal(r.status,mode==='background'?'refused':'effect_unknown');
  assert.equal(f.state.actions.length,mode==='background'?0:1);
 }
});
test('a successful tree does not authorize a picture when compositor identity is missing',async()=>{
 const f=fixture({picture:{screenshot_error:{code:'surface_identity_unproven'}}}),v=await f.select({image:true});
 assert.equal(v.capabilities.controls,true);
 assert.equal(v.imageReason,'surface_identity_unproven');
 assert.equal(v.visual.canWatch,false);
 assert.equal(v.frame,undefined);
});
test('a cropped frame maps to original coordinates, verifies a changed crop and cannot move after focus loss',async()=>{
 for(const focused of [false,true]){
  let generation=0;
  const f=fixture({picture:{capture_id:'one',image:{mimeType:'image/png',data:'first'},screenshot_frame_valid:true},
   crop:async(image,region)=>({width:region.width,height:region.height,data:String(Math.min(1,generation++)),mimeType:'image/png'})});
  const v=await f.select({image:true,region:{x:76,y:56,width:80,height:80}});
  assert.equal(v.visual.canWatch,true);assert.equal(v.image.data,'0');
  f.state.focus=focused;
  const r=await f.run(v.view,{op:'click',frame:v.frame,x:8,y:30},{op:'waitChange'});
  if(focused){
   assert.equal(r.effect,'region_changed');
   assert.equal(f.state.actions[0].args.x,84);
   assert.equal(f.state.actions[0].args.y,86);
  }else{assert.equal(r.dispatch,'not_sent');assert.equal(f.state.actions.length,0);}
 }
});
test('an approved absent app requires a fresh, single-use control ticket, and an empty list at dispatch',async()=>{
 for(const race of [true,false]){
  let starts=0;
  const f=fixture({windows:[],canLaunch:n=>n==='Lab',launch:async()=>{
   starts++;f.state.windows=rows.slice(0,1);return {pid:22,birth:'22a'};
  }});
  assert.equal((await f.inspect('Lab',{requestControl:true})).reason,'inspect_first');
  assert.equal((await f.inspect('Lab')).reason,'app_not_running');
  const view=await f.inspect('Lab',{requestControl:true});
  assert.ok(view.launchRef);
  if(race)f.state.windows=rows;
  const step={op:'launch',ref:view.launchRef};
  const r=await f.run(view.view,step);
  assert.equal(race?r.dispatch:r.effect,race?'not_sent':'window_opened');
  assert.equal((await f.run(view.view,step)).dispatch,'not_sent');
  assert.equal(starts,race?0:1);
 }
});
test('a software-only frame is observable but never usable as a Cua click token',async()=>{
 const f=fixture({picture:{screenshot_error:{code:'surface_identity_unproven'},capture_id:'old'},
  fallbackCapture:async()=>({source:'kwin_software_window',data:'new',mimeType:'image/png'}),crop:async i=>i});
 const v=await f.select({image:true,region:{x:0,y:0,width:100,height:100}});
 assert.equal(v.image?.data,'new');
 assert.equal(v.visual.clickable,false);
 assert.equal(v.frame,undefined);
});
test('an invalid postcondition cannot dispatch and an inaccessible pid is never a confirmed close',async()=>{
 const f=fixture(),v=await f.select();
 const r=await f.run(v.view,{op:'invoke',ref:v.controls[1].id},{op:'wait',ref:v.controls[0].id});
 assert.equal(r.dispatch,'not_sent');
 const g=fixture({}),second=await g.select();
 const result=g.run(second.view,{op:'invoke',ref:second.controls[1].id});
 setTimeout(()=>g.state.revision='b',15);
 assert.equal((await result).status,'effect_unknown');
});
test('selection must show the selected state in the same row, never infer an open from a changed title',async()=>{
 const f=fixture({mode:'background',picture:{elements:[{role:'list item',label:'Beta',element_token:'it',actions:['select'],selected:false}]}});
 const v=await f.select();
 assert.ok(v.controls[0].actions.includes('select'));
 assert.equal(v.capabilities.background,true);
 assert.equal(v.capabilities.foreground,false);
 const r=f.run(v.view,{op:'select',ref:v.controls[0].id});
 setTimeout(()=>{f.state.picture.elements[0]={...f.state.picture.elements[0],selected:true}},15);
 assert.equal((await r).effect,'selection_readback');
});
test('a read-only observation cannot grant native input, an unproven transform cannot grant pointer access',async()=>{
 const f=fixture({picture:{elements:[],capture_id:'x',image:{mimeType:'image/png',data:'bytes'}},crop:async i=>i});
 const v=await f.select({region:{x:0,y:0,width:90,height:90}});
 assert.equal(v.capabilities.background,false);
 assert.equal(v.visual.clickable,false);
 assert.ok(v.image);
});
test('a single launched instance with two windows requires selection, not another launch',async()=>{
 const f=fixture({windows:[],canLaunch:n=>n==='Writer',launch:async()=>{
  f.state.windows=[rows[0],{...rows[0],window_id:77}];
  return {pid:22,birth:'22a'};
 }});
 await f.inspect('Writer');
 const view=await f.inspect('Writer',{requestControl:true});
 const r=await f.run(view.view,{op:'launch',ref:view.launchRef});
 assert.equal(r.status,'verified');
 assert.equal(r.effect,'windows_opened');
 assert.equal(r.windowCount,2);assert.notEqual(r.windows[0].id,r.windows[1].id);
 assert.equal((await f.inspect(r.windows[1].id,{requestControl:true})).reason,'inspect_first');
});
test('a native toggle can expose a string value and a distinct boolean checkbox state',async()=>{
 const node={role:'check box',label:'Inspector',element_index:2,element_token:'a',actions:['press'],value:'0',checked:false};
 const f=fixture({picture:{elements:[node]}});
 const view=await f.select();
 const ref=view.controls[0].id;
 const r=f.run(view.view,{op:'invoke',ref},{op:'check',ref,value:true});
 setTimeout(()=>{f.state.picture.elements[0]={...node,checked:true,value:'1'}},20);
 assert.equal((await r).effect,'postcondition');
});
