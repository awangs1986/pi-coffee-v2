import test from 'node:test';
import assert from 'node:assert/strict';
import {createDesktop} from '../windows/desktop.mjs';
import {openScheduler} from '../windows/scheduler.mjs';

// The two Cua windows have identical captions and the same PID.
// Only the selected private element token can identify which field changed.
async function fixture(t,mode){
 const scheduler=await openScheduler({command:process.env.CU_SCHEDULER,mode});
 t.after(()=>scheduler.close());
 const windows=[1,2].map(window_id=>({pid:71,window_id,title:'Edit',app_name:'Editor'}));
 const app={foreground:2,events:[],values:['A','B'],sequence:0};
 const desktop=createDesktop({mode,scheduler,current:async()=>true,supports:()=>true,
  guard:async({window_id})=>({birth:'first',owner:0,layout:'stable',
   focused:window_id===app.foreground,foreground:app.foreground}),
  async schedule(step,command){
   const {command:name}=await scheduler.dispatch({operationId:'op-'+(++app.sequence),
    op:step.op,chord:!!command.args.keys,delivery:command.args.delivery_mode??'foreground'});
   app.onScheduled?.();
   return name;
  },
  async call(name,args){
   if(name==='list_windows')return {windows};
   if(name==='get_window_state'){
    const index=args.window_id-1;
    return {pid:71,window_id:args.window_id,elements:[{role:'Edit',is_password:false,
      element_token:'field-'+index,value:app.values[index],enabled:true}]};
   }
   app.events.push([name,args.delivery_mode]);
   if(app.error)return app.error;
   if(name==='set_value')app.values[Number(args.element_token.slice(6))]=args.value;
   if(name==='bring_to_front')app.foreground=args.window_id;
   if(name==='type_text'){
    const focused=app.foreground-1;
    assert.equal(args.element_token,'field-'+focused);
    app.values[focused]+=args.text;
   }
   return {committed:true};
  }
 });
 const {windows:choices}=await desktop.inspect({window:'Edit'});
 const window=choices[0].id;
 const view=await desktop.inspect({window});
 const control=()=>desktop.inspect({window,requestControl:true});
 const set=a=>desktop.run({base:a.view,steps:[{op:'set',ref:a.controls[0].id,value:'修订'}]});
 return {app,desktop,window,view,control,set};
}

test('ordinary activity in another window preserves a background edit, explicit takeover cancels even during scheduling',async t=>{
 const {app,desktop,control,set}=await fixture(t,'background');
 app.onScheduled=()=>{app.foreground=3};
 const a=await control();
 assert.equal(a.image,undefined);
 assert.deepEqual(a.controls[0].actions,['set']);
 assert.equal((await set(a)).effect,'value_readback');
 assert.deepEqual(app.values,['修订','B']);
 assert.equal(app.foreground,3);
 app.onScheduled=()=>desktop.invalidate();
 const revoked=await set(await control());
 assert.equal(revoked.dispatch,'not_sent');
 assert.equal(revoked.reason,'binding_changed');
 assert.deepEqual(app.events,[['set_value','background']]);
});

test('a stale token never grants fallback, confirmed unsupported background offers a fresh view, ambiguity cancels the offer',async t=>{
 const {app,control,set,desktop}=await fixture(t,'control');
 app.error={committed:false,effect:'refused',code:'stale_element'};
 const stale=await set(await control());
 assert.equal(stale.dispatch,'not_sent');
 assert.equal(stale.reason,'stale_element');
 assert.notEqual(stale.route,'foreground');
 const a=await control();
 assert.equal(a.route,undefined);
 app.error={error:true,effect:'refused',code:'background_unavailable'};
 const blocked=await set(a);
 assert.equal(blocked.route,'foreground');
 assert.match(blocked.next,/Inspect/);
 assert.equal((await desktop.run({base:a.view,steps:[{op:'activate'}]})).dispatch,'not_sent');
 const fresh=await control();
 assert.equal(fresh.route,'foreground');
 assert.ok(fresh.commands.includes('activate'));
 app.error={error:true,effect:'unverifiable',code:'background_unavailable'};
 const uncertain=await set(fresh);
 assert.equal(uncertain.status,'effect_unknown');
 assert.equal(uncertain.canReplay,false);
 assert.notEqual(uncertain.route,'foreground');
 assert.equal((await control()).route,undefined);
 assert.deepEqual(app.events,[['set_value','background'],['set_value','background'],['set_value','background']]);
});

test('view, old control references, background-only restrictions and lost focus block input',async t=>{
 const read=await fixture(t,'view');
 assert.equal((await read.control()).reason,'view_only');
 assert.equal((await read.set(read.view)).dispatch,'not_sent');
 assert.deepEqual(read.app.events,[]);
 const limited=await fixture(t,'background');
 limited.app.error={error:true,effect:'refused',code:'background_unavailable'};
 assert.equal((await limited.set(await limited.control())).route,'blocked');
 const restricted=await limited.control();
 assert.deepEqual(restricted.commands,[]);
 assert.equal((await limited.desktop.run({base:restricted.view,steps:[{op:'activate'}]})).dispatch,'not_sent');
 assert.deepEqual(limited.app.events,[['set_value','background']]);
 const {app,control,desktop}=await fixture(t,'control');
 app.foreground=1;
 const old=await control(),fresh=await control();
 assert.equal((await desktop.run({base:fresh.view,steps:[{op:'set',ref:old.controls[0].id,value:'x'}]})).dispatch,'not_sent');
 const focused=await control();
 app.onScheduled=()=>{app.foreground=2};
 const lost=await desktop.run({base:focused.view,steps:[{op:'key',key:'Tab'}]});
 assert.equal(lost.reason,'focus_required');
 assert.equal(lost.dispatch,'not_sent');
 assert.deepEqual(app.events,[]);
});

