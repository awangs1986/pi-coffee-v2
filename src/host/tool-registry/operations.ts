import {createHash} from 'node:crypto';
import {openReceiptStore} from '../receipt-store.js';
import type {DatabaseSync} from 'node:sqlite';
import type {Active,Params} from './registry.js';

export type WorkRoute={
 origin:'testing'|'sshme'|import('./temporary.js').TemporaryKey|import('../work-connections.js').SavedKey;
 intent:'test'|'assist'|'maintain';
};
export interface OperationOwner {
 root:string; scope:string; task:string; generation:string; engine:'pi'|'codex'; requestId:string; clientInstance?:string;
 projectRevision?:string; projectIdentity?:string; job?:string; borrowed?:boolean;
 work?:WorkRoute&{round?:string;group?:string};
}
const digest=(...values:unknown[])=>createHash('sha256').update(JSON.stringify(values,
 (_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)?
  Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])):value)).digest('hex');

type WorkContext=Pick<OperationOwner,'root'|'scope'|'task'|'generation'|'engine'|'projectRevision'|'projectIdentity'>;
export type WorkReference=WorkRoute&{workRef:string;target:string;name:string;pending:string|null;fact?:boolean;fresh?:boolean;at?:number;job?:string;platform?:string};
// The same destination may run staged files from different project sources.
// Preserve ordinary receipt keys while separating personal project revisions.
const contextId=(ctx:WorkContext)=>digest(ctx.scope,ctx.task,ctx.generation,ctx.engine,
 ...(ctx.projectRevision?[ctx.projectRevision]:[]));
export const sameWorkTarget=(ctx:WorkContext,target:string,ref:WorkReference)=>
 (ref.fact?digest(target):digest(ctx.generation,ctx.engine,target))===ref.target;

const historyKey=(ctx:WorkContext)=>digest(ctx.scope,ctx.task,ctx.projectIdentity,ctx.projectRevision);
// History is a selection hint, never a credential or a reusable execution
// handle. Even the same URL with a new login or workspace must be re-bound.
type HistoryFilter=Partial<WorkRoute>&{job?:string;platform?:string;file?:boolean;after?:number};
export async function findHistory(ctx:WorkContext,filter:HistoryFilter):Promise<WorkReference[]>{
 const db=await openReceiptStore(ctx.root,'tools',true).catch(error=>{if(error.code!=='ENOENT')throw error;});
 if(!db)return [];
 try{
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='work_activity'").get())return [];
  // Keep unresolved steps ahead of fresh starts. Late acknowledgements
  // cannot move an earlier launch ahead of a more recent launch.
  const rows=db.prepare(`WITH ranked AS (
    SELECT w.ref AS workRef,w.origin,w.intent,w.name,a.target,a.job,a.platform,a.at,w.context,
     CASE WHEN d.status='effect_unknown' THEN w.operationId END AS pending,
     row_number() OVER(PARTITION BY a.job,a.platform,w.intent
       ORDER BY (d.status='effect_unknown') DESC, d.rowid DESC) AS n
    FROM work_activity a JOIN operation_work w USING(operationId) JOIN dispatch d USING(operationId)
    WHERE a.scope=? AND w.name=? AND d.dispatch<>'not_sent'
      AND (d.status='effect_unknown' OR (a.started=1 AND a.at>?))
      AND (? IS NULL OR a.job=?) AND (? IS NULL OR a.platform=?)
      AND (? IS NULL OR w.origin=?) AND (? IS NULL OR w.intent=?)
   ) SELECT * FROM ranked WHERE n=1 LIMIT 9`).all(historyKey(ctx),filter.file?'runner.transfer':'runner.exec',
    filter.after??0,filter.job??null,filter.job??null,filter.platform??null,filter.platform??null,
    filter.origin??null,filter.origin??null,filter.intent??null,filter.intent??null);
  return rows.map(row=>({...row,fact:true,fresh:row.context!==contextId(ctx)} as unknown as WorkReference));
 }finally{db.close();}
}

// A work reference names the first dispatched operation. Subsequent steps
// can keep that reference, but never clear an earlier uncertain result.
// Names are capability identifiers. There are no prompts, paths or outputs.
const workQuery=`SELECT w.ref AS workRef,w.origin,w.intent,w.name,d.target,
 (SELECT x.operationId FROM operation_work step JOIN dispatch x USING(operationId)
  WHERE step.context=w.context AND step.ref=w.ref AND x.status='effect_unknown' ORDER BY x.rowid LIMIT 1) AS pending
 FROM operation_work w JOIN dispatch d USING(operationId)
 WHERE w.context=? AND w.operationId=w.ref AND d.dispatch<>'not_sent'`;
