import {createHash, randomUUID} from 'node:crypto';
import type {JsonValue} from '../shared/protocol.js';
import {runLifecycle} from '../shared/run-lifecycle.js';
import type {AgentSessionFactory} from './agent-adapter.js';
import type {Member, RosterStore, Selection, WatchGoal} from './mishu-roster-store.js';
import {activeWatch, WatchRunEvidence, type Outcome} from './mishu-watch-conditions.js';
import {isRosterDispatch, type MishuAssignments} from './mishu-assignment.js';
import {currentPermit, interventionForWait, type InterventionPolicy, type Permit} from './mishu-intervention.js';
import {clean, isInquiry} from './mishu-inquiry.js';
import type {HostSession, HostSessionRegistry} from './session.js';
import type {Conversation, Workspaces} from './workspaces.js';

interface WatchState {run: string; interval: number; waiting: boolean}
interface WatchCursor extends WatchState {decision?:{fact:string; permitId:string}}
type Signal = {kind: 'working'; run: string} |
  {kind: 'waiting'; run: string; reason: 'native'|'text'|'failed'; detail: string; goals?:WatchGoal[]; outcomes?:Outcome[]; intervention?:string};
export interface WatchPolicy extends InterventionPolicy {
  observeWatch(state: WatchState | undefined, signal: Signal): {state: WatchState; report?: string; completed?:string[]};
}

interface Subscription {
  source: Member;
  target: Member;
  id: string;
  title: string;
  run?: string;
  plan?: {run:string; id:string; operation?:string; nativeGoal?:string};
  wait?: {run:string; fact:string; planId:string; detail:string; attempted?:string; generation?:number; recovered?:true;
    afterInquiry?: {permit:Permit; work:string}};
  question?: string;
  goalActive?: boolean;
  tools: Set<string>;
  evidence: WatchRunEvidence;
  settled?: true;
  answer?: {key?: string; text: string; failure?:string};
  tail: Promise<void>;
}

interface Admission {
  binding: string;
  epoch?: number;
  active?: {run:string; digest:string};
  waitId?: string;
}

const fingerprint = (text:string) => createHash('sha256').update(text).digest('hex');
function onlyInquiry(live:HostSession) {
  const queue = live.queueFrame.items;
  const asking = live.currentRequestId && isInquiry(live.currentRequestId);
  return !live.isTransitioning && (asking || !live.hasActiveRun && queue.length > 0) &&
    queue.every(item => item.requestId && isInquiry(item.requestId) && item.status !== 'failed');
}
const object = (v: JsonValue | undefined): v is Record<string, JsonValue> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const bounded = (text: string) => clean(text).slice(-800).replace(/[\r\n]+/gu, ' ');
const nativeDetail = (event:Record<string,JsonValue>) => event.secret ? '请在原对话填写保密内容' :
  typeof event.title === 'string' && event.title.trim() ? bounded(event.title) : '需要您亲自答复';

// A provider error can quote the prompt, credentials and a stack. Keep only
// a known category from the diagnostic header, never the message itself.
function failureCause(error:JsonValue|undefined) {
  const message = object(error) ? error.message : error;
  const line = typeof message === 'string' ? message.slice(0,512).split(/[\r\n]/u,1)[0].trim() : '';
  const status = /^(?:HTTP\s+)?([45]\d\d)\b/iu.exec(line)?.[1];
  if (status === '401' || /\b(?:unauthorized|invalid[ _-]api[ _-]key|authentication failed)\b|认证失败/iu.test(line))
    return 'authentication';
  if (status === '429' || /\b(?:rate[ _-]?limit(?:ed)?|too many requests)\b|限流/iu.test(line)) return 'rate_limit';
  if (status === '408' || status === '504' || /\b(?:ETIMEDOUT|timed? out|timeout)\b|超时/iu.test(line)) return 'timeout';
  if (status?.startsWith('5') || /\b(?:upstream (?:failure|error)|service unavailable)\b|上游服务异常/iu.test(line))
    return 'upstream';
  return 'unknown';
}

