import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {cp,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {expect,it} from 'vitest';
import {artifacts,dependencyArtifacts,sha256} from '../scripts/lib/artifacts.mjs';
import {partDigest} from '../scripts/lib/release-combination.mjs';
import {prepareCombination,probePlan,stageProbe,verifyProbe} from '../scripts/lib/release-probe.mjs';

async function fixture(root:string,risk='online'){
 const commit='b'.repeat(40),before='a'.repeat(40),handler='d'.repeat(40),tree='c'.repeat(40),version='2.1.4';
 const operationId=randomUUID(),runner={root:join(root,'run')},run=join(runner.root,operationId);
 const archive=join(root,'archive'),packages=join(run,'stage/packages');
 const manifests:any={};
 await mkdir(run,{recursive:true,mode:0o700});
 async function save(dir:string,value:any){
  const bytes=JSON.stringify({formatVersion:1,state:'staged',sourceTree:tree,...value});
  await writeFile(join(dir,'release.json'),bytes);
  manifests[value.sourceCommit]={version:value.version,tree,manifests:{[value.sourceCommit+'-'+value.role+'/release.json']:sha256(bytes)}};
  return JSON.parse(bytes);
 }
 async function browser(id:string,ver:string,folder:string){
  const dir=join(folder,id+'-browser'),assets=join(dir,'public');
  await mkdir(assets,{recursive:true});
  await writeFile(join(assets,'index.html'),'<html><head><link rel="stylesheet" href="/workbench.css"></head><body><script src="/app.js"></script></body></html>');
  await writeFile(join(assets,'app.js'),"import('./context-status.js');");
  await writeFile(join(assets,'workbench.css'),'body{--coffee:#'+(id===before||risk==='local'?'aabbcc':'ccbbaa')+';}');
  await writeFile(join(assets,'context-status.js'),"export const status='"+(id===before||risk==='online'?'状态':'信息')+"'");
  await writeFile(join(assets,'release-manifest.json'),JSON.stringify({version:ver,sourceCommit:id}));
  return save(dir,{role:'browser',version:ver,sourceCommit:id,assets:await artifacts(assets)});
 }
 const a=await browser(before,'2.1.3',join(archive,before,'packages'));
 const b=await browser(commit,version,packages);
 const dir=join(archive,handler,'packages',handler+'-web');
 await mkdir(join(dir,'dist/src/host'),{recursive:true});
 for(const part of ['src/web','src/shared','plugin/agents/builtins.js','src/host/linux-file-lease.js',
  'src/host/backup-peer-client.js','src/host/backup-key-protocol.js'])
  await cp('dist/'+part,join(dir,'dist',part),{recursive:true});
 await cp('node_modules/ws',join(dir,'node_modules/ws'),{recursive:true,dereference:true});
 const web=await save(dir,{role:'web',version:'2.1.2',sourceCommit:handler,runtime:await artifacts(join(dir,'dist')),
  dependencies:await dependencyArtifacts(join(dir,'node_modules'))});
 const files=['dist/src/web/business.js'];
 const selection={browser:{role:'browser',commit:before},handler:{role:'web',commit:handler,files}};
 const active={commit:before,version:a.version,parts:{browser:{kind:'browser',digest:partDigest(a),
  requires:{handler:{http:['1']}}},handler:{kind:'web-handler',digest:partDigest(web,files),provides:{http:'1'}}}};
 const combination=join(root,'combination');
 await mkdir(combination,{mode:0o700});
 const plan={operationId,repo:join(root,'repo'),records:join(root,'records'),forge:join(root,'repo.git'),
  archive,runner,active,selection,combination,target:{commit,tree,version}};
 const prepared={source:join(archive,commit,'source'),candidate:join(root,'candidate'),packages,commit,tree,status:'passed'};
 const roles={frontend:{commit:before,tree,version:a.version,generation:3},webBusiness:{commit:handler,tree,version:web.version,generation:3},
  web:{commit:handler,tree,version:web.version}};
 const frozen={status:'PREFLIGHT',...plan,candidate:plan.target,running:{control:'managed',roles}};
 return {plan,prepared,frozen,manifests,b,run};
}

it('selects only the accepted archive checkout for qualification and sealing',async()=>{
 const root=await mkdtemp(join(tmpdir(),'combination-'));
 try{
  const {plan,prepared,frozen,b}=await fixture(root);
  expect.soft(probePlan(plan,prepared,frozen,b)).toMatchObject({repo:join(plan.archive,plan.target.commit,'source')});
  await expect(prepareCombination(plan,{...prepared,source:plan.repo},frozen)).rejects.toThrow('probe_source_changed');
  expect(await readdir(plan.combination)).toEqual([]);
 }finally{await rm(root,{recursive:true,force:true});}
});

it.each(['online','local'])('probes real Browser A/B/A and the retained Web handler for %s',async risk=>{
 const root=await mkdtemp(join(tmpdir(),'combination-'));
 try{
  const f=await fixture(root,risk),{plan,prepared,frozen}=f;
  const {selection,target}=probePlan(plan,prepared,frozen,f.b);
  expect(selection.target.handler).toEqual(plan.selection.handler);
  expect(target.parts.handler).toEqual(plan.active.parts.handler);
  expect(Object.keys(target).sort()).toEqual(['commit','parts','version']);
  const scope={active:plan.active,target,selection,releases:f.manifests};
  const pin=await stageProbe(plan,scope);
  const file=join(f.run,'compatibility/probe.mjs');
  expect(sha256(await readFile(file))).toBe(pin);
  const execute=()=>promisify(execFile)(process.execPath,[file],{cwd:join(f.run,'compatibility'),env:{PATH:'/usr/bin:/bin'}});
  const {stdout}=await execute();
  const result=verifyProbe(plan,scope,stdout);
  const {readCompatibility}=await import('../scripts/lib/release-probe.mjs');
  expect(await readCompatibility(plan,scope,pin)).toBe(stdout);
  await expect(readCompatibility(plan,scope,'a'.repeat(64))).rejects.toThrow();
  await expect(readCompatibility(plan,{...scope,target:scope.active},pin)).rejects.toThrow();
  expect(result.logSha256).toBe(sha256(stdout));
  expect(()=>verifyProbe(plan,{...scope,target:scope.active},stdout)).toThrow();
  expect(()=>verifyProbe({...plan,operationId:randomUUID()},scope,stdout)).toThrow();
  const row=JSON.parse(stdout);
  row.http[2]=row.http[1];
  expect(()=>verifyProbe(plan,scope,JSON.stringify(row))).toThrow('probe_readback');
  expect(await readdir(plan.combination)).toEqual([]);
 }finally{await rm(root,{recursive:true,force:true});}
},30000);

it('blocks mixed generations, spoofed handler origins and non-browser changes before issuing a result',async()=>{
 const root=await mkdtemp(join(tmpdir(),'combination-'));
 try{
  const {plan,prepared,frozen,b}=await fixture(root);
  const project=()=>probePlan(plan,prepared,frozen,b);
  Object.assign(plan.active.parts.handler,{privateNote:'unapproved'});
  expect(project).toThrow('probe_selection');
  Reflect.deleteProperty(plan.active.parts.handler,'privateNote');
  frozen.running.roles.webBusiness.generation++;
  expect(project).toThrow();
  frozen.running.roles.webBusiness.generation--;
  const original=plan.selection.handler.commit;
  plan.selection.handler.commit=plan.active.commit;
  expect(project).toThrow();
  plan.selection.handler.commit=original;
  Object.assign(plan.active.parts.browser,{privileged:true});
  await expect(prepareCombination(plan,prepared,frozen)).rejects.toThrow('probe_impact');
  expect(await readdir(plan.combination)).not.toContain('probe.json');
 }finally{await rm(root,{recursive:true,force:true});}
});

it.each(['browser','web'])('refuses changed %s bytes after staging without publishing probe results',async fault=>{
 const root=await mkdtemp(join(tmpdir(),'combination-'));
 try{
  const {plan,prepared,frozen,manifests,b,run}=await fixture(root);
  const {selection,target}=probePlan(plan,prepared,frozen,b);
  await stageProbe(plan,{active:plan.active,target,selection,releases:manifests});
  const dir=join(run,'compatibility');
  await writeFile(fault==='browser'?join(prepared.packages,target.commit+'-browser/public/app.js'):
   join(dir,'resident/dist/src/web/business.js'),'changed');
  await expect(promisify(execFile)(process.execPath,[join(dir,'probe.mjs')],{cwd:dir})).rejects.toThrow('AssertionError');
  expect(await readdir(plan.combination)).toEqual([]);
 }finally{await rm(root,{recursive:true,force:true});}
});
