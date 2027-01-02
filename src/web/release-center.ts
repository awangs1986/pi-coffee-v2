import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {dirname,isAbsolute} from 'node:path';
import {releaseCommit,releaseVersion} from '../shared/release.js';
import {publicPluginInventory} from '../shared/plugin-inventory.js';
import type {MaintenanceGate} from '../shared/maintenance.js';
import {maintenanceStatus} from './maintenance-status.js';

const digest=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const key=(value:unknown):value is string=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(value);
const count=(value:unknown)=>Number.isSafeInteger(value)&&Number(value)>=0?Number(value):null;
const knownPlugins=['runner.inspect','desktop-runner'];
const paths=['assets','web','business','plugin','executor','maintenance','snapshot','new-session'];
const checks=new Set(['check-without-mishu','goalplus-workspace','goalplus-activation',
  'build','lint','display-compatibility','layout','feedback',
  'stage-host','stage-web','stage-browser','http','http-r14','actual-client','pi-ack-0','codex-ack-0',
  'pi-ack-1','codex-ack-1','installed-goal','standalone-kit','startup','roles','native-boundaries',
  'cutover','codex-exit','mixed-new','mixed-neighbor','menu','network','recovery','browser-control',
  'browser-preparation','browser-before-ack','browser-after-ack','browser-background']);
export function safeReleaseCheck(check:any){
  return {name:checks.has(check?.name)?String(check.name):'unknown',
    status:['passed','failed','skipped'].includes(check?.status)?String(check.status):'unknown'};
}
const nowValid=(at:unknown,now:number)=>typeof at==='number'&&Number.isSafeInteger(at)&&at<=now&&now-at<300000;
const identity=(row:any)=>({version:releaseVersion(row?.version),commit:releaseCommit(row?.commit)});
const valid=(row:any)=>row.version!=='unknown'&&row.commit.length===40;
const same=(a:any,b:any)=>valid(a)&&a.version===b?.version&&a.commit===b?.commit;
const rows=(value:unknown,limit:number):any[]=>Array.isArray(value)&&value.length<=limit?value:[];

// Only the operator publishes this bounded file. No directory scans, plan
// imports, archive inspection or command execution on a browser request.
async function snapshot(path:string|undefined,owner:string){
  if(!path||!isAbsolute(path))return;
  try{
    const dir=dirname(path),parent=await lstat(dir);
    if(await realpath(dir)!==dir||!parent.isDirectory()||parent.uid!==process.getuid?.()||(parent.mode&0o777)!==0o700)return;
    const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const stat=await file.stat();
      if(!stat.isFile()||stat.nlink!==1||stat.uid!==parent.uid||(stat.mode&0o777)!==0o600||stat.size<1||stat.size>65536)return;
      const bytes=Buffer.alloc(stat.size);
      if((await file.read(bytes,0,bytes.length,0)).bytesRead!==bytes.length)return;
      const value=JSON.parse(bytes.toString('utf8'));
      if(value?.schemaVersion===1&&value.owner===owner&&count(value.observedAt)!==null&&
        count(value.generation)!==null)return value;
    }finally{await file.close();}
  }catch{/* Unreadable or replaced evidence stays unknown. */}
}

interface CenterInput {
  supervised?:boolean; observation?:unknown; file?:string; owner:string; userScope:string; gate:MaintenanceGate;
  browser:unknown; web:unknown; host:unknown; inventory:unknown;
}

/** The result is a display and preflight hint only. The privileged controller
 * must still recheck the exact READY operation under its deployment lock. */