// Listen only to Host-owned native events. Per-member order is independent
// of other targets. Observation never opens a session or answers a dialog.
export class RosterWatchdog {
  private registry?: HostSessionRegistry;
  private detach?: () => void;
  private subscriptions = new Map<string, Subscription>();
  private admissions = new Map<string, Admission>();
  private timer?: NodeJS.Timeout;
  onChange?: () => void;
  constructor(private readonly store: RosterStore, private readonly workspaces: Workspaces, private readonly factory: AgentSessionFactory,
    private readonly core: WatchPolicy, private readonly current: (member: Member) => Promise<Conversation | undefined>,
    private readonly locks: Set<string>, private readonly enabled: () => boolean,
    private readonly serial: (work: () => Promise<void>) => Promise<void>, private readonly assignments:MishuAssignments) {}

  // A completion watch may arrive during the run. Keep only a fingerprint
  // of the admitted work for the live membership, never a second transcript.
  admitted(id:string, run:string, text?:string) {
    const admission = this.admissions.get(id);
    if (!admission || !this.enabled() || isInquiry(run)) return;
    delete admission.waitId;
    const assignment = isRosterDispatch(run) ? this.assignments.admittedPlan(id,run) : undefined;
    const work = assignment ? assignment.work
      : this.registry?.get(id)?.peerDispatchRun === run ? text : undefined;
    // Native goals start under their own watch. A later text match must
    // never restore a link rejected by the native operation receipt.
    admission.active = work && !assignment?.intervention && !assignment?.operation
      ? {run,digest:fingerprint(work)} : undefined;
    const sub = this.subscriptions.get(id);
    if (!sub || !activeWatch(sub.target.watch)) return;
    // An intervention prompt includes extra constraints. Its receipt, never
    // a substring of the prompt, joins that run back to the original plan.
    const permit = sub.target.watch.intervention;
    const goal = sub.target.watch.goals?.find(g => assignment?.intervention
      ? permit?.requestId === assignment.intervention && g.id === permit.goalId
      : g.objective === work);
    sub.plan = goal ? {run,id:goal.id,operation:assignment?.operation} : undefined;
    sub.wait = undefined;
  }

  // A phone brief describes one occurrence, even if two stops have
  // identical text. Keep the marker through unrelated watch edits only.
  waitId(target:Member) {
    const admission = this.admissions.get(target.id);
    if (!admission || admission.binding!==target.binding || admission.epoch!==target.epoch) return;
    return admission.waitId ??= randomUUID();
  }

  decision(target:Member) {
    // A direct owner inquiry can inspect a selected target's already-open
    // dialog. Do not open a session, enqueue a question or forward an answer.
    const live = this.registry?.get(target.id), pending = live?.pendingUiRequests[0];
    if (pending?.type === 'event' && object(pending.event))
      return {reason:'native' as const,detail:nativeDetail(pending.event)};
    const sub = this.subscriptions.get(target.id), stop = sub?.wait;
    if (!sub || !stop || sub.id !== target.watch?.id || sub.target.epoch !== target.epoch ||
        sub.target.binding !== target.binding || !activeWatch(target.watch) || stop.run !== sub.run ||
        sub.question || sub.goalActive || sub.tools.size) return;
    const plan = target.watch.goals?.find(goal => goal.id === stop.planId);
    if (!plan) return;
    const current = !stop.recovered && live && stop.generation === live.commandGeneration &&
      !live.isBusy && !live.pendingUiRequests.length && !live.wasInterrupted &&
      !target.watch.intervention && !stop.attempted && target.watch.goals?.length === 1
      ? [sub.id,stop.planId,stop.run,stop.fact] : undefined;
    return {reason:'text' as const, detail:stop.detail, plan:clean(plan.objective), attempted:stop.attempted, current};
  }

