// A combination selects bytes from whole independently verified releases.
// It never relabels an old role directory or modifies its release.json.
import {isAbsolute,join,resolve} from 'node:path';
import {homedir} from 'node:os';
import {readFile,realpath} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {sha256} from './artifacts.mjs';
import {recordRelease} from './release-record.mjs';
import {readForge} from './release-forge.mjs';
import {fileDigest,inspectCandidate,requireMatch} from './release-candidate.mjs';
import {assertDeploymentVersion} from './release-version.mjs';

const roles=['browser','web','host'];
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const keys=(value,names)=>object(value)&&isDeepStrictEqual(Object.keys(value).sort(),[...names].sort());
const commitId=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value);

function ordered(value){
 if(Array.isArray(value))return value.map(ordered);
 if(!object(value))return value;
 return Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])]));
}

export function partDigest(manifest,files){
 requireMatch(roles.includes(manifest?.role),'part_role');
 if(manifest.role==='browser'){
  requireMatch(files===undefined&&object(manifest.assets),'part_file');
  return sha256(JSON.stringify(manifest.assets));
 }
 const {runtime,dependencies}=manifest;
 requireMatch(object(runtime)&&object(dependencies),'part_role');
 if(files===undefined)return sha256(JSON.stringify({runtime,dependencies}));
 requireMatch(Array.isArray(files)&&files.length>0&&new Set(files).size===files.length,'part_file');
 return sha256(JSON.stringify([...files].sort().map(file=>{
  requireMatch(typeof file==='string'&&!file.split('/').some(s=>!s||s==='.'||s==='..'),'part_file');
  const [root,...segments]=file.split('/');
  const inventory=root==='dist'?runtime:root==='node_modules'?dependencies:null;
  const name=segments.join('/');
  requireMatch(inventory&&Object.hasOwn(inventory,name),'part_file');
  return [file,inventory[name]];
 })));
}

// The isolated compatibility probe records this complete scope along with
// its result. Changes to either contract, the selection or a package invalidate it.
export function combinationScope({active,target,selection,releases}){
 requireMatch(keys(selection,['active','target']),'part_selection');
 const sources={};
 for(const [side,view] of Object.entries({active,target})){
  const origin=releases[view?.commit]?.candidate;
  requireMatch(commitId(view?.commit)&&origin?.identity.commit===view.commit&&origin.version===view.version,'release_identity');
  requireMatch(object(view.parts)&&keys(selection[side],Object.keys(view.parts)),'part_selection');
  for(const [name,part] of Object.entries(view.parts)){
   const row=selection[side][name];
   requireMatch(keys(row,row?.files===undefined?['commit','role']:['commit','role','files']),'part_selection');
   const {commit,role,files}=row;
   const source=releases[commit];
   requireMatch(commitId(commit)&&source?.candidate.identity.commit===commit,'part_release');
   const {candidate}=source;
   const manifest=source.roles[role];
   requireMatch(roles.includes(role)&&manifest?.role===role&&manifest.sourceCommit===commit&&
    manifest.sourceTree===candidate.identity.tree&&manifest.version===candidate.version,'part_role');
   requireMatch(roles.includes(part?.kind)?part.kind===role&&files===undefined:files!==undefined,'part_role');
   if(part.kind==='web-handler')requireMatch(role==='web','part_role');
   if(part.kind==='business'||part.kind==='plugin')requireMatch(role==='host','part_role');
   requireMatch(part.digest===partDigest(manifest,files),'part_digest');
   sources[commit]={version:candidate.version,tree:candidate.identity.tree,manifests:candidate.manifests,
    lock:candidate.lock,archive:candidate.hashes['release.tar.gz'],configuration:candidate.hashes['plan.sha256'],
    ...(source.record?{readyRecord:source.record.recordSha256}:{}),fingerprint:sha256(JSON.stringify(candidate))};
  }
  requireMatch(Object.values(selection[side]).some(row=>row.commit===view.commit),'part_release');
 }
 requireMatch(active.commit!==target.commit&&!Object.values(selection.active).some(row=>row.commit===target.commit),'version_not_advanced');
 for(const [commit,source] of Object.entries(sources)){
  if(commit===target.commit)continue;
  try{
   assertDeploymentVersion({sourceCommit:commit,version:source.version},{sourceCommit:target.commit,version:target.version});
  }catch{requireMatch(false,'version_not_advanced');}
 }
 const scope=ordered({active,target,selection,releases:sources});
 return {...scope,activeSha256:sha256(JSON.stringify(scope.active)),targetSha256:sha256(JSON.stringify(scope.target))};
}

async function readEvidence(path){
 const digest=await fileDigest(path);
 const bytes=await readFile(path);
 requireMatch(digest===sha256(bytes),'evidence_changed');
 return bytes;
}

