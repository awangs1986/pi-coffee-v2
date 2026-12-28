import {it,expect} from 'vitest';
import {MishuCoreSlot} from '../src/host/mishu-core-release.js';

it('updates only the compatible core, rejects stale and busy commits, and keeps the Pi extension root fixed',()=>{
 const core=(version:string)=>({root:'/trusted/'+version,version,core:{MISHU_HOST_API_VERSION:1,singleTurnNotice:()=>version}} as any);
 const owner=new MishuCoreSlot(core('0.5.0-r1.1'));
 const caller=owner.plugin.core;
 const candidate=core('0.5.0-r1.2');
 expect(()=>owner.select(candidate,0,false)).toThrow();
 expect(()=>owner.select({...candidate,core:{MISHU_HOST_API_VERSION:2}},0,true)).toThrow();
 expect(caller.singleTurnNotice('task')).toBe('0.5.0-r1.1');
 owner.select(candidate,0,true);
 expect(caller.singleTurnNotice('task')).toBe('0.5.0-r1.2');
 expect(owner.plugin.root).toBe('/trusted/0.5.0-r1.1');
 expect(()=>owner.select(owner.baseline,0,true)).toThrow();
 owner.select(owner.baseline,1,true);
 expect(caller.singleTurnNotice('task')).toBe('0.5.0-r1.1');
});

import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {treeDigest} from '../src/host/restore-files.js';
import {mishuRelease} from '../scripts/lib/mishu-release.mjs';

it('prevents a disabled, incompatible or modified MISHU package from replacing the active core',async()=>{
 const root=await mkdtemp(join(tmpdir(),'mishu-pair-'));
 const prepare=async(version:string,api:number)=>{
  const dir=join(root,version);
  for(const part of ['src','dist'])await mkdir(join(dir,part),{recursive:true,mode:0o700});
  await writeFile(join(dir,'package.json'),JSON.stringify({name:'pi-coffee-mishu',version,
   exports:{'./core':{import:'./dist/core.js'}},pi:{extensions:['./src/coffee.ts']}}),{mode:0o600});
  await writeFile(join(dir,'src/coffee.ts'),'// identical entry',{mode:0o600});
  await writeFile(join(dir,'dist/core.js'),'module.exports=new Proxy({MISHU_HOST_API_VERSION:'+api+'},{get:(t,k)=>t[k]??(()=>1)})',{mode:0o600});
  return {root:dir,version,digest:await treeDigest(dir)};
 };
 try{
  const active=await prepare('0.5.0-r1.1',1),target=await prepare('0.5.0-r1.2',1);
  const slot=new MishuCoreSlot({...active,core:{MISHU_HOST_API_VERSION:1} as any});
  const host={mishuCoreOwner:()=>({baseline:slot.baseline,status:()=>slot.status(),select:(p:any,n:number)=>slot.select(p,n,true)})};
  const control={lock:(fn:Function)=>fn({assertHeld(){}})};
  const pair={active,target,status:'READY',api:1};
  const apply={action:'mishu-activate',operationId:'first',expectedGeneration:0};
  const disabled=await mishuRelease({root,pair,control,host:{}});
  await expect(disabled(apply)).rejects.toThrow();
  const incompatible=await mishuRelease({root,pair:{...pair,target:await prepare('0.5.0-r1.3',2)},control,host});
  await expect(incompatible(apply)).rejects.toThrow();
  const run=await mishuRelease({root,pair,control,host});
  expect(await run(apply)).toMatchObject({version:target.version,generation:1});
  expect(await run(apply)).toMatchObject({generation:1});
  expect(await run({action:'mishu-rollback',operationId:'second',expectedGeneration:1})).toMatchObject({version:active.version});
  await writeFile(join(target.root,'dist/core.js'),'throw Error("modified")');
  await expect(run({...apply,operationId:'third',expectedGeneration:2})).rejects.toThrow(/refused/);
  expect(slot.status().version).toBe(active.version);
 }finally{await rm(root,{recursive:true,force:true});}
});
