import {createHash} from 'node:crypto';
import {openReceiptStore} from '../receipt-store.js';
import type {Active,Params} from './registry.js';

export interface OperationOwner {
 root:string; scope:string; task:string; generation:string; engine:'pi'|'codex'; requestId:string; clientInstance?:string;
 selection?:{round:string;origin:'testing'|'sshme';intent:'test'|'assist'};
 work?:{origin:'testing'|'sshme';intent:'test'|'assist'};
}
const digest=(...values:unknown[])=>createHash('sha256').update(JSON.stringify(values,
 (_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)?
  Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])):value)).digest('hex');

type WorkContext=Pick<OperationOwner,'root'|'scope'|'task'|'generation'|'engine'>;
type WorkRoute=NonNullable<OperationOwner['work']>;
export type WorkReference=WorkRoute&{workRef:string;target:string;name:string;pending:number};
const contextId=(ctx:WorkContext)=>digest(ctx.scope,ctx.task,ctx.generation,ctx.engine);
export const sameWorkTarget=(ctx:WorkContext,target:string,ref:WorkReference)=>
 digest(ctx.generation,ctx.engine,target)===ref.target;

// A work reference names the first dispatched operation. Subsequent steps
// can keep that reference, but never clear an earlier uncertain result.
// Names are capability identifiers. There are no prompts, paths or outputs.
const workQuery=`SELECT w.ref AS workRef,w.origin,w.intent,w.name,d.target,
 EXISTS(SELECT 1 FROM operation_work step JOIN dispatch x USING(operationId)
  WHERE step.context=w.context AND step.ref=w.ref AND x.status='effect_unknown') AS pending
 FROM operation_work w JOIN dispatch d USING(operationId)
 WHERE w.context=? AND w.operationId=w.ref AND d.dispatch<>'not_sent'`;
export async function findWork(ctx:WorkContext,resume:string,filter:Partial<WorkRoute>):Promise<WorkReference[]>{
 const db=await openReceiptStore(ctx.root,'tools',true).catch(error=>{
  if(error.code!=='ENOENT')throw error;
 });
 if(!db)return [];
 try{
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='operation_work'").get())return [];
  return db.prepare(workQuery+` AND (?='auto' OR w.ref=?)
   AND (? IS NULL OR w.origin=?) AND (? IS NULL OR w.intent=?)
   ORDER BY w.ref LIMIT 9`).all(contextId(ctx),resume,resume,filter.origin??null,filter.origin??null,
    filter.intent??null,filter.intent??null) as unknown as WorkReference[];
 }finally{db.close();}
}

// The request survives transport replacement. Native/RPC identifiers alone
// do not. Persist only hashes, the Host operation ID and a minimal outcome.
export async function reserveOperation(owner:OperationOwner,active:Active,name:string,args:Params,operationId:string){
 const request=digest(owner.scope,owner.task,owner.requestId);
 const target=digest(owner.generation,owner.engine,active.target);
 const intent=name==='runner.exec'?digest(name,args.environment,args.command):digest(name,args);
 const turn=digest(owner.selection?.round??active.turn,owner.clientInstance);
 const rpc=active.callId?digest(owner.engine==='codex'?turn:'pi',active.callId):null;
 const db=await openReceiptStore(owner.root,'tools');
 try{
  db.exec(`PRAGMA synchronous=FULL;
   CREATE TABLE IF NOT EXISTS dispatch(
    operationId TEXT PRIMARY KEY, request TEXT NOT NULL, target TEXT NOT NULL, turn TEXT NOT NULL,
    rpc TEXT, intent TEXT NOT NULL, status TEXT NOT NULL, dispatch TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS request_owner(request TEXT PRIMARY KEY,owner TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS operation_route(operationId TEXT PRIMARY KEY,round TEXT NOT NULL,origin TEXT NOT NULL,intent TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS operation_work(operationId TEXT PRIMARY KEY,context TEXT NOT NULL,ref TEXT NOT NULL,
    origin TEXT NOT NULL,intent TEXT NOT NULL,name TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS work_steps ON operation_work(context,ref);
   CREATE INDEX IF NOT EXISTS task_owner ON request_owner(owner);
   CREATE INDEX IF NOT EXISTS request_index ON dispatch(request);
   BEGIN IMMEDIATE;`);
  const records=db.prepare(`SELECT d.*,r.round,r.origin,r.intent AS purpose,w.ref FROM dispatch d
   LEFT JOIN operation_route r USING(operationId) LEFT JOIN operation_work w USING(operationId)
   WHERE d.request=? ORDER BY d.rowid DESC`).all(request);
  const route=owner.selection;
  const prior=records.find(row=>rpc&&row.rpc===rpc)??records.find(row=>row.intent===intent&&
   row.dispatch!=='not_sent'&&(row.turn!==turn||row.status==='effect_unknown'));
  if(prior){
   if(prior.target!==target||prior.intent!==intent||prior.purpose&&prior.purpose!==route?.intent||
      active.workRef&&prior.ref!==active.workRef)
    return {status:'refused',dispatch:'not_sent',reason:'operation_conflict',canReplay:false};
   if(prior.turn===turn&&(!rpc||rpc!==prior.rpc))
    return {operationId:prior.operationId,status:'refused',dispatch:'not_sent',reason:'effect_unknown',canReplay:false};
   return {operationId:prior.operationId,status:prior.status,dispatch:prior.dispatch,replay:true,canReplay:false,
    ...(prior.ref?{workRef:prior.ref}:{})};
  }
  // The two origins can coexist only in a single live, negotiated Work
  // round. A changed configuration, a restored round or a legacy dispatch
  // with no route evidence cannot justify changing the destination.
  if(records.some(row=>row.dispatch!=='not_sent'&&row.target!==target&&
    (!route||row.round!==digest(route.round)||!row.origin||row.origin===route.origin)))
   return {status:'refused',dispatch:'not_sent',reason:'operation_conflict',canReplay:false};
  if(active.workRef){
   const work=db.prepare(workQuery+' AND w.ref=?').get(contextId(owner),active.workRef);
   if(!work||!owner.work||work.target!==target||work.origin!==owner.work.origin||work.intent!==owner.work.intent)
    return {status:'refused',dispatch:'not_sent',reason:'target_changed',canReplay:false};
   if(work.pending)return {status:'refused',dispatch:'not_sent',reason:'reconcile_required',canReplay:false};
  }
  db.prepare('INSERT OR IGNORE INTO request_owner VALUES (?,?)').run(request,digest(owner.scope,owner.task));
  db.prepare("INSERT INTO dispatch VALUES (?,?,?,?,?,?,'effect_unknown','unknown')")
   .run(operationId,request,target,turn,rpc,intent);
  if(route)db.prepare('INSERT INTO operation_route VALUES (?,?,?,?)')
   .run(operationId,digest(route.round),route.origin,route.intent);
  if(owner.work)db.prepare('INSERT INTO operation_work VALUES (?,?,?,?,?,?)')
   .run(operationId,contextId(owner),active.workRef??operationId,owner.work.origin,owner.work.intent,name);
  db.exec('COMMIT');
 }finally{db.close();}
}