test('an independent client gets semantic hints first and is blocked from retrying an unknown attempt',async t=>{
 const {createComputerUse}=await import('../provider/index.mjs');
 const {fixture:channel,binding}=await import('../examples/standalone.mjs');
 const {mkdtemp,rm}=await import('node:fs/promises');
 const {join}=await import('node:path');
 const {tmpdir}=await import('node:os');
 const root=await mkdtemp(join(tmpdir(),'cu-guidance-'));
 const {app,desktop,window}=await fixture(t,'control');
 const endpoint=channel(async({name,args})=>{
  if(name==='inspect')return desktop.inspect(args);
  if(name==='run')return {operationId:args.operationId,...await desktop.run(args)};
  if(name==='reconcile')return {status:'effect_unknown',dispatch:'unknown'};
 });
 const provider=createComputerUse({...endpoint.options,root});
 t.after(async()=>{await provider.shutdown();await rm(root,{recursive:true,force:true})});
 const s=await provider.open(binding('control'));
 const inspect=async(requestControl=false)=>(await s.inspect({window,requestControl})).result;
 assert.equal((await inspect()).guidance.route,'control');
 const a=await inspect(true);
 assert.equal(a.guidance.route,'background');
 assert.deepEqual(a.guidance.actions,['set']);
 const set=(v,id)=>s.run({base:v.view,steps:[{op:'set',ref:v.controls[0].id,value:'new'}]},id);
 app.error={effect:'refused',code:'background_unavailable'};
 assert.equal((await set(a,'first')).status,'refused');
 const b=await inspect(true);
 assert.equal(b.guidance.route,'foreground');
 assert.deepEqual(b.guidance.actions,['activate']);
 app.error={effect:'unverifiable',error:true,code:'background_unavailable'};
 assert.equal((await set(b,'second')).status,'effect_unknown');
 assert.equal((await inspect()).guidance.reason,'resolve_previous_outcome');
 assert.equal((await inspect(true)).reason,'pending_receipt');
 assert.equal((await set(b,'third')).reason,'pending_receipt');
 assert.equal(app.events.length,2);
});

test('a refused background edit can finish once in the selected window only when interruption is allowed',async t=>{
 const {createComputerUse}=await import('../provider/index.mjs');
 const {fixture:channel,binding}=await import('../examples/standalone.mjs');
 for(const mode of ['control','background']){
  const {app,desktop,window}=await fixture(t,mode);
  app.values[0]='';
  const endpoint=channel(async({name,args})=>{
   if(name==='inspect')return desktop.inspect(args);
   if(name==='run')return {operationId:args.operationId,...await desktop.run(args)};
  });
  const provider=createComputerUse(endpoint.options);
  t.after(()=>provider.shutdown());
  const session=await provider.open(binding(mode));
  const inspect=async(requestControl=false)=>(await session.inspect({window,requestControl})).result;
  const send=(v,step,id)=>session.run({base:v.view,steps:[step]},id);
  await inspect();
  const view=await inspect(true);
  app.error={error:true,effect:'refused',code:'background_unavailable'};
  const decline=await send(view,{op:'set',ref:view.controls[0].id,value:'修订'},'edit');
  assert.equal(decline.result.dispatch,'not_sent');
  assert.equal(app.foreground,2);
  assert.deepEqual(app.values,['','B']);
  app.error=undefined;
  const fresh=await inspect(true);
  assert.equal(fresh.guidance.route,mode==='control'?'foreground':'blocked');
  const activation=await send(fresh,{op:'activate'},'focus');
  if(mode==='background'){
   assert.equal(activation.result.dispatch,'not_sent');
   assert.equal(app.foreground,2);
   assert.deepEqual(app.values,['','B']);
   assert.deepEqual(app.events,[['set_value','background']]);
   continue;
  }
  assert.equal(activation.result.effect,'focused');
  assert.equal(app.foreground,1);
  const focused=await inspect(true);
  assert.equal(focused.windowId,window);
  assert.equal(focused.guidance.route,'foreground');
  assert.ok(focused.guidance.actions.includes('type'));
  const written=await send(focused,{op:'type',ref:focused.controls[0].id,value:'修订'},'type');
  assert.equal(written.result.effect,'value_readback');
  assert.equal((await inspect()).controls[0].value,'修订');
  assert.deepEqual(app.values,['修订','B']);
  assert.deepEqual(app.events,[['set_value','background'],['bring_to_front',undefined],['type_text','foreground']]);
 }
});