  // A grant can also arrive as a direct answer to a stop already reported.
  // Only the live observed interval qualifies. Never re-emit its report or
  // reconstruct a delivery opportunity from a passive startup snapshot.
  approved(id:string) {
    const sub = this.subscriptions.get(id), live = this.registry?.get(id);
    const stop = sub?.wait;
    if (!sub || !stop || stop.recovered || stop.run !== sub.run || !live || stop.generation !== live.commandGeneration ||
        (live.isBusy && !onlyInquiry(live)) || live.pendingUiRequests.length || live.wasInterrupted ||
        sub.goalActive || sub.question || sub.tools.size) return false;
    const action = interventionForWait(this.store.assignmentStorage(),this.core,sub.source,sub.target,
      stop.run,stop.detail,stop.planId);
    if (!action?.work) return false;
    const work = action.work;
    action.claim(stop.fact);
    stop.attempted = action.permit.problem;
    sub.tail = sub.tail.then(() => this.intervene(sub,stop.run,action.permit,work))
      .catch(() => {console.warn('MISHU intervention admission changed. No automatic retry.');});
    return true;
  }

  attach(registry: HostSessionRegistry) {
    this.registry = registry;
    this.detach = registry.onChange(live => {
      if (!live) return;
      const sub = this.subscriptions.get(live.id), stop = sub?.wait;
      if (!sub || !stop?.afterInquiry || live.isBusy) return;
      const {permit,work} = stop.afterInquiry;
      delete stop.afterInquiry;
      if (live.wasInterrupted || live.pendingUiRequests.length || !this.enabled()) return;
      sub.tail = sub.tail.then(() => this.intervene(sub,stop.run,permit,work))
        .catch(() => {console.warn('MISHU intervention admission changed. No automatic retry.');});
    });
    try {this.refresh(this.store.read());}
    catch {console.warn('MISHU watch recovery unavailable. No grants were restored.');}
  }

  refresh(state: Selection, starting?:string) {
    const active = new Map<string, Subscription>();
    const admissions = new Map<string, Admission>();
    let nearest = Infinity;
    for (const target of state.targets) {
      if (!state.source) continue;
      const prior = this.admissions.get(target.id);
      admissions.set(target.id,prior?.binding === target.binding && prior.epoch === target.epoch
        ? prior : {binding:target.binding,epoch:target.epoch});
      if (!target.watch) continue;
      nearest = Math.min(nearest, target.watch.until ?? Infinity);
      if (!activeWatch(target.watch)) continue;
      const old = this.subscriptions.get(target.id);
      if (old?.id === target.watch.id) old.target = target;
      active.set(target.id, old?.id === target.watch.id ? old : {
        source: state.source, target, ...target.watch, tail: Promise.resolve(), tools: new Set(), evidence:new WatchRunEvidence(),
      });
    }
    const previous = this.subscriptions;
    this.subscriptions = active;
    this.admissions = admissions;
    clearTimeout(this.timer);
    if (Number.isFinite(nearest)) this.scheduleExpiry(nearest);
    for (const [id,sub] of active) {
      // An assignment starts its own run. A previous answer cannot be its
      // first stop, even when the target's last activity is still visible.
      if (id === starting) continue;
      const live = this.registry?.get(id);
      const proof = admissions.get(id)?.active;
      if (!sub.plan && proof && live?.currentRequestId === proof.run) {
        const goal = sub.target.watch?.goals?.find(g => fingerprint(g.objective) === proof.digest);
        if (goal) sub.plan = {run:proof.run,id:goal.id};
      }
      if (previous.get(id) === sub) continue;
      if (live?.hasActiveRun || live?.pendingUiRequests.length) {
        this.event(id,{type:'agent_start'});
        for (const frame of live.pendingUiRequests) if (frame.type === 'event') this.event(id,frame.event);
      } else sub.tail = this.baseline(sub).catch(() => {console.warn('MISHU watch baseline unavailable.');});
    }
  }

