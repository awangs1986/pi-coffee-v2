import {it,expect} from 'vitest';
import {mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {ToolReleases} from '../src/host/tool-registry/releases.js';
import {DesktopReleases,type DesktopSource} from '../src/host/tool-registry/desktop-releases.js';

it('reserves reader capacity until confirmed exit and keeps old receipt handles usable after recycling it',async()=>{
 const root=await mkdtemp(join(tmpdir(),'release-budget-'));
 const tools=new ToolReleases(2);
 await mkdir(join(root,'dist'));
 const stage=async(n:number)=>{
  const version='1.0.'+n,entry='dist/reader.mjs';
  const code="export const id='runner.inspect',api=1,version='"+version+"';export function inspect(){return {summary:'private code'}}";
  await writeFile(join(root,entry),code);
  return {root,entry,id:'runner.inspect',version,digest:sha256(JSON.stringify([[entry,sha256(code)]]))};
 };
 try{
  const first=await tools.prepare(await stage(1));tools.activate(first,undefined);
  const reader=tools.reader()!;
  const second=await tools.prepare(await stage(2));tools.activate(second,first.digest);
  expect(tools.draining()).toEqual([{...first,state:'draining',turn:1,call:0,device:0,unconfirmed:0}]);
  const next=await stage(3);
  await expect(tools.prepare(next)).rejects.toThrow(/capacity/i);
  await expect(tools.rollback(second)).rejects.toThrow(/capacity/i);
  expect(tools.current(first.id)).toBe(second);
  expect(await reader.inspect({purpose:'testing',platform:'windows'})).toBe('private code');
  reader.release();
  await expect.poll(()=>tools.draining()).toEqual([]);
  const third=await tools.prepare(next);
  tools.discard(third);
  await expect.poll(()=>tools.observe(third).state).toBe('retired');
  expect(tools.observe(first)).toMatchObject({state:'retired',turn:0});
  expect((await tools.rollback(second)).digest).toBe(first.digest);
 }finally{await tools.close();await rm(root,{recursive:true,force:true});}
});

function source(n:number,shutdown=async()=>{}):DesktopSource{
 const version='0.13.'+n;
 return {
  id:'desktop-runner',version,digest:sha256(String(n)),assets:sha256('fixture'),coexist:true,
  async load(){
   return {id:'desktop-runner',version,capabilities:[
    {name:'desktop.status',description:'status',effect:'read',inputSchema:{type:'object'}},
    {name:'desktop.inspect',description:'inspect',effect:'observe',inputSchema:{type:'object'}},
    {name:'desktop.run',description:'run',effect:'write',inputSchema:{type:'object'}}
   ],open:async()=>{throw Error('No device call expected');},shutdown};
  }
 };
}

it('reserves pending provider loads and shutdown work, then reuses capacity without losing old observations',async()=>{
 const releases=new DesktopReleases(2);
 const entered=Promise.withResolvers<void>(),start=Promise.withResolvers<void>(),stopped=Promise.withResolvers<void>();
 const next=source(2);
 let loads=0;
 const available={...source(3),async load(){loads++;return source(3).load();}};
 try{
  const old=await releases.prepare(source(1,()=>stopped.promise));
  releases.activate(old,undefined);
  const loading=releases.prepare({...next,async load(){entered.resolve();await start.promise;return next.load();}});
  await entered.promise;
  const extra=releases.prepare(available);
  start.resolve();
  const second=await loading;
  await expect(extra).rejects.toThrow(/capacity/i);
  expect(loads).toBe(0);
  releases.activate(second,old.digest);
  expect(releases.draining()).toEqual([{...old,state:'closing',turn:0,call:0,device:0,unconfirmed:0}]);
  await expect(releases.prepare(available)).rejects.toThrow(/capacity/i);
  await expect(releases.rollback(second)).rejects.toThrow(/capacity/i);
  expect(releases.current()).toBe(second);
  stopped.resolve();
  await expect.poll(()=>releases.draining()).toEqual([]);
  const third=await releases.prepare(available);
  expect(loads).toBe(1);
  releases.discard(third);
  await expect.poll(()=>releases.observe(third)?.state).toBe('retired');
  expect(releases.observe(old)?.state).toBe('retired');
  expect((await releases.rollback(second)).digest).toBe(old.digest);
 }finally{start.resolve();stopped.resolve();await releases.shutdown();}
});

it('counts an unconfirmed provider stop without disclosing its error or accepting new work for it',async()=>{
 const releases=new DesktopReleases(2);
 try{
  const old=await releases.prepare(source(1,async()=>{throw Error('private endpoint');}));
  releases.activate(old,undefined);
  const second=await releases.prepare(source(2));releases.activate(second,old.digest);
  await expect.poll(()=>releases.draining()).toEqual([{...old,state:'unknown',turn:0,call:0,device:0,unconfirmed:0}]);
  await expect(releases.prepare(source(3))).rejects.toThrow(/capacity/i);
  expect(releases.current()).toBe(second);
 }finally{await releases.shutdown();}
});

it.each([0,1,1.5,2.5,Infinity])('rejects an unusable budget of %s when creating either controller',capacity=>{
 expect(()=>new ToolReleases(capacity)).toThrow(/capacity/i);
 expect(()=>new DesktopReleases(capacity)).toThrow(/capacity/i);
});