export async function settleOperation(owner:OperationOwner,operationId:string,result:Params){
 const dispatch=result.dispatch;
 if(dispatch!=='sent'&&dispatch!=='not_sent')return;
 const status=String(result.status);
 if(!['verified','delivered','error','refused'].includes(status))return;
 const db=await openReceiptStore(owner.root,'tools');
 try{
  db.exec('PRAGMA synchronous=FULL');
  db.prepare("UPDATE dispatch SET status=?,dispatch=? WHERE operationId=? AND request=? AND status='effect_unknown'")
   .run(status,dispatch,operationId,digest(owner.scope,owner.task,owner.requestId));
 }finally{db.close();}
}

export async function readOperation(root:string,scope:string,task:string,requestId:string,operationId:string){
 const db=await openReceiptStore(root,'tools',true).catch(error=>{
  if(error.code!=='ENOENT')throw error;
 });
 if(!db)return;
 try{
  const row=db.prepare('SELECT operationId,status,dispatch FROM dispatch WHERE operationId=? AND request=?')
   .get(operationId,digest(scope,task,requestId));
  if(row){
   const routed=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='operation_route'").get();
   const route=routed&&db.prepare('SELECT origin,intent FROM operation_route WHERE operationId=?').get(operationId);
   return {...row,...route,canReplay:false};
  }
 }finally{db.close();}
}

export async function revokeTask(root:string,scope:string,task:string){
 const db=await openReceiptStore(root,'tools');
 try{
  db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS revoked(owner TEXT PRIMARY KEY,confirmed INTEGER NOT NULL)');
  return db.prepare('INSERT OR IGNORE INTO revoked VALUES (?,0)').run(digest(scope,task)).changes===1;
 }finally{db.close();}
}

export async function confirmRevocation(root:string,scope:string,task:string){
 const db=await openReceiptStore(root,'tools');
 try{
  db.exec('PRAGMA synchronous=FULL');
  db.prepare('UPDATE revoked SET confirmed=1 WHERE owner=?').run(digest(scope,task));
 }finally{db.close();}
}

export async function readTaskSafety(root:string,scope:string,task:string){
 const db=await openReceiptStore(root,'tools',true).catch(error=>{
  if(error.code!=='ENOENT')throw error;
 });
 if(!db)return {revoked:false,unresolved:0,unknown:false};
 try{
  const table=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='revoked'").get();
  const revoked=table&&db.prepare('SELECT confirmed FROM revoked WHERE owner=?').get(digest(scope,task));
  const tracked=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='request_owner'").get();
  const unresolved=tracked?Number(db.prepare(`SELECT count(*) AS total FROM request_owner JOIN dispatch USING(request)
   WHERE owner=? AND status='effect_unknown'`).get(digest(scope,task))?.total):0;
  return {revoked:!!revoked,unknown:!!revoked&&revoked.confirmed!==1,unresolved};
 }finally{db.close();}
}

// A later read-only journal query may be in another request. The operation
// id, original task, generation, engine and endpoint must all still agree.
export async function reconcileDesktop(root:string,scope:string,task:string,generation:string,
 engine:string,target:string,receipt:{operationId:string;dispatch:string;status:string}){
 const {operationId,status,dispatch}=receipt;
 if(!(dispatch==='sent'&&(status==='verified'||status==='delivered')||
      dispatch==='not_sent'&&status==='refused'))return false;
 const db=await openReceiptStore(root,'tools',true).catch(error=>{
  if(error.code!=='ENOENT')throw error;
 });
 if(!db)return false;
 try{
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='request_owner'").get())return false;
 }finally{db.close();}
 const store=await openReceiptStore(root,'tools');
 try{
  store.exec('PRAGMA synchronous=FULL');
  const query='operationId=? AND target=? AND request IN (SELECT request FROM request_owner WHERE owner=?)';
  const args=[operationId,digest(generation,engine,target),digest(scope,task)];
  store.prepare("UPDATE dispatch SET status=?,dispatch=? WHERE status='effect_unknown' AND "+query).run(status,dispatch,...args);
  return !!store.prepare("SELECT 1 FROM dispatch WHERE status=? AND dispatch=? AND "+query).get(status,dispatch,...args);
 }finally{store.close();}
}
