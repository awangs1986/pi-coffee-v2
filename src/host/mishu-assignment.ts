import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {GoalCapability,NativeGoal} from './agent-adapter.js';
import type {ConversationIndex} from './conversation-index.js';
import type {Member, RosterStore, Selection} from './mishu-roster-store.js';
import type {HostSessionRegistry} from './session.js';
import type {Conversation, Workspaces} from './workspaces.js';

const prefix = 'mishu-dispatch-r1-';
export const isRosterDispatch = (requestId: string) => requestId.startsWith(prefix);
const validRun = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(id);
const refused = {state:'refused'};

interface Authorization {
  source: Member;
  target: Member;
  revision: number;
  requestId: string;
  original: string;
}
interface Receipt {
  id: string;
  requestId: string;
  original: string;
  goalTitle: string | null;
  mode: GoalCapability | null;
  sourceId: string;
  sourceBinding: string;
  targetId: string;
  targetBinding: string;
  membershipEpoch: number;
  liveRevision: number | null;
  work: string;
  state: string;
  nativeRunId: string | null;
  engine: string;
}

// Called in the roster transaction. Keep the original authorization revision,
// but only carry a receipt forward while BOTH identities remain selected.
export function updateAssignmentScope(db: DatabaseSync, state: Selection, operationId?: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assignments'").get()) return;
  const targets = state.targets.map(t => JSON.stringify([t.id, t.binding, t.epoch ?? 0]));
  const keep = db.prepare(`UPDATE assignments SET liveRevision=? WHERE liveRevision=? AND
    sourceId=? AND sourceBinding=? AND json_array(targetId,targetBinding,membershipEpoch) IN (SELECT value FROM json_each(?))`);
  if (state.source) keep.run(state.revision, state.revision - 1, state.source.id, state.source.binding, JSON.stringify(targets));
  db.prepare(`UPDATE assignments SET liveRevision=NULL, revokedAt=COALESCE(revokedAt,?),
    revokedBy=COALESCE(revokedBy,?), state=CASE WHEN state IN ('reserved','queued','held') THEN 'cancelled' ELSE state END
    WHERE liveRevision IS NOT NULL AND liveRevision<>?`).run(new Date().toISOString(), operationId ?? 'binding-retired', state.revision);
}

// The authenticated roster database owns the authorization and receipt. The
// native session is the only writer/dispatcher of the target conversation.
export class MishuAssignments {
  private interventions = new Map<string, () => Promise<Conversation>>();
  private registry?: HostSessionRegistry;
  private index?: ConversationIndex;
  private enabled = () => false;
  private database?: DatabaseSync;
  constructor(private readonly store: RosterStore, private readonly workspaces: Workspaces,
    private readonly locks: Set<string>, private readonly current: (member: Member) => Promise<Conversation | undefined>,
    private readonly prompt: (work:string)=>string,
    private readonly inquiryActive: (id:string)=>boolean,
    private readonly beginWatch:(state:Selection,target:Member,receipt:Receipt,mode:'single'|'goal')=>void) {}

  attach(registry: HostSessionRegistry, enabled: () => boolean, index?: ConversationIndex) {
    this.registry = registry;
    this.enabled = enabled;
    this.index = index;
  }

