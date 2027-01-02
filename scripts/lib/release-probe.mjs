// Trusted operator side. Read packages as data; the original issuer checks
// every source before any executable bytes go to the isolated CI runner.
import {dirname,isAbsolute,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {lstat,mkdir,open,readFile,readdir,realpath,rename} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {sha256} from './artifacts.mjs';
import {requireMatch,fileDigest} from './release-candidate.mjs';
import {partDigest,qualifyCombination} from './release-combination.mjs';
import {browserView,freezeImpact} from './release-impact.mjs';
import {assessVerification,scoped} from './verification-risk.mjs';

const sha=s=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);
const hash=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const digest=value=>sha256(JSON.stringify(value));
const handlerFile='dist/src/web/business.js';
const byKind=(view,kind)=>Object.keys(view.parts).find(key=>view.parts[key].kind===kind);
const privateDir=async path=>{
 const stat=await lstat(path);
 requireMatch(stat.isDirectory()&&stat.uid===process.getuid()&&!(stat.mode&0o077)&&await realpath(path)===path,'private_path_required');
};
async function publish(path,bytes){
 const file=await open(path,'wx',0o600);
 try{await file.writeFile(bytes);await file.sync();}finally{await file.close();}
}
async function read(path,expected){
 const original=await fileDigest(path),bytes=await readFile(path);
 requireMatch(sha256(bytes)===original&&(!expected||original===expected),'probe_source_changed');
 return bytes;
}

export function probePlan(plan,prepared,frozen,manifest){
 const {active,selection:current,target:identity,operationId}=plan;
 const {commit,tree,version}=identity;
 requireMatch(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(operationId)&&
  sha(commit)&&sha(tree)&&prepared.status==='passed'&&prepared.commit===commit&&prepared.tree===tree&&
  frozen.status==='PREFLIGHT'&&frozen.operationId===operationId&&frozen.candidate.commit===commit&&
  frozen.candidate.tree===tree&&frozen.candidate.version===version&&frozen.running.control==='managed','probe_identity');
 requireMatch(prepared.source===join(plan.archive,commit,'source')&&prepared.source!==plan.repo,'probe_source_changed');
 const {frontend,web,webBusiness}=frozen.running.roles;
 const browser=byKind(active,'browser'),handler=byKind(active,'web-handler');
 requireMatch(browser&&handler&&Object.keys(active.parts).length===2&&
  browserView(active)&&
  isDeepStrictEqual(Object.keys(current).sort(),[browser,handler].sort())&&
  isDeepStrictEqual(current[browser],{role:'browser',commit:active.commit})&&
  isDeepStrictEqual(current[handler],{role:'web',commit:webBusiness?.commit,files:[handlerFile]}),'probe_selection');
 requireMatch(sha(active.commit)&&active.commit===frontend?.commit&&active.version===frontend.version&&
  sha(webBusiness?.commit)&&webBusiness.commit===web?.commit&&webBusiness.version===web.version&&
  web.tree===webBusiness.tree&&Number.isSafeInteger(frontend.generation)&&frontend.generation>=0&&
  frontend.generation===webBusiness.generation,'probe_baseline');
 requireMatch(manifest.role==='browser'&&manifest.formatVersion===1&&manifest.state==='staged'&&
  manifest.sourceCommit===commit&&manifest.sourceTree===tree&&manifest.version===version,'probe_manifest');
 const target={commit,version,parts:structuredClone(active.parts)};
 const part=target.parts[browser];
 part.digest=partDigest(manifest);
 if(part.version!==undefined)part.version=version;
 const impact=freezeImpact(active,target);
 requireMatch(impact.status==='eligible'&&impact.level==='L0'&&isDeepStrictEqual(impact.changed,[browser]),'probe_impact');
 return {repo:prepared.source,target,selection:{active:current,target:{...current,[browser]:{role:'browser',commit}}}};
}

function references(scope){
 const {active,target,selection,releases}=scope;
 const browser=byKind(active,'browser'),handler=byKind(active,'web-handler');
 const info=(commit,role)=>{
  const src=releases[commit],manifest=src.manifests[commit+'-'+role+'/release.json'];
  requireMatch(sha(commit)&&hash(manifest),'probe_manifest');
  return {commit,version:src.version,manifest};
 };
 return {
  before:{...info(active.commit,'browser'),id:active.parts[browser].digest},
  after:{...info(target.commit,'browser'),id:target.parts[browser].digest},
  web:{...info(selection.active[handler].commit,'web'),id:active.parts[handler].digest}
 };
}

