import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {AgentSessionFactory} from './agent-adapter.js';
import type {Member, RosterStore, Selection} from './mishu-roster-store.js';
import type {HostSessionRegistry} from './session.js';
import type {Conversation, Workspaces} from './workspaces.js';

const prefix = 'mishu-dispatch-inquiry-';
export const isInquiry = (id:string) => id.startsWith(prefix);
// A direct question waits for its foreground turn while the process is
// alive. After a restart it can accept the original run's verified answer.
// Zero still requires a committed survey and one means ready on either path.
const awaitingDirect = -1;
const retryDelays = [80,320,1280,5120];
type Entry = {role:'user'|'assistant'; text:string; at:string; truncated:boolean};
export interface ProgressCore {
  handoffPrompt(input:{kind:'inquiry'}|{kind:'assignment';work:string}):string;
  inquirySupplement(reply:{id:string; title:string; question:string; askedAt:string; text:string; truncated?:boolean}):string;
  progressGap(entries: Entry[], work?: {text:string; truncated?:boolean}): string | undefined;
}
interface Inquiry {
  source:Member; target:Member; title:string; requestId:string; original:string;
  direct?:true;
  approval?:BatchApproval;
}
interface BatchApproval {
  model:string;
  active():boolean;
  done(verified:boolean):void;
}

function modelName(model:{provider:string;id:string}|null|undefined) {
  if (!model || !/^[\w.-]{1,48}$/u.test(model.provider) || !/^[\w./:+-]{1,96}$/u.test(model.id)) return;
  const name=model.provider+'/'+model.id;
  if (clean(name)===name) return name;
}
interface Row {
  id:string; sourceId:string; sourceBinding:string; targetId:string; targetBinding:string;
  epoch:number; requestId:string; title:string; state:string; original:string;
  createdAt:string; foregroundReady:number;
}
export type InquiryReceipt = Pick<Row,'id'|'sourceId'|'sourceBinding'|'requestId'|'targetId'|'targetBinding'|'epoch'>
  & {interruptedDirect:boolean};

export const clean = (text:string) => text
  .replace(/(?:sk-|xai-)[A-Za-z0-9_-]{8,}/g,'[REDACTED]')
  .replace(/\b(?:Bearer|token|password|api[_-]?key)\s*[:= ]\s*[^\s,;]+/gi,'[REDACTED]');
function entry(role:Entry['role'], text:string, at = '', truncated = false):Entry {
  return {role, text:clean(text).slice(0,1600), at, truncated:truncated || text.length>1600};
}

// Fence the outstanding delivery and its eventual reply in the same
// transaction as the membership edit. Re-adding the ID gets a new epoch.
export function updateInquiryScope(db:DatabaseSync,state:Selection) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='inquiries'").get()) return;
  const keep=state.targets.map(t=>[t.id,t.binding,t.epoch]);
  db.prepare(`UPDATE inquiries SET state='cancelled' WHERE state NOT IN ('cancelled','reported')
    AND (sourceId<>? OR sourceBinding<>? OR json_array(targetId,targetBinding,epoch) NOT IN
      (SELECT value FROM json_each(?)))`).run(state.source?.id??'',state.source?.binding??'',JSON.stringify(keep));
}

// Each user question owns at most one correlated information turn per target.
// No runtime token, model argument or target text can authorize an inquiry.
export class MishuInquiries {
  private registry?:HostSessionRegistry;
  private enabled = () => false;
  private database?:DatabaseSync;
  private pending=new Map<string,Promise<void>>();
  private retries=new Map<string,NodeJS.Timeout>();
  // A lease spans at most one live batch member, including a queued prompt.
  // Restart cancels pending deliveries and never restores this capability.
  private approvals=new Map<string,BatchApproval>();
  constructor(private readonly store:RosterStore, private readonly workspaces:Workspaces,
    private readonly factory:AgentSessionFactory, private readonly core:ProgressCore,
    private readonly locks:Set<string>, private readonly current:(member:Member)=>Promise<Conversation|undefined>,
    private readonly assignmentActive:(id:string)=>boolean,
    private readonly serial:<T>(work:()=>Promise<T>)=>Promise<T>,
    private readonly supplement:(db:DatabaseSync,receipt:InquiryReceipt,text:string)=>void) {}

