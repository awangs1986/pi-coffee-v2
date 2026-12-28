import {mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {it,expect} from 'vitest';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {combinationScope,recordCombination,qualifyCombination,archiveRecord} from '../scripts/lib/release-combination.mjs';
import {recordRelease} from '../scripts/lib/release-record.mjs';

async function release(root:string){
 const identity={commit:'b'.repeat(40),tree:'c'.repeat(40),sourceFingerprint:sha256('source')};
 const notes='Synthetic review';
 await writeFile(join(root,'acceptance.md'),notes);
 const candidate={identity,version:'2.0.5',node:process.version,hashes:{'acceptance.md':sha256(notes)},
  manifests:{},review:sha256('review'),lock:sha256('lock'),plan:sha256('plan'),
  steps:['checks'],finished:'2026-12-01T00:00:00Z',probes:['http'],lines:[]};
 return {root,records:join(root,'records'),candidate};
}

it('reuses VERIFIED without promoting it, creating a remote proof or reading through a writer lock',async()=>{
 const root=await mkdtemp(join(tmpdir(),'release-record-'));
 try{
  const options=await release(root);
  const status=()=>recordRelease({...options,mode:'status'});
  await expect(status()).rejects.toThrow();
  expect(await readdir(root)).toEqual(['acceptance.md']);
  const verified=await recordRelease({...options,mode:'verify'});
  expect(verified).toMatchObject({status:'VERIFIED',deployment:'unchecked'});
  const dir=join(options.records,'PI-COFFEEV2',verified.version,verified.commit);
  const before=await readdir(dir);
  await expect(status()).resolves.toEqual(verified);
  expect(await readdir(dir)).toEqual(before);
  expect(await readdir(root)).not.toContain('remote-after.json');
  await writeFile(join(dir,'.record.lock'),'busy');
  await expect(status()).rejects.toThrow('record_locked');
  expect(await readFile(join(dir,'.record.lock'),'utf8')).toBe('busy');
 }finally{await rm(root,{recursive:true,force:true});}
});

it('only seals the exact verified release after main, tree and required checks agree',async()=>{
 const root=await mkdtemp(join(tmpdir(),'release-forge-'));
 try{
  const options=await release(root);
  const {candidate}=options;
  const {commit:main,tree}=candidate.identity;
  const remote={main,tree,required:['linux'],ciState:'success'};
  const seal=(state=remote)=>recordRelease({...options,mode:'seal',readRemote:async()=>state});
  await expect(seal()).rejects.toThrow('verify_first');
  await recordRelease({...options,mode:'verify'});
  for(const state of [{...remote,main:tree},{...remote,tree:main},{...remote,ciState:'pending'}]){
   await expect(seal(state)).rejects.toThrow(state.ciState==='pending'?'required_ci':'remote_identity');
  }
  expect(await readdir(root)).not.toContain('remote-after.json');
  const ready=await seal();
  expect(ready).toMatchObject({status:'READY',deployment:'unchecked'});
  const status=(state=remote)=>recordRelease({...options,mode:'status',readRemote:async()=>state});
  await expect(status({...remote,required:['linux','browser']})).rejects.toThrow('remote_changed');
  await expect(status()).resolves.toEqual(ready);
  await writeFile(join(root,'remote-after.json'),JSON.stringify(remote));
  await expect(status()).rejects.toThrow('remote_changed');
 }finally{await rm(root,{recursive:true,force:true});}
});


function pair(){
 const source=(commit:string,version:string)=>{
  const identity={commit,tree:'d'.repeat(40),sourceFingerprint:sha256(commit)};
  const manifests:Record<string,string>={};
  const roles:Record<string,any>={};
  for(const role of ['browser','web','host']){
   const manifest={version,sourceCommit:commit,sourceTree:identity.tree,role,assets:{'app.js':sha256(commit)},
    runtime:{'plugin/x.js':sha256('plugin '+commit)},dependencies:{abc:{sha256:sha256('abc'),executable:false}}};
   roles[role]=manifest;
   manifests[commit+'-'+role+'/release.json']=sha256(JSON.stringify(manifest));
  }
  return {roles,candidate:{identity,version,manifests,lock:sha256('dependencies'),
    hashes:{'plan.sha256':sha256('plan'),'release.tar.gz':sha256('archive '+commit)}}};
 };
 const old='1'.repeat(40),next='2'.repeat(40);
 const releases={[old]:source(old,'2.0.4'),[next]:source(next,'2.0.5')};
 const {roles}=releases[old];
 // Independent sha256sum vectors for the old runtime plus non-executable
 // dependency "abc", and for the single selected dist/plugin/x.js file.
 const whole='e61263f108957a8fec5d5ff227981f92e34128b386a9f3f44623e83199b10957';
 const plugin='a48ac03ce1b7f0d2b928c9fb50b695894811650f18e39e5db4eddb8dbb0e5e3e';
 const active={commit:old,version:'2.0.4',parts:{
  browser:{kind:'browser',digest:sha256(JSON.stringify(roles.browser.assets)),requires:{web:{http:['1']}}},
  web:{kind:'web',digest:whole,provides:{http:'1'}},
  host:{kind:'host',digest:whole},
  plugin:{kind:'plugin',digest:plugin}
 }};
 const target={...structuredClone(active),commit:next,version:'2.0.5'};
 target.parts.browser.digest=sha256(JSON.stringify(releases[next].roles.browser.assets));
 const baseline={browser:{role:'browser',commit:old},web:{role:'web',commit:old},host:{role:'host',commit:old},
  plugin:{role:'host',commit:old,files:['dist/plugin/x.js']}};
 const selection={active:baseline,target:{...structuredClone(baseline),browser:{role:'browser',commit:next}}};
 return {active,target,selection,releases};
}

it('binds each selected part and the tested dependencies to its original whole-package inventory',()=>{
 const input=pair();
 const scope=combinationScope(input);
 expect(scope).toMatchObject({active:input.active,target:input.target,selection:input.selection,
  releases:{[input.active.commit]:{version:'2.0.4'},[input.target.commit]:{version:'2.0.5'}}});
 expect(scope.releases[input.active.commit].manifests).toEqual(input.releases[input.active.commit].candidate.manifests);
 for(const [mutate,reason] of [
  [x=>x.target.version='2.0.4','release_identity'],
  [x=>{const release=x.releases[x.target.commit];x.target.version=release.candidate.version=release.roles.browser.version='2.0.4';},'version_not_advanced'],
  [x=>x.selection.target.browser.commit=x.active.commit,'part_digest'],
  [x=>x.selection.target.plugin.files=['dist/unknown.js'],'part_file'],
  [x=>x.selection.target.host.role='web','part_role'],
  [x=>x.target.parts.web.digest=sha256('other'),'part_digest'],
  [x=>Reflect.deleteProperty(x.selection.target,'plugin'),'part_selection']
 ] as Array<[(x:ReturnType<typeof pair>)=>unknown,string]>){
  const value=pair();mutate(value);expect(()=>combinationScope(value)).toThrow(reason);
 }
});

it('keeps the mixed selection separate and refuses a bare READY, failed receipt, changed configuration or log',async()=>{
 const root=await mkdtemp(join(tmpdir(),'release-combination-'));
 try{
  const input=pair(),combination=join(root,'combination');
  await mkdir(combination);
  const base=await release(root);
  const releaseInfo=input.releases[input.target.commit].candidate;
  const candidate={...base.candidate,...releaseInfo,hashes:{...base.candidate.hashes,...releaseInfo.hashes}};
  input.releases[input.target.commit].candidate=candidate;
  const {commit:main,tree}=candidate.identity;
  const readRemote=async()=>({main,tree,required:['linux'],ciState:'success'});
  const options={...base,candidate,readRemote};
  const scope=combinationScope(input);
  const log='Compatibility probe v1\n',probe={formatVersion:1,scope,status:'passed',logSha256:sha256(log)};
  const save=(value=probe)=>writeFile(join(combination,'probe.json'),JSON.stringify(value));
  const run=(mode='status')=>recordCombination({...options,mode,combination,scope:combinationScope(input)});
  await writeFile(join(combination,'probe.log'),log);
  await save({...probe,status:'failed'});
  await expect(run('verify')).rejects.toThrow('combination_probe');
  await save();
  await recordRelease({...options,mode:'verify'});
  await expect(run('seal')).rejects.toThrow('verify_combination_first');
  const verified=await run('verify');
  expect(verified).toMatchObject({status:'VERIFIED',scope,deployment:'unchecked'});
  const whole=await recordRelease({...options,mode:'seal'});
  await expect(run()).resolves.toEqual(verified);
  const ready=await run('seal');
  expect(ready).toMatchObject({status:'READY',scope,deployment:'unchecked'});
  await expect(run()).resolves.toEqual(ready);
  // A fresh operator may serialize the same view in another key order.
  input.target={parts:input.target.parts,commit:input.target.commit,version:input.target.version};
  await expect(run()).resolves.toEqual(ready);
  await expect(recordRelease({...options,mode:'status'})).resolves.toEqual(whole);
  await writeFile(join(combination,'probe.log'),log+'changed');
  await expect(run()).rejects.toThrow('combination_log');
  await writeFile(join(combination,'probe.log'),log);
  input.target.parts.web.provides.http='2';
  await expect(run()).rejects.toThrow('combination_scope');
  input.target.parts.web.provides.http='1';
  input.releases[input.active.commit].candidate.hashes['plan.sha256']=sha256('changed');
  await expect(run()).rejects.toThrow('combination_scope');
 }finally{await rm(root,{recursive:true,force:true});}
});

it('checks each retained role against its own sealed archive, never against a new main',async()=>{
 const root=await mkdtemp(join(tmpdir(),'release-archive-'));
 try{
  const options=await release(root);
  const {commit:main,tree}=options.candidate.identity;
  const seal={...options,mode:'seal',readRemote:async()=>({main,tree,required:['linux'],ciState:'success'})};
  await recordRelease({...options,mode:'verify'});
  await expect(archiveRecord(options)).rejects.toThrow('archive_not_ready');
  const ready=await recordRelease(seal);
  await expect(archiveRecord(options)).resolves.toEqual(ready);
  for(const changed of [{lock:sha256('new')},{plan:sha256('new')},{hashes:{...options.candidate.hashes,'release.tar.gz':sha256('new')}}]){
   await expect(archiveRecord({...options,candidate:{...options.candidate,...changed}})).rejects.toThrow('stale_record');
  }
  await writeFile(join(root,'remote-after.json'),JSON.stringify({main,tree,required:['linux'],ciState:'failure'}));
  await expect(archiveRecord(options)).rejects.toThrow('required_ci');
 }finally{await rm(root,{recursive:true,force:true});}
});

it('rejects untrusted archive references before opening a checkout',async()=>{
 const root=await mkdtemp(join(tmpdir(),'release-archive-path-'));
 try{
  const {active,target,selection}=pair();
  selection.active.host.commit='../other';
  await writeFile(join(root,'selection.json'),JSON.stringify(selection));
  await expect(qualifyCombination({combination:root,active,target,candidate:root,packages:root,archive:root})).rejects.toThrow('part_release');
 }finally{await rm(root,{recursive:true,force:true});}
});

it('never falls back to a whole-package status when combination inputs are partial or malformed',async()=>{
 const root=await mkdtemp(join(tmpdir(),'release-status-cli-'));
 try{
  const command=(...args:string[])=>promisify(execFile)(process.execPath,['scripts/release-ready.mjs',
   'status','--candidate',root,'--packages',root,'--combination',root,...args]);
  await expect(command()).rejects.toMatchObject({code:1,stderr:JSON.stringify({status:'BLOCKED',reason:'combination_usage'})+'\n'});
  const {active,target,selection}=pair();
  const current=join(root,'active.json'),next=join(root,'target.json');
  await writeFile(current,JSON.stringify(active));await writeFile(next,JSON.stringify(target));
  selection.target.web.commit='bad';
  await writeFile(join(root,'selection.json'),JSON.stringify(selection));
  await expect(command('--archive',root,'--active',current,'--target',next)).rejects.toMatchObject({
   code:1,stderr:JSON.stringify({status:'BLOCKED',reason:'part_release'})+'\n'
  });
  expect((await readdir(root)).sort()).toEqual(['active.json','selection.json','target.json']);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('refuses a rewritten release note even when copied sidecar metadata still names the right candidate',async()=>{
 const root=await mkdtemp(join(tmpdir(),'release-note-'));
 try{
  const options=await release(root);
  const result=await recordRelease({...options,mode:'verify'});
  const dir=join(options.records,'PI-COFFEEV2',result.version,result.commit);
  const note=join(dir,'release.md');
  const swapped=(await readFile(note,'utf8')).replace('Synthetic review','Different review');
  const metadata=await readFile(join(dir,'record-'+result.recordSha256+'.json'));
  await writeFile(note,swapped);
  const prefix=join(dir,'record-'+sha256(swapped));
  await writeFile(prefix+'.json',metadata);
  await writeFile(prefix+'.md',swapped);
  await expect(recordRelease({...options,mode:'status'})).rejects.toThrow('stale_record');
 }finally{await rm(root,{recursive:true,force:true});}
});

it.each([['web-handler','web'],['business','host']])('binds a replaceable %s to files from its own role', (kind,role)=>{
 const input=pair();
 for(const side of ['active','target'] as const){
  input[side].parts.plugin.kind=kind;
  input.selection[side].plugin.role=role;
 }
 expect(()=>combinationScope(input)).not.toThrow();
 input.selection.target.plugin.role=role==='web'?'host':'web';
 expect(()=>combinationScope(input)).toThrow('part_role');
});

it.each(['web','host'])('rejects a retained %s role when only dependency bytes or permissions changed',role=>{
 const input=pair();
 expect(()=>combinationScope(input)).not.toThrow();
 const manifest=input.releases[input.active.commit].roles[role];
 const original=manifest.dependencies.abc;
 for(const change of [{sha256:sha256('different bytes')},{executable:true}]){
  manifest.dependencies.abc={...original,...change};
  expect(()=>combinationScope(input)).toThrow('part_digest');
 }
});