// Only the incumbent Web entry and its ws dependency can execute. Never
// require a candidate module or copy the entire node_modules tree again.
export async function stageProbe(plan,scope){
 const {before,after,web}=references(scope);
 const run=join(plan.runner.root,plan.operationId),dir=join(run,'compatibility');
 requireMatch(isAbsolute(run)&&/^[a-f0-9-]{36}$/.test(plan.operationId),'probe_job');
 await privateDir(run);
 await mkdir(dir,{mode:0o700});
 const original=(commit,role)=>join(plan.archive,commit,'packages',commit+'-'+role);
 const resident=original(web.commit,'web'),old=original(before.commit,'browser');
 const inventory={};
 async function stage(path,bytes){
  requireMatch(/^[\w./-]+$/.test(path)&&!path.split('/').some(name=>!name||name==='.'||name==='..'),'probe_file');
  const target=join(dir,path);
  await mkdir(dirname(target),{recursive:true,mode:0o700});
  await publish(target,bytes);
  inventory[path]=sha256(bytes);
 }
 const manifest=await read(join(resident,'release.json'),web.manifest);
 const {runtime,dependencies}=JSON.parse(manifest);
 await stage('resident/release.json',manifest);
 await stage('resident/package.json','{"type":"module"}');
 for(const [name,pin] of Object.entries(runtime)){
  if(!/^(?:src\/(?:web|shared)\/[\w./-]+|src\/host\/(?:backup-peer-client|linux-file-lease|backup-key-protocol)|plugin\/agents\/builtins)\.m?js$/.test(name))continue;
  await stage('resident/dist/'+name,await read(join(resident,'dist',name),pin));
 }
 for(const [name,entry] of Object.entries(dependencies)){
  if(!name.startsWith('ws/'))continue;
  requireMatch(hash(entry.sha256),'probe_dependency');
  await stage('resident/node_modules/'+name,await read(join(resident,'node_modules',name),entry.sha256));
 }
 requireMatch(inventory['resident/node_modules/ws/package.json']&&inventory['resident/'+handlerFile],'probe_dependency');
 const previous=await read(join(old,'release.json'),before.manifest);
 await stage('before/release.json',previous);
 const previousFiles=JSON.parse(previous).assets;
 const incoming=join(run,'stage/packages',after.commit+'-browser/release.json');
 const nextFiles=JSON.parse(await read(incoming,after.manifest)).assets;
 const changes=Object.keys(previousFiles).filter(file=>previousFiles[file]!==nextFiles[file]);
 requireMatch(isDeepStrictEqual(Object.keys(previousFiles).sort(),Object.keys(nextFiles).sort())&&
  changes.some(name=>name!=='release-manifest.json')&&changes.every(name=>
   ['workbench.css','context-status.js','release-manifest.json'].includes(name)),'probe_asset_scope');
 // Equal bytes are already present in the runner's staged Browser. Materialize
 // those locally on CI, transferring only the differing original assets.
 for(const name of changes)await stage('before/public/'+name,await read(join(old,'public',name),previousFiles[name]));
 const input=JSON.stringify({operationId:plan.operationId,scope:digest(scope),before,after,web,inventory});
 await publish(join(dir,'input.json'),input);
 const runner=await readFile(new URL('./release-probe-runner.mjs',import.meta.url),'utf8');
 const script=runner.replace('__PINNED_INPUT__',sha256(input));
 requireMatch(script!==runner,'probe_program');
 await publish(join(dir,'probe.mjs'),script);
 return sha256(script);
}

