import {chmod,link,mkdir,mkdtemp,readFile,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {sha256,dependencyArtifacts} from '../scripts/lib/artifacts.mjs';
import {qualifiedExecutor} from '../scripts/lib/executor-artifact.mjs';
import {treeDigest} from '../src/host/restore-files.js';

const workspaces={'pi-coffee-harness':'harness','pi-coffee-lsp':'lsp','pi-goalplus':'goalplus','context-handoff':'context-handoff'};
const extensions=[...Object.keys(workspaces),'pi-subagents','pi-web-access'];
const packet=(path:string,bytes:string)=>({path,sha256:sha256(bytes)});
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'qualified-executor-'));
 const options={packages:join(root,'incoming'),archive:join(root,'archive')};
 const releases:Record<string,any>={};
 async function build(n:number){
  const commit=String(n).repeat(40),tree='a'.repeat(40),version='2.0.'+n;
  const base=join(n===1?join(options.archive,commit,'packages'):options.packages,commit+'-host');
  const modules=join(base,'node_modules'),bundle=join(modules,'@earendil-works/pi-coding-agent/dist/bundle');
  const cli=join(bundle,'cli.js'),source='throw Error("never execute '+n+'")';
  await mkdir(bundle,{recursive:true});
  await writeFile(cli,source);
  const paths:Record<string,string>={};
  for(const name of extensions){
   const linkTarget=workspaces[name as keyof typeof workspaces];
   const relative='plugin/agents/pi/extensions/'+linkTarget;
   const path=paths[name]=linkTarget?join(base,relative):join(modules,name);
   await mkdir(join(path,'dist'),{recursive:true});
   if(name==='pi-goalplus'||name==='context-handoff')await mkdir(join(path,'src/plugin'),{recursive:true});
   await writeFile(join(path,'package.json'),JSON.stringify({name,version:'1.0.0',pi:{extensions:['./dist/index.js']}}));
   await writeFile(join(path,'dist/index.js'),source);
   if(linkTarget)await symlink('../'+relative,join(modules,name));
  }
  const manifest={formatVersion:1,state:'staged',sourceCommit:commit,sourceTree:tree,role:'host',version,
   dependencies:await dependencyArtifacts(modules)};
  const bytes=JSON.stringify(manifest),file=join(base,'release.json');
  await writeFile(file,bytes);
  releases[commit]={tree,version,manifests:{[commit+'-host/release.json']:sha256(bytes)},...(n===1?{readyRecord:sha256('archive')}: {})};
  return {commit,version,cli:packet(cli,source),paths,modules,file};
 }
 const before=await build(1),after=await build(2);
 const active={commit:before.commit,version:before.version},target={commit:after.commit,version:after.version};
 const scope={active,target,releases,selection:{active:{logic:{role:'host',commit:before.commit}},target:{logic:{role:'host',commit:after.commit}}}};
 const combinationSha256=sha256(JSON.stringify(scope));
 const receipt={status:'READY',commit:after.commit,version:after.version,recordSha256:sha256('record'),scope,combinationSha256};
 const pi=(side=after)=>({engine:'pi',version:side.version,commit:side.commit,combinationSha256,extensions});
 const check=(spec:object)=>qualifiedExecutor(receipt,options,spec);
 return {root,options,receipt,before,after,pi,check,close:()=>rm(root,{recursive:true,force:true})};
}

it('qualifies each Pi CLI from its own pinned Host with exactly the selected workspace and external extension roots',async()=>{
 const f=await fixture();
 try{
  for(const side of [f.before,f.after]){
   const approved=await f.check(f.pi(side));
   expect(approved).toEqual({engine:'pi',version:side.version,cli:side.cli,extensions:await Promise.all(extensions.map(async name=>({
    path:side.paths[name],sha256:await treeDigest(side.paths[name]),...(name==='pi-coffee-harness'?{commands:['coffee-workspace-jobs']}:{})
   })))});
  }
  const selected=await f.check({...f.pi(),extensions:['pi-subagents','pi-coffee-harness']});
  expect(selected.extensions.map((row:any)=>row.path)).toEqual([f.after.paths['pi-subagents'],f.after.paths['pi-coffee-harness']]);
  await writeFile(f.after.cli.path,await readFile(f.before.cli.path));
  await expect(f.check(f.pi())).rejects.toThrow();
  expect((await f.check(f.pi(f.before))).cli).toEqual(f.before.cli);
 }finally{await f.close();}
});

async function codex(f:Awaited<ReturnType<typeof fixture>>){
 const path=join(f.root,'codex'),record=join(f.root,'codex-acceptance.json');
 const bytes='#!/bin/sh\nexit 1\n',cli=packet(path,bytes);
 await writeFile(path,bytes,{mode:0o700});
 const identity={engine:'codex',commit:f.after.commit,version:f.after.version,combinationSha256:f.receipt.combinationSha256};
 const accepted={formatVersion:1,status:'passed',...identity,actualCliVersion:'0.177.3',cli,probes:['chat','work']};
 const seal=async(overrides:object={})=>{
  const content=JSON.stringify({...accepted,...overrides});
  await writeFile(record,content,{mode:0o600});
  return {...identity,acceptance:packet(record,content)};
 };
 return {cli,record,seal,accepted};
}

