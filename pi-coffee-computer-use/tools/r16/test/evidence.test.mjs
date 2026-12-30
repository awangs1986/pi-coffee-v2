import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewEvidence,reviewLocalSend} from '../review-evidence.mjs';

test('a clean evidence index never grants production approval or accepts mismatched, missing or simulated samples',()=>{
 const pins={hash:'1'.repeat(64),provider:{hash:'2'.repeat(64)},source:{commit:'a'.repeat(40)}};
 const index=['handshake','single','ambiguous'].map(name=>({name,source:'device',path:'sanitized/'+name,
  commit:pins.source.commit,deviceHash:pins.hash,providerHash:pins.provider.hash,receiver:'candidate'}));
 const record={samples:index,unresolved:[],releaseConfirmed:true};
 assert.equal(reviewEvidence(pins,record).complete,true);
 for(const patch of [{samples:index.slice(1)},{unresolved:undefined},{unresolved:['pending']},
   {releaseConfirmed:false},{samples:index.map(x=>({...x,source:'synthetic'}))},
   {samples:index.map(x=>({...x,providerHash:'3'.repeat(64)}))}]){
  assert.equal(reviewEvidence(pins,{...record,...patch}).complete,false);
 }
 assert.equal(reviewEvidence(pins,record).productionApproved,false);
});

test('P2: a managed build needs the actual host, a verified cold delivery and zero-transfer reuse',()=>{
 const pins={hash:'4'.repeat(64),provider:{hash:'5'.repeat(64)},source:{commit:'b'.repeat(40)},
  buildId:'a'.repeat(64),deviceBytes:62926890};
 const samples=['handshake','single','ambiguous'].map(name=>({name,source:'device',path:'sanitized/'+name,
  commit:pins.source.commit,deviceHash:pins.hash,providerHash:pins.provider.hash,receiver:'candidate'}));
 const connected={state:'connected',transport:'rpc',displayStarted:false,buildId:pins.buildId};
 const cold={...connected,deployment:{cached:false,bytes:pins.deviceBytes,deviceHash:pins.hash}};
 const warm={...connected,deployment:{cached:true,bytes:0,deviceHash:pins.hash}};
 const attempts=['localSend','scp'].map((method,i)=>({method,state:i?'verified':'failed',size:pins.deviceBytes,sha256:pins.hash}));
 const delivery={hostCommit:'c'.repeat(40),cold,warm,attempts,reuseAttempts:[]};
 const check=delivery=>reviewEvidence(pins,{samples,unresolved:[],releaseConfirmed:true,delivery});
 assert.equal(check(delivery).complete,true);
 for(const bad of [undefined,{hostCommit:''},{cold:warm},{warm:cold},{attempts:attempts.slice(1)},
     {cold:{...cold,displayStarted:undefined}},{warm:{...warm,buildId:'stale'}},{reuseAttempts:attempts},
     {attempts:[{...attempts[0],state:'verified'},attempts[1]]}]){
  assert.deepEqual(check(bad&&{...delivery,...bad}).gaps,['delivery']);
 }
});

test('LocalSend evidence pairs one verified cold upload with its service receipt and silent reuse',()=>{
 const release={hash:'1'.repeat(64),buildId:'a'.repeat(64),deviceBytes:62929579};
 const connected={state:'connected',transport:'rpc',displayStarted:false,buildId:release.buildId};
 const cold={...connected,deployment:{cached:false,bytes:release.deviceBytes,deviceHash:release.hash}};
 const warm={...connected,deployment:{cached:true,bytes:0,deviceHash:release.hash}};
 const attempt={method:'localSend',state:'verified',size:release.deviceBytes,sha256:release.hash};
 const receipt={operationId:'bfaea7e6-5ef0-4a0a-8731-4a42f20ad3b6',via:'send',state:'staged',
  bytes:release.deviceBytes,sha256:release.hash};
 const check=patch=>reviewLocalSend(release,{hostCommit:'c'.repeat(40),cold,warm,attempts:[attempt],
  receipts:[receipt],reuseAttempts:[],reuseReceipts:[],...patch});
 assert.equal(check({}),true);
 assert.equal(check({receipts:[{...receipt,via:'status'}]}),true);
 for(const patch of [{warm:cold},{cold:warm},{reuseAttempts:[attempt]},{reuseReceipts:[receipt]},
  {reuseReceipts:undefined},{receipts:[]},{receipts:[receipt,receipt]},{attempts:[attempt,attempt]},
  {attempts:[{...attempt,state:'failed'},{...attempt,method:'scp'}]}])assert.equal(check(patch),false);
 for(const bad of [{state:'unknown'},{via:'retry'},{operationId:'unbound'},{bytes:0},
  {sha256:undefined},{sha256:'2'.repeat(64)}])assert.equal(check({receipts:[{...receipt,...bad}]}),false);
});