  attach(registry:HostSessionRegistry, enabled:()=>boolean) {
    this.registry=registry;
    this.enabled=enabled;
    // Restart restores neither runtime capabilities nor delivery leases.
    // Reconcile only previously admitted run IDs, using passive evidence.
    try {
      if (!enabled() || !this.store.read().source) return;
      const db=this.store.assignmentStorage();
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='inquiries'").get()) return;
      const ids=this.write(storage=>{
        storage.exec(`UPDATE inquiries SET state=CASE
            WHEN state IN ('queued','reserved') THEN 'cancelled' ELSE 'uncertain' END
          WHERE state IN ('queued','reserved','running','sending')`);
        return storage.prepare(`SELECT id FROM inquiries WHERE foregroundReady IN (1,?)
          AND state IN ('settled','uncertain') ORDER BY rowid DESC LIMIT 100`).all(awaitingDirect);
      });
      this.recovery=this.reconcile(ids.map(row=>String(row.id)));
    } catch {console.warn('MISHU inquiry recovery unavailable. No inquiry sent.');}
  }

  private recovery?:Promise<void>;
  private async reconcile(ids:string[]) {
    for (const id of ids) {
      if (!this.enabled()) return;
      this.collect(id,true);
      await this.pending.get(id);
    }
  }

  private write<T>(change:(db:DatabaseSync)=>T) {
    const release=this.workspaces.backupWriterFence?.beginWriter('platform');
    try {
      if (!this.database) {
        const db=this.store.assignmentStorage();
        db.exec(`CREATE TABLE IF NOT EXISTS inquiries (
          id TEXT PRIMARY KEY, sourceId TEXT NOT NULL, sourceBinding TEXT NOT NULL, requestId TEXT NOT NULL,
          original TEXT NOT NULL, targetId TEXT NOT NULL, targetBinding TEXT NOT NULL, epoch INTEGER NOT NULL,
          title TEXT NOT NULL, state TEXT NOT NULL, createdAt TEXT NOT NULL,
          foregroundReady INTEGER NOT NULL DEFAULT 0,
          UNIQUE(sourceId,requestId,targetId)
        );
        CREATE INDEX IF NOT EXISTS inquiry_state ON inquiries(state,targetId);`);
        this.database=db;
      }
      return change(this.database);
    } finally {release?.();}
  }

  private get(id:string) {
    return this.database?.prepare('SELECT * FROM inquiries WHERE id=?').get(id) as unknown as Row|undefined;
  }

  concurrent(id:string) {
    // Removal invalidates reporting immediately. A target already running
    // still occupies capacity until the Host observes its terminal event.
    for (const key of this.approvals.keys()) {
      const row=this.get(key);
      if (row && row.targetId!==id && this.registry?.get(row.targetId)?.currentRequestId===key) return true;
    }
    return !!this.database?.prepare("SELECT 1 FROM inquiries WHERE targetId<>? AND state IN ('sending','running') LIMIT 1").get(id);
  }

  status(task:Conversation) {
    const live=this.registry?.get(task.id);
    if (live?.pendingUiRequests.length) return 'permission';
    if (live?.hasActiveRun) return 'running';
    if (live?.wasInterrupted) return 'interrupted';
    return live ? 'idle' : task.runState??(task.lastRunStatus==='settled'?'idle':task.lastRunStatus??'unknown');
  }

