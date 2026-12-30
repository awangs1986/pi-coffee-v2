import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedSeat} from '../device/seat-guard.mjs';
test('guard cannot select a different login when given a stale session',async()=>{
 await assert.rejects(guardedSeat({policy:{sessionId:'no-such-session'},signal:new AbortController().signal}),/desktop_(session_changed|session_unavailable|login_required)/);
});
test('pre-cancelled guard never requests a display',async()=>{
 await assert.rejects(guardedSeat({policy:{allowReconnect:true},signal:AbortSignal.abort()}),/abort/i);
});
