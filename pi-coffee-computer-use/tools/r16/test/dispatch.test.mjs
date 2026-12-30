import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openScheduler} from '../windows/scheduler.mjs';
import {writerLease} from '../windows/writer.mjs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('Rust admits one semantic action per operation and refuses foreground on a background lease',async t=>{
 const s=await openScheduler({command:process.env.CU_SCHEDULER,mode:'background'});
 t.after(()=>s.close());
 const set={operationId:'once',op:'set',delivery:'background'};
 const choice=await s.dispatch(set);
 assert.equal(choice.command,'set_value');
 assert.equal(choice.engine,'rust');
 await assert.rejects(s.dispatch(set),/operation_consumed/);
 await assert.rejects(s.dispatch({operationId:'two',op:'activate'}),/foreground_denied/);
 await s.close();
 await assert.rejects(s.dispatch({...set,operationId:'after'}),/scheduler_unavailable/);
});
test('a second project cannot write on the same desktop until the previous writer releases',async t=>{
 const key=randomUUID(),name=process.platform==='win32'?'\\\\.\\pipe\\cu-test-'+key:join(tmpdir(),key);
 const a=writerLease(name),b=writerLease(name);
 t.after(async()=>{await a.release();await b.release()});
 await a.acquire();await assert.rejects(b.acquire(),/desktop_busy/);
 assert.equal(b.held(),false);
 await a.release();await b.acquire();assert.equal(b.held(),true);
});