  private write<T>(change: (db: DatabaseSync) => T) {
    const release = this.workspaces.backupWriterFence?.beginWriter('platform');
    try {
      if (!this.database) {
        const db = this.store.assignmentStorage();
        db.exec(`CREATE TABLE IF NOT EXISTS assignments (
          id TEXT PRIMARY KEY, sourceId TEXT NOT NULL, sourceBinding TEXT NOT NULL,
          requestId TEXT NOT NULL, original TEXT NOT NULL,
          targetId TEXT NOT NULL, targetBinding TEXT NOT NULL, revision INTEGER NOT NULL,
          liveRevision INTEGER, membershipEpoch INTEGER NOT NULL, work TEXT NOT NULL, state TEXT NOT NULL, createdAt TEXT NOT NULL,
          engine TEXT NOT NULL, nativeRunId TEXT, revokedAt TEXT, revokedBy TEXT, revokeText TEXT,
          UNIQUE(sourceId, requestId)
        );
        CREATE INDEX IF NOT EXISTS assignment_target ON assignments(targetId,liveRevision);
        CREATE TABLE IF NOT EXISTS assignment_goals (
          id TEXT PRIMARY KEY REFERENCES assignments(id), title TEXT NOT NULL, mode TEXT
        );
        -- Host is the only writer. Triggers run in the originating SQLite statement's
        -- transaction, including restart recovery and scope revocation; rollback removes both.
        -- No new scheduler, copied prompt/report, or backfilled historical timestamps.
        CREATE TABLE IF NOT EXISTS assignment_steps (
          seq INTEGER PRIMARY KEY, assignmentId TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
          at TEXT NOT NULL, state TEXT NOT NULL, verifiedRun INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS assignment_steps_recent ON assignment_steps(assignmentId,seq DESC);
        CREATE TRIGGER IF NOT EXISTS mishu_assignment_began AFTER INSERT ON assignments BEGIN
          INSERT INTO assignment_steps(assignmentId,at,state,verifiedRun)
          VALUES(NEW.id,NEW.createdAt,NEW.state,NEW.nativeRunId IS NOT NULL);
        END;
        CREATE TRIGGER IF NOT EXISTS mishu_assignment_moved AFTER UPDATE OF state,nativeRunId ON assignments
        WHEN OLD.state IS NOT NEW.state OR OLD.nativeRunId IS NOT NEW.nativeRunId BEGIN
          INSERT INTO assignment_steps(assignmentId,at,state,verifiedRun)
          VALUES(NEW.id,strftime('%Y-%m-%dT%H:%M:%fZ','now'),NEW.state,NEW.nativeRunId IS NOT NULL);
          DELETE FROM assignment_steps WHERE assignmentId=NEW.id AND seq<=(
            SELECT seq FROM assignment_steps WHERE assignmentId=NEW.id ORDER BY seq DESC LIMIT 1 OFFSET 128);
        END;
        CREATE TABLE IF NOT EXISTS project_outcomes (
          id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
          message TEXT, outcome TEXT
        );
        -- Host queue recovery never auto-sends. No in-memory execution lease
        -- survives restart. Inspect accepted activity separately below.
        UPDATE assignments SET state=CASE WHEN state IN ('reserved','queued') THEN 'held' ELSE 'uncertain' END
          WHERE state IN ('reserved','queued','delivering','running');`);
        this.database = db;
      }
      return change(this.database);
    } finally {release?.();}
  }

  private get(id: string) {
    return this.database?.prepare('SELECT a.*,g.title AS goalTitle,g.mode FROM assignments a LEFT JOIN assignment_goals g USING(id) WHERE a.id=?')
      .get(id) as unknown as Receipt | undefined;
  }

  admittedPlan(targetId:string, id:string) {
    const row = this.get(id);
    if (row?.targetId === targetId && row.state === 'delivering')
      return {work:row.work,operation:row.mode==='goal' ? row.id : undefined,
        intervention:this.interventions.has(id) ? row.requestId : undefined};
  }

  concurrent(targetId: string) {
    // A waiting native permission or a queued item does not wake an Agent.
    // Only an actual overlapping start would require additional batch consent.
    const other = this.database?.prepare(`SELECT targetId,id FROM assignments WHERE
      targetId<>? AND state IN ('delivering','running','accepted')`).all(targetId) ?? [];
    return other.some(row => {
      const session = this.registry?.get(String(row.targetId));
      return session?.currentRequestId === row.id && !session.pendingUiRequests.length;
    });
  }

  async dispatch(auth: Authorization & {work:string; goal?:{title:string}; intervention?:true}, check: () => Promise<Conversation>) {
    if (auth.intervention && auth.goal) return refused;
    const registry = this.registry, {source, target} = auth;
    if (!registry || !this.enabled()) return refused;
    const task = await check(), engine = task.engine ?? 'pi';
    if (engine === 'pi' ? !await registry.supportsDispatchCorrelation(target.id)
      : engine !== 'codex' || task.nativeBinding?.state !== 'bound' || !task.nativeBinding.id) return refused;
    await check();
    const id = prefix + randomUUID();
    const reserved = this.write(db => {
      // One pending grant per target keeps a plain withdrawal unambiguous.
      // Another target may proceed while this one waits for the user.
      const pending = db.prepare(`SELECT 1 FROM assignments WHERE targetId=? AND liveRevision=?
        AND state IN ('reserved','queued') LIMIT 1`).get(target.id, auth.revision);
      if (db.prepare('SELECT 1 FROM assignments WHERE sourceId=? AND requestId=?').get(source.id,auth.requestId)) return false;
      if (pending || this.concurrent(target.id) || this.inquiryActive(target.id) || !this.enabled()) return false;
      db.prepare(`INSERT INTO assignments
        (id,sourceId,sourceBinding,requestId,original,targetId,targetBinding,revision,liveRevision,membershipEpoch,work,state,createdAt,engine)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`)
        .run(id, source.id, source.binding, auth.requestId, auth.original, target.id, target.binding,
          auth.revision, auth.revision, target.epoch ?? 0, auth.work, new Date().toISOString(), engine);
      if (auth.goal) db.prepare('INSERT INTO assignment_goals(id,title) VALUES (?,?)').run(id,auth.goal.title);
      return true;
    });
    if (!reserved) return refused;
    if (auth.intervention) this.interventions.set(id,check);
    try {
      const session = await registry.connect(target.id);
      await check();
      if (!this.enabled() || session.isTransitioning || session.wasInterrupted) throw Error('Target unavailable');
      if (session.isBusy || session.pendingUiRequests.length) {
        if (auth.intervention) throw Error('The original wait has ended');
        if (!session.hasActiveRun && session.pendingUiRequests.length) throw Error('Answer the native approval first');
        await session.enqueue('follow_up', this.prompt(auth.work), undefined, id, false, () => {
          this.write(db => db.prepare("UPDATE assignments SET state='queued' WHERE id=? AND state='reserved'").run(id));
        });
        if (this.get(id)?.state === 'cancelled') await this.cancelQueued(target.id, id);
      } else {
        await session.preparePrompt(id);
        await session.prompt(id, this.prompt(auth.work));
      }
    } catch {
      this.command(target.id, id, 'uncertain');
      // A successful asynchronous prompt can still be awaiting its run
      // marker. Distinguish a failed transport from that normal interval.
      if (auth.intervention) return {...this.summary(id), failedDelivery:true};
    } finally {this.interventions.delete(id);}
    return this.summary(id);
  }

