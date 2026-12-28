import {it,expect} from 'vitest';
import {join} from 'node:path';
import {rollingFixture} from './rolling-fixture.js';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {openWebOwner} from '../scripts/lib/split-web.mjs';

it('keeps the original browser assets available on an independent Web rollout and reversal',async()=>{
 const f=await rollingFixture();
 try{
  const config={root:join(f.root,'web-owner'),initial:'baseline',minimumBytes:1};
  const resolve=async()=>({receipt:f.receipt,options:f.options});
  await expect(openWebOwner(config,resolve)).rejects.toThrow(/Web member/);
  for(const side of ['active','target'] as const){
   for(const key of ['logic','runner.inspect','handler']){
    delete f.scope[side].parts[key];delete f.scope.selection[side][key];
   }
  }
  f.receipt.combinationSha256=sha256(JSON.stringify(f.scope));
  const owner=await openWebOwner(config,resolve);
  try{
   const web=owner.services.browser,before=web.current();
   const run=(action:string,n:number)=>owner.command({action,plan:'baseline',operationId:'request-'+n,expectedGeneration:n});
   expect((await run('activate',0)).status).toBe('active');
   expect(web.current().commit).toBe(f.target.commit);
   expect(web.get(before.id)?.read('app.js')).toEqual(before.read('app.js'));
   expect((await run('rollback',1)).status).toBe('active');
   expect(web.current().commit).toBe(f.active.commit);
  }finally{await owner.services.close();}
 }finally{await f.close();}
});

it('routes new operations through the selected Web handler while old streams still hold references',async()=>{
 const f=await rollingFixture();
 try{
  for(const side of ['active','target'] as const)for(const key of ['logic','runner.inspect']){
   delete f.scope[side].parts[key];delete f.scope.selection[side][key];
  }
  f.receipt.combinationSha256=sha256(JSON.stringify(f.scope));
  const owner=await openWebOwner({root:join(f.root,'web'),initial:'a',minimumBytes:1},async()=>f);
  try{
   const handler=owner.services.web;
   const read=()=>handler.decide({scope:'identity:1',method:'GET',path:'/api/workspace'});
   const old=await read();
   const release=handler.retain('transfer');
   expect(old.handlerDigest).toEqual(f.active.parts.handler.digest);
   await owner.command({action:'activate',plan:'a',operationId:'web-next',expectedGeneration:0});
   expect((await read()).handlerDigest).toEqual(f.target.parts.handler.digest);
   expect(handler.draining()).toContainEqual(expect.objectContaining({digest:old.handlerDigest,transfer:1}));
   release();
   await owner.command({action:'rollback',plan:'a',operationId:'web-prev',expectedGeneration:1});
   expect((await read()).handlerDigest).toEqual(old.handlerDigest);
  }finally{await owner.services.close();}
 }finally{await f.close();}
});