// A plain "continue" has no explicit intent. Retain unrelated work (a
// file or maintenance step may need clarification), but a failed setup
// attempt is not another test when we already know where this suite ran.
export async function continuationChoices(ctx:WorkContext,filter:Partial<WorkRoute>){
 const rows=await findWork(ctx,'auto',filter);
 const facts=await findHistory(ctx,{...filter,intent:'test'});
 if(!facts.length){
  // Old command receipts may support explicit lookup or clarification,
  // but a single shell exit cannot by itself identify a test to rerun.
  const only=rows.length===1?rows[0]:undefined;
  return only?.intent==='test'&&only.name==='runner.exec'&&!only.pending?[]:rows;
 }
 const other=rows.filter(row=>!facts.some(f=>f.workRef===row.workRef)&&
  (row.name!=='runner.exec'||row.intent!=='test'||row.pending));
 return [...facts,...other].slice(0,9);
}
export async function findWork(ctx:WorkContext,resume:string,filter:Partial<WorkRoute>):Promise<WorkReference[]>{
 const db=await openReceiptStore(ctx.root,'tools',true).catch(error=>{
  if(error.code!=='ENOENT')throw error;
 });
 if(!db)return [];
 try{
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='operation_work'").get())return [];
  const read=(context:WorkContext,intent=filter.intent)=>db.prepare(workQuery+` AND (?='auto' OR w.ref=?)
   AND (? IS NULL OR w.origin=?) AND (? IS NULL OR w.intent=?)
   ORDER BY w.ref LIMIT 9`).all(contextId(context),resume,resume,filter.origin??null,filter.origin??null,
    intent??null,intent??null) as unknown as WorkReference[];
  // Maintenance never carries a copy of a personal project. Include it
  // in an ambiguous continuation without reopening another project's tests.
  if(!ctx.projectRevision||filter.intent&&filter.intent!=='maintain')return read(ctx);
  const maintenance=read({...ctx,projectRevision:undefined},'maintain');
  return filter.intent?maintenance:[...read(ctx),...maintenance].slice(0,9);
 }finally{db.close();}
}

// Keep dispatch compatible with older Hosts. Only bounded launch facts
// belong in the original receipt store, never a path, command or stderr.
function startFacts(db:DatabaseSync,id:string){
 if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='runner_start'").get())return;
 const row=db.prepare("SELECT phase,businessStarted,directory,reason,testStarted FROM runner_start WHERE operationId=?").get(id);
 if(!row)return;
 return {phase:row.phase,businessStarted:row.businessStarted,...(row.directory?{directory:row.directory}:{}),
  ...(row.reason?{reason:row.reason}:{}),...(row.testStarted===null?{}:{testStarted:row.testStarted===1})};
}

