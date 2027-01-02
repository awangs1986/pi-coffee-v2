// Read-only rehearsal. Only P0 can observe a site, authorize a change or
// operate a scheduler. The record's digest binds evidence, not permissions.
import {constants} from 'node:fs';
import {open,realpath} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {sha256} from './artifacts.mjs';
import {requireMatch as check} from './release-candidate.mjs';

const hash=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const id=s=>typeof s==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const order=(...ts)=>ts.every((t,i)=>Number.isSafeInteger(t)&&t>=0&&(!i||ts[i-1]<=t));
const bytes=n=>Number.isSafeInteger(n)&&n>=0;
const owners=(a,b)=>Array.isArray(a)&&a.length===b.length&&new Set(a).size===a.length&&a.every(s=>b.includes(s));

async function readReceipt(path,digest){
 check(typeof path==='string'&&isAbsolute(path)&&await realpath(path)===path,'private_receipt_required');
 const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const s=await f.stat();
  check(s.isFile()&&s.nlink===1&&s.uid===process.getuid()&&!(s.mode&0o077)&&s.size<1024*1024,'private_receipt_required');
  const raw=await f.readFile();
  check(sha256(raw)===digest,'receipt_changed');
  return JSON.parse(raw);
 }finally{await f.close();}
}

function checkPoints(proof,recovery,before){
 const {repositoryId,keyId,scopes}=before;
 const {prior,v1,rust}=proof??{};
 check(prior&&v1&&rust,'point_mismatch');
 check(hash(proof.receiptSha256)&&proof.inFlight===0&&proof.unresolved===0&&
  order(proof.pausedAt,proof.drainedAt,proof.firstAccessAt,v1.startedAt,v1.finishedAt,rust.startedAt,rust.finishedAt)
  &&order(prior.startedAt,prior.finishedAt,v1.startedAt),'probe_order');
 const points=[prior,v1,rust];
 for(const p of points){
  const read=p.readback;
  check(p.repositoryId===repositoryId&&p.keyId===keyId&&id(p.jobId)&&hash(p.snapshotId)&&
   typeof p.version==='string'&&p.version.length>0&&bytes(p.bytesAdded)&&order(p.captureAt,p.finishedAt)&&
   (p===rust?p.kind==='bundle'&&p.verification==='snapshot-read':p.kind==='native'&&p.verification==='repository-read')&&
   read?.tool==='rust'&&read.repositoryId===repositoryId&&read.jobId===p.jobId&&read.snapshotId===p.snapshotId&&
   id(read.extractionId)&&owners(read.scopes,scopes)&&read.contentMatched===true&&
   order(rust.finishedAt,read.at,before.observedAt),'point_mismatch');
 }
 for(const field of ['jobId','snapshotId'])check(new Set(points.map(p=>p[field])).size===3,'point_mismatch');
 check(new Set(points.map(p=>p.readback.extractionId)).size===3,'point_mismatch');
 for(const kind of ['task','account','site']){
  const r=recovery?.[kind];
  check(r?.state==='completed'&&id(r.operationId)&&hash(r.receiptSha256)&&r.repositoryId===repositoryId&&
   owners(r.scopes,scopes),'recovery_unverified');
 }
 check(owners(recovery.site.nativeResumed,['pi','codex']),'recovery_unverified');
 return points.map(p=>({jobId:p.jobId,snapshotId:p.snapshotId,version:p.version,bytesAdded:p.bytesAdded,
  ageMs:before.observedAt-p.captureAt,extractionId:p.readback.extractionId}));
}

export async function checkBackupHandover(plan){
 const {scope,operationId,direction,repositoryId,scopes,record,recordSha256,prior}=plan;
 // Reject site requests before even looking up a path supplied by a descriptor.
 check(scope==='isolated','gap_03');
 check(id(operationId)&&hash(repositoryId)&&['rust','v1'].includes(direction)&&Array.isArray(scopes)&&
  scopes.length&&scopes.every(s=>typeof s==='string'&&s.length)&&new Set(scopes).size===scopes.length,'invalid_job');
 const {authorization,state,proof,recovery,before,after}=await readReceipt(record,recordSha256);
 const {approvalId,approvedAt,...approved}=authorization??{};
 check(id(approvalId)&&same(approved,{scope,operationId,direction,repositoryId,scopes}),'operation_conflict');
 const fingerprint=sha256(JSON.stringify({authorization,proof,recovery,before}));
 if(prior)check(prior.status==='REHEARSAL'&&prior.operationId===operationId&&prior.fingerprint===fingerprint&&
  (prior.phase==='prepared'||prior.recordSha256===recordSha256),'operation_conflict');
 check(state!=='paused','temporary_pause');
 check(['prepared','completed'].includes(state)&&before?.unresolved===0&&before.pendingRestores===0&&
  (state!=='prepared'||after===undefined),'reconcile_original');
 check(before.operationId===operationId&&before.repositoryId===repositoryId&&owners(before.scopes,scopes)&&
  id(before.keyId)&&hash(before.history)&&hash(before.v1Config)&&hash(before.systemRecovery),'operation_conflict');
 check(order(approvedAt,before.observedAt)&&order(before.lastStartedAt,before.pausedAt,before.drainedAt,before.observedAt)&&
  before.inFlight===0&&['timers','processes','writers'].every(k=>same(before[k],[])),'drain_required');
 const points=direction==='rust'?checkPoints(proof,recovery,before):[];
 if(direction==='v1')check(order(before.lastStartedAt,before.stoppedAt,before.drainedAt),'scheduler_overlap');
 if(state==='completed'){
  check(after?.unresolved===0&&after.inFlight===0&&after.pendingRestores===0,'reconcile_original');
  check(after.operationId===operationId&&owners(after.scopes,scopes)&&
   ['repositoryId','keyId','history','v1Config','systemRecovery'].every(k=>after[k]===before[k]),'preservation_changed');
  check((direction==='rust'?order(before.observedAt,after.stoppedAt,after.startedAt):after.stoppedAt===before.stoppedAt)&&
   order(before.observedAt,after.startedAt,after.observedAt)&&same(after.timers,[direction])&&
   same(after.processes,[direction])&&same(after.writers,[direction+'-restic']),'scheduler_overlap');
  const due=after.nextDue;
  check(after.hostExtraBackups===0&&(direction==='v1'||id(due?.jobId)&&!points.some(p=>p.jobId===due.jobId)&&
   due.runs===1&&due.kind==='incremental'&&due.serviceCovered===true&&owners(due.serviceScopes,scopes)&&
   due.verification==='snapshot-read'&&bytes(due.bytesAdded)&&order(after.startedAt,due.at,after.observedAt)),'extra_capture');
 }
 return {status:'REHEARSAL',phase:state,operationId,direction,repositoryId,points,recordSha256,fingerprint,
  reused:Boolean(prior),deployment:'unchecked',productionAuthorized:false,gap:'GAP-03'};
}