it('takes Codex only from an independently pinned Chat and Work acceptance record for this combination',async()=>{
 const f=await fixture();
 try{
  const {cli,record,seal}=await codex(f);
  const spec=await seal();
  expect(await f.check(spec)).toEqual({engine:'codex',version:f.after.version,cli});
  await writeFile(record,'{}');
  await expect(f.check(spec)).rejects.toThrow(/evidence/);
  for(const change of [{engine:'pi'},{version:f.before.version},{commit:f.before.commit},{status:'pending'},
   {combinationSha256:sha256('other')},{actualCliVersion:undefined},{actualCliVersion:'unknown'},
   {probes:['chat']},{probes:['work']},{probes:['chat','chat']},{args:['--test']}]){
   await expect(f.check(await seal(change))).rejects.toThrow(/Codex/);
  }
  await expect(f.check({...await seal(),cli})).rejects.toThrow(/selection/);
  await writeFile(cli.path,'changed');
  await expect(f.check(spec)).rejects.toThrow(/Codex/);
 }finally{await f.close();}
});

it('requires a current READY for the requested source, including a sealed fallback release',async()=>{
 const f=await fixture();
 try{
  const {receipt,options}=f;
  for(const change of [{status:'VERIFIED'},{recordSha256:undefined},{commit:f.before.commit},{version:f.before.version}]){
   await expect(qualifiedExecutor({...receipt,...change},options,f.pi())).rejects.toThrow(/READY/);
  }
  for(const change of [{combinationSha256:sha256('other')},{commit:'../other'},{version:f.before.version},
   {engine:'custom'},{cli:f.before.cli},{extensions:[]},{extensions:['pi-coffee-lsp']},
   {extensions:['pi-coffee-harness','pi-coffee-harness']},{extensions:['pi-coffee-harness','../other']}]){
   await expect(f.check({...f.pi(),...change})).rejects.toThrow();
  }
  const active=f.pi(f.before);
  const scope=structuredClone(receipt.scope);
  delete scope.releases[f.before.commit].readyRecord;
  const combinationSha256=sha256(JSON.stringify(scope));
  await expect(qualifiedExecutor({...receipt,scope,combinationSha256},options,{...active,combinationSha256})).rejects.toThrow(/source/);
  const pending=f.check(f.pi());
  receipt.status='VERIFIED';
  await expect(pending).rejects.toThrow(/READY/);
 }finally{await f.close();}
});

it.each(['manifest','workspace','extra','link','external','mode','cli-link'])('refuses altered %s evidence for a Pi release',async variant=>{
 const f=await fixture();
 try{
  const {file,paths,cli,modules}=f.after;
  const harness=paths['pi-coffee-harness'];
  if(variant==='manifest')await writeFile(file,(await readFile(file,'utf8'))+'\n');
  if(variant==='workspace')await writeFile(join(harness,'dist/index.js'),'unknown');
  if(variant==='extra')await writeFile(join(harness,'unsealed.js'),'unknown');
  if(variant==='link'){
   await rename(join(modules,'pi-coffee-harness'),join(modules,'old-link'));
   await symlink(harness,join(modules,'pi-coffee-harness'));
  }
  if(variant==='external')await writeFile(join(paths['pi-web-access'],'dist/index.js'),'unknown');
  if(variant==='mode')await chmod(join(paths['pi-subagents'],'dist/index.js'),0o700);
  if(variant==='cli-link'){
   await rename(cli.path,cli.path+'.real');
   await symlink(cli.path+'.real',cli.path);
  }
  await expect(f.check(f.pi())).rejects.toThrow();
 }finally{await f.close();}
});

it.each(['record-mode','directory-mode','record-link','cli-link','cli-hardlink','not-executable','writable'])(
 'refuses untrusted Codex files (%s) even when their bytes match',async variant=>{
 const f=await fixture();
 try{
  const {cli,record,seal}=await codex(f);
  const spec=await seal();
  if(variant==='record-mode')await chmod(record,0o644);
  if(variant==='directory-mode')await chmod(f.root,0o755);
  if(variant==='record-link'||variant==='cli-link'){
   const file=variant==='record-link'?record:cli.path;
   await rename(file,file+'.real');
   await symlink(file+'.real',file);
  }
  if(variant==='cli-hardlink')await link(cli.path,cli.path+'.alias');
  if(variant==='not-executable')await chmod(cli.path,0o600);
  if(variant==='writable')await chmod(cli.path,0o770);
  await expect(f.check(spec)).rejects.toThrow();
 }finally{await f.close();}
});