export async function readReleaseCenter(input:CenterInput){
  const {owner,userScope,gate}=input;
  const live=input.observation as Record<string,unknown>|undefined;
  const saved=input.supervised?(live?.schemaVersion===1&&live.owner===owner&&count(live.observedAt)!==null?
    live:undefined):await snapshot(input.file,owner),now=Date.now();
  const generation=count(saved?.generation);
  const source=!saved?'unknown':nowValid(saved.observedAt,now)?'current':'stale';
  const sample=input.supervised&&source==='current'?saved?.backup:undefined;
  const backup=sample?{
    source:['eligible','frozen'].includes(sample.source)?String(sample.source):'unknown',
    scheduler:['active','inactive','failed'].includes(sample.scheduler)?String(sample.scheduler):'unknown',
    generation:count(sample.generation),
    changed:count(sample.generation)!==null&&typeof sample.changed==='boolean'?sample.changed:null,
  }:undefined;
  const role=(name:string,live:unknown)=>{
    const value=identity(live),prior=saved?.roles?.[name];
    return {...value,generation:same(value,prior)?count(prior.generation):null};
  };
  const roles={browser:role('browser',input.browser),web:role('web',input.web),host:role('host',input.host),
    scheduler:role('scheduler',saved?.roles?.scheduler)};
  const members=input.supervised&&source==='current'?rows(saved?.members,2).flatMap(row=>{
    if(!knownPlugins.includes(row?.id)||!digest(row?.digest)||releaseVersion(row?.version)==='unknown'||
      roles.host.generation===null||count(row?.generation)!==roles.host.generation)return [];
    return [{id:String(row.id),digest:row.digest,version:releaseVersion(row.version),generation:roles.host.generation,
      rolledBack:row.rolledBack===true,ready:row.ready===true}];
  }):[];
  const mixed=members.some(row=>row.rolledBack)||new Set(Object.values(roles).filter(valid).map(row=>row.commit+'@'+row.version)).size>1;
  const plugins=publicPluginInventory(input.inventory)??null;
  const maintenance=maintenanceStatus(gate,userScope,!input.supervised);
  let phase;
  try{phase=gate.read()?.phase;}catch{/* Unknown maintenance never authorizes a transition. */}
  const aligned=source==='current'&&generation!==null&&
    Object.values(roles).every(row=>row.generation!==null&&row.generation<=generation)&&
    !!plugins?.plugins.length&&nowValid(plugins.observedAt,now);
  const idle=aligned&&!saved?.blocked&&!maintenance.blocked&&(phase==='ready'||phase==='complete');
  const attempts=rows(saved?.attempts,16);
  // A stale/unknown attempt, or a pending operation hidden behind another
  // row, must never expose an actionable rollback.
  const pending=!Array.isArray(saved?.attempts)||saved.attempts.length>16||attempts.some((row,index)=>
    !key(row?.operationId)||attempts.findIndex(other=>other?.operationId===row.operationId)!==index||
    !['active','review','aborted'].includes(row.status)||count(row.generation)===null||
    generation===null||row.generation>generation);

  function plans(value:unknown,reverse:boolean){
    const entries=rows(value,16);
    return entries.flatMap(row=>{
      if(!key(row?.key)||entries.filter(other=>other?.key===row.key&&other.plugin===row.plugin).length!==1||
        row.plugin!==undefined&&!knownPlugins.includes(row.plugin))return [];
      const {receipt,preview}=row;
      const status=['READY','VERIFIED'].includes(receipt?.status)?receipt.status:'unknown';
      const planSha256=digest(receipt?.combinationSha256)?receipt.combinationSha256:null;
      const target=identity(reverse?preview:receipt);
      const outcomes=rows(row.checks,64).map(safeReleaseCheck);
      const impact:string[]=rows(preview?.paths,16).filter(path=>paths.includes(path));
      const plugin=knownPlugins.includes(row.plugin)?String(row.plugin):undefined;
      const knownImpact=impact.length>0&&impact.length===preview?.paths?.length&&
        new Set(impact).size===impact.length;
      const qualified=knownImpact&&preview?.combination===planSha256&&same(target,preview)&&status==='READY'&&!!planSha256&&digest(receipt?.recordSha256)&&valid(identity(receipt))&&
        outcomes.length>0&&new Set(outcomes.map(check=>check.name)).size===outcomes.length&&outcomes.every(check=>check.name!=='unknown'&&check.status==='passed');
      const pair=input.supervised&&row.role==='pair';
      const webGeneration=pair?count(preview?.webGeneration):undefined;
      const memberGeneration=pair?roles.host.generation:input.supervised&&['host','web'].includes(row.role)?
        roles[row.role as 'host'|'web'].generation:generation;
      const matches=qualified&&memberGeneration!==null&&(!pair||webGeneration!==null&&webGeneration===roles.web.generation)&&
        preview.generation===memberGeneration&&(!row.plugin||plugin&&preview.changed?.length===1&&preview.changed[0]===plugin);
      const eligibility=preview?.status==='blocked'||outcomes.some(check=>check.status==='failed'||check.status==='skipped')
        ?'blocked':preview?.status==='maintenance'?'maintenance':
        idle&&!pending&&(reverse||attempts.at(-1)?.status!=='review')&&matches&&preview.status==='eligible'
          &&!impact.includes('maintenance')?'switchable':'unknown';
      return [{key:String(row.key),...target,memberVersion:plugin?releaseVersion(row.memberVersion):undefined,generation:memberGeneration,webGeneration,planSha256,status,checks:outcomes,impact,plugin,
        reasons:rows(preview?.reasons,8).filter(reason=>['invalid_ready','baseline_mismatch','generation_unavailable',
         'insufficient_space','stable_identity','maintenance_required','candidate_unavailable','role_unavailable','patch_required','preview_pending',
         'backup_schedule','backup_scope','backup_coverage','backup_expired','backup_repository','backup_changed','backup_protection','incompatible_data_format'].includes(reason)),
        qualified,eligibility,eligible:eligibility==='switchable'}];
    });
  }
  const candidates=plans(saved?.candidates,false),rollbacks=plans(saved?.rollbacks,true);
  const history=attempts.slice().reverse().flatMap(row=>{
    if(!key(row?.operationId))return [];
    const partial=rows(row.rolledBackPlugins,knownPlugins.length);
    const validPlugins=row.rolledBackPlugins===undefined||(
      row.side==='target'&&partial.length>0&&new Set(partial).size===partial.length&&
      partial.every(id=>knownPlugins.includes(id)));
    const complete=Object.entries(roles).every(([name,role])=>{
      const actual=row.actualRoles?.[name];
      return actual?same(role,actual)&&role.generation===actual.generation:
        !mixed&&!row.actualRoles&&role.commit===row.commit;
    });
    const records=row.side==='active'?rollbacks:candidates;
    const signed=idle&&!pending&&complete&&validPlugins&&row.generation===generation&&row.status==='active'&&
      (row.side===undefined||row.side==='active'||row.side==='target')&&records.some(plan=>{
        if(!plan.qualified||plan.planSha256!==row.combination||plan.commit!==row.commit)return false;
        // Unchanged roles may legitimately retain the previous release.
        // Every routed member in the plan must agree, not just one role.
        const affected=plan.impact.flatMap(path=>path==='assets'?[roles.browser]:
          path==='web'?[roles.web]:path==='business'?[roles.host]:[]);
        return affected.length>0?affected.every(role=>same(role,plan)):
          !!row.actualRoles&&Object.values(roles).some(role=>same(role,plan));
      });
    const outcome=row.status==='pending'?'pending':row.status==='aborted'?'aborted':row.status==='review'?'review':
      !signed?'unknown':partial.length?'partial_rollback':row.side==='active'?'rolled_back':'signed_off';
    return [{operationId:String(row.operationId),generation:count(row.generation),commit:releaseCommit(row.commit),
      outcome,rolledBackPlugins:signed?partial:[]}];
  });
  const draining={web:count(saved?.draining?.web),tools:count(saved?.draining?.tools),
    executors:count(saved?.draining?.executors)};
  return {userScope,source,...(input.supervised?{remote:'unknown'}:{}),observedAt:count(saved?.observedAt),generation,mixed,aligned,roles,
    maintenance,plugins,members,draining,candidates,rollbacks,attempts:history,...(backup?{backup}:{})};
}