// The request survives transport replacement. Native/RPC identifiers alone
// do not. Persist only hashes, the Host operation ID and a minimal outcome.
export async function reserveOperation(owner:OperationOwner,active:Active,name:string,args:Params,operationId:string){
 const request=digest(owner.scope,owner.task,owner.requestId);
 const target=digest(owner.generation,owner.engine,active.target);
 const commandIntent=name==='runner.exec'&&!args.inputs?digest(name,args.environment,args.command):undefined;
 // Released clients only supported the configured directory. Retain that
 // receipt identity and give explicit paths and login mode their own keys.
 const intent=commandIntent?
  args.workdir&&args.workdir!=='configured'?commandIntent+':'+digest(args.workdir):commandIntent:
  digest(name,args);
 // A confirmed result belongs to its directory. An unresolved run of the
 // same command still blocks a retry in another directory, including old receipts.
 const matchesIntent=(row:Record<string,unknown>)=>row.intent===intent||
  !!commandIntent&&row.status==='effect_unknown'&&typeof row.intent==='string'&&
   (row.intent===commandIntent||row.intent.startsWith(commandIntent+':'));
 const turn=digest(owner.work?.round??active.turn,owner.clientInstance);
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
   CREATE TABLE IF NOT EXISTS work_activity(operationId TEXT PRIMARY KEY,scope TEXT NOT NULL,job TEXT NOT NULL,
    platform TEXT NOT NULL,target TEXT NOT NULL,at INTEGER NOT NULL,started INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS work_history ON work_activity(scope,job,platform);
   CREATE INDEX IF NOT EXISTS work_steps ON operation_work(context,ref);
   CREATE INDEX IF NOT EXISTS task_owner ON request_owner(owner);
   CREATE INDEX IF NOT EXISTS request_index ON dispatch(request);
   BEGIN IMMEDIATE;`);
  const records=db.prepare(`SELECT d.*,r.round,r.origin,r.intent AS purpose,w.ref FROM dispatch d
   LEFT JOIN operation_route r USING(operationId) LEFT JOIN operation_work w USING(operationId)
   WHERE d.request=? ORDER BY d.rowid DESC`).all(request);
  const route=owner.work?.round?owner.work:undefined;
  // Keep per-turn RPC identity above. The route membership alone spans
  // a live goal's child turns. A recovered Host cannot derive this nonce.
  const group=route&&digest(route.group??route.round);
  const stamp=route?.group?group+'/'+digest(route.round):group;
  const member=(value:unknown)=>typeof value==='string'&&value.split('/',1)[0]===group;
  // A newly started native goal can run the same suite again after a
  // confirmed exit. Reconnecting an RPC client is not a new goal turn.
  const prior=records.find(row=>rpc&&row.rpc===rpc)??records.find(row=>matchesIntent(row)&&
   !(name==='runner.exec'&&route?.group&&member(row.round)&&row.round!==stamp&&
     row.target===target&&row.purpose===route.intent&&(row.status==='verified'||row.status==='error'))&&
   !(route&&member(row.round)&&row.origin&&row.origin!==route.origin&&row.target!==target&&
     (row.status!=='effect_unknown'||row.turn===turn))&&
   row.dispatch!=='not_sent'&&(row.turn!==turn||row.status==='effect_unknown'));
  if(prior){
   if(prior.target!==target||prior.intent!==intent||prior.purpose&&prior.purpose!==route?.intent||
      active.workRef&&prior.ref!==active.workRef)
    return {status:'refused',dispatch:'not_sent',reason:'operation_conflict',canReplay:false};
   if(prior.turn===turn&&(!rpc||rpc!==prior.rpc))
    return {operationId:prior.operationId,status:'refused',dispatch:'not_sent',reason:'effect_unknown',canReplay:false};
   return {operationId:prior.operationId,status:prior.status,dispatch:prior.dispatch,replay:true,canReplay:false,
    ...(prior.ref?{workRef:prior.ref}:{}),...startFacts(db,String(prior.operationId))};
  }
  // Different origins can coexist only in a single live Work chain.
  // A changed configuration, a restored round or a legacy dispatch
  // with no route evidence cannot justify changing the destination.
  if(records.some(row=>row.dispatch!=='not_sent'&&row.target!==target&&
    (!route||!member(row.round)||!row.origin||row.origin===route.origin)))
   return {status:'refused',dispatch:'not_sent',reason:'operation_conflict',canReplay:false};
  if(active.workRef){
   const work=db.prepare(workQuery+' AND w.ref=?').get(contextId(owner),active.workRef);
   if(!work||!owner.work||work.target!==target||work.origin!==owner.work.origin||work.intent!==owner.work.intent)
    return {status:'refused',dispatch:'not_sent',reason:'target_changed',canReplay:false};
   if(work.pending)return {status:'refused',dispatch:'not_sent',reason:'reconcile_required',canReplay:false,
    workRef:active.workRef,operationId:work.pending};
  }
  db.prepare('INSERT OR IGNORE INTO request_owner VALUES (?,?)').run(request,digest(owner.scope,owner.task));
  db.prepare("INSERT INTO dispatch VALUES (?,?,?,?,?,?,'effect_unknown','unknown')")
   .run(operationId,request,target,turn,rpc,intent);
  if(route)db.prepare('INSERT INTO operation_route VALUES (?,?,?,?)')
   .run(operationId,stamp!,route.origin,route.intent);
  if(owner.work)db.prepare('INSERT INTO operation_work VALUES (?,?,?,?,?,?)')
   .run(operationId,contextId(owner),active.workRef??operationId,owner.work.origin,owner.work.intent,name);
  if(owner.work&&(name==='runner.exec'&&owner.work.intent==='test'||name==='runner.transfer')){
   const job=owner.job??(active.workRef&&db.prepare('SELECT job FROM work_activity WHERE operationId=?').get(active.workRef)?.job)??'';
   const platform=name==='runner.transfer'?'':args.environment==='windows'?'windows':'linux';
   db.prepare('INSERT INTO work_activity VALUES (?,?,?,?,?,?,0)').run(operationId,historyKey(owner),job,platform,digest(active.target),Date.now());
  }
  db.exec('COMMIT');
 }finally{db.close();}
}

export async function settleOperation(owner:OperationOwner,operationId:string,result:Params){
 const dispatch=result.dispatch;
 const status=String(result.status);
 const finished=(dispatch==='sent'||dispatch==='not_sent')&&['verified','delivered','error','refused'].includes(status);
 const observedStart=dispatch==='unknown'&&result.businessStarted==='started';
 if(!finished&&!observedStart)return;
 const db=await openReceiptStore(owner.root,'tools');
 try{
  db.exec('PRAGMA synchronous=FULL');
  db.exec('BEGIN IMMEDIATE');
  const request=digest(owner.scope,owner.task,owner.requestId);
  const pending="operationId=? AND request=? AND status='effect_unknown'";
  const changed=finished?db.prepare("UPDATE dispatch SET status=?,dispatch=? WHERE "+pending)
   .run(status,String(dispatch),operationId,request).changes:0;
  const confirmed=observedStart&&db.prepare("SELECT 1 FROM dispatch WHERE "+pending).get(operationId,request);
  if((changed||confirmed)&&(result.businessStarted==='started'||result.businessStarted==='not_started')){
   db.exec(`CREATE TABLE IF NOT EXISTS runner_start(operationId TEXT PRIMARY KEY,phase TEXT,
     businessStarted TEXT,directory TEXT,reason TEXT,testStarted INTEGER)`);
   const label=(value:unknown)=>typeof value==='string'&&/^[a-z_]{1,40}$/.test(value)?value:null;
   db.prepare(`INSERT INTO runner_start VALUES (?,?,?,?,?,?)
    ON CONFLICT(operationId) DO UPDATE SET phase=excluded.phase, businessStarted=excluded.businessStarted,
      directory=COALESCE(excluded.directory,runner_start.directory), reason=excluded.reason,
      testStarted=COALESCE(excluded.testStarted,runner_start.testStarted)
    WHERE runner_start.businessStarted<>'started' OR excluded.businessStarted='started'`).run(operationId,label(result.phase),
    result.businessStarted,label(result.directory),label(result.reason),typeof result.testStarted==='boolean'?Number(result.testStarted):null);
  }
  if(changed&&dispatch==='sent'&&(result.testStarted===true||status==='verified'))
   // Preserve evidence for an explicit loan without making the personal
   // computer the test default after the job ends. Unknowns remain visible.
   db.prepare(`UPDATE work_activity SET started=? WHERE operationId=? AND
    (?=1 OR platform='')`).run(owner.borrowed?2:1,operationId,result.testStarted===true?1:0);
  db.exec('COMMIT');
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
   return {...row,...route,...startFacts(db,operationId),canReplay:false};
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

// Recovery must account for every unresolved dispatch, not just the first
// page of recent work. A legacy or stale row cannot prove independence.
export async function pendingWork(ctx:WorkContext,total:number,operationId?:string){
 const db=await openReceiptStore(ctx.root,'tools',true);
 try{
  const rows=db.prepare(`SELECT w.origin,w.intent,w.name,w.ref AS workRef,d.target,d.operationId AS pending
   FROM request_owner o JOIN dispatch d USING(request) JOIN operation_work w USING(operationId)
   WHERE o.owner=? AND d.status='effect_unknown'
    AND w.context=CASE WHEN w.intent='maintain' THEN ? ELSE ? END ORDER BY d.rowid`)
   .all(digest(ctx.scope,ctx.task),contextId({...ctx,projectRevision:undefined}),contextId(ctx));
  if(rows.length!==total)return;
  const pending=rows as unknown as (WorkReference&{start?:ReturnType<typeof startFacts>})[];
  // Expose launch facts only for the requested operation in this Work.
  // The status reader must still validate the original login and target.
  const original=operationId&&pending.find(row=>row.pending===operationId&&row.name==='runner.exec');
  if(original)original.start=startFacts(db,operationId);
  return pending;
 }finally{db.close();}
}
