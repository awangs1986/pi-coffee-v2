import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {join} from 'node:path';
import {createComputerUse} from '@computer-use/provider';
import {bindCli} from '@computer-use/provider/cli';
import {binding,fixture} from '../examples/standalone.mjs';
import {businessFixture} from '../examples/business.mjs';

function invoke(env,name,args={},raw){
 return new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[join(import.meta.dirname,'../provider/cli.mjs'),name],
   {env:{...process.env,...env},windowsHide:true,timeout:15000});
  let output='',diagnostics='';
  child.stdout.setEncoding('utf8').on('data',data=>output+=data);
  child.stderr.setEncoding('utf8').on('data',data=>diagnostics+=data);
  child.on('error',reject);
  child.once('close',code=>{
   try{
    assert.notEqual(code,null);
    assert.equal(diagnostics.length,0,'CLI must not emit private input or bindings in an error');
    assert.equal(output.trimEnd().split('\n').length,1);
    resolve(JSON.parse(output));
   }catch(error){reject(error)}
  });
  child.stdin.on('error',reject);
  child.stdin.end(raw??JSON.stringify(args));
 });
}
async function host(t,device=fixture(),mode='view',options={}){
 const provider=createComputerUse(device.options);
 const session=await provider.open(binding(mode));
 const cli=await bindCli(session,{signal:device.control.signal,...options});
 t.after(async()=>{await cli.close();await provider.shutdown()});
 return {device,session,cli,call:(name,args)=>invoke(cli.env,name,args)};
}

test('P3-1: an independent command can check a bound session without connecting to the device',async t=>{
 const {call,device}=await host(t);
 const reply=await call('status');
 assert.equal(reply.status,'ok');
 assert.equal(reply.result.state,'unverified');
 assert.equal(reply.result.access,'view');
 assert.deepEqual(device.sent,[]);
});

async function edit(call,value){
 const first=await call('inspect',{window:'Review'});
 assert.equal(first.status,'ok');
 const {result}=await call('inspect',{window:first.result.windowId,requestControl:true});
 assert.equal(result.access,'control');
 return {base:result.view,steps:[{op:'set',ref:result.controls[0].id,value}]};
}

test('separate CLI processes select, edit once, read back, query the trusted receipt and stop one session',async t=>{
 const {call,device}=await host(t,businessFixture(),'background');
 const input=await edit(call,'已核对 ✓');
 const reply=await call('run',input);
 assert.equal(reply.result.status,'verified');
 assert.equal(reply.result.dispatch,'sent');
 assert.equal((await call('inspect',{window:'Review'})).result.controls[0].value,'已核对 ✓');
 const receipt=await call('receipt');
 assert.equal(receipt.result.status,'verified');
 assert.ok(receipt.result.operationId);
 assert.equal(receipt.result.operationId,reply.result.operationId);
 assert.equal(device.writes(),1);
 assert.equal((await call('stop')).result.confirmed,true);
});

test('lost edit reply keeps its original operation across command exits and blocks replays',async t=>{
 const {call,device}=await host(t,businessFixture('loss'),'background');
 const input=await edit(call,'收到');
 const lost=await call('run',input);
 assert.equal(lost.status,'effect_unknown');
 const original=(await call('status')).result.lastOperation.id;
 assert.ok(original);
 assert.equal((await call('run',input)).result.dispatch,'not_sent');
 const after=await call('inspect',{window:'Review'});
 assert.equal(after.result.controls[0].value,'收到');
 assert.equal(after.result.reconciliation.settled,true);
 const receipt=await call('receipt');
 assert.equal(receipt.result.operationId,original);
 assert.equal(receipt.result.status,'verified');
 assert.equal(device.writes(),1);
});

test('a lost local CLI process cannot cause a second write with the same control view',async t=>{
 let sends=0,child,original;
 const device=fixture(message=>{
  if(message.name==='run'){
   original=message.args.operationId;
   sends++;
   // The app already applied the change before the command could report it.
   child.kill();
   return {status:'verified',dispatch:'sent',operationId:original};
  }
 });
 const {call,cli}=await host(t,device,'control');
 await call('inspect',{window:'Sample'});
 const input={base:'v1',steps:[{op:'invoke',ref:'confirm'}]};
 const stale=await call('run',input);
 assert.equal(stale.result.dispatch,'not_sent');
 const grant=await call('inspect',{window:'w1',requestControl:true});
 assert.equal(grant.result.view,input.base);
 child=spawn(process.execPath,[join(import.meta.dirname,'../provider/cli.mjs'),'run'],
  {env:cli.env,windowsHide:true,timeout:10000});
 let output='';
 child.stdout.on('data',chunk=>output+=chunk);
 child.stdin.end(JSON.stringify(input));
 await once(child,'close');
 assert.equal(child.killed,true);
 assert.equal(output,'');
 assert.equal((await call('run',input)).result.dispatch,'not_sent');
 assert.equal((await call('status')).result.lastOperation.id,original);
 assert.equal(sends,1);
});

test('command arguments cannot change session identity, authority or the receipt to query',async t=>{
 const {call,device,cli}=await host(t);
 for(const [name,args] of [
   ['inspect',{window:'Review',mode:'control'}],['status',{target:'foreign'}],
   ['receipt',{operationId:'choose-me'}],['stop',{task:'another'}],['inspect',null],
   ['reopen',{}]
 ]){
  const reply=await call(name,args);
  assert.equal(reply.status,'refused',name);
  assert.equal(reply.result.dispatch,'not_sent');
 }
 const denied=await invoke({...cli.env,CU_CLI_TOKEN:'x'.repeat(64)},'inspect',{window:'Review'});
 assert.equal(denied.status,'refused');
 assert.deepEqual(device.sent,[]);
 await call('inspect',{window:'Review'});
 assert.equal((await call('inspect',{window:'w1',requestControl:true})).reason,'view_only');
});

