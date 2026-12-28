import {it,expect} from 'vitest';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {prepareMember,readMember} from '../scripts/lib/release-members.mjs';
import {rollingFixture} from './rolling-fixture.js';

it('prepares isolated Web and Host workers and a tool, then commits or restores each selected release synchronously',async()=>{
 const f=await rollingFixture();
 try{
  for(const key of ['handler','logic','runner.inspect']){
   const before=await f.prepare(key,'active',true);
   expect(f.digest(key)).toBeUndefined();
   before.assertReady();
   expect(before.activate()).toBeUndefined();
   expect(f.digest(key)).toBe(f.active.parts[key].digest);
   const next=await f.prepare(key,'target');
   expect(f.digest(key)).toBe(f.active.parts[key].digest);
   next.assertReady();
   expect(next.activate()).toBeUndefined();
   expect(f.digest(key)).toBe(f.target.parts[key].digest);
   const restore=await f.prepare(key,'active');
   expect(f.digest(key)).toBe(f.target.parts[key].digest);
   restore.activate();
   expect(f.digest(key)).toBe(f.active.parts[key].digest);
  }
 }finally{await f.close();}
});

it('publishes the browser router only on commit and preserves old documents across rollback',async()=>{
 const f=await rollingFixture();
 try{
  const before=await f.prepare('client','active',true);
  expect(f.controllers).not.toHaveProperty('browser');
  before.activate();
  const router=(f.controllers as any).browser;
  const old=router.current();
  const abandoned=await f.prepare('client','target');
  await abandoned.discard();
  expect(()=>abandoned.activate()).toThrow();
  const next=await f.prepare('client','target');
  expect(router.current()).toBe(old);
  next.activate();
  expect(f.digest('client')).toBe(f.target.parts.client.digest);
  expect(router.get(old.id)).toBe(old);
  (await f.prepare('client','active')).activate();
  expect(router.current().read('app.js').body.toString()).toBe('export const build=1');
  expect(router.get(f.target.parts.client.digest)).toBeDefined();
 }finally{await f.close();}
});

it('reads the bound desktop provider and never substitutes the reader for a missing desktop package',async()=>{
 const {DesktopReleases}=await import('../src/host/tool-registry/desktop-releases.js');
 const desktop=new DesktopReleases(),f=await rollingFixture();
 const id='desktop-runner',version='0.13.2',assets=sha256('synthetic');
 const digest=sha256('installed');
 try{
  const initial=await desktop.prepare({id,version,digest,assets,coexist:true,load:async()=>({
   id,version,capabilities:[
    {name:'desktop.status',effect:'read',description:'Status',inputSchema:{type:'object'}},
    {name:'desktop.inspect',effect:'observe',description:'Inspect',inputSchema:{type:'object'}},
    {name:'desktop.run',effect:'write',description:'Run',inputSchema:{type:'object'}}
   ],open:async()=>{throw Error('No device input');}
  })});
  desktop.activate(initial,undefined);
  const controllers={...f.controllers,desktop};
  f.active.parts[id]={kind:'plugin',version,assets,digest};
  f.target.parts[id]={...f.target.parts['runner.inspect'],assets};
  const {scope}=f.receipt;
  scope.selection.target[id]=scope.selection.target['runner.inspect'];
  f.receipt.combinationSha256=sha256(JSON.stringify(scope));
  expect(readMember(controllers,id,f.active.parts[id])).toBe(digest);
  await expect(prepareMember(controllers,f.receipt,f.options,id)).rejects.toThrow('Unsupported desktop package');
  expect(desktop.current()).toBe(initial);
 }finally{await desktop.shutdown();await f.close();}
});

it('fails closed on archive damage, mismatched release identity and receipt mutation during a grouped prepare',async()=>{
 const f=await rollingFixture();
 try{
  const key='runner.inspect',commit=f.active.commit;
  const file=join(f.options.archive,commit,'packages',commit+'-host','release.json');
  const original=await readFile(file);
  await writeFile(file,Buffer.concat([original,Buffer.from(' ')]));
  await expect(f.prepare(key,'active',true)).rejects.toThrow('Member manifest mismatch');
  await writeFile(file,original);
  const forged={...f.receipt,commit:'9'.repeat(40)};
  await expect(prepareMember(f.controllers,forged,f.options,key,'active',true)).rejects.toThrow('Release identity mismatch');
  const before=await f.prepare(key,'active',true);
  f.target.parts[key].digest=sha256('swapped');
  expect(()=>before.assertReady()).toThrow('READY');
  expect(()=>before.activate()).toThrow('READY');
  await before.discard();
  expect(f.digest(key)).toBeUndefined();
  expect(readMember(f.controllers,'other',{kind:'plugin'})).toBeUndefined();
 }finally{await f.close();}
});