export async function recordCombination({mode,scope,combination,candidate,readRemote=readForge,...options}){
 const bytes=await readEvidence(join(combination,'probe.json'));
 const probe=JSON.parse(bytes);
 requireMatch(probe.formatVersion===1&&probe.status==='passed','combination_probe');
 requireMatch(isDeepStrictEqual(probe.scope,scope)&&scope.releases[candidate.identity.commit]?.fingerprint===
  sha256(JSON.stringify(candidate)),'combination_scope');
 const log=await fileDigest(join(combination,'probe.log'));
 requireMatch(log!==sha256('')&&log===probe.logSha256,'combination_log');
 const combined={...candidate,combination:scope,hashes:{...candidate.hashes,
  'combination/probe.json':sha256(bytes),'combination/probe.log':log}};
 // A single main/CI observation covers both records for this command.
 let observation;
 const remote=(...args)=>observation??=readRemote(...args);
 const record=(value,action)=>recordRelease({...options,candidate:value,mode:action,readRemote:remote});
 if(mode==='seal'){
  try{await record(combined,'status');}
  catch(error){
   if(error.code==='ENOENT'||error.releaseCode==='missing_record')requireMatch(false,'verify_combination_first');
   throw error;
  }
 }
 const whole=await record(candidate,mode);
 const result=await record(combined,mode==='verify'&&whole.status==='READY'?'status':mode);
 requireMatch(result.status!=='READY'||whole.status==='READY','missing_release_ready');
 const checks=[...new Set([...(candidate.steps??[]),...(candidate.probes??[])])].map(name=>({
  name,status:'passed',...(candidate.verification?.find(step=>step.name===name)??{})
 }));
 return {...result,combinationSha256:sha256(JSON.stringify(scope)),scope,checks};
}

// An already deployed source must have passed its own seal. Its original
// remote observation remains pinned by the private READY record. Only the
// incoming release is compared to today's forge main and required contexts.
export async function archiveRecord({candidate,records,root}){
 const readRemote=async()=>JSON.parse(await readEvidence(join(root,'remote-after.json')));
 const record=await recordRelease({candidate,records,root,mode:'status',readRemote});
 requireMatch(record.status==='READY','archive_not_ready');
 return record;
}

// Activation is separate from choosing a shorter plan. The issuer reopens
// the original release and checks its full READY, including the sealed forge
// observation. Never accept a chain of scoped approvals as the trust anchor.
export async function requireRuleRelease(commit,{records,archive}){
 requireMatch(commitId(commit)&&typeof archive==='string'&&isAbsolute(archive)&&
  typeof records==='string'&&isAbsolute(records),'missing_rule_archive');
 const base=join(archive,commit),repo=join(base,'source'),root=join(base,'candidate');
 requireMatch(await realpath(repo)===repo,'redirected_rule_source');
 const candidate=await inspectCandidate(repo,root,join(base,'packages'),{archived:true,ruleSource:true});
 requireMatch(candidate.identity.commit===commit&&candidate.plan===await fileDigest(join(repo,'scripts/verification-plan.json'))&&
  isDeepStrictEqual(candidate.steps,['check-without-mishu','goalplus-workspace','goalplus-activation']),'rule_not_complete');
 return (await archiveRecord({candidate,records,root})).recordSha256;
}

async function inspectSource(commit,repo,root,packages,options){
 requireMatch(await realpath(repo)===repo,'redirected_root');
 const candidate=await inspectCandidate(repo,root,packages,options);
 requireMatch(candidate.identity.commit===commit,'release_identity');
 const manifests={};
 for(const role of roles){
  const name=commit+'-'+role+'/release.json';
  const bytes=await readEvidence(join(packages,name));
  requireMatch(sha256(bytes)===candidate.manifests[name],'role_digest');
  manifests[role]=JSON.parse(bytes);
 }
 return {candidate,roles:manifests};
}

export async function qualifyCombination({mode='status',repo=process.cwd(),candidate,packages,
 records=join(homedir(),'.local/state/pi-coffee/release-ready'),forge,combination,archive,active,target},readRemote=readForge){
 requireMatch(['verify','seal','status','scope'].includes(mode)&&commitId(active?.commit)&&commitId(target?.commit),'release_identity');
 const selection=JSON.parse(await readEvidence(join(combination,'selection.json')));
 requireMatch(keys(selection,['active','target'])&&object(selection.active)&&object(selection.target),'part_selection');
 const commits=new Set([active.commit,target.commit]);
 for(const row of [...Object.values(selection.active),...Object.values(selection.target)]){
  requireMatch(commitId(row?.commit),'part_release');
  commits.add(row.commit);
 }
 const releases={};
 const root=resolve(candidate);
 records=resolve(records);
 for(const commit of commits){
  if(commit===target.commit){
   releases[commit]=await inspectSource(commit,resolve(repo),root,resolve(packages),{records,archive});
  }else{
   requireMatch(archive,'missing_archive');
   const base=resolve(archive,commit);
   const original=join(base,'candidate');
   const source=await inspectSource(commit,join(base,'source'),original,join(base,'packages'),{archived:true,records,archive});
   source.record=await archiveRecord({candidate:source.candidate,records,root:original});
   releases[commit]=source;
  }
 }
 const scope=combinationScope({active,target,selection,releases});
 if(mode==='scope')return {status:'PENDING',scope,deployment:'unchecked'};
 return recordCombination({mode,scope,candidate:releases[target.commit].candidate,root,combination,
  records,repo:resolve(repo),forge,readRemote});
}