test('malformed stdin and missing bindings return one structured failure without remote work',async t=>{
 const {device,cli}=await host(t);
 for(const raw of ['{"window":"review"}\n{}',Buffer.from([123,34,119,34,58,34,255,34,125]),
      '{"window":"'+('x'.repeat(2*1024*1024))+'"}']){
  const reply=await invoke(cli.env,'inspect',{},raw);
  assert.equal(reply.reason,'invalid_arguments');
  assert.equal(reply.result.dispatch,'not_sent');
 }
 const noSession=await invoke({CU_CLI_PATH:'',CU_CLI_TOKEN:''},'run',{});
 assert.equal(noSession.reason,'cli_unavailable');
 assert.equal(noSession.result.dispatch,'not_sent');
 assert.deepEqual(device.sent,[]);
});

test('idle expiry and task cancellation retire the endpoint and release the original session',async t=>{
 const {call,session}=await host(t,fixture(),'view',{idleMs:120});
 await new Promise(resolve=>setTimeout(resolve,180));
 assert.equal((await call('status')).reason,'cli_unavailable');
 assert.equal((await session.status()).status,'refused');
 const other=await host(t);
 await other.call('inspect',{window:'Review'});
 other.device.control.abort();
 assert.equal((await other.call('status')).reason,'cli_unavailable');
 assert.equal((await other.cli.close()).confirmed,true);
 assert.equal(other.device.sent.filter(m=>m.name==='close').length,1);
});

test('when a previous tool already dispatched, CLI can reconcile but cannot write until the outcome is known',async t=>{
 const device=businessFixture('unknown');
 const provider=createComputerUse(device.options);
 t.after(()=>provider.shutdown());
 const session=await provider.open(binding('background'));
 const trusted=await edit((name,args)=>session[name](args),'only once');
 assert.equal((await session.run(trusted,'previous-operation')).status,'effect_unknown');
 const cli=await bindCli(session,{signal:device.control.signal,receiptId:'previous-operation'});
 t.after(()=>cli.close());
 const reply=await invoke(cli.env,'reconcile');
 assert.equal(reply.status,'effect_unknown');
 assert.equal(reply.result.reconciliation.blocked,true);
 assert.equal((await invoke(cli.env,'run',trusted)).result.dispatch,'not_sent');
 assert.equal(device.writes(),1);
});

test('stop must report an unconfirmed display return even after the worker stopped',async t=>{
 const device=fixture();
 const state={state:'locked',instance:'test-login',locked:true};
 device.options.extensions={display:{allowReconnect:true,probe:async()=>state,
  async start({client}){
   Object.assign(state,{state:'active',client,locked:false});
   return {active:()=>true,close:async()=>{state.state='taken-over'}};
  }}};
 const {call}=await host(t,device);
 assert.equal((await call('inspect',{window:'Review'})).status,'ok');
 const stop=await call('stop');
 assert.equal(stop.result.confirmed,true);
 assert.equal(stop.result.displayReturned,false);
 assert.equal(stop.status,'error');
 assert.equal(stop.reason,'display_return_unconfirmed');
});

test('CLI handoff drops tool-window authority and starts with a fresh observation and delivered crop',async t=>{
 const region={x:5,y:7,width:3,height:2};
 const image={mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAF0lEQVR4nGP4z8DAAMENDQ2MTMyOTs4AOo0FSof13cEAAAAASUVORK5CYII='};
 const device=fixture(({name,args})=>{
  if(name==='inspect'&&args.requestControl)return {
   status:'observed',windowId:'w1',view:'view-2',access:'control',image,frame:'f2',
   visual:{source:'cua',region,focused:true,clickable:true}
  };
 });
 const provider=createComputerUse(device.options);
 t.after(()=>provider.shutdown());
 const session=await provider.open(binding('control'));
 await session.inspect({window:'Canvas'});
 const cli=await bindCli(session,{signal:device.control.signal});
 t.after(()=>cli.close());
 const take=()=>invoke(cli.env,'inspect',{window:'w1',requestControl:true,image:true,region});
 assert.equal((await take()).reason,'inspect_first');
 assert.equal((await invoke(cli.env,'inspect',{window:'Canvas'})).result.windowId,'w1');
 const crop=await take();
 assert.deepEqual(crop.image,image);
 assert.equal(crop.result.frame,'f2');
 assert.deepEqual(crop.result.visual.region,region);
});

test('the packaged example drives a task without MCP, host configuration or a remote device',async()=>{
 const example=join(import.meta.dirname,'../examples/cli.mjs');
 const {execFileSync}=await import('node:child_process');
 const sample=JSON.parse(execFileSync(process.execPath,[example],{timeout:15000,encoding:'utf8'}));
 assert.deepEqual(sample,{evidence:'synthetic',readback:'Reviewed ✓',receipt:'verified',confirmed:true});
});

test('CLI receipt still names the original operation after a read cannot verify the outcome',async t=>{
 const {call,device}=await host(t,businessFixture('unknown'),'background');
 const input=await edit(call,'unconfirmed');
 assert.equal((await call('run',input)).status,'effect_unknown');
 const id=(await call('status')).result.lastOperation.id;
 assert.ok(id);
 assert.equal((await call('inspect',{window:'Review'})).result.reconciliation.blocked,true);
 const receipt=await call('receipt');
 assert.equal(receipt.status,'effect_unknown');
 assert.equal((await call('status')).result.lastOperation.id,id);
 assert.deepEqual(device.sent.filter(m=>m.name==='receipt').map(m=>m.args.id),[id]);
 assert.equal((await call('run',input)).status,'refused');
 assert.equal(device.writes(),1);
});
