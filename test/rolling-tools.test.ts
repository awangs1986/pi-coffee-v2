import {it,expect} from 'vitest';
import {rollingFixture} from './rolling-fixture.js';
import {openTools} from './rolling-tools.js';

it('keeps the shared tool controller available after the exercise and isolates emergency revocation',async()=>{
 const f=await rollingFixture();
 const id='runner.inspect';
 try{
  (await f.prepare(id,'active',true)).activate();
  const extra=f.controllers.tools.reader()!;
  const tools=await openTools(f,crypto.randomUUID());
  try{
   await tools.hold();
   (await f.prepare(id,'target')).activate();
   await tools.switched();
   await tools.fault();
   expect(f.digest(id)).toBe(f.active.parts[id].digest);
   await tools.restored();
   expect(await extra.inspect({purpose:'testing',platform:'windows'})).toBe('v1');
  }finally{extra.release();await tools.close();}
  const reader=f.controllers.tools.reader()!;
  try{expect(await reader.inspect({purpose:'testing',platform:'windows'})).toBe('v1');}
  finally{reader.release();}
 }finally{await f.close();}
});
