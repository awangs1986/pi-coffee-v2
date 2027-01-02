import {createHash,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {closeout} from '../scripts/lib/release-closeout.mjs';

const roots:string[]=[];
afterEach(async()=>{for(const dir of roots.splice(0))await rm(dir,{recursive:true,force:true});});
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
async function fixture(direction='rust'){
 const root=await mkdtemp(join(tmpdir(),'handover-'));
 roots.push(root);
 const repositoryId=hash('synthetic repository'),keyId=randomUUID(),scopes=['fixture'];
 const operationId=randomUUID(),request={scope:'isolated',operationId,direction,repositoryId,scopes};
 const point=(version:string,index:number)=>{
  const jobId=randomUUID(),snapshotId=hash(jobId);
  return {repositoryId,keyId,jobId,snapshotId,version,kind:index===2?'bundle':'native',captureAt:5+index*10,startedAt:40+index*10,finishedAt:45+index*10,
   verification:index===2?'snapshot-read':'repository-read',bytesAdded:[1051114,2306,1699][index],
   readback:{tool:'rust',repositoryId,jobId,snapshotId,extractionId:randomUUID(),scopes,contentMatched:true,at:70+index}};
 };
 const proof={receiptSha256:hash('probe'),inFlight:0,unresolved:0,pausedAt:10,drainedAt:20,firstAccessAt:30,prior:point('1.0.0',0),v1:point('1.0.0',1),rust:point('2.0.0-rc.1',2)};
 const recovery=()=>({operationId:randomUUID(),state:'completed',receiptSha256:hash(randomUUID()),repositoryId,scopes});
 const preservation={repositoryId,keyId,history:hash('original points'),v1Config:hash('unchanged V1 schedule'),systemRecovery:hash('independent DR')};
 const idle={operationId,scopes,...preservation,inFlight:0,unresolved:0,pendingRestores:0};
 const journal={
  authorization:{...request,approvalId:randomUUID(),approvedAt:73},state:'completed',proof,
  recovery:{task:recovery(),account:recovery(),site:{...recovery(),nativeResumed:['pi','codex']}},
  before:{...idle,lastStartedAt:73,pausedAt:74,stoppedAt:direction==='rust'?null:74,drainedAt:75,observedAt:76,timers:[],processes:[],writers:[]},
  after:{...idle,stoppedAt:direction==='rust'?77:74,startedAt:78,observedAt:82,
   timers:[direction],processes:[direction],writers:[direction+'-restic'],hostExtraBackups:0,
   nextDue:{jobId:randomUUID(),runs:1,kind:'incremental',serviceCovered:true,serviceScopes:scopes,bytesAdded:1900,at:80,verification:'snapshot-read'}}
 };
 const record=join(root,'receipt.json');
 async function descriptor(data=journal){
  const raw=JSON.stringify(data);
  await writeFile(record,raw,{mode:0o600});
  return {...request,record,recordSha256:hash(raw)};
 }
 return {root,journal,descriptor};
}

it('reads a private isolated receipt, with no controller, READY or production permission',async()=>{
 const {root,descriptor}=await fixture(),plan=await descriptor();
 const file=join(root,'plan.json');
 await writeFile(file,JSON.stringify(plan),{mode:0o600});
 const cli=spawnSync(process.execPath,['scripts/release-closeout.mjs','backup-handover',file],{encoding:'utf8'});
 expect(cli.stderr).toBe('');
 expect(cli.status).toBe(0);
 const first=JSON.parse(cli.stdout);
 expect(first).toMatchObject({status:'REHEARSAL',deployment:'unchecked',operationId:plan.operationId,productionAuthorized:false,gap:'GAP-03'});
 expect(first.points[0].ageMs).toBe(71);
 expect(await closeout({...plan,prior:first},'backup-handover')).toMatchObject({...first,reused:true});
 expect(hash(await readFile(plan.record,'utf8'))).toBe(plan.recordSha256);
 await expect(closeout({...plan,scope:'site',approved:true},'backup-handover')).rejects.toThrow('gap_03');
 await expect(closeout({...plan,scopes:['other']},'backup-handover')).rejects.toThrow('operation_conflict');
 await expect(closeout({...plan,recordSha256:hash('changed')},'backup-handover')).rejects.toThrow('receipt_changed');
});

it('checks a fresh paused-and-drained observation separately from the actual handoff',async()=>{
 const {journal,descriptor}=await fixture();
 const prepared=structuredClone(journal);
 prepared.state='prepared';
 Reflect.deleteProperty(prepared,'after');
 const prior=await closeout(await descriptor(prepared),'backup-handover');
 expect(prior.phase).toBe('prepared');
 const inspect=async()=>closeout({...await descriptor(),prior},'backup-handover');
 expect((await inspect()).phase).toBe('completed');
 journal.proof.rust.bytesAdded++;
 await expect(inspect()).rejects.toThrow('operation_conflict');
});

it('rejects a pause, a stale drain, partial points, other owners and uncertain results',async()=>{
 const {journal,descriptor}=await fixture();
 const cases:[string,(r:typeof journal)=>void][]=[
  ['temporary_pause',r=>{r.state='paused';}],
  ['reconcile_original',r=>{r.state='unknown';}],
  ['drain_required',r=>{r.before.lastStartedAt=76;}],
  ['drain_required',r=>{r.before.inFlight=1;}],
  ['reconcile_original',r=>{r.before.unresolved=1;}],
  ['reconcile_original',r=>{r.before.pendingRestores=1;}],
  ['probe_order',r=>{r.proof.inFlight=1;}],
  ['probe_order',r=>{r.proof.firstAccessAt=15;}],
  ['point_mismatch',r=>{r.proof.rust.repositoryId=hash('new');}],
  ['point_mismatch',r=>{r.proof.v1.keyId=randomUUID();}],
  ['point_mismatch',r=>{r.proof.rust.readback.contentMatched=false;}],
  ['point_mismatch',r=>{r.proof.prior.readback.jobId=randomUUID();}],
  ['point_mismatch',r=>{r.proof.prior.kind='files';}],
  ['point_mismatch',r=>{r.proof.rust.readback.scopes=['other'];}],
  ['recovery_unverified',r=>{r.recovery.account.state='pending';}],
  ['recovery_unverified',r=>{r.recovery.site.nativeResumed=['pi'];}],
  ['scheduler_overlap',r=>{r.after.processes.push('v1');}],
  ['scheduler_overlap',r=>{r.after.writers.push('host');}],
  ['scheduler_overlap',r=>{r.after.stoppedAt=79;}],
  ['extra_capture',r=>{r.after.nextDue.runs=2;}],
  ['extra_capture',r=>{r.after.nextDue.serviceScopes=['another'];}],
  ['extra_capture',r=>{r.after.hostExtraBackups=1;}],
  ['preservation_changed',r=>{r.after.systemRecovery=hash('lost');}]
 ];
 for(const [reason,edit] of cases){
  const copy=structuredClone(journal);edit(copy);
  await expect(closeout(await descriptor(copy),'backup-handover')).rejects.toThrow(reason);
 }
});

it('requires stop, fresh drain and reconciliation before handing back to V1',async()=>{
 const {journal,descriptor}=await fixture('v1');
 const first=await closeout(await descriptor(),'backup-handover');
 expect(first.status).toBe('REHEARSAL');
 journal.after.stoppedAt=76;
 await expect(closeout(await descriptor(),'backup-handover')).rejects.toThrow('scheduler_overlap');
 journal.after.stoppedAt=74;journal.after.unresolved=1;
 await expect(closeout(await descriptor(),'backup-handover')).rejects.toThrow('reconcile_original');
 journal.after.unresolved=0;journal.after.v1Config=hash('changed');
 await expect(closeout(await descriptor(),'backup-handover')).rejects.toThrow('preservation_changed');
});
