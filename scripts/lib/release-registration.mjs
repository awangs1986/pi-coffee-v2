// Trusted CI installation steps only. Read the digest from the protected
// stage output, never from the transferred JSON. Do not invoke the candidate
// or run Git in its checkout under the site's administrator identity.
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {link,open,unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {privateDir,syncDir} from '../../dist/src/host/restore-files.js';
import {readPrivate,replacePrivate} from '../../dist/src/shared/maintenance.js';
import {sha256} from './artifacts.mjs';
import {requireMatch as check} from './release-candidate.mjs';
import {browserView,freezeImpact} from './release-impact.mjs';
import {releasePlans} from './supervisor-releases.mjs';

const digest=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const canonical=p=>typeof p==='string'&&isAbsolute(p)&&p===resolve(p);
const read=path=>readPrivate(path,65536);

async function createOnce(file,text,recheck){
 const pending=file+'.'+randomUUID();
 const handle=await open(pending,'wx',0o600);
 try{
  await handle.writeFile(text);
  await handle.sync();
  recheck();
  try{await link(pending,file);}
  catch(error){if(error.code!=='EEXIST')throw error;}
 }finally{await handle.close();await unlink(pending);}
 await syncDir(dirname(file));
 check(read(file)===text,'registration_conflict');
}

function authorize(rule,request){
 const {operationId,key,commit,scope,plan,recordSha256,releasePlans:rows}=request;
 const {active,target}=plan;
 check(scope==='site'&&typeof operationId==='string'&&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(operationId)&&
  rule.operationId===operationId&&rule.key===key&&rule.commit===commit&&target.commit===commit&&
  rule.activeCommit===active.commit&&digest(recordSha256)&&Number.isSafeInteger(rule.expiresAt)&&
  Date.now()<rule.expiresAt&&typeof rule.rollback==='boolean','registration_approval');
 const {archive,records,combination,forge}=rule;
 check([archive,records,combination].every(canonical)&&typeof forge==='string'&&
  /^https?:\/\/[a-zA-Z0-9.:-]+\/[\w.-]+\/PI-COFFEEV2$/i.test(forge)&&
  isDeepStrictEqual(plan,{active,target,archive,records,combination,forge,
   repo:join(archive,commit,'source'),candidate:join(archive,commit,'candidate'),packages:join(archive,commit,'packages')}),
 'registration_paths');
 const impact=freezeImpact(active,target);
 check(browserView(active)&&browserView(target)&&impact.status==='eligible'&&impact.level==='L0'&&impact.changed.length===1&&
  target.parts[impact.changed[0]].kind==='browser'&&impact.rollback.compatible,'registration_scope');
 const expected=['target','active'].map(side=>({key,role:'web',side,combinationSha256:rows[0].combinationSha256}));
 check(isDeepStrictEqual(rows,expected),'registration_identity');
 releasePlans(request);
 return rows.filter(row=>row.side==='target'||rule.rollback).map(row=>({...row,expiresAt:rule.expiresAt}));
}

// Each step runs as its existing owner. Neither step grants an operator a new
// permission, replaces an old key, takes over a site, or dispatches a switch.
export async function installRegistration(part,policy,file,pin){
 check(['web','supervisor'].includes(part)&&canonical(policy)&&canonical(file),'registration_input');
 for(const input of [policy,file])await privateDir(dirname(input));
 const approval=read(policy),rule=JSON.parse(approval),bytes=read(file);
 const recheck=()=>check(read(policy)===approval&&Date.now()<rule.expiresAt,'registration_approval');
 check(digest(pin)&&sha256(bytes)===pin,'registration_pin');
 const request=JSON.parse(bytes);
 const additions=authorize(rule,request);
 const {key,operationId}=request;
 if(part==='web'){
  check(canonical(rule.plans),'registration_paths');
  await privateDir(rule.plans);
  await createOnce(join(rule.plans,key+'.json'),JSON.stringify(request.plan)+'\n',recheck);
 }else{
  const site=rule.supervisor;
  check(canonical(site)&&digest(rule.siteSha256),'registration_paths');
  await privateDir(dirname(site));
  const lock=site+'.registration.lock';
  const guard=await open(lock,'wx',0o600);
  try{
   const before=read(site);
   const backup=site+'.before-'+operationId;
   const original=sha256(before)===rule.siteSha256?before:read(backup);
   check(sha256(original)===rule.siteSha256,'registration_policy_changed');
   const config=JSON.parse(original),handover=config.handover;
   check(handover?.mode==='managed'&&handover.legacyDisabled===true&&handover.legacyJobs===0&&
    handover.writerOwners===1&&handover.archivesReadable===true&&
    !config.agentUids.includes(process.getuid()),'unmanaged_site');
   const plans=releasePlans(config);
   check(!plans.some(row=>row.key===key),'registration_conflict');
   config.releasePlans=[...plans,...additions];
   releasePlans(config);
   const next=JSON.stringify(config,null,2)+'\n';
   check(Buffer.byteLength(next)<=65536&&(before===original||before===next),'registration_policy_changed');
   if(before!==next){
    await createOnce(backup,original,recheck);
    check(read(site)===original,'registration_policy_changed');
    recheck();
    replacePrivate(site,next);
   }
   check(read(site)===next,'registration_readback');
  }finally{await guard.close();await unlink(lock);}
 }
 return {status:'registered',part,operationId,key};
}