// The authenticated gateway forwards a plan key or a pinned confirmation.
// Raw unit identities, task hashes, paths and requests stay on the private peer.
export const maintenanceKey=(value:unknown):value is string=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(value);
export function maintenanceConfirmation(body:any){
  if(!body||typeof body!=='object'||Array.isArray(body)||body.confirmed!==true||!digest(body.fingerprint))return false;
  const keys=Object.keys(body).sort().join(',');
  if(body.action==='force')return keys==='action,confirmed,fingerprint,operationId';
  return keys===(body.mode==='force'?'confirmed,expiresAt,fingerprint,key,mode,operationId,planSha256':
    'confirmed,expiresAt,fingerprint,key,operationId,planSha256')&&maintenanceKey(body.key)&&
    digest(body.planSha256)&&Number.isSafeInteger(body.expiresAt)&&body.expiresAt>Date.now();
}
const maintenanceReason=(reason:unknown)=>typeof reason==='string'&&[
  'owner','pending_device','pending_queue','active_tasks','pending_writes','unknown_delivery',
  'preview_changed','qualification_changed','authorization_changed','deadline','observation_failed',
  'health','verification','authorization','backup','rollback','patch_required','lock','interrupted_attempt'
].includes(reason)?reason:null;

export function publicMaintenancePreview(p:any,requested:string){
  if(p?.level!=='L4'||p.role!=='host'||p.mode!=='ordinary'||p.key!==requested||
     !digest(p.fingerprint)||!digest(p.planSha256)||!Number.isSafeInteger(p.expiresAt)||p.expiresAt<=Date.now()||
     ![p.before,p.target].every(id=>typeof id==='string'&&/^[a-f0-9]{40}$/.test(id))||
     ![p.busy,p.tasks,p.scopeCount,p.held,p.pending,p.waitingLimitMs,p.changed].every(n=>count(n)!==null)||
     !['compatible','protected_change'].includes(p.protection)||typeof p.rollback!=='boolean'||
     (p.reason!=null&&!maintenanceReason(p.reason)))return;
  const {role,level,key,mode,before,target,planSha256,fingerprint,expiresAt,scopeCount,tasks,busy,held,pending,
    waitingLimitMs,rollback,protection,changed}=p;
  return {role,level,key,mode,before,target,planSha256,fingerprint,expiresAt,scopeCount,tasks,busy,held,pending,
    waitingLimitMs,rollback,protection,changed,forceAvailable:p.forceAvailable===true,managed:count(p.managed),reason:maintenanceReason(p.reason)};
}