  // One wakeup per account. Node clamps delays beyond 2^31-1 to 1ms, so
  // long watches must recheck the absolute deadline in bounded chunks.
  private scheduleExpiry(until: number) {
    this.timer = setTimeout(() => {
      void this.serial(async () => {
        if (!this.enabled()) return;
        const state = this.store.read();
        let changed = false;
        for (const target of state.targets) if (target.watch?.until !== undefined && target.watch.until <= Date.now()) {
          if (!activeWatch(target.watch)) delete target.watch;
          else {delete target.watch.until; delete target.watch.timeZone;}
          changed = true;
        }
        if (changed) {
          const release = this.workspaces.backupWriterFence?.beginWriter('platform');
          try {state.revision++; this.store.save(state);}
          finally {release?.();}
        }
        this.refresh(state);
        if (changed) this.onChange?.();
      }).catch(() => console.warn('MISHU deadline cleanup unavailable.'));
    }, Math.min(2147483647, Math.max(0, until - Date.now()))).unref();
  }

  // A new attachment can recover the current proven wait only. Missing
  // events, a disconnected worker and stale history cannot establish a stop.
  private async baseline(sub: Subscription) {
    const target = await this.current(sub.target);
    if (!target || !this.factory.readHistory || !this.enabled() || !await this.current(sub.source) || !activeWatch(sub.target.watch) ||
        this.subscriptions.get(target.id) !== sub || sub.run || target.lastRunStatus !== 'settled') return;
    const engine = target.engine ?? 'pi';
    const native = target.nativeBinding?.id ?? (engine === 'pi' ? target.id : undefined);
    if (!native) return;
    const evidence = await this.factory.readHistory(target.id);
    const last = evidence.history.entries.at(-1);
    if (evidence.sourceFreshness !== 'current' || !evidence.binding.startsWith(engine + ':' + native + ':') ||
        last?.kind !== 'assistant' || !last.text || this.subscriptions.get(target.id) !== sub ||
        sub.run || this.registry?.get(target.id)?.hasActiveRun || !target.completionId) return;
    const key = last.sourceMessageKey ?? 'native-message:' + last.id;
    sub.run = 'baseline:' + target.completionId;
    this.consume(sub,{kind:'waiting', run:sub.run, reason:'text', detail:bounded(last.text),goals:sub.target.watch?.goals},key,true);
  }

