import {createHash} from 'node:crypto';
import {openReceiptStore} from './receipt-store.js';
import type {DatabaseSync} from 'node:sqlite';
import type {Withdrawal} from '@pi-coffee/desktop-provider';
import type {DesktopBinding,DesktopReply} from './desktop-provider.js';
import type {DesktopWithdrawal} from './desktop-authority.js';

export type ReceiptScope=Pick<DesktopBinding,'scope'|'task'|'generation'>&{
 target:Pick<DesktopBinding['target'],'purpose'|'revision'>;
};
type Result=Record<string,unknown>;
type Outcome=DesktopWithdrawal['outcome'];
type Operation={
 phase?:string;reason?:string;effect?:string;
 operationId:string;status:Exclude<Outcome,'none'>;dispatch:'sent'|'not_sent'|'unknown';canReplay:false;
 id?:string;progress?:string;verifiedThrough?:number;fileEvidence?:{state:string;sha256?:string;bytes?:number};
};
// Closing a window and exiting the app have their own operation IDs. Retain
// the most recent independent file check without replacing the input fence.
type DocumentReceipt={operationId:string;file:string;progress?:'waiting_reopen'|'reopened'};
export type DesktopSnapshot=DesktopWithdrawal & {
 at:number;revision:number;display:'not_requested'|'unconfirmed'|'returned'|'failed';
 displayReturned?:boolean;displayReason?:string;operation?:Operation;document?:DocumentReceipt;
 lastOperation?:Withdrawal['lastOperation'];eventId?:string;reportUnavailable?:boolean;
};
type State=DesktopSnapshot & {turn:string;observeFirst?:boolean;candidate?:'active'|'pending_receipt'|'stop_unknown'};
const hash=(...values:unknown[])=>createHash('sha256').update(JSON.stringify(values)).digest('hex');
const owner=(b:ReceiptScope)=>hash(b.scope,b.task,b.generation);
const target=(b:ReceiptScope)=>hash(owner(b),b.target.purpose,b.target.revision);
// Changing engines invalidates handles but cannot create a new writer for
// the same task and device while a previous bundle still owns the display.
const deviceLane=(b:ReceiptScope)=>hash(b.scope,b.task,b.target.purpose,b.target.revision);
const turn=(b:DesktopBinding)=>hash(b.runtimeId,b.turn);
const safeId=(v:unknown)=>typeof v==='string'&&/^[a-z0-9_.:-]{1,256}$/i.test(v)?v:undefined;
const progress=(v:unknown)=>typeof v==='string'&&/^[a-z_]{1,40}$/.test(v)?v:undefined;
const count=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:undefined;
const outcome=(s:unknown)=>s==='verified'||s==='delivered'||s==='refused'?s:'effect_unknown';
const empty=(b:DesktopBinding):State=>({turn:turn(b),at:0,revision:0,confirmed:false,display:'not_requested',outcome:'none'});
const unknown=(operationId:string):Operation=>({operationId,status:'effect_unknown',dispatch:'unknown',canReplay:false});
function proof(value:unknown):Operation['fileEvidence']{
 const p=value as Record<string,unknown>|null;
 if(!p||typeof p.state!=='string'||!['disk_verified','file_changed','observed','changed','missing','mismatch','unchanged','file_unavailable','receipt_unavailable'].includes(p.state))return;
 return {state:p.state,sha256:typeof p.sha256==='string'&&/^[a-f0-9]{64}$/.test(p.sha256)?p.sha256:undefined,bytes:count(p.bytes)};
}
// Keep stable, non-sensitive protocol facts for replay and Web. Free-form
// device output, native identifiers, window text and image bytes stay out.
const facts={
 phase:new Set(['authentication','connection','deployment','transfer','launch','handshake','inspect','dispatch','verify','receipt','stop']),
 reason:new Set(['binding_changed','receipt_unavailable','receipt_unconfirmed','pending_receipt','transport_closed',
  'deployment_pending','deployment_state_unavailable','deployment_transfer_unavailable','deployment_install_unconfirmed',
  'release_mismatch','save_unconfirmed','stale_element','control_changed','not_actionable','background_unavailable',
  'background_occluded','background_uipi_blocked','display_unavailable','desktop_unavailable','desktop_permission_changed']),
 effect:new Set(['unknown','unverifiable','refused','save_requested','dialog_requested','dialog_closed','disk_verified',
  'document_opened','document_closed','focused','observed_change','postcondition','region_changed','value_readback',
  'window_closed','window_opened','windows_opened'])
};
export function desktopFacts(input:Result){
 const result:Pick<Operation,'phase'|'reason'|'effect'>={};
 for(const key of ['phase','reason','effect'] as const){
  const value=input[key];
  if(typeof value==='string'&&facts[key].has(value))result[key]=value;
 }
 return result;
}
function summary(operationId:string,r:Result):Operation{
 const id=safeId(r.id);
 const dispatch=r.dispatch==='sent'||r.dispatch==='not_sent'?r.dispatch:'unknown';
 const status=dispatch==='not_sent'&&r.status==='refused'?'refused':
  dispatch==='sent'&&id&&r.effect!=='unknown'&&(r.status==='verified'||r.status==='delivered')?r.status:'effect_unknown';
 return {operationId,id,dispatch,status,canReplay:false,...desktopFacts(r),progress:progress(r.progress),verifiedThrough:count(r.verifiedThrough),fileEvidence:proof(r.fileEvidence)};
}
function documentReceipt(op:Operation):DocumentReceipt|undefined{
 const file=op.fileEvidence?.state;
 if(!file||op.dispatch!=='sent')return;
 const result:DocumentReceipt={operationId:op.operationId,file};
 // Only a trusted reopen callback can advance this to 'reopened'. A raw
 // device progress string alone is not evidence of a second file read.
 // Ctrl+S is delivered by Windows. Only the same operation's independent
 // disk proof allows tracking a later reopen. Preserve the dispatch status.
 if(file==='disk_verified'&&(op.status==='verified'||op.status==='delivered')&&op.progress==='waiting_reopen')
  result.progress='waiting_reopen';
 return result;
}
const ordered=(_key:string,value:unknown)=>value&&typeof value==='object'&&!Array.isArray(value)?
 Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0)):value;
