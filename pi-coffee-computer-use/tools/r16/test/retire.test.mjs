import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createComputerUse} from '../provider/index.mjs';
import {binding,fixture} from '../examples/standalone.mjs';

test('a disconnected relay can prove it never started a replacement worker',async()=>{
 for(const [mode,previousStopped,workerStarted,expected] of [
  ['control',true,false,true],
  ['control',true,undefined,false], // older relay or failure after starting the task
  ['control',true,'false',false],
  ['control',false,false,false],
  ['view',false,false,false]
 ]){
  let opens=0;
  const f=fixture((m,child)=>{
   if(m.name==='open'&&++opens===2){
    child.stdout.end(JSON.stringify({id:m.id,error:'desktop_session_disconnected',workerStarted})+'\n');
    return null;
   }
   if(m.name==='inspect'&&m.args.window==='lost'){
    child.stdout.write(JSON.stringify({id:m.id,error:'desktop_session_changed'})+'\n');
    return null;
   }
   if(m.name==='close')return {confirmed:previousStopped};
  });
  const provider=createComputerUse(f.options),session=await provider.open(binding(mode));
  assert.equal((await session.inspect({window:'doc'})).status,'ok');
  const refused=await session.inspect({window:'lost'});
  assert.equal(refused.reason,'desktop_session_disconnected');
  assert.equal(refused.result.dispatch,'not_sent');
  assert.equal((await session.close()).confirmed,expected,
   JSON.stringify({mode,previousStopped,workerStarted}));
  const retirement=await provider.retire();
  assert.equal(retirement.ready,expected);
  assert.equal(retirement.reason,expected?undefined:'stop_unknown');
 }
});

test('a prior unconfirmed release blocks version replacement even after explicit close',async()=>{
 const f=fixture(m=>m.name==='close'?{confirmed:false}:undefined);
 const p=createComputerUse(f.options),s=await p.open(binding());
 await s.inspect({window:'doc'});
 assert.equal((await s.close()).confirmed,false);
 const result=await p.retire();
 assert.equal(result.ready,false);
 assert.equal(result.reason,'stop_unknown');
 await assert.rejects(p.open(binding()),/provider_retired/);
 assert.equal(f.sent.filter(m=>m.name==='close').length,1);
});
test('a healthy replacement drains the old stream then admits only a fresh observation',async()=>{
 const f=fixture();
 const p=createComputerUse(f.options),s=await p.open(binding());
 await s.inspect({window:'doc'});
 assert.equal((await p.retire()).ready,true);
 assert.equal((await s.inspect({window:'doc'})).status,'refused');
 const p2=createComputerUse(f.options),fresh=await p2.open(binding());
 assert.equal((await fresh.status()).result.state,'unverified');
 assert.equal((await fresh.inspect({window:'doc'})).status,'ok');
 assert.deepEqual(f.sent.map(m=>m.name),['open','inspect','close','open','inspect']);
 await p2.shutdown();
});
test('invalid protocol and premature EOF are isolated from the next healthy consumer',async()=>{
 for(const fault of ['garbage','eof']){
  const f=fixture((m,child)=>{
   if(m.name!=='open')return;
   if(fault==='garbage')child.stdout.write('noise\n');
   else child.stdout.end();
   return null;
  });
  const s=await createComputerUse(f.options).open(binding());
  const r=await s.inspect({window:'doc'});
  assert.equal(r.phase,'handshake');
  assert.equal(r.status,'refused');
  assert.equal((await s.close()).confirmed,false);
 }
});

// Synchronize on the old worker/display returning, not a timeout. Retiring
// halfway through reconnect must neither reopen nor forget the old lease.
for(const fault of ['worker','display']){
 test('retirement waits for interrupted '+fault+' release and preserves a negative acknowledgement',async()=>{
  const entered=Promise.withResolvers(),finish=Promise.withResolvers();
  const hold=async()=>{entered.resolve();await finish.promise};
  const f=fixture(async({name})=>{
   if(name==='close'&&fault==='worker'){
    await hold();
    return {confirmed:false};
   }
  });
  const seat={state:'locked',instance:'test-login',locked:true};
  let released=0;
  const display={allowReconnect:true,probe:async()=>({...seat}),async start({client}){
   Object.assign(seat,{state:'active',locked:false,client});
   return {active:()=>true,async close(){
    ++released;
    if(fault==='display'){
     await hold();
     throw Error('display_return_unconfirmed');
    }
    Object.assign(seat,{state:'locked',locked:true});
   }};
  }};
  const p=createComputerUse({...f.options,extensions:{display}});
  const s=await p.open(binding('control'));
  const read=()=>s.inspect({window:'doc'});
  assert.equal((await read()).status,'ok');
  assert.equal((await s.inspect({window:'w1',requestControl:true})).status,'ok');
  Object.assign(seat,{state:'locked',locked:true});
  const interrupted=read();
  await entered.promise;
  const retiring=p.retire();
  const early=await Promise.race([retiring.then(()=>true),new Promise(resolve=>setImmediate(resolve,false))]);
  finish.resolve();
  const [result,observation]=await Promise.all([retiring,interrupted]);
  assert.equal(early,false);
  assert.equal(observation.status,'refused');
  assert.equal(result.ready,false);
  assert.equal(result.reason,fault==='worker'?'stop_unknown':'display_return_unconfirmed');
  assert.equal(result.receipts[0].confirmed,fault!=='worker');
  assert.equal(result.receipts[0].displayReturned,fault!=='display');
  assert.deepEqual(await s.close(),result.receipts[0]);
  assert.equal(released,1);
  assert.deepEqual(f.sent.map(m=>m.name),['open','inspect','inspect','close']);
 });
}