  event(id: string, event: JsonValue) {
    if (!object(event)) return;
    const admission = this.admissions.get(id);
    const phase = runLifecycle(event.type);
    if (admission && (phase || event.type==='sync_pending' ||
        (event.type==='native_request' || event.type==='extension_ui_request') &&
        ['input','confirm','select','editor'].includes(String(event.method)))) delete admission.waitId;
    if (admission && (phase === 'settled' || phase === 'interrupted')) admission.active = undefined;
    const sub = this.subscriptions.get(id);
    if (!sub || !activeWatch(sub.target.watch) || !this.enabled()) return;
    const live = this.registry?.get(id);
    if (!live) return;
    if (live.currentRequestId && isInquiry(live.currentRequestId)) {
      if (sub.wait && (phase === 'interrupted' || phase === 'settled' && event.aborted)) sub.wait.generation = undefined;
      return;
    }
    const start = event.type === 'agent_start' || event.type === 'run_started';
    const run = live.currentRequestId ?? (typeof event.runId === 'string' ? event.runId :
      start ? randomUUID() : sub.run);
    if (event.type === 'goal_updated') {
      if (typeof event.runId === 'string' && event.runId !== sub.run) return;
      sub.goalActive = object(event.goal) && event.goal.status === 'active';
      if (!sub.goalActive) this.finish(sub);
      return;
    }
    if (event.type === 'extension_ui_request' && event.method === 'setWidget' && event.widgetKey === 'pi-goalplus') {
      sub.goalActive = sub.evidence.widget(event.widgetLines);
      if (!sub.goalActive) this.finish(sub);
      return;
    }
    if (!run) return;
    if (start) {
      if (sub.run === run) return;
      sub.wait = undefined;
      sub.run = run;
      sub.answer = undefined;
      sub.question = undefined;
      sub.tools.clear();
      sub.evidence = new WatchRunEvidence();
      sub.settled = undefined;
      this.consume(sub, {kind:'working',run});
    } else if (run !== sub.run) return;
    else if ((event.type === 'native_request' || event.type === 'extension_ui_request') &&
        typeof event.id === 'string' && ['input','confirm','select','editor'].includes(String(event.method))) {
      if (sub.question) return;
      sub.wait = undefined;
      sub.question = event.id;
      const detail = nativeDetail(event);
      this.consume(sub,{kind:'waiting', run, reason:'native', detail,goals:sub.target.watch?.goals});
    } else if (event.type === 'sync_pending' && Array.isArray(event.requests) && !event.requests.length && sub.question) {
      sub.question = undefined;
      sub.answer = undefined;
      this.consume(sub,{kind:'working', run});
    } else if (event.type === 'tool_update' && typeof event.id === 'string') {
      if (event.status === 'inProgress') sub.tools.add(event.id);
      else sub.tools.delete(event.id);
    } else if (event.type === 'tool_execution_start' && typeof event.toolCallId === 'string') {
      sub.tools.add(event.toolCallId);
      if (sub.target.watch.goals?.length) sub.evidence.start(event.toolCallId,event);
    } else if (event.type === 'tool_execution_end' && typeof event.toolCallId === 'string') {
      sub.tools.delete(event.toolCallId);
      sub.evidence.end(event.toolCallId,event);
      // Link a later native run only after matching the first run's goal,
      // original operation and exact watch. This does not create a permit.
      const plan = sub.plan;
      if (plan?.operation && event.toolName==='goalplus_read') {
        const goal = sub.target.watch.goals?.find(g=>g.id===plan.id);
        const native = goal && sub.evidence.assignedGoal(plan.operation,goal.objective);
        if (!native || plan.nativeGoal && plan.nativeGoal!==native) sub.plan=undefined;
        else if (plan.run===run) plan.nativeGoal=native;
        else if (!live.currentRequestId && native===plan.nativeGoal) plan.run=run;
      }
    } else if (event.type === 'message_end' && object(event.message) && event.message.role === 'assistant') {
      const {content,timestamp} = event.message;
      const text = typeof event.text === 'string' ? event.text : Array.isArray(content)
        ? content.map(block => object(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : '').join(' ') : '';
      const key = Number.isSafeInteger(timestamp) ? 'pi-message:' + timestamp :
        typeof event.id === 'string' ? 'native-message:' + event.id : undefined;
      sub.answer = event.message.stopReason === 'error'
        ? {key,text:'',failure:failureCause(event.message.errorMessage)} : {key,text:bounded(text)};
    } else if (event.type === 'message_completed' && typeof event.text === 'string' && typeof event.id === 'string') {
      sub.answer = {key:'native-message:' + event.id,text:bounded(event.text)};
    } else if (phase === 'settled' &&
        !event.aborted && event.status !== 'interrupted' && event.status !== 'unknown' &&
        !sub.tools.size && !sub.question) {
      if (event.status === 'failed' && !sub.answer?.failure)
        sub.answer = {key:sub.answer?.key,text:'',failure:failureCause(event.error)};
      sub.settled = true;
      this.finish(sub);
    }
  }

  // Codex may report a Goal transition after the turn has closed. Retain
  // the run's receipts only until either its disposition or the next start.
  private finish(sub:Subscription) {
    if (!sub.run || !sub.settled || sub.goalActive || sub.question || sub.tools.size) return;
    // A queued read-only inquiry does not continue the work. Settle the
    // original run with its own receipts and keep the reply in its survey.
    const queued = this.registry?.get(sub.target.id)?.queueFrame.items;
    if (queued?.some(item => !item.requestId || !isInquiry(item.requestId))) return;
    const failure = sub.answer?.failure;
    sub.settled = undefined;
    this.consume(sub, {kind:'waiting',run:sub.run,reason:failure ? 'failed' : 'text',
      detail:failure ?? sub.answer?.text ?? '',goals:sub.target.watch?.goals,
      outcomes:failure ? [] : sub.evidence.results()}, sub.answer?.key);
  }

  private consume(sub: Subscription, signal: Signal, key?: string, baseline=false) {
    const planId = sub.plan?.run === signal.run ? sub.plan.id : undefined;
    const generation = this.registry?.get(sub.target.id)?.commandGeneration;
    let work: {permit:Permit; text:string} | undefined;
    sub.tail = sub.tail.then(() => this.serial(async () => {
      if (this.subscriptions.get(sub.target.id) !== sub || !this.enabled()) return;
      const [target, source] = await Promise.all([this.current(sub.target),this.current(sub.source)]);
      if (!target || !source || this.subscriptions.get(target.id) !== sub || !this.enabled() || !activeWatch(sub.target.watch) ||
          this.locks.has(target.id) || this.locks.has(source.id)) return;
      const release = this.workspaces.backupWriterFence?.beginWriter('platform');
      try {
        const db = this.store.assignmentStorage();
        db.exec('CREATE TABLE IF NOT EXISTS watch_state (id TEXT PRIMARY KEY, cursor TEXT NOT NULL)');
        const row = db.prepare('SELECT cursor FROM watch_state WHERE id=?').get(sub.id);
        const previous:WatchCursor|undefined = row && JSON.parse(String(row.cursor));
        const intervention = signal.kind === 'waiting' && signal.reason === 'text'
          ? interventionForWait(db,this.core,sub.source,sub.target,signal.run,signal.detail,planId) : undefined;
        if (intervention && signal.kind === 'waiting') signal.intervention = intervention.notice;
        const {state,report,completed} = this.core.observeWatch(previous &&
          {run:previous.run,interval:previous.interval,waiting:previous.waiting},signal);
        const save = (decision?:WatchCursor['decision']) => {
          db.prepare('INSERT OR REPLACE INTO watch_state VALUES (?,?)').run(sub.id,JSON.stringify({...state,decision}));
        };
        if (!report) {
          if (signal.kind === 'working') save();
          // A settled snapshot can only restore a read-only explanation.
          // Both the exact native message and the spent permit must match.
          else if (baseline && key && signal.run===sub.run && previous?.waiting &&
              previous.decision?.fact===key && intervention?.spent &&
              previous.decision.permitId===intervention.permit.requestId) {
            sub.wait = {run:signal.run,fact:key,detail:signal.detail,planId:intervention.permit.goalId,
              attempted:intervention.permit.problem,recovered:true};
          }
          return;
        }
        let next: Selection | undefined;
        if (completed?.length) {
          next = this.store.read();
          const member = next.targets.find(row => row.id === target.id && row.epoch === sub.target.epoch);
          if (!member?.watch || member.watch.id !== sub.id ||
              !completed.every(id => member.watch?.goals?.some(goal => goal.id === id))) return;
          member.watch.goals = member.watch.goals!.filter(goal => !completed.includes(goal.id));
          if (member.watch.intervention && completed.includes(member.watch.intervention.goalId)) delete member.watch.intervention;
          if (!activeWatch(member.watch)) delete member.watch;
          next.revision++;
        }
        const factKey = key ?? sub.id + ':' + state.interval;
        const saved = this.store.publishReport({secretaryId: source.id, targetId: target.id, epoch: sub.target.epoch,
          factKey, at:new Date().toISOString(),
          text: '【' + bounded(sub.title) + ' · ' + (target.engine ?? 'pi') + '】' + report}, (_db,inserted) => {
            save(inserted && key && intervention?.spent && intervention.permit.goalId===planId && !completed?.length
              ? {fact:key,permitId:intervention.permit.requestId} : undefined);
            if (inserted && intervention?.work && !completed?.length) {
              intervention.claim(factKey);
              work = {permit:intervention.permit,text:intervention.work};
            }
          }, next);
        if (saved && signal.kind === 'waiting' && signal.reason === 'text' && !completed?.length &&
            planId && signal.run === sub.run && sub.plan?.run === signal.run)
          sub.wait = {run:signal.run, fact:factKey, planId, detail:signal.detail, generation,
            attempted:intervention?.permit.goalId === planId && (intervention.spent || work) ? intervention.permit.problem : undefined};
        if (saved && next) {this.refresh(next); this.onChange?.();}
      } finally {release?.();}
    })).then(async () => {
      if (work) await this.intervene(sub,signal.run,work.permit,work.text);
    }).catch(() => {console.warn('MISHU watch event unavailable. Native work continues.');});
  }

  // Run outside the roster transaction so withdrawal can preempt slow
  // native setup. Recheck the same grant at the final adapter boundary.
  private async intervene(sub:Subscription, run:string, permit:Permit, work:string) {
    const {source,target} = sub;
    // The original wait already owns this single-use attempt. An inquiry
    // can delay its first delivery, but cannot supply a plan or another try.
    const live = this.registry?.get(target.id), stop = sub.wait;
    // Stop fences the pending attempt even if cancellation reaches the Host
    // before the inquiry starts or while the adapter is being prepared.
    const cancelled = () => !live || !stop || stop !== sub.wait || stop.run !== run ||
      this.registry?.get(target.id) !== live || stop.generation !== live.commandGeneration;
    if (stop && live && !cancelled() && onlyInquiry(live)) {
      stop.afterInquiry = {permit,work};
      return;
    }
    const check = async (delivering = true) => {
      const [task,secretary] = await Promise.all([this.current(target),this.current(source)]);
      const state = this.store.read();
      const member = state.targets.find(t => t.id === target.id && t.binding === target.binding && t.epoch === target.epoch);
      if (!task || !secretary || !this.enabled() || state.source?.id !== source.id || state.source.binding !== source.binding ||
          this.subscriptions.get(target.id) !== sub || sub.run !== run ||
          delivering && (cancelled() || sub.question || sub.tools.size || sub.goalActive) ||
          !member || !activeWatch(member.watch) || member.watch.id !== sub.id ||
          currentPermit(this.store.assignmentStorage(),member)?.requestId !== permit.requestId ||
          this.locks.has(target.id) || this.locks.has(source.id)) throw Error('Expired intervention');
      return task;
    };
    const result = cancelled() ? {state:'refused'} : await this.assignments.dispatch({source,target,revision:this.store.read().revision,
      requestId:permit.requestId, original:permit.original, work, intervention:true},check)
      .catch(() => ({state:'uncertain',failedDelivery:true}));
    if (result.state !== 'refused' && !('failedDelivery' in result)) return;
    // A delivery update is not a second stop. Keep it separately keyed and
    // withhold it if the grant or either conversation has since gone away.
    const task = await check(false).catch(() => undefined);
    if (!task) return;
    const release = this.workspaces.backupWriterFence?.beginWriter('platform');
    try {
      this.store.publishReport({secretaryId:source.id, targetId:target.id, epoch:target.epoch,
        factKey:'intervention:'+permit.requestId, requestId:permit.requestId, at:new Date().toISOString(),
        text:'【' + bounded(sub.title) + ' · ' + (task.engine ?? 'pi') + '】' +
          this.core.interventionDeliveryNotice(result.state === 'refused' ? 'refused' : 'uncertain')});
    } finally {release?.();}
  }

  async close() {
    this.detach?.();
    clearTimeout(this.timer);
    await Promise.all([...this.subscriptions.values()].map(sub => sub.tail));
    this.subscriptions.clear();
    this.admissions.clear();
  }
}