export function publicMaintenanceResult(op:any,operationId:string){
  if(op?.action!=='maintenance'||op.operationId!==operationId)return;
  const state=op.phase==='succeeded'?'published':op.phase==='failed'?'blocked':
    ['accepted','running'].includes(op.phase)?'submitted':'unconfirmed';
  const commit=releaseCommit(op.actualRoles?.host?.commit);
  if(state==='published'&&commit.length!==40)return;
  const work=op.work;
  const canEscalate=op.phase==='running'&&op.step==='task-wait'&&op.forceAvailable===true&&
    !op.forceAuthorized&&digest(op.fingerprint);
  return {operationId,state,mode:['ordinary','force'].includes(op.mode)?op.mode:undefined,
    ...(op.interruptGeneration?{cancelStatus:['acknowledged','reconciled','not_sent'].includes(op.cancelStatus)?op.cancelStatus:'unknown',
      exitConfirmed:op.exitConfirmed===true,continuity:op.continuity==='verified'?'verified':'unknown'}:{}),
    forceAuthorized:op.forceAuthorized===true,cancelMs:count(op.cancelMs),exitMs:count(op.exitMs),
    ...(canEscalate?{forceAvailable:true,fingerprint:op.fingerprint}:{}),commit:commit.length===40?commit:undefined,
    channel:['cli','web'].includes(op.channel)?op.channel:undefined,
    reason:maintenanceReason(op.reason??op.waitingFor),
    rollback:['succeeded','blocked','not_needed'].includes(op.rollback)?op.rollback:undefined,
    waitMs:count(op.waitMs),healthMs:count(op.healthMs),downtimeMs:count(op.downtimeMs),rollbackMs:count(op.rollbackMs),
    ...(work?{work:{scopes:count(work.scopes),tasks:count(work.tasks),busy:count(work.busy),held:count(work.held)}}:{})};
}