export function verifyProbe(plan,scope,stdout){
 const {before,after,web}=references(scope);
 requireMatch(typeof stdout==='string'&&Buffer.byteLength(stdout)<16384,'probe_output');
 const {http,...row}=JSON.parse(stdout);
 requireMatch(Array.isArray(http)&&http.length===3&&http.every(sample=>hash(sample.entry)&&hash(sample.assets))&&
  isDeepStrictEqual(http[0],http[2])&&http[0].entry!==http[1].entry&&http[0].assets!==http[1].assets&&
  Number.isSafeInteger(row.pid)&&row.pid>0&&isDeepStrictEqual(row,{
   operationId:plan.operationId,scope:digest(scope),pid:row.pid,handler:web,readback:[before,after,before],
   protected:true,retained:true,neighbor:true}),'probe_readback');
 return {formatVersion:1,status:'passed',scope,logSha256:sha256(stdout)};
}

// A late reply is proof only for the exact pinned program and scope. This
// path has no SSH call, even when the original probe produced no output.
export async function readCompatibility(plan,scope,program){
 const dir=join(plan.runner.root,plan.operationId,'compatibility');
 await privateDir(dir);
 requireMatch(hash(program)&&await fileDigest(join(dir,'probe.mjs'))===program,'probe_changed');
 const reply=join(dir,'probe.log');
 const info=await lstat(reply).catch(error=>{if(error.code!=='ENOENT')throw error;});
 requireMatch(info?.isFile()&&info.size<16384,'inspect_original_probe');
 const stdout=(await read(reply)).toString();
 verifyProbe(plan,scope,stdout);
 return stdout;
}

export async function prepareCombination(plan,prepared,frozen,checkpoint={}){
 const {records,archive,forge,active,combination}=plan;
 const {candidate,packages}=prepared;
 requireMatch([plan.repo,records,archive,combination,candidate,packages].every(path=>typeof path==='string'&&isAbsolute(path))&&
  sha(plan.target.commit),'probe_paths');
 await privateDir(combination);
 const names=await readdir(combination);
 requireMatch(checkpoint.dispatched?
  names.includes('selection.json')&&names.every(name=>['selection.json','probe.log','probe.json'].includes(name)):
  !names.length||checkpoint.local&&isDeepStrictEqual(names,['selection.json']),'probe_exists');
 const manifest=JSON.parse(await read(join(packages,plan.target.commit+'-browser/release.json')));
 const {repo,target,selection}=probePlan(plan,prepared,frozen,manifest);
 // Check the operator's original checkout for drift. The issuer independently
 // reopens the archived checkout with the same permissions as acceptance.
 const reviewed=await assessVerification(plan.repo,frozen);
 requireMatch(scoped(reviewed.risk),'probe_requires_browser_patch');
 const descriptor={repo,records,archive,forge,active,target,candidate,packages,combination};
 const path=join(combination,'selection.json'),body=JSON.stringify(selection)+'\n';
 if(names.length)await read(path,sha256(body));
 else{
  await checkpoint.begin?.();
  await publish(path,body);
 }
 const {scope}=await qualifyCombination({...descriptor,mode:'scope'});
 const {frontend,webBusiness}=frozen.running.roles;
 for(const role of [frontend,webBusiness]){
  const release=scope.releases[role.commit];
  requireMatch(release?.version===role.version&&release.tree===role.tree&&hash(release.readyRecord),'probe_baseline');
 }
 requireMatch(scope.releases[target.commit].tree===plan.target.tree,'probe_identity');
 const {runCompatibility}=await import('./release-prepare.mjs');
 if(checkpoint.local&&!checkpoint.dispatched){
  const dir=join(plan.runner.root,plan.operationId,'compatibility');
  if(await lstat(dir).catch(e=>{if(e.code!=='ENOENT')throw e;})){
   await privateDir(dir);
   await rename(dir,dir+'.interrupted-'+randomUUID());
  }
 }
 const stdout=checkpoint.dispatched?await readCompatibility(plan,scope,checkpoint.dispatched.program):
  await runCompatibility(plan,await stageProbe(plan,scope),checkpoint);
 const result=verifyProbe(plan,scope,stdout);
 for(const [name,content] of [['probe.log',stdout],['probe.json',JSON.stringify(result)+'\n']]){
  if(names.includes(name))await read(join(combination,name),sha256(content));
  else await publish(join(combination,name),content);
 }
 const folder=await open(combination,'r');
 try{await folder.sync();}finally{await folder.close();}
 return {...descriptor,expectedCombination:digest(scope)};
}
