import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {assertDeploymentVersion} from './release-version.mjs';
import {releaseVersion} from '../../src/shared/release-version.mjs';

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const name=value=>typeof value==='string'&&/^[a-zA-Z][\w.:-]{0,127}$/.test(value);
const list=values=>[...values].sort();
const routes=new Map(Object.entries({
 browser:'assets',web:'web','web-handler':'web',host:'business',business:'business',plugin:'plugin',executor:'executor',
 owner:'maintenance',security:'maintenance',relay:'maintenance',storage:'maintenance',
 dependency:'maintenance',protocol:'maintenance'
}));

// Narrow data passed between the trusted Browser probe and site installer.
// The general impact assessor also handles other roles, never copy those here.
export function browserView(view){
 const fields=['kind','digest','version','provides','requires','privileged','irreversible'];
 if(!object(view)||!isDeepStrictEqual(list(Object.keys(view)),['commit','parts','version'])||!object(view.parts))return false;
 const parts=Object.values(view.parts);
 return parts.length<=2&&parts.filter(p=>p?.kind==='browser').length===1&&parts.every(p=>
  object(p)&&['browser','web-handler'].includes(p.kind)&&Object.keys(p).every(k=>fields.includes(k))&&
  (p.version===undefined||releaseVersion(p.version)!=='unknown')&&
  ['privileged','irreversible'].every(k=>p[k]===undefined||typeof p[k]==='boolean'));
}

// Pure assessment, never proof of eligibility to deploy. READY binds these exact
// inputs to the verified archives separately, including the previous generation.
export function planImpact(active,candidate){
 const failures=new Set(),maintenance=new Set(),affected=new Set(),paths=new Set();
 function validate(view,label){
  if(!object(view)||releaseVersion(view.version)==='unknown'||typeof view.commit!=='string'||!/^[a-f0-9]{40}$/.test(view.commit)||
    !object(view.parts)||!Object.keys(view.parts).length){
   failures.add(label+' missing release identity');return {};
  }
  const parts=Object.create(null);
  for(const [key,part] of Object.entries(view.parts)){
   const contracts=(value,valid)=>object(value)&&Object.entries(value).every(([k,v])=>name(k)&&valid(v));
   if(!name(key)||!object(part)||!name(part.kind)||typeof part.digest!=='string'||!/^[a-f0-9]{64}$/.test(part.digest)||
      !contracts(part.provides??{},nameOrNumber)||
      !contracts(part.requires??{},r=>contracts(r,versions=>Array.isArray(versions)&&versions.length&&versions.every(nameOrNumber)))){
    failures.add(label+' invalid part '+key);continue;
   }
   parts[key]=part;
  }
  return parts;
 }
 const before=validate(active,'active'),after=validate(candidate,'candidate');
 const ids=list(new Set([...Object.keys(before),...Object.keys(after)]));
 const changed=ids.filter(id=>!isDeepStrictEqual(before[id],after[id]));
 for(const id of changed){
  affected.add(id);
  const newer=after[id],older=before[id];
  if(!newer||!older||newer.kind!==older.kind){failures.add(id+' missing counterpart or kind change');continue;}
  const path=classify(newer);
  if(!path){failures.add(id+' unknown replacement capability');continue;}
  if(path==='maintenance')maintenance.add(id+' requires maintenance');
  paths.add(path);
 }
 // Check every old and new reader against both generations, including the
 // rollback reader. Discover reverse dependencies even across removed edges.
 const consumers=new Map();
 for(const view of [before,after]){
  for(const [id,part] of Object.entries(view)){
   for(const [provider,api] of Object.entries(part.requires??{})){
    if(!consumers.has(provider))consumers.set(provider,new Set());
    consumers.get(provider).add(id);
    for(const other of [before,after]){
     if(!Object.hasOwn(other,provider))failures.add(id+' missing provider '+provider);
     for(const [field,allowed] of Object.entries(api)){
      if(!allowed.includes(other[provider]?.provides?.[field]))failures.add(id+' incompatible '+provider+'.'+field);
     }
    }
   }
   if(part.dataReadRange!==undefined||part.dataWriteFormat!==undefined){
    const range=part.dataReadRange;
    for(const other of [before,after]){
     const format=other[id]?.dataWriteFormat;
     if(!Array.isArray(range)||range.length!==2||!range.every(Number.isSafeInteger)||!Number.isSafeInteger(format)||
         format<range[0]||format>range[1])failures.add(id+' incompatible data or rollback');
    }
   }
  }
 }
 for(const id of affected)for(const consumer of consumers.get(id)??[])affected.add(consumer);
 const status=failures.size?'blocked':maintenance.size?'maintenance':changed.length?'eligible':'unchanged';
 return {status,changed,affected:list(affected),paths:list(paths),reasons:list(new Set([...failures,...maintenance]))};
}
function nameOrNumber(value){return typeof value==='string'&&/^[a-zA-Z0-9][\w.+-]{0,127}$/.test(value);}
function classify(part){
 if(part.privileged||part.irreversible)return 'maintenance';
 if(['config','prompt','skill','directory'].includes(part.kind)){
  return part.reload==='snapshot'&&part.validated===true&&part.readback===true?'snapshot':
    part.reload==='new-session'&&part.validated===true?'new-session':'maintenance';
 }
 return routes.get(part.kind);
}

// A qualified member is narrower than an entire runtime. The existing
// planImpact is also used by old readers for reverse previews: enforce the
// forward-only release policy at candidate freeze, never on a rollback.
const levels=new Map([['assets',0],['plugin',1],['web',2],['business',2],['snapshot',2],
 ['executor',3],['new-session',3],['maintenance',4]]);
function canonical(value){
 if(Array.isArray(value))return value.map(canonical);
 if(!object(value))return value;
 return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));
}
export function freezeImpact(active,target){
 const impact=planImpact(active,target);
 const reasons=new Set(impact.reasons);
 let blocked=impact.status==='blocked',highest=-1;
 try{
  if(active.commit===target.commit)throw Error('same_commit');
  assertDeploymentVersion({version:active.version,sourceCommit:active.commit},
   {version:target.version,sourceCommit:target.commit});
 }catch{blocked=true;reasons.add('version_not_advanced');}
 for(const id of impact.changed){
  for(const member of [active?.parts?.[id],target?.parts?.[id]]){
   if(!member)continue;
   const full=['host','web'].includes(member.kind);
   const level=full?4:levels.get(classify(member));
   if(level===undefined){blocked=true;reasons.add(id+' unknown replacement capability');continue;}
   highest=Math.max(highest,level);
   if(level===4)reasons.add(id+' requires maintenance');
  }
 }
 const status=blocked?'blocked':highest===4?'maintenance':impact.status;
 return {...impact,status,reasons:list(reasons),level:blocked||highest<0?null:'L'+highest,
  fingerprint:createHash('sha256').update(JSON.stringify(canonical({active,target}))).digest('hex'),
  rollback:{commit:active?.commit,compatible:status==='eligible'||status==='unchanged'}};
}