  async observe(task:Conversation, check:()=>Promise<Conversation>, onModel?:(model:string)=>void) {
    const id=task.id, engine=task.engine??'pi', nativeId=task.nativeBinding?.id??(engine==='pi'?id:undefined);
    const unknown={entries:[] as Entry[], truncated:false, gap:'unknown'};
    if (!nativeId || !this.factory.readHistory) return unknown;
    const history=await this.factory.readHistory(id).catch(()=>undefined);
    await check();
    const expected=engine+':'+nativeId+':';
    if (history?.sourceFreshness!=='current') return unknown;
    if (!history.binding.startsWith(expected)) throw Error('Unverified history');
    const run=await this.factory.readRunEvidence?.(id).catch(()=>undefined);
    await check();
    const rows=history.history.entries.flatMap(row=>
      (row.kind==='user'||row.kind==='assistant')&&row.text.trim()?[entry(row.kind,row.text,row.at)]:[]);
    const latest=rows.at(-1);
    const last=run?.supported && run.freshness==='current' && run.state==='reply-available' &&
      run.binding?.startsWith(expected) && latest?.role!=='user' ? run.entries?.at(-1) : undefined;
    const work=last && entry('assistant',last.text,history.checkedAt,last.truncated);
    const gap=this.core.progressGap(rows,work);
    if (gap && engine==='pi' && onModel) {
      const live=this.registry?.get(id);
      const selected=live ? await live.getModels().then(m=>m.current).catch(()=>null) : history.currentModel;
      const name=modelName(selected);
      if (name) onModel(name);
      await check();
    }
    if (work && work.text!==latest?.text) rows.push(work);
    return {entries:rows.slice(-6),truncated:rows.length>6,gap};
  }

  async available(id:string) {
    return !!(this.enabled() && await this.factory.supportsReadOnlyInquiry?.(id) &&
      await this.registry?.supportsDispatchCorrelation(id));
  }

  async ask(auth:Inquiry, check:()=>Promise<Conversation>) {
    const registry=this.registry, {target,source}=auth;
    if (!registry || target.epoch===undefined || !await this.available(target.id)) return 'unavailable';
    const task=await check();
    if ((task.engine??'pi')!=='pi') return 'unavailable';
    const id=prefix+randomUUID();
    const reserved=this.write(db=>{
      if (!this.enabled() || auth.approval && !auth.approval.active() || this.assignmentActive(target.id) || this.concurrent(target.id) ||
          db.prepare("SELECT 1 FROM inquiries WHERE targetId=? AND state IN ('reserved','queued','sending','running') LIMIT 1")
            .get(target.id)) return false;
      db.prepare(`INSERT INTO inquiries (id,sourceId,sourceBinding,requestId,original,targetId,targetBinding,epoch,title,state,createdAt,foregroundReady)
        VALUES (?,?,?,?,?,?,?,?,?,'reserved',?,?)`).run(id,source.id,source.binding,auth.requestId,auth.original,
        target.id,target.binding,target.epoch!,auth.title,new Date().toISOString(),auth.direct?awaitingDirect:0);
      return true;
    });
    if (!reserved) return 'busy';
    if (auth.approval) this.approvals.set(id,auth.approval);
    try {
      const session=await registry.connect(target.id);
      await check();
      if (!this.enabled() || session.isTransitioning || session.wasInterrupted ||
          auth.approval && (!auth.approval.active() || modelName((await session.getModels()).current)!==auth.approval.model))
        throw Error('Target unavailable');
      const question=this.core.handoffPrompt({kind:'inquiry'});
      const approval=session.pendingUiRequests.length>0;
      if (session.isBusy || approval) {
        if (approval && !session.hasActiveRun) throw Error('Resolve the native prompt first');
        await session.enqueue('follow_up',question,undefined,id,false,()=>{
          this.write(db=>db.prepare("UPDATE inquiries SET state='queued' WHERE id=? AND state='reserved'").run(id));
        });
        if (this.get(id)?.state==='cancelled') await this.clearRevoked([target]);
        return approval?'permission':'queued';
      }
      await session.preparePrompt(id);
      await session.prompt(id,question);
      return 'waiting';
    } catch {
      this.command(target.id,id,'uncertain');
      return this.get(id)?.state==='uncertain'?'uncertain':'unavailable';
    }
  }

  async stopPending(sourceId:string,requestId:string,targets:Member[]) {
    if (!this.database) return;
    this.write(db=>db.prepare(`UPDATE inquiries SET state='cancelled'
      WHERE sourceId=? AND requestId=? AND state IN ('reserved','queued')`).run(sourceId,requestId));
    await this.clearRevoked(targets);
  }

  private resolveApproval(id:string) {
    const approval=this.approvals.get(id);
    if (!approval) return;
    this.approvals.delete(id);
    approval.done(this.get(id)?.state==='reported');
  }

