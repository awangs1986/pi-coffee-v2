import {join} from 'node:path';
import {expect,it} from 'vitest';
import {sha256} from '../scripts/lib/artifacts.mjs';
import * as members from '../scripts/lib/release-members.mjs';
import {RollingController} from '../scripts/lib/rolling-controller.mjs';
import {primeGroup,observeGroup} from '../scripts/lib/rolling-owner.mjs';
import {rollingFixture} from './rolling-fixture.js';

type Group = Awaited<ReturnType<typeof rollingFixture>>;
function owner(f:Group,probe=()=>observeGroup(f.controllers),root='state') {
  const data={assertHeld(){},observe:()=>({ownerEpoch:'fixture',mount:'same',format:1,writer:'held',
    checkpoint:'idle',recovery:'idle',rollbackProtected:true})};
  const control=new RollingController({controllers:f.controllers,root:join(f.root,root),minimumBytes:1,members,data,probe});
  return {
    control,
    up:()=>control.apply({receipt:f.receipt,options:f.options,operationId:'up',expectedGeneration:0}),
    back:(receipt=f.receipt,expectedGeneration=1)=>control.apply({receipt,options:f.options,operationId:'back',
      side:'active',expectedGeneration}),
  };
}

async function crash(f:Group,role:'web'|'host') {
  const worker=f.controllers[role], before=worker.observe();
  const key=role==='web'?'handler':'logic';
  expect(before).toMatchObject({ready:true,activePid:expect.any(Number),commit:f.scope.selection.target[key].commit});
  // This PID belongs to a private child freshly forked by this fixture.
  process.kill(before.activePid!,'SIGTERM');
  await expect.poll(()=>worker.observe()).toMatchObject({
    activePid:before.activePid,commit:before.commit,activeDigest:before.activeDigest,ready:false,
  });
}

it.runIf(process.platform==='linux').each(['web','host'] as const)(
  'restores a failed %s worker only under the exact recorded release and verifies the recovered group',async role=>{
    const f=await rollingFixture();
    try {
      await primeGroup(f.controllers,f.receipt,f.options,'active');
      const reads:string[]=[];
      const operator=owner(f,async()=>{
        const ok=await observeGroup(f.controllers);
        if(ok)reads.push(f.controllers[role].observe().commit!);
        return ok;
      });
      const installed=await operator.up();
      expect(installed).toMatchObject({status:'active',generation:1});
      await crash(f,role);
      const key=role==='web'?'handler':'logic';
      expect(members.readMember(f.controllers,key,f.target.parts[key])).toBeUndefined();

      const other=structuredClone(f.receipt);
      other.scope.releases[f.target.commit].fingerprint=sha256('other qualification');
      other.combinationSha256=sha256(JSON.stringify(other.scope));
      await expect(operator.back(other)).rejects.toThrow();
      await expect(owner(f,undefined,'unrecorded').back(f.receipt,0)).rejects.toThrow();
      expect(await operator.control.status()).toEqual(installed);
      expect(f.controllers[role].observe().ready).toBe(false);
      expect(reads).toEqual([f.target.commit]);

      expect(await operator.back()).toMatchObject({status:'active',generation:2,commit:f.active.commit});
      expect(f.controllers[role].observe()).toMatchObject({
        ready:true,commit:f.active.commit,activeDigest:f.active.parts[key].digest,
      });
      expect(reads).toEqual([f.target.commit,f.active.commit]);
      expect(await observeGroup(f.controllers)).toBe(true);
    } finally {await f.close();}
  },30000);

it.runIf(process.platform==='linux')('loads the selected commits even when both business modules keep identical bytes',async()=>{
  const f=await rollingFixture({sameBusiness:true});
  try {
    const {active,target,controllers,receipt,options,scope}=f;
    const operator=owner(f);
    await primeGroup(controllers,receipt,options,'active');
    expect(target.parts.handler).toEqual(active.parts.handler);
    expect(target.parts.logic).toEqual(active.parts.logic);
    const web=controllers.web.observe(),host=controllers.host.observe();
    expect(await operator.up()).toMatchObject({status:'active',sources:sha256(JSON.stringify(scope.selection.target))});
    for(const [worker,prior] of [[controllers.web,web],[controllers.host,host]] as const) {
      expect(worker.observe()).toMatchObject({commit:target.commit,activeDigest:prior.activeDigest,ready:true});
      expect(worker.observe().activePid).not.toBe(prior.activePid);
    }
    expect(await operator.back()).toMatchObject({status:'active',sources:sha256(JSON.stringify(scope.selection.active))});
    expect(controllers.web.observe().commit).toBe(active.commit);
    expect(controllers.host.observe().commit).toBe(active.commit);
  }finally{await f.close();}
},30000);

