import {expect,it} from 'vitest';
import {rollingFixture} from './rolling-fixture.js';
import {runJourney} from './rolling-journey.js';

it.runIf(process.platform==='linux')('keeps two authenticated users working across one linked upgrade and rollback',async()=>{
 const f=await rollingFixture({full:true});
 try{
  const evidence=await runJourney(f);
  expect(evidence).toMatchObject({generations:[1,2,3],prompts:{alice:2,bob:2},childStarts:1,answers:1,uploads:1});
 }finally{await f.close();}
},120000);