  async clearRevoked(previous:Member[]) {
    if (!this.database) return;
    for (const id of this.approvals.keys()) {
      const row=this.get(id);
      if (row?.state==='cancelled' && this.registry?.get(row.targetId)?.currentRequestId!==id) this.resolveApproval(id);
    }
    for (const target of previous) {
      const session=this.registry?.get(target.id);
      if (!session) continue;
      for (const item of session.queueFrame.items) {
        if (item.requestId && isInquiry(item.requestId) && this.get(item.requestId)?.state==='cancelled')
          await session.changeQueue({action:'cancel',id:item.id,revision:item.revision}).catch(()=>undefined);
      }
    }
  }

  async deliver(targetId:string,id:string,text:string) {
    const row=this.get(id);
    if (!row || row.targetId!==targetId || text!==this.core.handoffPrompt({kind:'inquiry'})) throw Error('Invalid inquiry');
    const approval=this.approvals.get(id);
    const state=this.store.read(), source=state.source, target=state.targets.find(t=>t.id===targetId);
    if (!source || source.id!==row.sourceId || source.binding!==row.sourceBinding ||
        !target || target.binding!==row.targetBinding || target.epoch!==row.epoch ||
        !await this.factory.supportsReadOnlyInquiry?.(targetId) ||
        !await this.current(source) || !await this.current(target) ||
        approval && (modelName((await this.registry?.get(targetId)?.getModels())?.current)!==approval.model || !approval.active()) ||
        !this.enabled() ||
        this.store.read().revision!==state.revision || this.locks.has(targetId) || this.locks.has(source.id) ||
        this.registry?.get(targetId)?.pendingUiRequests.length || this.assignmentActive(targetId) || this.concurrent(targetId))
      throw Error('Inquiry expired');
    const result=this.write(db=>db.prepare("UPDATE inquiries SET state='sending' WHERE id=? AND state IN ('reserved','queued')").run(id));
    if (!result.changes) throw Error('Inquiry no longer pending');
  }

  command(targetId:string,id:string,state:string) {
    if (!this.database || !['running','settled','uncertain','cancelled'].includes(state)) return;
    const result=this.write(db=>db.prepare(`UPDATE inquiries SET state=CASE
      WHEN state IN ('reserved','queued') AND ?='uncertain' THEN 'cancelled' ELSE ? END
      WHERE id=? AND targetId=? AND state NOT IN ('settled','cancelled','reported')`).run(state,state,id,targetId));
    if (result.changes && (state==='settled'||state==='uncertain')) this.collect(id);
    // The roster edit may already have replaced the receipt state. Only a
    // terminal command can release an in-flight, revoked member's batch slot.
    if (state!=='running' && this.get(id)?.state==='cancelled') this.resolveApproval(id);
  }

  // A committed first report is the boundary for late answers. Save the
  // marker in that transaction, then collect already-settled targets only
  // after commit. A stalled or rejected acknowledgment cannot revoke it.
  reportReady(db:DatabaseSync,sourceId:string,requestId:string) {
    if (db!==this.database) return;
    const rows=db.prepare(`UPDATE inquiries SET foregroundReady=1
      WHERE sourceId=? AND requestId=? AND foregroundReady IN (0,?) AND state NOT IN ('reported','cancelled') RETURNING id`)
      .all(sourceId,requestId,awaitingDirect);
    return ()=>{for (const row of rows) this.collect(String(row.id));};
  }

  // Ordinary direct questions have no separately committed first report.
  foregroundEnded(sourceId:string,requestId:string,settled:boolean) {
    if (!this.database) return;
    if (settled) return this.write(db=>this.reportReady(db,sourceId,requestId))?.();
    this.write(db=>db.prepare(`UPDATE inquiries SET state='cancelled'
      WHERE sourceId=? AND requestId=? AND foregroundReady IN (0,?) AND state NOT IN ('reported','cancelled')`)
      .run(sourceId,requestId,awaitingDirect));
  }