const conflict=()=>({status:'refused',reason:'operation_conflict',dispatch:'not_sent',canReplay:false});
const snapshot=(state:State):DesktopSnapshot=>{const {turn:_,candidate:_candidate,observeFirst:_observe,...rest}=state;return rest;};

/** Host-only. One committed intent per observed input, one unresolved write
 * per task generation, even if the device, transport call or process changes. */
export class DesktopJournal {
 private constructor(private db:DatabaseSync){}
 static async readExisting(root:string){
  return new DesktopJournal(await openReceiptStore(root,'desktop',true));
 }
 static async open(root:string){
  const db=await openReceiptStore(root,'desktop');
  try{
   db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS device (target TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS handoff(lane TEXT PRIMARY KEY, device TEXT NOT NULL, candidate INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS withdrawal (target TEXT NOT NULL, turn TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(target,turn));
    CREATE TABLE IF NOT EXISTS input (
     id TEXT PRIMARY KEY, owner TEXT NOT NULL, target TEXT NOT NULL, purpose TEXT NOT NULL, revision TEXT NOT NULL,
     request TEXT NOT NULL, observation TEXT NOT NULL, rpc TEXT, digest TEXT NOT NULL, turn TEXT NOT NULL, runtime TEXT NOT NULL,
     unresolved INTEGER NOT NULL, result TEXT NOT NULL, UNIQUE(target,request,observation), UNIQUE(target,request,rpc));
    CREATE INDEX IF NOT EXISTS input_request ON input(owner,request);
    CREATE UNIQUE INDEX IF NOT EXISTS one_pending ON input(owner) WHERE unresolved=1;`);
   return new DesktopJournal(db);
  }catch(e){db.close();throw e;}
 }
 close(){this.db.close();}
 private transaction<T>(f:()=>T):T{
  this.db.exec('BEGIN IMMEDIATE');
  try{const result=f();this.db.exec('COMMIT');return result;}
  catch(e){this.db.exec('ROLLBACK');throw e;}
 }
 private state(b:ReceiptScope):State|undefined{
  const row=this.db.prepare('SELECT state FROM device WHERE target=?').get(target(b));
  if(row)return JSON.parse(String(row.state));
 }
 private save(b:DesktopBinding,state:State){
  state.revision++;state.at=Date.now();
  this.db.prepare('INSERT OR REPLACE INTO device VALUES (?,?)').run(target(b),JSON.stringify(state));
  return snapshot(state);
 }
 latest(b:ReceiptScope){
  const row=this.state(b);if(row)return snapshot(row);
 }
 // A later turn may have its own stop outcome. Never release a lease on
 // evidence belonging to somebody else's turn, even on the same machine.
 withdrawal(b:DesktopBinding):DesktopSnapshot|undefined{
  const row=this.db.prepare('SELECT state FROM withdrawal WHERE target=? AND turn=?').get(target(b),turn(b));
  if(row)return JSON.parse(String(row.state));
 }
 controlReturned(){
  return !this.db.prepare(`SELECT 1 FROM device WHERE json_extract(state,'$.confirmed')=0
   OR json_extract(state,'$.candidate')='stop_unknown'
   OR json_extract(state,'$.display')='unconfirmed' LIMIT 1`).get();
 }
 // Refuse switching writers even after a Host restart. Only the same
 // candidate may reopen a pending receipt for verification, never for replay.
 retirement(){
  if(this.db.prepare('SELECT 1 FROM input WHERE unresolved=1 LIMIT 1').get())return {ready:false,reason:'pending_receipt'};
  const row=this.db.prepare(`SELECT 1 FROM device WHERE json_extract(state,'$.candidate') IS NOT NULL
    OR json_extract(state,'$.display')='unconfirmed' OR json_extract(state,'$.confirmed')=0
    OR json_extract(state,'$.document.progress')='waiting_reopen' LIMIT 1`).get();
  return row?{ready:false,reason:'reconcile_required'}:{ready:true};
 }
 opened(b:DesktopBinding,candidate=false){
  this.transaction(()=>{
   const old=this.state(b);
   const lane=deviceLane(b),device=target(b);
   const last=this.db.prepare(`SELECT h.device,h.candidate,d.state FROM handoff h
    JOIN device d ON d.target=h.device WHERE h.lane=?`).get(lane);
   const previous:State|undefined=last&&JSON.parse(String(last.state));
   const switching=!!last&&Boolean(last.candidate)!==candidate;
   if(previous&&(switching||last?.device!==device&&(candidate||last?.candidate))&&
      (previous.candidate||!previous.confirmed||previous.display==='unconfirmed'||
       previous.operation?.status==='effect_unknown'||previous.document?.progress==='waiting_reopen'))
    throw Error('desktop_stop_unconfirmed');
   if(old?.candidate&&!(candidate&&old.candidate==='pending_receipt'))throw Error('desktop_stop_unconfirmed');
   if(candidate&&old&&(!old.confirmed||old.display==='unconfirmed'))throw Error('desktop_stop_unconfirmed');
   if(old?.turn===turn(b)&&!old.confirmed)return;
   const next=empty(b);
   if(candidate)next.candidate='active';
   if(switching||previous?.observeFirst)next.observeFirst=true;
   this.db.prepare('INSERT OR REPLACE INTO handoff VALUES (?,?,?)').run(lane,device,Number(candidate));
   if(old){next.operation=old.operation;next.document=old.document;next.revision=old.revision;}
   this.save(b,next);
  });
 }
 requiresObservation(b:DesktopBinding){return this.state(b)?.observeFirst===true;}
 observed(b:DesktopBinding){
  this.transaction(()=>{
   const state=this.state(b);
   if(!state?.observeFirst||state.turn!==turn(b)||state.confirmed)return;
   delete state.observeFirst;
   this.save(b,state);
  });
 }
 display(b:DesktopBinding,display:DesktopSnapshot['display'],reason?:string){
  this.transaction(()=>{
   const state=this.state(b)??empty(b);
   if(state.turn!==turn(b))throw Error('binding_changed');
   state.display=display;
   state.displayReason=reason&&['display_return_unconfirmed','desktop_locked','desktop_login_required','desktop_session_disconnected','desktop_session_changed','display_busy','desktop_hash_mismatch','desktop_package_invalid','desktop_transfer_timeout','desktop_package_probe_failed'].includes(reason)?reason:'display_unavailable';
   if(!reason)delete state.displayReason;
   this.save(b,state);
  });
 }
 stopped(b:DesktopBinding,receipt:Withdrawal,retirementReason?:string){
  return this.transaction(()=>{
   const state=this.state(b)??empty(b);
   if(state.turn!==turn(b))return;
   const last=receipt.lastOperation;
   // A worker may have exited while the Provider lacks a stop or return ACK.
   const pending=retirementReason==='pending_receipt'||retirementReason==='deployment_pending';
   const displayLost=retirementReason==='display_return_unconfirmed';
   state.confirmed=receipt.confirmed===true&&(!retirementReason||pending||displayLost);
   state.lastOperation=last&&{id:safeId(last.id),status:outcome(last.status),progress:progress(last.progress),verifiedThrough:count(last.verifiedThrough)};
   state.outcome=state.operation?.status==='effect_unknown'?'effect_unknown':
    last?outcome(last.status):state.operation?.status??'none';
   if(displayLost||receipt.displayReturned!==undefined){
    state.displayReturned=!displayLost&&receipt.displayReturned===true;
    state.display=state.displayReturned?'returned':'unconfirmed';
   }
   if(state.candidate){
    if(!state.confirmed||state.display==='unconfirmed'){
     // A confirmed stop does not confirm that a managed display returned.
     state.candidate='stop_unknown';
    }else if(retirementReason||state.operation?.status==='effect_unknown'||state.document?.progress==='waiting_reopen')
     state.candidate='pending_receipt';
    else delete state.candidate;
   }
   state.eventId=safeId(receipt.eventId);state.reportUnavailable=receipt.reportUnavailable===true||undefined;
   const result=this.save(b,state);
   this.db.prepare('INSERT OR REPLACE INTO withdrawal VALUES (?,?,?)').run(target(b),turn(b),JSON.stringify(result));
   return result;
  });
 }
 /** A search handle and the RPC envelope can both change. A Host request plus
  * its consumed view is stable. A different payload cannot reuse that view. */
 reserve(b:DesktopBinding,requestId:string,rpc:string|undefined,args:Result,operationId:string,allow:boolean):Result|undefined{
  return this.transaction(()=>{
   const who=owner(b),device=target(b),request=hash(requestId),base=hash(args.base),call=rpc?hash(rpc):null;
   const digest=hash('desktop.run',JSON.stringify(args,ordered));
   const prior=this.db.prepare('SELECT digest,result FROM input WHERE target=? AND request=? AND (observation=? OR rpc=?)').all(device,request,base,call);
   if(prior.length)return prior.length===1&&prior[0].digest===digest?
    {...JSON.parse(String(prior[0].result)),replay:true,canReplay:false}:conflict();
   const pending=this.db.prepare('SELECT target,result FROM input WHERE owner=? AND unresolved=1').get(who);
   if(pending)return pending.target===device?{...JSON.parse(String(pending.result)),replay:true,canReplay:false}:
    {status:'refused',reason:'unresolved_prior_operation',dispatch:'not_sent',canReplay:false};
   // A restored instance may inspect and verify. Without a stable link to
   // the earlier action it must wait for a new user request to issue input.
   if(this.db.prepare('SELECT 1 FROM input WHERE owner=? AND request=? AND (target<>? OR turn<>? OR runtime<>?) LIMIT 1')
     .get(who,request,device,hash(b.turn),hash(b.runtimeId)))return conflict();
   if(!allow||!requestId||typeof args.base!=='string'||!args.base)return {status:'refused',reason:'inspect_first',dispatch:'not_sent',canReplay:false};
   const operation=unknown(operationId);
   const state=this.state(b)??empty(b);
   if(state.observeFirst)return {status:'refused',reason:'inspect_first',dispatch:'not_sent',canReplay:false};
   if(state.turn!==turn(b))return {status:'refused',reason:'binding_changed',dispatch:'not_sent',canReplay:false};
   this.db.prepare('INSERT INTO input VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(operationId,who,device,b.target.purpose,b.target.revision,
     request,base,call,digest,hash(b.turn),hash(b.runtimeId),1,JSON.stringify(operation));
   state.operation=operation;
   this.save(b,state);
  });
 }
 settle(b:DesktopBinding,operationId:string,result:Result){
  return this.transaction(()=>{
   const row=this.db.prepare('SELECT result FROM input WHERE id=? AND target=?').get(operationId,target(b));
   if(!row)throw Error('receipt_unavailable');
   const prior:Operation=JSON.parse(String(row.result));
   const next=summary(operationId,result);
   if(prior.id&&next.id&&prior.id!==next.id)throw Error('operation_conflict');
   if(prior.status!=='effect_unknown'&&next.status!==prior.status)return prior;
   next.fileEvidence??=prior.fileEvidence;
   next.id??=prior.id;next.progress??=prior.progress;next.verifiedThrough??=prior.verifiedThrough;
   this.db.prepare('UPDATE input SET result=?,unresolved=? WHERE id=?').run(JSON.stringify(next),Number(next.status==='effect_unknown'),operationId);
   const state=this.state(b);
   if(state?.operation?.operationId===operationId){
    state.operation=next;
    if(state.document?.operationId!==operationId||state.document.progress!=='reopened')
     state.document=documentReceipt(next)??state.document;
    this.save(b,state);
   }
   return next;
  });
 }
 reopened(b:DesktopBinding,id:string){
  this.transaction(()=>{
   const row=this.db.prepare('SELECT result FROM input WHERE id=? AND target=?').get(id,target(b));
   if(!row)return;
   const operation:Operation=JSON.parse(String(row.result));
   if(documentReceipt(operation)?.progress!=='waiting_reopen')return;
   operation.progress='reopened';
   this.db.prepare('UPDATE input SET result=? WHERE id=?').run(JSON.stringify(operation),id);
   const state=this.state(b);
   if(state?.document?.operationId!==id)return;
   state.document.progress='reopened';
   if(state.operation?.operationId===id)state.operation=operation;
   this.save(b,state);
  });
 }
 async reconcile(b:DesktopBinding,query:(id:string)=>Promise<DesktopReply>,ack?:Result){
  const prior=this.latest(b)?.operation;
  if(!prior||prior.status!=='effect_unknown'||b.signal.aborted||!await b.current())return prior;
  if(ack&&(ack.settled!==true||ack.id!==prior.operationId))return prior;
  const reply=await query(prior.operationId);
  const result=reply.result;
  if(!await b.current()||b.signal.aborted||this.latest(b)?.operation?.operationId!==prior.operationId||
     result.operationId!==undefined&&result.operationId!==prior.operationId)return prior;
  // R14.1's device receipt has an operationId and an independent driver id.
  // Its offline ledger uses the original operation ID as the id instead.
  const linked=result.operationId===prior.operationId||result.id===prior.operationId;
  if(ack&&(!linked||ack.dispatch!==result.dispatch||ack.status!==result.status))return prior;
  // A refused lookup is not proof of non-dispatch. Require both the original
  // operation's settlement ACK and its independently queried terminal record.
  const notSent=ack&&reply.status==='refused'&&result.dispatch==='not_sent'&&result.status==='refused'&&prior.dispatch!=='sent';
  const sent=reply.status==='ok'&&result.dispatch==='sent'&&
   (result.status==='delivered'||result.status==='verified')&&result.effect!=='unknown';
  if(!notSent&&!sent)return prior;
  const id=linked&&(result.id===undefined||result.id===prior.operationId)?prior.id??prior.operationId:safeId(result.id);
  if(!id||prior.id&&prior.id!==id)return prior;
  return this.settle(b,prior.operationId,{...result,id});
 }
}