it.runIf(process.platform==='linux')('rejects a different browser origin with the old asset digest before changing any route',async()=>{
  const f=await rollingFixture();
  try {
    f.target.parts.client={...f.active.parts.client};
    f.receipt.combinationSha256=sha256(JSON.stringify(f.scope));
    await primeGroup(f.controllers,f.receipt,f.options,'active');
    const operator=owner(f);
    await expect(operator.up()).rejects.toThrow('Member content mismatch');
    expect(await operator.control.status()).toEqual({status:'baseline',generation:0});
    expect(f.controllers.host.observe().commit).toBe(f.active.commit);
    expect(f.controllers.web.observe().commit).toBe(f.active.commit);
    expect(f.digest('client')).toBe(f.active.parts.client.digest);
  }finally{await f.close();}
},30000);

it.runIf(process.platform==='linux')('records the failed but identified target if a worker exits during the deployment probe',async()=>{
  const f=await rollingFixture();
  try {
    await primeGroup(f.controllers,f.receipt,f.options,'active');
    const operator=owner(f,async()=>{
      if(f.controllers.web.observe().commit===f.target.commit)await crash(f,'web');
      return observeGroup(f.controllers);
    });
    expect(await operator.up()).toMatchObject({status:'review',generation:1,commit:f.target.commit});
    expect(await operator.back()).toMatchObject({status:'active',generation:2,commit:f.active.commit});
    expect(await observeGroup(f.controllers)).toBe(true);
  }finally{await f.close();}
},30000);

it.runIf(process.platform==='linux')('restarts a failed retained worker from its own authorized archive on reversal',async()=>{
  const f=await rollingFixture();
  try {
    f.target.parts.handler={...f.active.parts.handler};
    f.scope.selection.target.handler={...f.scope.selection.active.handler};
    f.receipt.combinationSha256=sha256(JSON.stringify(f.scope));
    await primeGroup(f.controllers,f.receipt,f.options,'active');
    const operator=owner(f), first=f.controllers.web.observe().activePid;
    expect(await operator.up()).toMatchObject({status:'active'});
    expect(f.controllers.web.observe().activePid).toBe(first);
    await crash(f,'web');
    expect(await operator.back()).toMatchObject({status:'active',generation:2});
    expect(f.controllers.web.observe()).toMatchObject({commit:f.active.commit,ready:true});
    expect(f.controllers.web.observe().activePid).not.toBe(first);
    expect(await observeGroup(f.controllers)).toBe(true);
  } finally {await f.close();}
},30000);

it.runIf(process.platform==='linux')('blocks a crash rollback if another member has the right bytes from an unexpected commit',async()=>{
  const f=await rollingFixture({sameBusiness:true});
  try {
    await primeGroup(f.controllers,f.receipt,f.options,'active');
    const operator=owner(f), installed=await operator.up();
    await crash(f,'web');
    (await f.prepare('logic','active')).activate();
    expect(f.controllers.host.observe()).toMatchObject({commit:f.active.commit,activeDigest:f.target.parts.logic.digest});
    await expect(operator.back()).rejects.toThrow('baseline');
    expect(await operator.control.status()).toEqual(installed);
    expect(f.controllers.web.observe().ready).toBe(false);
    expect(f.digest('client')).toBe(f.target.parts.client.digest);
  } finally {await f.close();}
},30000);

it('refuses an otherwise eligible next combination that strands a retained third browser after restart',async()=>{
 const f=await rollingFixture();
 const {retainBrowser}=await import('../scripts/lib/browser-retention.mjs');
 const {prepareBrowser}=await import('../dist/src/web/browser-preview.js');
 const {BrowserRouter}=await import('../dist/src/web/browser-router.js');
 const {mkdir,writeFile}=await import('node:fs/promises');
 const {artifacts}=await import('../scripts/lib/artifacts.mjs');
 const dir=join(f.root,'earlier');
 try{
  await mkdir(dir);
  const meta={sourceCommit:'0'.repeat(40),version:'2.0.0'};
  await writeFile(join(dir,'release-manifest.json'),JSON.stringify(meta));
  await writeFile(join(dir,'app.js'),'export const earlier=true;');
  await writeFile(join(dir,'index.html'),'<head><script type="module" src="/app.js"></script></head>');
  const earlier=await prepareBrowser(dir,{role:'browser',...meta,assets:await artifacts(dir)});
  await retainBrowser(join(f.root,'state'),new BrowserRouter(earlier),
    {parts:{client:{kind:'browser',digest:earlier.id,requires:{handler:{http:['1']}}}}});
  f.active.parts.handler.provides={http:'1'};
  f.active.parts.client.requires={handler:{http:['1','2']}};
  f.target.parts.handler.provides={http:'2'};
  f.target.parts.client.requires={handler:{http:['1','2']}};
  f.receipt.combinationSha256=sha256(JSON.stringify(f.scope));
  await primeGroup(f.controllers,f.receipt,f.options,'active');
  const operator=owner(f);
  await expect(operator.up()).rejects.toThrow(/retained browser/i);
  expect(f.controllers.web.observe().activeDigest).toBe(f.active.parts.handler.digest);
  expect((await operator.control.status()).generation).toBe(0);
  f.target.parts.handler.provides={http:'1'};
  f.receipt.combinationSha256=sha256(JSON.stringify(f.scope));
  expect(await operator.up()).toMatchObject({status:'active',generation:1});
 }finally{await f.close();}
});