  private collect(id:string,recovery=false,attempt=0) {
    const row=this.get(id);
    if (!row || row.foregroundReady!==1 && !(recovery && row.foregroundReady===awaitingDirect) ||
        !['settled','uncertain'].includes(row.state) || this.pending.has(id) || this.retries.has(id)) return;
    const work=this.receive(row).then(recheck=>{
      // The writer can lag the settle event. Keep later receipts moving
      // during backoff. Each retry revalidates the scope and the same run.
      const delay=retryDelays[attempt];
      if (!recheck || !delay || !this.enabled()) return;
      const timer=setTimeout(()=>{
        this.retries.delete(id);
        this.collect(id,recovery,attempt+1);
      },delay);
      this.retries.set(id,timer.unref());
    }).catch(()=>{console.warn('MISHU reply could not be verified.');})
      .finally(()=>{this.pending.delete(id);if (!this.retries.has(id)) this.resolveApproval(id);});
    this.pending.set(id,work);
  }

  // Check the original reply's eligibility on the same timeline as roster
  // commits. A temporary role lock must not discard a settled native answer.
  private active(row:Row) {
    return this.serial(()=>this.checkReply(row));
  }

  private async checkReply(row:Row) {
    if (!this.enabled()) return;
    const state=this.store.read(), source=state.source, target=state.targets.find(t=>t.id===row.targetId);
    if (!target || target.binding!==row.targetBinding || target.epoch!==row.epoch ||
        !source || source.id!==row.sourceId || source.binding!==row.sourceBinding) return;
    const task=await this.current(target);
    if (!task || !await this.current(source) || !this.enabled() || this.locks.has(source.id) ||
        this.locks.has(target.id) || this.store.read().revision!==state.revision ||
        this.get(row.id)?.state!==row.state) return;
    return task;
  }

  private async exactAnswer(row:Row,task:Conversation) {
    const run=await this.factory.readRunEvidence?.(row.targetId,row.id);
    if (!run?.supported || run.freshness!=='current' || run.state!=='reply-available' ||
        run.runId!==row.id || !run.binding?.startsWith('pi:'+(task.nativeBinding?.id??task.id)+':')) return;
    const answer=run.entries?.at(-1);
    if (!answer?.text.trim() || !await this.active(row)) return;
    return {id:answer.id,fact:entry('assistant',answer.text,'',answer.truncated)};
  }

  // Never wait for an outstanding model. A reply already settled during
  // preparation belongs in the first report, checkpointed with that report.
  async readyAnswer(sourceId:string,requestId:string,targetId:string) {
    const row=this.database?.prepare(`SELECT * FROM inquiries WHERE sourceId=? AND requestId=? AND targetId=?
      AND state='settled' AND foregroundReady=0`).get(sourceId,requestId,targetId) as unknown as Row|undefined;
    if (!row) return;
    const task=await this.active(row);
    const answer=task && await this.exactAnswer(row,task);
    if (!answer) return;
    return {fact:answer.fact,checkpoint:(db:DatabaseSync)=>{
      const result=db.prepare("UPDATE inquiries SET state='reported' WHERE id=? AND state='settled' AND foregroundReady=0")
        .run(row.id);
      if (!result.changes) throw Error('Inquiry changed before the initial report');
    }};
  }

  private async receive(row:Row) {
    const task=await this.active(row);
    if (!task || !this.factory.readRunEvidence) return;
    const answer=await this.exactAnswer(row,task);
    if (!answer) return true;
    const {fact}=answer;
    const text=this.core.inquirySupplement({title:clean(row.title),id:row.targetId,question:clean(row.original),
      askedAt:row.createdAt,text:fact.text,truncated:fact.truncated});
    this.write(()=>this.store.publishReport({
      secretaryId:row.sourceId,targetId:row.targetId,epoch:row.epoch,requestId:row.requestId,
      factKey:'native-message:'+answer.id,text,at:new Date().toISOString(),
    },(db,inserted)=>{
      db.prepare("UPDATE inquiries SET state='reported' WHERE id=?").run(row.id);
      if (inserted) this.supplement(db,{...row,interruptedDirect:row.foregroundReady===awaitingDirect},text);
    }));
  }

  async close() {
    this.enabled=()=>false;
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    this.approvals.clear();
    await this.recovery;
    await Promise.all(this.pending.values());
  }
}
