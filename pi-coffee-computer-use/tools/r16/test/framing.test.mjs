import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {readFrames} from '../windows/framing.mjs';

test('a frame exceeding its byte budget closes before a newline and cannot release a trailing frame',()=>{
 const input=new PassThrough(),lines=[];
 let failed=0;
 readFrames(input,6,line=>lines.push(line),()=>failed++);
 input.write(Buffer.from('字字'));
 assert.equal(failed,0);
 input.write('x');
 assert.equal(failed,1);
 input.end('\n{}\n');
 assert.deepEqual(lines,[]);
});

test('split UTF-8 and coalesced frames use separate limits',()=>{
 const input=new PassThrough(),lines=[];
 const bytes=Buffer.from('"文"\r\n"台"\n{}\n');
 readFrames(input,6,line=>lines.push(JSON.parse(line)),()=>assert.fail('valid UTF-8 was rejected'));
 input.write(bytes.subarray(0,2));
 input.write(bytes.subarray(2,3));
 input.end(bytes.subarray(3));
 assert.deepEqual(lines,['文','台',{}]);
});

test('malformed UTF-8 cannot silently change an input value',()=>{
 const input=new PassThrough(),lines=[];
 let failed=0;
 readFrames(input,64,line=>lines.push(line),()=>failed++);
 input.write(Buffer.from([0x22,0xc2,0x22,0x0a]));
 assert.deepEqual(lines,[]);
 assert.equal(failed,1);
 input.end();
});