  private async cancelQueued(targetId: string, id: string) {
    const session = this.registry?.get(targetId);
    const item = session?.queueFrame.items.find(item => item.requestId === id);
    if (session && item) await session.changeQueue({action:'cancel', id:item.id, revision:item.revision}).catch(() => undefined);
  }

  async clearRevoked(previous: Selection) {
    if (!this.database) return;
    for (const target of previous.targets) {
      for (const item of this.registry?.get(target.id)?.queueFrame.items ?? []) {
        const id = item.requestId;
        if (id && isRosterDispatch(id) && this.get(id)?.state === 'cancelled') await this.cancelQueued(target.id, id);
      }
    }
  }

  // Pin a withdrawal at admission without creating a ledger, recovering a
  // queue or exposing the work. A receipt ID never moves to another grant.
  latest(source:Member, target:Member, revision:number) {
    const db = this.store.assignmentStorage();
    if (!this.database && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='assignments'").get()) return;
    const row = db.prepare(`SELECT id,state FROM assignments WHERE
      sourceId=? AND sourceBinding=? AND targetId=? AND targetBinding=? AND membershipEpoch=? AND liveRevision=?
      ORDER BY rowid DESC LIMIT 1`).get(source.id,source.binding,target.id,target.binding,target.epoch ?? 0,revision);
    if (row) return {id:String(row.id),state:String(row.state),pending:['reserved','queued','held'].includes(String(row.state))};
  }

  observeProject(targetId:string,event:any) {
    const id=this.registry?.get(targetId)?.soleCommand;
    if(!id || !isRosterDispatch(id) || !event || !this.database)return;
    const row=this.get(id);
    if(!row || !row.requestId.startsWith('project-') || row.targetId!==targetId || !row.liveRevision ||
      !['delivering','accepted','running'].includes(row.state))return;
    const answer=event.type==='message_completed' && event.text?.trim() ? event.id :
      event.type==='message_end' && event.message?.role==='assistant' &&
      !['error','aborted','toolUse'].includes(event.message.stopReason)
        ? event.id??event.message.timestamp : undefined;
    // Codex emits a progress message, then stopReason=error, then a
    // status-less agent_settled. Never promote that progress to a result.
    const stop=event.type==='message_end' && event.message?.role==='assistant' ? event.message.stopReason : undefined;
    const outcome=stop==='error' ? 'failed' :
      stop==='aborted'||event.type==='run_interrupted' || event.aborted ? 'uncertain' :
      ['run_completed','agent_settled'].includes(event.type) ?
        event.status==='failed'?'failed':event.status==='completed'||event.type==='agent_settled'&&!event.status?'finished':'uncertain'
        : event.type==='native_request'?'waiting':undefined;
    if(!outcome && !validRun(String(answer??'')))return;
    this.write(db=>{
      db.prepare(`INSERT INTO project_outcomes(id,message,outcome) VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET message=coalesce(excluded.message,message),outcome=coalesce(excluded.outcome,outcome)
        WHERE outcome IS NULL OR outcome='waiting'`).run(id,outcome?null:String(answer),outcome??null);
    });
  }

  // Never infer a project receipt from a later command to the same target.
  async handoffEvidence(task:Conversation,runId:string){
    const native=task.nativeBinding?.id??task.id;
    const result=await this.registry?.readRunEvidence(task.id,runId).catch(()=>undefined);
    if(!result?.supported||result.freshness!=='current'||result.runId!==runId||
       !result.binding?.startsWith((task.engine??'pi')+':'+native+':'))return [];
    return result.entries?.slice(-32)??[];
  }

  async projectReceipt(auth:Authorization & {work:string}){
    const db=this.store.assignmentStorage();
    if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='assignments' AND type='table'").get())return;
    const raw=db.prepare('SELECT * FROM assignments WHERE sourceId=? AND requestId=?')
      .get(auth.source.id,auth.requestId) as unknown as Receipt|undefined;
    if(!raw)return;
    if(raw.sourceBinding!==auth.source.binding || raw.targetId!==auth.target.id || raw.targetBinding!==auth.target.binding ||
        raw.membershipEpoch!==(auth.target.epoch??0) || raw.liveRevision!==auth.revision ||
        raw.work!==auth.work || raw.original!==auth.original)throw Error('Assignment changed');
    const row=this.write(()=>this.get(raw.id)!);
    if(!row.nativeRunId && ['accepted','running','settled','uncertain','delivering'].includes(row.state))
      await this.reconcile(row,auth.target).catch(()=>undefined);
    const current=this.get(raw.id)!;
    if(current.liveRevision!==auth.revision)throw Error('Assignment retired');
    const state=this.summary(raw.id).state;
    const evidence=db.prepare('SELECT * FROM project_outcomes WHERE id=?').get(current.id);
    const steps=db.prepare('SELECT * FROM assignment_steps WHERE assignmentId=? ORDER BY seq DESC LIMIT 24')
      .all(current.id).reverse().map(s=>({key:String(s.seq),at:Date.parse(String(s.at)),
        kind:!s.verifiedRun&&['accepted','running','settled'].includes(String(s.state))?'uncertain':String(s.state)}));
    const result=evidence?.message && current.nativeRunId && state==='settled'
      ? '/api/conversations/'+encodeURIComponent(auth.target.id)+'/commands?requestId='+encodeURIComponent(current.id) : undefined;
    return {assignment:current.id,nativeRunId:current.nativeRunId,steps,result,
      outcome:evidence?.outcome, message:evidence?.message,
      state:!current.nativeRunId && ['accepted','running','settled'].includes(state)?'uncertain':state};
  }

  async inspect(auth: Authorization, action: 'revoke'|'receipt', withdrawal?:string|null) {
    const row = this.write(() => this.latest(auth.source,auth.target,auth.revision));
    // A queued request carries its original receipt, or null when none
    // existed. A direct request checks the latest grant synchronously.
    if (!row || withdrawal !== undefined && row.id !== withdrawal) return refused;
    if (action === 'revoke' && row.pending) {
      this.write(db => db.prepare(`UPDATE assignments SET state='cancelled', revokedAt=?, revokedBy=?, revokeText=?
        WHERE id=? AND state IN ('reserved','queued','held')`)
        .run(new Date().toISOString(), auth.requestId, auth.original, row.id));
      await this.cancelQueued(auth.target.id, row.id);
    }
    if (action === 'receipt' && !['reserved','queued','held','cancelled','refused','conflict','unavailable'].includes(row.state)) {
      await this.reconcile(this.get(row.id)!, auth.target).catch(() => undefined);
    }
    return this.summary(row.id);
  }

  private summary(id: string) {
    const row = this.get(id);
    if (!row || row.liveRevision === null) return refused;
    let state = row.state;
    if (state === 'delivering' || state === 'reserved') state = 'uncertain';
    if ((row.engine === 'codex' || row.mode === 'goal') && !row.nativeRunId && ['running','settled'].includes(state)) state = 'uncertain';
    return {state, nativeConfirmed: !!row.nativeRunId,...(row.mode && {mode:row.mode})};
  }

  private async reconcile(row: Receipt, target: Member) {
    const task = await this.current(target);
    if (!task || !this.enabled()) return;
    if (row.engine === 'codex' || row.mode === 'goal') {
      const data = await this.index?.commands(target.id, {requestId:row.id});
      const command = data?.commands?.[0];
      if (command?.requestId === row.id && command.bindingEpoch === data.bindingEpoch && validRun(command.nativeRunId)
        && await this.current(target)) this.nativeAccepted(target.id, row.id, command.nativeRunId);
      return;
    }
    const evidence = await this.registry?.readRunEvidence(target.id, row.id);
    const binding = 'pi:' + (task.nativeBinding?.id ?? target.id) + ':';
    if (!evidence?.supported || evidence.freshness !== 'current' || evidence.runId !== row.id ||
        !evidence.binding?.startsWith(binding) || !await this.current(target)) return;
    const state = evidence.state === 'reply-available' ? 'settled' : evidence.state === 'running' ? 'running' : 'accepted';
    this.write(db => db.prepare(`UPDATE assignments SET nativeRunId=id,
      state=CASE WHEN state='settled' THEN state ELSE ? END
      WHERE id=? AND liveRevision IS NOT NULL AND state<>'cancelled'`).run(state, row.id));
  }

  // Final authorization check after asynchronous Host preparation, immediately
  // before the adapter. The compare-and-set also rejects repeat deliveries.
  async deliver(targetId: string, id: string, text: string):Promise<NativeGoal|undefined> {
    const row = this.get(id);
    if (!row || row.targetId !== targetId || text !== this.prompt(row.work)) throw Error('Invalid assignment');
    // A conditional grant can be withdrawn after reservation. Its live
    // lease is never restored by recovery and never enters the input queue.
    await this.interventions.get(id)?.();
    const state = this.store.read();
    const source = state.source;
    const target = state.targets.find(t => t.id === targetId);
    if (state.revision !== row.liveRevision || !source || source.id !== row.sourceId || source.binding !== row.sourceBinding ||
        !target || target.binding !== row.targetBinding || (target.epoch ?? 0) !== row.membershipEpoch)
      throw Error('Assignment authorization changed');
    const verify = async (pending:boolean) => {
      const task = await this.current(target);
      const origin = await this.current(source);
      const live = this.get(id);
      if (!origin || !task || !live || !this.enabled() ||
          this.locks.has(source.id) || this.locks.has(targetId) || this.store.read().revision !== state.revision ||
          live.liveRevision !== state.revision || (pending ? !['reserved','queued'].includes(live.state) : live.state !== 'delivering') ||
          this.registry?.get(targetId)?.pendingUiRequests.length || this.concurrent(targetId) || this.inquiryActive(targetId))
        throw Error('Assignment authorization changed');
      return task;
    };
    const task = await verify(true);
    let mode:GoalCapability|undefined;
    if (row.goalTitle !== null) {
      mode = row.engine === 'pi' && task.workspaceKind === 'chat' ? 'single'
        : await this.registry?.get(targetId)?.goalCapability().catch(()=>'unavailable' as const) ?? 'unavailable';
      await verify(true);
      if (mode === 'conflict' || mode === 'unavailable') {
        this.write(db=>db.prepare("UPDATE assignments SET state=? WHERE id=? AND state IN ('reserved','queued')").run(mode!,id));
        throw Error('Goal admission unavailable');
      }
      const kind = mode;
      this.write(db => {
        if (!db.prepare("UPDATE assignment_goals SET mode=? WHERE id=? AND mode IS NULL").run(kind,id).changes)
          throw Error('Goal no longer pending');
        this.beginWatch(state,target,row,kind);
      });
    }
    const consumed = this.write(db => db.prepare(
      "UPDATE assignments SET state='delivering' WHERE id=? AND state IN ('reserved','queued')").run(id));
    if (!consumed.changes) throw Error('Assignment is no longer pending');
    if (mode === 'goal') return {operationId:id,binding:task.nativeBinding?.id ?? task.id,
      objective:row.work,prompt:text,authorize:async()=>{await verify(false);}};
  }

  nativeAccepted(targetId: string, id: string, nativeRunId: string) {
    if (!this.database || !validRun(nativeRunId)) return;
    this.write(db => db.prepare(`UPDATE assignments SET nativeRunId=?,
      state=CASE WHEN state IN ('delivering','uncertain') THEN 'accepted' ELSE state END
      WHERE id=? AND targetId=? AND (engine='codex' OR id IN (SELECT id FROM assignment_goals WHERE mode='goal')) AND nativeRunId IS NULL
      AND state IN ('delivering','running','settled','uncertain')`).run(nativeRunId, id, targetId));
  }

  command(targetId: string, id: string, state: string) {
    if (!this.database || !['running', 'settled', 'uncertain', 'cancelled'].includes(state)) return;
    this.write(db => db.prepare(`UPDATE assignments SET state=CASE
      WHEN ?='uncertain' AND state IN ('reserved','queued') THEN 'refused' ELSE ? END
      WHERE id=? AND targetId=? AND state NOT IN ('settled','cancelled','refused','conflict','unavailable')`)
      .run(state, state, id, targetId));
  }
}
