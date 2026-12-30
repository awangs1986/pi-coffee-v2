import test from 'node:test';
import assert from 'node:assert/strict';
import {runBusiness} from '../examples/business.mjs';

test('the reference client checks its handshake, uses one background edit and reads the new value before stopping',async()=>{
 const sample=await runBusiness();
 assert.equal(sample.evidence,'synthetic');
 assert.equal(sample.handshake,true);
 assert.deepEqual(sample.events,['open','inspect','inspect','run','inspect','receipt','close']);
 assert.equal(sample.readback,'Reviewed ✓');
 assert.equal(sample.receipt,'verified');
 assert.equal(sample.resume,'inspect');
 assert.equal(sample.writes,1);
 assert.equal(sample.closed,true);
});

test('losing the only write reply reopens the same login and reconciles the original ID before readback',async()=>{
 const sample=await runBusiness('loss');
 assert.equal(sample.initial,'effect_unknown');
 assert.equal(sample.reconciled,true);
 assert.equal(sample.resume,'inspect');
 assert.equal(sample.receipt,'verified');
 assert.equal(sample.readback,'Reviewed ✓');
 assert.equal(sample.writes,1);
 assert.equal(sample.closed,true);
 assert.deepEqual(sample.events,['open','inspect','inspect','run','open','reconcile','reconcile','inspect','receipt','close']);
});

test('unknown with no device evidence stays verify-only even if the text appears correct',async()=>{
 const sample=await runBusiness('unknown');
 assert.equal(sample.initial,'effect_unknown');
 assert.equal(sample.receipt,'effect_unknown');
 assert.equal(sample.resume,'verify_only');
 assert.equal(sample.reconciled,false);
 assert.equal(sample.writes,1);
 assert.equal(sample.closed,true);
});

test('a stopped caller returns the writer once and rejects all later edits',async()=>{
 const sample=await runBusiness('stop');
 assert.equal(sample.closed,true);
 assert.equal(sample.initial,'refused');
 assert.equal(sample.writes,0);
 assert.deepEqual(sample.events,['open','inspect','inspect','close']);
});
