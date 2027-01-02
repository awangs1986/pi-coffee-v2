import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {RosterStore, type Member, type Secretary, type Selection, type WatchCommand} from './mishu-roster-store.js';
import {openMishuRole, type SecretaryRole} from './mishu-role.js';
import {holdTaskLifecycle} from './task-lifecycle.js';
import {MishuAssignments} from './mishu-assignment.js';
import {RosterChoices, type AdditionReceipt, type RosterAddCore} from './mishu-roster-add.js';
import {MishuWechat, type PhoneAnswer, type WechatCore} from './mishu-wechat.js';
import {continuesAfterWatchEdit, isWechatRequest, progressScope, type QueuedAction} from './mishu-wechat-inbox.js';
import {automatedConversationRequest} from '../shared/conversation-relay.js';
import {clean, MishuInquiries, type ProgressCore} from "./mishu-inquiry.js";
import {MishuSurveys, type SurveyCore} from './mishu-survey.js';
import {RosterWatchdog, type WatchPolicy} from './mishu-watchdog.js';
import {editPermit} from './mishu-intervention.js';
import {TaskMemory, type MemoryCore} from './mishu-task-memory.js';
import {activeWatch, existingObjective, setWatch} from './mishu-watch-conditions.js';
import type {HostSession} from './session.js';
import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';
import type {AgentSessionFactory} from './agent-adapter.js';
import type {Conversation, Workspaces} from './workspaces.js';
import type {HistoryEntry} from '../shared/protocol.js';

type HandoffScope={source:string;target:string;binding:string;membership:number;revision:number;assignment:string};
interface ProjectPart {id:string;work:string;original:string}
interface RegisteredGoal {operationId:string;text:string;state:string;revision:number;plan:string}
interface Identity {id: string; title: string}
interface DirectoryRow extends Identity {binding:string;engine:string;lastActivityAt:string}
interface QueuedQuestion {askedAt:string; progress:string|null; actionScope:string|null; refused?:true}
const displayTitle = (title:string) => title.slice(0,200);

function uniqueMessages<T>(rows:T[], key:(row:T)=>string|undefined) {
  const matches = new Map<string,T|undefined>();
  for (const row of rows) {
    const id = key(row);
    if (id) matches.set(id,matches.has(id) ? undefined : row);
  }
  return matches;
}

// Pi and restricted Chat resolve the foreground prompt locally before a
// runtime request. Only echo a long label already supplied in that prompt.
// An excerpt must never match a name or mask another member's exact name.
function promptIdentity({id,title}:Identity, question:string):Identity {
  return {id,title:title.length<=200 || question.length<=4000 && question.includes(title) ? title : id};
}

interface MishuCore extends ProgressCore, WatchPolicy, WechatCore, SurveyCore, MemoryCore, RosterAddCore {
  foregroundContext(status:unknown, question:string, reading?:unknown):string;
  expressionForTurn(saved: unknown, text: string): {current: unknown; saved: unknown; changed: boolean};
  MISHU_HOST_API_VERSION: 1;
  receiptHandoff?(scope:HandoffScope,receipt:HandoffScope&{original:string;work:string;restrictions:string[]},
    lines:{role:'user'|'assistant';text:string;id:string;at:string}[],currentId:string,carried:string[]):unknown;
  projectProgress?(tasks:readonly {state:string;outcome?:unknown;result?:string;nativeRunId?:string|null}[]):{state:string;states:string[]};
  activityTimeline?(steps:{key:string;at:number;kind:string}[],workers:never[]):{key:string;at:number;kind:string}[];
  projectPlan?(text:string,targets:Identity[]):{text:string;state:'registered';tasks:ProjectPart[]};
  recentTargets<T extends {id: string; lastCommunicationAt: number}>(rows: readonly T[], selectedIds?: readonly string[]): T[];
  attentionState(selectedIds: readonly string[], id: string, watchedIds?: readonly string[]): 1 | 2 | 3;
  isSupervisionRequest(text:string):boolean;
  watchInstruction(rows: readonly Identity[], selectedIds: readonly string[], text: string, clock: {now:number;timeZone:string}):
    WatchCommand | undefined;
  validSelection(selectedIds: readonly string[]): boolean;
  progressTarget(selectedIds: readonly string[], id: string): string | undefined;
  isProgressQuestion(question:string):boolean;
  resolveProgressQuestion(rows: readonly Identity[], question: string): string | undefined;
  resolveAssignment(rows: readonly Identity[], question: string):
    {action:'dispatch'; id:string; work:string; goal?:true} | {action:'receipt'|'revoke'; id:string} | undefined;
  singleTurnNotice(title:string):string;
  wechatDecisionBrief(target:Identity, stop:{reason:'text'|'native'; detail:string; plan?:string; attempted?:string;
    reference?:string; namesake?:boolean}):string;
  wechatDecisionReference(text:string):string|undefined;
  wechatDecisionProblem(detail:string):string|undefined;
  interventionNotice(state:unknown):string|undefined;
  assignmentNotice(result:unknown, revision:number, id:string):string;
  wechatDecisionClarification(text:string):string|undefined;
}

export type MishuPlugin = {root: string; core: MishuCore; version?:string};
type Plugin = MishuPlugin;
export type MishuInstallation = {plugin: Plugin; reason?: never} |
  {plugin?: never; reason: 'disabled' | 'emergency' | 'missing' | 'incompatible'};

// Do not import the old policy module via a TS alias. A missing optional package,
// absent Pi entry, or unsupported protocol must leave ordinary Coffee available.
export function loadMishu(enabled: boolean, emergency: boolean): MishuInstallation {
  if (!enabled) return {reason: 'disabled'};
  if (emergency) return {reason: 'emergency'};
  const require = createRequire(import.meta.url);
  let manifest: string;
  try {manifest = require.resolve('pi-coffee-mishu/package.json');}
  catch {return {reason: 'missing'};}
  try {
    const version = require(manifest).version;
    if (!['0.5.0-r1.1','0.5.0-r2.1.0','0.5.0-r2.1.1-p1.1'].includes(version)) return {reason:'incompatible'};
    return loadMishuPackage(manifest,version);
  } catch {return {reason:'incompatible'};}
}

/** Only the private release owner may supply another qualified root. */
export function loadMishuPackage(manifest:string,version:string):MishuInstallation {
  const require=createRequire(import.meta.url);
  try {
    const pkg = require(manifest), root = dirname(manifest);
    if (pkg.name !== 'pi-coffee-mishu' || pkg.version !== version ||
        pkg.exports?.['./core']?.import !== './dist/core.js' ||
        pkg.pi?.extensions?.length !== 1 || pkg.pi.extensions[0] !== './src/coffee.ts' ||
        !existsSync(join(root, 'src/coffee.ts'))) return {reason: 'incompatible'};
    // Node >=22.19 can load this side-effect-free ESM module synchronously.
    const core = require(join(root, pkg.exports['./core'].import));
    if (core.MISHU_HOST_API_VERSION !== 1 || ['foregroundContext', 'expressionForTurn', 'isTaskMemoryTurn', 'taskMemoryInstruction', 'recentTargets', 'attentionState', 'validSelection', 'progressTarget',
      'handoffPrompt', 'progressGap', 'wechatWindow', 'wechatActive', 'surveyIntent', 'surveyReport', 'isRosterRequest', 'resolveRosterRequest',
      'surveyContactPlan', 'surveyNotice', 'inquirySupplement',
      'isSupervisionRequest', 'wechatReplyNotice', 'wechatProgressReply', 'queuedActionRefusal',
      'resolveIntervention','interventionAtStop','interventionDeliveryNotice','interventionNotice','wechatDecisionBrief',
      'assignmentNotice','wechatDecisionClarification','wechatDecisionReference','wechatDecisionProblem',
      'watchInstruction', 'observeWatch', 'isProgressQuestion','resolveProgressQuestion', 'resolveAssignment','singleTurnNotice'].some(key => typeof core[key] !== 'function')) return {reason: 'incompatible'};
    if (version.startsWith('0.5.0-r2.') &&
        ['receiptHandoff','activityTimeline','transcript'].some(k=>typeof core[k]!=='function')) return {reason:'incompatible'};
    if (version==='0.5.0-r2.1.1-p1.1' && (typeof core.projectPlan!=='function'||typeof core.projectProgress!=='function')) return {reason:'incompatible'};
    return {plugin: {root, core,version:pkg.version}};
  } catch {return {reason: 'incompatible'};}
}

function active(task: Conversation): boolean {
  return !task.archived && !task.cleanupStarted && !task.workspaceRemoved &&
    (!task.creationState || task.creationState === 'ready') && task.takeover?.status !== 'preparing' &&
    task.forking?.status !== 'preparing' && (!task.fork || task.fork.status === 'completed');
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const actionProof = (kind:string, source:Secretary, text:string, ...details:unknown[]) =>
  kind + ':' + digest([source,text,...details]);
const surveyProof = (source:Secretary,targets:Member[],text:string,survey:NonNullable<ReturnType<SurveyCore['surveyIntent']>>) =>
  actionProof(survey.action,source,text,survey,targets.map(progressScope));
const selectedMember = (targets:Member[], rows:DirectoryRow[], id?:string) =>
  targets.find(t=>t.id===id && rows.some(row=>row.id===id && row.binding===t.binding));
const binding = (task: Conversation) => digest([task.id, task.createdAt, task.cwd, task.engine ?? 'pi',
  task.nativeBinding?.id ?? task.nativeBinding?.requestedId ?? task.id,
  task.contextReset?.id, task.takeoverSegments?.at(-1)?.id, task.recoveryReceipt?.operationId]);
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id);

export class MishuRoster {
  readonly assignments: MishuAssignments;
  readonly wechat: MishuWechat;
  readonly inquiries: MishuInquiries;
  readonly surveys: MishuSurveys;
  readonly watchdog: RosterWatchdog;
  private readonly memory: TaskMemory;
  private readonly store: RosterStore;
  private readonly menuKey = randomBytes(32);
  private readonly choices = new RosterChoices();
  private turn?: {session: HostSession; requestId: string; question: string; askedAt: string; revision: number;
    addition?: AdditionReceipt; queued?: QueuedQuestion;
    handoffRole?:string;
    selectedHandoff?:string;
    progress?: true;
    intervention?: 'armed'|'attempt'|'revoked'|'refused'|'expired';
    target?: Member; phoneAnswer?: PhoneAnswer; expression?: unknown; watch?: 'watch'|'stop'; timeZone?: string; survey?: 'posted'|'empty'; memory?: unknown};
  private capability?: {token: string; source: Secretary};
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly plugin: Plugin, private readonly workspaces: Workspaces,
    private readonly factory: AgentSessionFactory, private readonly locks: Set<string>, account: string,
    private readonly enabled: () => boolean) {
    this.store = new RosterStore(join(workspaces.root, '.coffee', 'mishu'), account);
    this.memory = new TaskMemory(this.store, workspaces);
    this.wechat = new MishuWechat(this.store,workspaces,async () => {
      const state = this.store.read();
      if (state.source && await this.secretaryId(state) === state.source.id &&
          !locks.has(state.source.id) && this.store.read().revision === state.revision) return state.source;
    }, enabled, plugin.core, async member => !!await this.current(member) && !locks.has(member.id),
    member => this.watchdog.waitId(member), (texts,state) => this.queuedActions(texts,state),
    (session,input) => this.beginQuestion(session,input.id,input.text,undefined,{
      askedAt:new Date(input.originalAt).toISOString(),progress:input.progress,actionScope:input.actionScope,
    }), async () => {
      const state = this.store.read();
      this.surveys.unbound();
      await this.assignments.clearRevoked(state);
      await this.inquiries.clearRevoked(state.targets);
    });
    this.assignments = new MishuAssignments(this.store, workspaces, locks, member => this.current(member),
      work => plugin.core.handoffPrompt({kind:'assignment', work}),
      id => this.inquiries.concurrent(id), (state,target,row,mode) => {
        const title = row.goalTitle || target.id;
        const command = {id:target.id,action:'watch',completion:true,objective:row.work} as const;
        const direct = this.turn?.requestId === row.requestId ? this.turn : undefined;
        setWatch(target,title,command);
        state.revision++;
        this.store.save(state,undefined,undefined,undefined,direct || !isWechatRequest(row.requestId)
          ? {...command,requestId:row.requestId,text:row.original,watchId:target.watch?.id} : undefined);
        if (direct) {
          direct.revision = state.revision;
          this.wechat.committedEdit(row.requestId,state.revision);
        }
        this.watchdog.refresh(state,target.id);
        this.watchdog.onChange?.();
        if (mode === 'single' && !this.store.publishReport({secretaryId:row.sourceId,targetId:target.id,epoch:target.epoch,
          factKey:'single:'+row.id,requestId:row.requestId,at:new Date().toISOString(),text:this.plugin.core.singleTurnNotice(title)}))
          throw Error('Cannot announce single-turn capability');
      });
    this.inquiries = new MishuInquiries(this.store, workspaces, factory, plugin.core, locks,
      member => this.current(member), id => this.assignments.concurrent(id), fn=>this.serial(fn),
      (db,receipt,text) => this.wechat.supplement(db,receipt,text));
    this.surveys = new MishuSurveys(this.store,workspaces,plugin.core,this.inquiries,
      member=>this.current(member),fn=>this.serial(fn),enabled);
    this.watchdog = new RosterWatchdog(this.store, workspaces, factory, plugin.core, member => this.current(member), locks, enabled,
      work => this.serial(work),this.assignments);
    void this.serial(async () => {if (enabled()) await this.memory.recover();})
      .catch(() => console.warn('MISHU pending note cleanup unavailable.'));
  }

  private pendingPolicies=0;
  canSwitchCore(){return !this.turn&&this.pendingPolicies===0;}
  private serial<T>(work: () => Promise<T>) {
    this.pendingPolicies++;
    const next = this.tail.then(work).finally(()=>{this.pendingPolicies--;});
    this.tail = next.catch(() => undefined);
    return next;
  }

  // Admit a queued turn against the selection that survived any pending
  // switch, including a rollback. The native send stays outside this lock.
  admitInquiry(id:string, requestId:string, text:string) {
    return this.serial(()=>this.inquiries.deliver(id,requestId,text));
  }

  admitAssignment(id:string, requestId:string, text:string) {
    return this.serial(()=>this.assignments.deliver(id,requestId,text));
  }

  onReport(callback: RosterStore['onReport']) {this.store.onReport = callback;}

  // Merge only for display. Native model history and exported work context
  // remain untouched. Messages already delivered survive target removal.
  withReports(id: string, entries: HistoryEntry[]) {
    if (!this.enabled() || this.store.read().source?.id !== id) return entries;
    const saved = this.store.reports(id);
    if (!saved.length) return entries;
    // Native history and the Host can timestamp the same turn in either
    // order. Only a unique link on both sides can override the time merge.
    const corrections = uniqueMessages(saved,row=>row.afterMessageKey);
    const answers = uniqueMessages(entries,row=>{
      if (row.kind!=='assistant') return;
      const key = row.sourceMessageKey ?? 'native-message:'+row.id;
      if (corrections.get(key)) return key;
    });
    const after = new Map<HistoryEntry,HistoryEntry>();
    const merged: HistoryEntry[] = [];
    const ids = new Set(entries.map(entry => entry.id));
    const reports = saved.flatMap(({entry,afterMessageKey})=>{
      if (ids.has(entry.id)) return [];
      const answer = afterMessageKey && answers.get(afterMessageKey);
      if (!answer) return [entry];
      after.set(answer,entry);
      return [];
    });
    let offset = 0;
    for (const entry of entries) {
      while (entry.at && offset < reports.length && reports[offset].at! < entry.at)
        merged.push(reports[offset++]);
      merged.push(entry);
      const correction = after.get(entry);
      if (correction) merged.push(correction);
    }
    return merged.concat(reports.slice(offset));
  }

  private async current(member?: Member) {
    if (!member) return;
    const task = await this.workspaces.lookup(member.id);
    return task && active(task) && binding(task) === member.binding ? task : undefined;
  }

  async secretaryId(state = this.store.read()) {
    const task = await this.current(state.source);
    if (state.source?.engine === 'codex') return state.source.roleId && state.source.nativeId && this.factory.restrictedChat ? task?.id : undefined;
    if (state.source?.roleId && this.factory.isolatedChat) return task?.id;
    return task?.workspaceKind === 'chat' && (task.engine ?? 'pi') === 'pi' ? task.id : undefined;
  }

  // The confirmed window stays reserved across engine changes and emergency
  // mode, even when its native runtime can no longer be opened.
  permitsPeer(id:string) {
    try {return this.store.read().source?.id !== id;}
    catch {return false;}
  }

  // An emergency cold start deliberately loads no plugin or coordinator.
  // Consult only this caller's existing ledger, without creating a writer,
  // and reopen it for each check so a restored selection takes effect.
  static emergencyPeerGuard(workspaces:Workspaces, account:string) {
    return {permitsPeer(id:string) {
      const store = new RosterStore(join(workspaces.root,'.coffee','mishu'),account,true);
      try {
        const {source} = store.read();
        return source === undefined || validId(source.id) && source.id !== id;
      } catch {return false;}
      finally {store.close();}
    }};
  }

  private rolePath(roleId:string) {
    if (!/^[0-9a-f-]{36}$/.test(roleId)) throw Error('Invalid secretary role');
    return join(this.workspaces.root,'.coffee','mishu','r1','roles',roleId);
  }

  async role(id:string):Promise<SecretaryRole|undefined> {
    const {source} = this.store.read();
    if (!source?.roleId || source.id !== id) return;
    if (!await this.current(source) || source.engine === 'codex' && !source.nativeId) throw Error('Invalid secretary role');
    return {roleId:source.roleId,root:this.rolePath(source.roleId),engine:source.engine ?? 'pi',
      nativeId:source.nativeId,initialModel:source.initialModel};
  }

  priorDisplay(roleId:string) {
    return this.store.priorDisplay(roleId);
  }

  hasPiTranscript(roleId:string) {
    return this.store.hasPiTranscript(roleId);
  }

  recordPiTranscript(roleId:string) {
    const source = this.store.read().source;
    if (source?.roleId !== roleId || source.engine === 'codex') return;
    const release = this.workspaces.backupWriterFence?.beginWriter('platform');
    try {this.store.recordPiTranscript(roleId);}
    finally {release?.();}
  }

  private brainToken(state:Selection) {
    if (!state.source || !this.factory.modelCatalog || !this.factory.engineAvailability) return;
    return createHmac('sha256',this.menuKey).update(JSON.stringify(['brain',state.revision,state.source])).digest('hex');
  }

  switchBrain(input:Record<string,unknown>, sessionFor:(id:string)=>HostSession|undefined, url:string) {
    return this.serial(async () => {
      const {operationId,secretaryId,expectedRevision,brainToken,engine,provider,model} = input;
      if (Object.keys(input).some(k => !['action','operationId','secretaryId','expectedRevision','brainToken','engine','provider','model'].includes(k)) ||
          !validId(operationId) || !validId(secretaryId) || !Number.isSafeInteger(expectedRevision) || typeof brainToken !== 'string' ||
          (engine !== 'pi' && engine !== 'codex') || typeof model !== 'string' || !model || model.length > 256 ||
          typeof provider !== 'string' || !provider || provider.length > 128) throw Error('Invalid brain selection');
      const fingerprint = digest(['switchBrain',secretaryId,expectedRevision,brainToken,engine,provider,model]);
      const receipt = this.store.receipt(operationId);
      if (receipt) {
        if (receipt.digest !== fingerprint || receipt.revision === null) throw Error('Conflicting selection');
        return {...await this.summary(),replaced:false};
      }
      const state = this.store.read(), source = state.source;
      const session = sessionFor(secretaryId);
      if (!this.enabled() || !source || !session || session.id !== secretaryId || state.revision !== expectedRevision ||
          this.brainToken(state) !== brainToken || (source.engine ?? 'pi') === engine ||
          await this.secretaryId(state) !== secretaryId) throw Error('Reopen the secretary before changing Agent');
      const release = holdTaskLifecycle(this.locks,[secretaryId]);
      try {
        await session.replaceContext(async original => {
          const available = await this.factory.engineAvailability?.(engine,true);
          if (!available?.available || !available.modelCatalog) throw Error('Agent unavailable');
          const catalog = await this.factory.modelCatalog?.(engine);
          if (!catalog?.models.some(m=>m.provider===provider && m.id===model)) throw Error('Model unavailable');
          const roleId = randomUUID();
          const role:SecretaryRole = {engine,roleId,root:this.rolePath(roleId),initialModel:{provider,id:model}};
          const previous = (await original.getHistory()).entries.map(entry => ({
            ...entry, id:entry.id.startsWith('prior:') ? entry.id : 'prior:' + state.revision + ':' + entry.id,
          }));
          // Candidate Pi has a fresh, inactive credential. Codex receives only
          // the foreground callback and never receives even that credential.
          const token = randomBytes(32).toString('hex');
          const candidate = await openMishuRole(this.factory,role,previous,this.runtimeSettings(url,token,engine),this);
          return {session:candidate,rollback:()=>candidate.stop(),commit:async () => {
            if (!await this.current(source) || !this.enabled() || this.store.read().revision !== state.revision) throw Error('Source changed');
            const next:Secretary = {...source,engine,roleId,nativeId:role.nativeId,
              initialModel:engine === 'pi' ? role.initialModel : undefined};
            this.store.save({...state,source:next,revision:state.revision+1},operationId,fingerprint,previous);
            this.turn = undefined;
            this.capability = {source:next,token};
          }};
        });
      } finally {release();}
      return {...await this.summary(),replaced:true};
    });
  }

  private async withdrawPending(next:Selection) {
    const turn = this.turn, target = turn?.target;
    if (!turn || !target || next.source && next.targets.some(t =>
      t.id === target.id && t.binding === target.binding && t.epoch === target.epoch)) return;
    this.turn = undefined;
    // Stop the matching secretary generation only. The target and unrelated
    // queued work must continue. The Host rejects aborts of superseded runs.
    if (turn.session.currentRequestId === turn.requestId) await turn.session.abort(turn.requestId);
  }

  async summary() {
    const state = this.store.read();
    const secretaryId = await this.secretaryId(state);
    const tasks = secretaryId ? await Promise.all(state.targets.map(member => this.current(member))) : [];
    const selectedIds = tasks.flatMap(task => task ? [task.id] : []);
    return {revision: state.revision, secretaryId, brainToken: secretaryId ? this.brainToken(state) : undefined, selectedIds, watchedIds: this.watchedIds(state, selectedIds)};
  }

  private watchedIds(state: Selection, selectedIds: string[]) {
    return state.targets.flatMap(member => activeWatch(member.watch) && selectedIds.includes(member.id) ? [member.id] : []);
  }

  private async directory(purpose:'display'|'match-title') {
    const [state, listings] = await Promise.all([this.workspaces.list(), this.factory.list()]);
    const summaries = new Map(listings.map(row => [row.id, row]));
    return state.conversations.filter(active).map(task => {
      const row = summaries.get(task.id);
      // Native previews can already be clipped or derived from the first
      // message. Only an actual name or the exact ID may identify work.
      const name = row?.name?.trim();
      const title = purpose === 'match-title' ? name || task.id :
        displayTitle(name || row?.preview.trim() || task.takeoverTitle || task.fork?.title || task.id);
      const lastActivityAt = task.lastActivityAt ?? task.completedAt ?? (row?.messageCount ? row.updatedAt : task.createdAt);
      return {id: task.id, binding: binding(task), title, engine: task.engine ?? 'pi',
        lastActivityAt, lastCommunicationAt: Date.parse(lastActivityAt)};
    });
  }

  get projectCapabilities(){
    return {version:this.plugin.version,projects:typeof this.plugin.core.projectPlan==='function',cancel:false};
  }

  private goalList(source:Member,operationId?:string) {
    const db=this.store.assignmentStorage();
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='secretary_projects' AND type='table'").get()) return [];
    return db.prepare(`SELECT operationId,text,state,revision,plan FROM secretary_projects
      WHERE secretary=? AND binding=? AND (? IS NULL OR operationId=?) ORDER BY rowid DESC LIMIT 20`)
      .all(source.id,source.binding,operationId??null,operationId??null) as unknown as RegisteredGoal[];
  }

  private async projectView(record:RegisteredGoal,state:Selection,dispatch=false){
    const {plan,...goal}=record;
    const source=state.source!;
    const parts=JSON.parse(plan) as (ProjectPart&{binding:string;epoch:number})[];
    const tasks=[];
    let hold=false;
    for (const part of parts) {
      const target=state.targets.find(t=>t.id===part.id&&t.binding===part.binding&&(t.epoch??0)===part.epoch);
      if(!target) {
        if(dispatch) throw Error('Selection changed');
        return {...goal,state:'unavailable',tasks:[]};
      }
      const check=async()=>{
        const task=await this.current(target);
        if(!task||!this.enabled()||await this.secretaryId(state)!==source.id||this.locks.has(target.id)||
           this.locks.has(source.id)||this.store.read().revision!==state.revision)throw Error('Selection changed');
        return task;
      };
      const task=await check();
      const requestId='project-'+digest([source.id,goal.operationId,part.id]);
      // The common goal and constraints accompany each child. Never include
      // another target's instruction in the worker prompt or its handoff.
      const title=goal.text.trim().split(/\r?\n/,1)[0];
      const auth={source,target,revision:state.revision,requestId,
        original:title+'\n'+part.original,work:title+'\n'+part.work};
      let result=await this.assignments.projectReceipt(auth);
      if(!result && dispatch && !hold) {
        await this.assignments.dispatch(auth,check);
        result=await this.assignments.projectReceipt(auth);
      }
      await check();
      if(result?.state!=='settled'||result.outcome!=='finished'||!result.result)hold=true;
      const handoff=this.store.handoffStatus(source,target,state.revision,result?.assignment);
      const {steps,...facts}=result??{steps:[],state:'not_sent'};
      tasks.push({id:target.id,engine:task.engine??'pi',session:task.nativeBinding?.id??task.id,requestId,
        timeline:this.plugin.core.activityTimeline!(steps,[]),handoff,...facts});
    }
    const summary=this.plugin.core.projectProgress!(tasks.map(t=>({
      state:t.state,...('outcome' in t?{outcome:t.outcome,nativeRunId:t.nativeRunId,result:t.result}:{})
    })));
    const reportId=tasks.length?digest([source.binding,goal.operationId,summary.state,
      tasks.map(t=>[t.id,t.session,t.requestId,'assignment' in t?t.assignment:null,'nativeRunId' in t?t.nativeRunId:null])]):undefined;
    return {...goal,state:summary.state,reportId,tasks:tasks.map((t,i)=>({...t,state:summary.states[i]}))};
  }

  async goal(input:Record<string,unknown>){
    // Delivery re-enters the serial owner to verify and consume the grant.
    if(input.action==='dispatchGoal'){
      const state=this.store.read(), source=state.source;
      if(!source||!this.plugin.core.projectPlan||!validId(input.operationId)||
        Object.keys(input).some(k=>!['action','operationId','expectedRevision'].includes(k))||
        input.expectedRevision!==state.revision||await this.secretaryId(state)!==source.id||!this.enabled())
        throw Error('Refresh roster');
      const goal=this.goalList(source,input.operationId)[0];
      if(!goal||goal.revision!==state.revision||this.store.read().revision!==state.revision)throw Error('Invalid goal');
      return this.projectView(goal,state,true);
    }
    return this.serial(async()=>{
      const {action,operationId,expectedRevision,text}=input;
      const submit=action==='submitGoal', keys=submit ? ['action','operationId','expectedRevision','text'] : ['action','operationId'];
      const state=this.store.read(), source=state.source;
      if (!this.plugin.core.projectPlan || !validId(operationId) || Object.keys(input).some(k=>!keys.includes(k)) ||
          !source || await this.secretaryId(state)!==source.id || !this.enabled() || this.locks.has(source.id) ||
          this.store.read().revision!==state.revision) throw Error('Unavailable project');
      const previous=this.goalList(source,operationId)[0];
      if (!submit) {
        if (!previous) throw Error('Unknown goal');
        return this.projectView(previous,state);
      }
      if (typeof text!=='string' || !Number.isSafeInteger(expectedRevision)) throw Error('Invalid goal');
      if (previous) {
        if (previous.text!==text || previous.revision!==expectedRevision) throw Error('Goal conflict');
        return this.projectView(previous,state);
      }
      if (expectedRevision!==state.revision || this.store.receipt(operationId)) throw Error('Refresh roster');
      const rows=await this.directory('match-title');
      const allowed=rows.filter(row=>state.targets.some(t=>t.id===row.id && t.binding===row.binding));
      const plan=this.plugin.core.projectPlan(text,allowed.map(({id,title})=>({id,title})));
      const parts=plan.tasks.map(part=>{
        const target=state.targets.find(t=>t.id===part.id);
        const line=this.plugin.core.resolveAssignment(allowed,part.original);
        if(!target||!text.split(/\r?\n/).includes(part.original)||line?.action!=='dispatch'||
           line.id!==part.id||line.work!==part.work)throw Error('Invalid task');
        return {...part,binding:target.binding,epoch:target.epoch??0};
      });
      if(!this.enabled() || this.store.read().revision!==state.revision)throw Error('Selection changed');
      if (plan.text!==text || plan.state!=='registered') throw Error('Invalid plan');
      const release=this.workspaces.backupWriterFence?.beginWriter('platform');
      try{
        const db=this.store.assignmentStorage();
        db.exec(`CREATE TABLE IF NOT EXISTS secretary_projects(
          operationId TEXT PRIMARY KEY, secretary TEXT NOT NULL, binding TEXT NOT NULL,
          revision INTEGER NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL, plan TEXT NOT NULL)`);
        db.prepare('INSERT INTO secretary_projects VALUES(?,?,?,?,?,?,?)')
          .run(operationId,source.id,source.binding,state.revision,text,plan.state,JSON.stringify(parts));
        return this.projectView(this.goalList(source,operationId)[0],state);
      }finally{release?.();}
    });
  }

  async openRoster(operationId?: unknown, fromId?: unknown) {
    return (await this.snapshot(operationId, fromId)).view;
  }

  private async snapshot(operationId?: unknown, fromId?: unknown) {
    const state = this.store.read();
    const secretaryId = await this.secretaryId(state);
    const directory = await this.directory('display');
    const from = directory.find(row => row.id === fromId);
    if (fromId !== undefined && (!validId(fromId) || !from)) throw Error('Source unavailable');
    const rows = directory.filter(t => t.id !== (secretaryId ?? from?.id));
    const byId = new Map(rows.map(t => [t.id, t]));
    const selected = secretaryId ? state.targets.flatMap(target => {
      const row = byId.get(target.id);
      return row?.binding === target.binding ? [row] : [];
    }) : [];
    const selectedIds = selected.map(t => t.id), core = this.plugin.core;
    const shown = core.recentTargets(rows, selectedIds);
    const bindings = new Map(shown.map(t => [t.id, t.binding]));
    // A process-local, account-local snapshot of the identities actually shown.
    // Do not bind transient list ordering or reveal private native IDs to Web.
    const rosterToken = createHmac('sha256', this.menuKey)
      .update(JSON.stringify([state.revision, state.source, secretaryId, from?.binding,
        [...bindings].sort(([a],[b]) => a.localeCompare(b))]))
      .digest('hex');
    const watchedIds = this.watchedIds(state, selectedIds);
    const candidates = shown.map(({id, title, engine, lastActivityAt}) => {
      const watch = watchedIds.includes(id) && state.targets.find(member => member.id === id)?.watch;
      return {id, title, engine, lastActivityAt, state: core.attentionState(selectedIds, id, watchedIds),
        ...(watch && watch.until && {watchUntil:watch.until,timeZone:watch.timeZone})};
    });
    const committedRevision = validId(operationId) ? this.store.receipt(operationId)?.revision ?? undefined : undefined;
    return {bindings, from, view: {schemaVersion: 1, ...this.projectCapabilities,
      ...(this.projectCapabilities.projects && secretaryId && state.source && {goals:await Promise.all(this.goalList(state.source).map(goal=>this.projectView(goal,state).catch(()=>({operationId:goal.operationId,state:'unavailable'}))))}), revision: state.revision, rosterToken, secretaryId, selectedIds, watchedIds, candidates,
      memoryChoices:secretaryId && state.source ? this.memory.choices(state.source,directory) : [],
      brainToken:secretaryId ? this.brainToken(state) : undefined, committedRevision}};
  }

  memoryChoice(input: Record<string, unknown>) {
    return this.serial(async () => {
      const {operationId,expectedRevision,secretaryId,choiceId,choice} = input;
      if (Object.keys(input).some(key => !['action','operationId','expectedRevision','secretaryId','choiceId','choice'].includes(key)) ||
          !validId(operationId) || !validId(secretaryId) || !validId(choiceId) ||
          !Number.isSafeInteger(expectedRevision) || (choice !== 'keep' && choice !== 'delete')) throw Error('Invalid note selection');
      const state = this.store.read();
      if (!state.source || await this.secretaryId(state) !== secretaryId || !this.enabled() ||
          this.locks.has(secretaryId) || this.store.read().revision !== state.revision) throw Error('Secretary unavailable');
      const fingerprint = digest(['memoryChoice',secretaryId,choiceId,choice,expectedRevision]);
      const receipt = this.store.receipt(operationId);
      if (receipt) {
        if (receipt.digest !== fingerprint) throw Error('Conflicting memory choice');
        return this.openRoster();
      }
      if (expectedRevision !== state.revision) throw Error('Refresh memory choices');
      await this.memory.decide(state.source,state.revision,choiceId,choice,operationId,fingerprint);
      return this.openRoster();
    });
  }

  commitRoster(input: Record<string, unknown>, prepareSource: (id:string, checkEmpty:boolean) => Promise<boolean|undefined>) {
    return this.serial(async () => {
      if (!this.enabled()) throw Error('MISHU unavailable');
      const {operationId, expectedRevision, selectedIds, rosterToken, fromId} = input;
      if (Object.keys(input).some(key => !['action','operationId','expectedRevision','selectedIds','rosterToken','fromId'].includes(key)) ||
          (fromId !== undefined && !validId(fromId)) ||
          !validId(operationId) || typeof rosterToken !== 'string' || !Number.isSafeInteger(expectedRevision) || !Array.isArray(selectedIds) ||
          !selectedIds.every(validId) || !this.plugin.core.validSelection(selectedIds))
        throw Error('Invalid MISHU selection');
      const fingerprint = digest(fromId === undefined ? [expectedRevision, selectedIds, rosterToken]
        : [expectedRevision, selectedIds, rosterToken, fromId]);
      const receipt = this.store.receipt(operationId);
      if (receipt) {
        if (receipt.digest !== fingerprint) throw Error('Conflicting confirmation');
        if (receipt.revision !== null) return this.openRoster();
      }
      const state = this.store.read();
      if (state.revision !== expectedRevision || !state.source && !selectedIds.length && !this.projectCapabilities.projects) throw Error('Refresh MISHU roster');
      const {view, bindings, from} = await this.snapshot(undefined, fromId);
      if (!this.enabled() || view.rosterToken !== rosterToken || selectedIds.some(id => !bindings.has(id))) throw Error('Refresh MISHU roster');
      const existing = view.secretaryId;
      if (!existing && !selectedIds.length && !this.projectCapabilities.projects) throw Error('Choose a target first');
      if (state.source && !existing) throw Error('Secretary binding changed');
      const id = existing ?? from?.id ?? receipt?.source ?? this.store.reserve(operationId, fingerprint, state);
      const release = holdTaskLifecycle(this.locks, [id, ...selectedIds, ...(from ? [from.id] : [])]);
      try {
        const targets: Member[] = [];
        for (const targetId of selectedIds) {
          const task = await this.workspaces.lookup(targetId);
          if (!task || !active(task) || task.id === id || binding(task) !== bindings.get(task.id)) throw Error('Target unavailable');
          const currentBinding = binding(task);
          targets.push(state.targets.find(t => t.id === task.id && t.binding === currentBinding)
            ?? {id: task.id, binding:currentBinding, epoch:state.revision + 1});
        }
        if (!this.enabled()) throw Error('MISHU unavailable');
        const task = existing || from ? await this.current(state.source ?? from) : await this.workspaces.createChatConversation(id, 'pi');
        if (!task || task.id !== id || !active(task)) throw Error('Secretary binding changed');
        const isolated = task.workspaceKind !== 'chat' || (task.engine ?? 'pi') !== 'pi';
        if (isolated && (!this.factory.isolatedChat || !this.factory.readHistory)) throw Error('Isolated Chat unavailable');
        let display:HistoryEntry[]|undefined;
        if (from && !existing) {
          if (!this.enabled() || task.runState === 'running' || task.nativeBinding?.state === 'starting') throw Error('Source is busy');
          // A first, idle window may not have a transcript yet. Only accept
          // a verified empty live view or the Host's empty Codex creation.
          const unstarted = isolated && !task.nativeBinding?.id && !task.lastRunStatus && !task.completionId &&
            !task.lastActivityAt && !task.fork && !task.recoveryReceipt && !task.contextReset && !task.takeoverSegments?.length;
          const liveEmpty = await prepareSource(id,unstarted);
          if (unstarted && (liveEmpty ?? (task.engine === 'codex' && task.nativeContextEmpty === true))) display = [];
        }
        for (const target of targets) if (!await this.current(target)) throw Error('Target changed');
        if (from && !await this.current(from)) throw Error('Command source changed');
        const source = state.source ?? {id, binding:binding(task), epoch:state.revision + 1, roleId:isolated ? randomUUID() : undefined};
        const next = {revision:state.revision + 1,source,targets};
        // Allocation, native idle checks and binding reads can outlive the
        // original admission. No await between this check and the transaction.
        if (!this.enabled() || this.store.read().revision !== state.revision) throw Error('MISHU selection unavailable');
        const endWrite = this.workspaces.backupWriterFence?.beginWriter('platform');
        try {this.store.save(next, operationId, !receipt && (existing || from) ? fingerprint : undefined, display);}
        finally {endWrite?.();}
        this.watchdog.refresh(next);
        await this.withdrawPending(next);
        await this.assignments.clearRevoked(state);
        await this.inquiries.clearRevoked(state.targets);
      } finally {release();}
      return this.openRoster();
    });
  }

  revokeConversation(id: string) {
    return this.serial(async () => {
      this.choices.revoke(id);
      const state = this.store.read();
      if (state.source?.id !== id && !state.targets.some(t => t.id === id) &&
          this.store.pendingSource(state.revision) !== id) return;
      const next: Selection = {revision: state.revision + 1, targets: []};
      if (state.source?.id !== id) {
        next.source = state.source;
        next.targets = state.targets.filter(t => t.id !== id);
      }
      this.store.save(next);
      this.watchdog.refresh(next);
      await this.assignments.clearRevoked(state);
      if (!next.source) {this.capability = undefined; this.wechat.stop();}
      await this.inquiries.clearRevoked(state.targets);
      await this.withdrawPending(next);
    });
  }

  async configuration(id: string, url: string, roleId?:string) {
    const state = this.store.read();
    if (state.source?.id !== id || state.source.roleId !== roleId || await this.secretaryId(state) !== id) return;
    if (!this.enabled() || this.store.read().revision !== state.revision) return;
    if (this.capability?.source.binding !== state.source.binding || this.capability.source.roleId !== roleId)
      this.capability = {source: state.source, token: randomBytes(32).toString('hex')};
    return this.runtimeSettings(url,this.capability.token,state.source.engine ?? 'pi');
  }

  private runtimeSettings(url:string, token:string, engine:'pi'|'codex') {
    if (engine === 'codex') return {extensions:[],env:{} as Record<string,string>};
    return {extensions: [this.plugin.root], env: {
      PI_COFFEE_MISHU_PROTOCOL: '1', PI_COFFEE_MISHU_URL: url, PI_COFFEE_MISHU_TOKEN: token,
    }};
  }

  // Invoked by the restricted adapter immediately before turn/start. Only
  // the original foreground question can claim a read, once per user turn.
  async foreground(roleId:string, question:string) {
    const cap = this.capability, turn = this.turn;
    if (!cap || cap.source.engine !== 'codex' || cap.source.roleId !== roleId ||
        !turn || turn.question !== question || turn.session.peerDispatchRun !== turn.requestId) throw Error('Stale secretary turn');
    const status = await this.runtime(cap.token,{schemaVersion:1,action:'status'});
    if (!('targets' in status)) throw Error('Missing secretary status');
    const core = this.plugin.core;
    const action = core.isRosterRequest(question) ? undefined : core.resolveAssignment(status.targets,question) ? 'assignment'
      : core.resolveProgressQuestion(status.targets,question) ? 'progress' : undefined;
    const reading = action ? await this.runtime(cap.token,{schemaVersion:1,action,question}).catch(()=>undefined) : undefined;
    if (!this.enabled() || this.turn !== turn || this.capability !== cap || this.store.read().revision !== turn.revision ||
        turn.session.peerDispatchRun !== turn.requestId || this.locks.has(cap.source.id)) throw Error('Secretary access changed');
    return core.foregroundContext({...status,revision:turn.revision},question,reading);
  }

  accepts(token: string) {
    return !!token && this.capability?.source.engine !== 'codex' && this.capability?.token === token;
  }

  // Capture the Browser's scope without replacing the turn that is still
  // running. Only the Host queue can invoke this after reserving the prompt.
  async queuedQuestion(session:HostSession, requestId:string, question:string, timeZone?:string) {
    const cap = this.capability;
    if (!cap || cap.source.id !== session.id || !this.enabled() || this.locks.has(session.id) ||
        automatedConversationRequest(requestId) || requestId.startsWith('web-sshme-') || isWechatRequest(requestId)) return;
    const state = this.store.read(), {source,revision} = state;
    if (source?.binding !== cap.source.binding || source.roleId !== cap.source.roleId) return;
    const askedAt = new Date().toISOString();
    const action = (await this.queuedActions([question],state,timeZone)).get(question);
    if (!action) return;
    const progress = progressScope(action.member);
    return () => {
      if (!this.enabled() || this.capability !== cap || this.locks.has(session.id)) return;
      const current = this.store.read();
      if (current.revision !== revision && ((!progress && !continuesAfterWatchEdit(action.actionScope)) ||
          !this.store.spansWatchEdits(revision,current.revision,progress))) return;
      this.beginQuestion(session,requestId,question,timeZone,{askedAt,progress,actionScope:action.actionScope});
    };
  }

  // Called only for a direct, plain Browser or paired prompt after durable command
  // admission. The existing Host index prevents replay across process restarts.
  beginQuestion(session: HostSession, requestId: string, question: string, timeZone?: string,
    queued?:QueuedQuestion) {
    if (!this.enabled() || session.id !== this.capability?.source.id || session.peerDispatchRun !== requestId ||
        requestId.startsWith('web-sshme-') || isWechatRequest(requestId) && !this.wechat.permits(session.id,requestId,question)) return;
    this.turn = {session, requestId, question, askedAt:queued?.askedAt ?? new Date().toISOString(),
      queued, revision: this.store.read().revision, timeZone};
  }

  // Stop can be acknowledged before the adapter emits its terminal event.
  // Fence this exact direct lookup now so a restart cannot revive it.
  stopProgress(session:HostSession) {
    const turn=this.turn;
    if (turn?.progress && turn.session===session && turn.requestId===session.currentRequestId)
      this.endQuestion(session.id,turn.requestId,false);
  }

  endQuestion(id: string, requestId: string, settled:boolean) {
    const turn = this.turn?.requestId === requestId && this.turn.session.id === id ? this.turn : undefined;
    if (isWechatRequest(requestId)) {
      const core = this.plugin.core;
      const notice = turn && core.interventionNotice(turn.intervention);
      const answer = turn && (turn.phoneAnswer ?? (notice ? {report:notice} :
        core.wechatDecisionClarification(turn.question)));
      this.wechat.finish(id,requestId,settled,turn?.target,answer);
    }
    if (!turn) return;
    this.turn = undefined;
    this.inquiries.foregroundEnded(id,requestId,settled);
    if(turn.handoffRole){
      const release=this.workspaces.backupWriterFence?.beginWriter('platform');
      try {this.store.endHandoff(turn.handoffRole,requestId,settled);}
      finally {release?.();}
    }
  }

  private matchesQueued(turn:NonNullable<MishuRoster['turn']>, proof:string|null) {
    if (!turn.queued) return true;
    if (turn.queued.refused || this.turn !== turn || turn.session.peerDispatchRun !== turn.requestId) return false;
    if (proof && proof === turn.queued.actionScope) return true;
    turn.queued.refused = true;
    const message = this.plugin.core.queuedActionRefusal();
    if (isWechatRequest(turn.requestId)) turn.phoneAnswer = message;
    else turn.session.announce({type:'extension_ui_request',method:'notify',notifyType:'warning',message});
    return false;
  }

  private memoryAction(rows:DirectoryRow[],source:Secretary,targets:Member[],text:string) {
    const command = this.plugin.core.taskMemoryInstruction(rows,text);
    const target = selectedMember(targets,rows,command?.id);
    const identity = progressScope(target);
    const actionScope = identity && actionProof('memory',source,text,identity,command);
    return {command,target,actionScope};
  }

  private rosterAction(directory:DirectoryRow[],source:Secretary,targets:Member[],text:string) {
    const rows = directory.filter(row=>row.id!==source.id && validId(row.id));
    const command = this.plugin.core.resolveRosterRequest(rows,text);
    const ids = command?.action === 'choose' ? command.ids :
      command && 'id' in command ? [command.id] : [];
    // A proposed addition may not be a member yet. Bind the exact directory
    // row (or the entire choice set), without granting access to its content.
    const bindings = new Map(rows.map(row=>[row.id,row.binding]));
    const identities = ids.map(id=>[id,bindings.get(id),targets.find(t=>t.id===id)?.epoch]);
    const actionScope = command && ids.every(id=>bindings.has(id))
      ? actionProof('roster',source,text,command.action,identities) : null;
    return {rows,command,actionScope};
  }

  private supervisionAction(rows:DirectoryRow[],source:Secretary,targets:Member[],text:string,timeZone?:string) {
    const core = this.plugin.core, selected = targets.map(t=>t.id);
    // The phone reference already authenticates a single wait and plan.
    // Its live pairing, window and wait are checked again before the edit.
    const reference = core.wechatDecisionReference(text);
    if (reference) return {reference,actionScope:actionProof('reference',source,text,reference)};
    const command = core.resolveIntervention(rows,selected,text) ?? core.watchInstruction(rows,selected,text,
      {now:Date.now(),timeZone:timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone});
    const target = selectedMember(targets,rows,command?.id);
    const identity = progressScope(target);
    if (!command || !identity) return {actionScope:null};
    // The original text and zone own a relative duration. A fresh wall
    // clock reading at delivery does not identify a different instruction.
    const intent = command.action === 'watch' ? {...command,until:undefined} : command;
    const plan = command.action === 'allow' ? target?.watch : undefined;
    return {command,actionScope:actionProof(command.action,source,text,identity,intent,plan)};
  }

  private assignmentAction(source:Secretary,target:Member|undefined,revision:number,text:string,
      instruction:NonNullable<ReturnType<MishuCore['resolveAssignment']>>) {
    const identity = progressScope(target);
    if (instruction.action !== 'revoke') return {actionScope:actionProof('assignment',source,text,identity,instruction)};
    // Only an existing, unsent grant can be withdrawn across watch edits.
    // Preserve a missing receipt too, so no later grant can take its place.
    const grant = identity && target ? this.assignments.latest(source,target,revision) : undefined;
    const withdrawal = grant?.id ?? null;
    return {withdrawal,actionScope:actionProof(grant?.pending ? 'revoke' : 'assignment',source,text,identity,instruction,withdrawal)};
  }

  // Names can move between tasks without a roster revision. Resolve one
  // account directory per batch, without consulting any target's history.
  private async queuedActions(texts:Iterable<string>, {source,targets,revision}:Selection, timeZone?:string) {
    const core = this.plugin.core;
    const results = new Map<string,QueuedAction>();
    const questions = [...texts];
    if (!source || !questions.length) return results;
    const directory = await this.directory('match-title');
    const rows = directory.filter(row=>row.id!==source.id);
    for (const text of questions) {
      if (core.isRosterRequest(text)) {
        const {actionScope} = this.rosterAction(directory,source,targets,text);
        results.set(text,{actionScope});
        continue;
      }
      if (core.isTaskMemoryTurn(text)) {
        const {actionScope} = this.memoryAction(directory,source,targets,text);
        results.set(text,{actionScope});
        continue;
      }
      const survey = core.surveyIntent(text);
      if (survey) {
        results.set(text,{actionScope:surveyProof(source,targets,text,survey)});
        continue;
      }
      const instruction = core.resolveAssignment(rows,text);
      if (instruction) {
        const target = selectedMember(targets,rows,instruction.id);
        const {actionScope} = this.assignmentAction(source,target,revision,text,instruction);
        results.set(text,{actionScope,
          ...(!progressScope(target) && {refusal:core.wechatReplyNotice({kind:'unselected',question:text})})});
        continue;
      }
      if (core.isSupervisionRequest(text)) {
        const {actionScope} = this.supervisionAction(directory,source,targets,text,timeZone);
        results.set(text,{actionScope});
        continue;
      }
      results.set(text,{actionScope:actionProof('message',source,text)});
      if (!core.isProgressQuestion(text)) continue;
      const id = core.resolveProgressQuestion(rows,text);
      const row = rows.find(entry=>entry.id===id);
      if (!row) continue;
      const member = selectedMember(targets,rows,row.id);
      const actionScope = actionProof('progress',source,text,progressScope(member));
      if (!member) results.set(text,{actionScope,refusal:core.wechatReplyNotice({kind:'unselected',question:text})});
      else results.set(text,{actionScope,member});
    }
    return results;
  }

  // References name one live wait. They carry no permission and cannot
  // survive an account restart, pairing/window change, new run or edit.
  private phoneDecision(member:Member, requestId:string, revision:number) {
    const stop = this.watchdog.decision(member);
    if (!stop) return;
    const {current,...brief} = stop;
    const scope = this.wechat.decisionScope(requestId);
    const problem = this.plugin.core.wechatDecisionProblem(brief.detail);
    if (!current || !scope || !problem) return {brief};
    const reference = createHmac('sha256',this.menuKey).update(JSON.stringify(['phone-decision',
      scope,revision,member.id,member.binding,member.epoch,current,brief.plan,problem])).digest('hex').slice(0,12);
    return {brief,reference,problem};
  }

  private referencedGrant(state:Selection,requestId:string,reference:string) {
    const matches = state.targets.flatMap(member=>{
      const stop = this.phoneDecision(member,requestId,state.revision);
      return stop?.reference === reference && stop.problem ? [{action:'allow' as const,id:member.id,problem:stop.problem}] : [];
    });
    if (matches.length === 1) return matches[0];
  }

  // Only the Host's original, durably admitted user prompt can edit a style.
  // Runtime status is read-only. Neither target output nor provider calls enter here.
  async prepareExpression(id: string, requestId: string, text: string) {
    const turn = this.turn, cap = this.capability;
    if (!turn || !cap || id !== cap.source.id || turn.session.id !== id ||
        turn.requestId !== requestId || turn.question !== text ||
        isWechatRequest(requestId) && !this.wechat.permits(id,requestId,text)) return;
    const state = this.store.read();
    if (state.source?.binding !== cap.source.binding || await this.secretaryId(state) !== id ||
        !this.enabled() || this.turn !== turn || turn.session.peerDispatchRun !== requestId || this.capability !== cap ||
        this.store.read().revision !== turn.revision || this.locks.has(id) ||
        isWechatRequest(requestId) && !this.wechat.permits(id,requestId,text)) return;
    const profile = this.store.expression(id);
    const style = this.plugin.core.expressionForTurn(profile.value, text);
    if (style.changed) {
      const release = this.workspaces.backupWriterFence?.beginWriter('platform');
      try {this.store.saveExpression(id, profile.version, style.saved);}
      finally {release?.();}
    }
    turn.expression = style.current;
    if (this.plugin.core.isRosterRequest(text)) return this.serial(async () => {
      const {command,rows,actionScope} = this.rosterAction(await this.directory('match-title'),cap.source,state.targets,text);
      if (!this.matchesQueued(turn,actionScope)) return;
      const channel = isWechatRequest(requestId) ? this.wechat.choiceChannel(requestId) : 'web';
      const active = () => this.enabled() && this.turn === turn && this.capability === cap &&
        turn.session.peerDispatchRun === requestId && this.store.read().revision === state.revision &&
        (!isWechatRequest(requestId) || this.wechat.permits(id,requestId,text));
      if (!command || !channel || await this.secretaryId(state) !== id || !active() || this.locks.has(id)) return;
      const {row,receipt,original} = this.choices.resolve(command,{channel,requestId,text,revision:state.revision},rows);
      if (!row) {turn.addition = receipt; return;}
      const member = state.targets.find(t => t.id === row.id);
      if (member || this.locks.has(row.id)) {
        turn.addition = member?.binding === row.binding ? {state:'existing',id:row.id} : {state:'expired'};
        return;
      }
      if (!this.plugin.core.validSelection([...state.targets.map(t => t.id),row.id])) {
        turn.addition = {state:'full'};
        return;
      }
      const target = {id:row.id, binding:row.binding, epoch:state.revision+1};
      const release = holdTaskLifecycle(this.locks,[id,target.id]);
      try {
        if (!await this.current(target) || await this.secretaryId(state) !== id || !active()) return;
        const next = {...state,revision:state.revision+1,targets:[...state.targets,target]};
        const endWrite = this.workspaces.backupWriterFence?.beginWriter('platform');
        try {
          this.store.save(next,'add:'+digest([id,requestId]),digest([text,target,original]),undefined,
            {action:'add',id:row.id,requestId,text,binding:row.binding,original});
          this.watchdog.refresh(next);
          this.wechat.committedEdit(requestId,next.revision);
          turn.revision = next.revision;
          turn.target = target;
          turn.addition = receipt;
        } finally {endWrite?.();}
      } finally {release();}
    });
    if (this.plugin.core.isTaskMemoryTurn(text)) return this.serial(async () => {
      const {command,target,actionScope} = this.memoryAction(await this.directory('match-title'),cap.source,state.targets,text);
      if (!this.matchesQueued(turn,actionScope) || !command || !target) return;
      const check = async () => {
        if (!await this.current(target) || await this.secretaryId(state) !== id ||
            this.locks.has(id) || this.locks.has(target.id) || !this.enabled() || this.turn !== turn ||
            turn.session.peerDispatchRun !== requestId || this.capability !== cap ||
            this.store.read().revision !== turn.revision ||
            isWechatRequest(requestId) && !this.wechat.permits(id,requestId,text)) throw Error('Task memory access changed');
      };
      await check();
      turn.target = target;
      try {
        turn.memory = await this.memory.apply({source:cap.source, target, revision:state.revision, requestId}, command, check);
      } catch { /* Storage failure conveys neither a fact nor a successful save. */ }
    });
    const survey=this.plugin.core.surveyIntent(text);
    if (survey) {
      if (!this.matchesQueued(turn,surveyProof(cap.source,state.targets,text,survey))) return;
      const phone=isWechatRequest(requestId) && survey.action==='review' ? this.wechat.review(id,requestId,text) : undefined;
      const req={source:cap.source,requestId,original:text,askedAt:turn.askedAt,
        ...phone,active:()=>this.turn===turn && this.capability===cap && turn.session.peerDispatchRun===requestId &&
          (!isWechatRequest(requestId) || (phone ? phone.active() : this.wechat.permits(id,requestId,text)))};
      const report=survey.action==='review'
        ? await this.surveys.review(req,state,await this.directory('display'))
        : await this.surveys.control(req,survey.token,survey.action);
      if (isWechatRequest(requestId)) {
        if (typeof report==='string') turn.phoneAnswer=report;
        else if (report && !report.rows.length) turn.phoneAnswer=report.text;
        else if (!report && survey.action!=='review') turn.phoneAnswer=this.plugin.core.surveyNotice({kind:'unavailable'});
      }
      if (report) {
        turn.survey=typeof report==='string'||report.rows.length?'posted':'empty';
        turn.revision=this.store.read().revision;
      }
      return;
    }
    if (this.plugin.core.isSupervisionRequest(text)) await this.serial(async () => {
      const rows = await this.directory('match-title');
      if (this.plugin.core.resolveAssignment(rows,text)) return;
      const action = this.supervisionAction(rows,cap.source,state.targets,text,turn.timeZone);
      if (!this.matchesQueued(turn,action.actionScope)) return;
      const reference = isWechatRequest(requestId) && action.reference;
      if (reference) turn.intervention = 'expired';
      const command = reference ? this.referencedGrant(state,requestId,reference) : action.command;
      if (!command) return;
      const target = state.targets.find(t => t.id === command.id);
      const row = rows.find(t => t.id === command.id && t.binding === target?.binding);
      if (!target || !row || !await this.current(target) || await this.secretaryId(state) !== id ||
          this.locks.has(id) || this.locks.has(row.id) || !this.enabled() || this.turn !== turn ||
          turn.session.peerDispatchRun !== requestId || this.capability !== cap ||
          this.store.read().revision !== state.revision ||
          isWechatRequest(requestId) && !this.wechat.permits(id,requestId,text)) return;
      const previous = activeWatch(target.watch) ? target.watch : undefined;
      if (command.action === 'watch' && command.completion && !command.objective) {
        const task = await this.current(target);
        if (!task) return;
        command.objective = await existingObjective(task,this.factory);
        if (!await this.current(target) || await this.secretaryId(state) !== id ||
            this.locks.has(id) || this.locks.has(row.id) || !this.enabled() || this.turn !== turn ||
            turn.session.peerDispatchRun !== requestId || this.capability !== cap ||
            this.store.read().revision !== state.revision ||
            isWechatRequest(requestId) && !this.wechat.permits(id,requestId,text)) return;
      }
      if (command.action === 'allow' || command.action === 'revoke') {
        // Native starts can race directory reads. Check again immediately
        // before the synchronous save so an old answer cannot arm a new run.
        if (reference && this.phoneDecision(target,requestId,state.revision)?.reference !== reference) return;
        turn.intervention = 'refused';
        if (!previous || !editPermit(previous,command,requestId,text,state.revision+1)) return;
      } else if (!setWatch(target,displayTitle(row.title),command)) {
        // Report the requested state without changing the revision for
        // an already active watch or an already stopped task.
        turn.target = target;
        turn.watch = command.action;
        return;
      }
      const release = this.workspaces.backupWriterFence?.beginWriter('platform');
      try {
        state.revision++;
        this.store.save(state, undefined, undefined, undefined, {...command, requestId, text, watchId: (previous ?? target.watch)?.id});
        this.wechat.committedEdit(requestId,state.revision);
        turn.target = target;
        this.watchdog.refresh(state);
        turn.revision = state.revision;
        if (command.action === 'watch' || command.action === 'stop') turn.watch = command.action;
        if (command.action === 'allow') turn.intervention = this.watchdog.approved(target.id) ? 'attempt' : 'armed';
        if (command.action === 'revoke') turn.intervention = 'revoked';
      } finally {release?.();}
    });
  }

  async runtime(token: string, input: Record<string, unknown>) {
    const cap = this.capability;
    const state = this.store.read();
    if (!this.enabled() || !cap || cap.token !== token || state.source?.binding !== cap.source.binding || state.source.roleId !== cap.source.roleId ||
        await this.secretaryId(state) !== cap.source.id || input.schemaVersion !== 1 ||
        !['status', 'progress', 'assignment'].includes(String(input.action)) ||
        Object.keys(input).some(key => !['action', 'schemaVersion'].includes(key) &&
          !((input.action === 'progress' || input.action === 'assignment') && key === 'question'))) throw Error('Invalid MISHU request');
    const current = () => this.enabled() && this.capability === cap && this.store.read().revision === state.revision &&
      (!this.turn || !isWechatRequest(this.turn.requestId) || this.wechat.permits(cap.source.id,this.turn.requestId,this.turn.question));
    const rows = (await this.directory('match-title')).filter(t => t.id !== cap.source.id);
    if (!current()) throw Error('Selection changed');
    const selected = state.targets.flatMap(member => {
      const target = rows.find(row => row.id === member.id && row.binding === member.binding);
      return target ? [{id: target.id, title: target.title}] : [];
    });
    const targets = selected.map(({id,title})=>({id,title:displayTitle(title)}));
    const result = {schemaVersion: 1, revision: state.revision};
    if (input.action === 'status') {
      const direct = this.turn;
      const expression = direct && direct.revision === state.revision && direct.session.peerDispatchRun === direct.requestId
        ? direct.expression : undefined;
      const watch = direct?.revision === state.revision && direct.session.peerDispatchRun === direct.requestId ? direct.watch : undefined;
      const memory = direct?.revision === state.revision && direct.session.peerDispatchRun === direct.requestId &&
        direct.target && targets.some(t => t.id === direct.target!.id) &&
        !this.locks.has(direct.target.id) && !this.locks.has(cap.source.id) ? direct.memory : undefined;
      const survey = direct?.revision === state.revision && direct.session.peerDispatchRun === direct.requestId ? direct.survey : undefined;
      const addition = direct?.revision === state.revision && direct.session.peerDispatchRun === direct.requestId &&
        direct.addition && !this.locks.has(cap.source.id) ? {...direct.addition,revision:state.revision} : undefined;
      const intervention = direct?.revision === state.revision && direct.session.peerDispatchRun === direct.requestId ? direct.intervention : undefined;
      const identities = direct?.revision === state.revision && direct.session.peerDispatchRun === direct.requestId &&
        !addition ? selected.map(row=>promptIdentity(row,direct.question)) : targets;
      return {...result, selected: true, enabled: true, targets:identities, expression, watch, survey, intervention, memory, addition};
    }

    const turn = this.turn, core = this.plugin.core;
    if(turn?.handoffRole && turn.selectedHandoff && input.action==='progress' &&
       turn.handoffRole===cap.source.roleId && turn.question===input.question && turn.revision===state.revision &&
       turn.session.peerDispatchRun===turn.requestId && turn.target && !this.locks.has(turn.target.id) &&
       !this.locks.has(cap.source.id)){
      const target=targets.find(t=>t.id===turn.target!.id);
      const row=this.store.handoff(cap.source,turn.target,state.revision);
      if(target && row?.status==='pending' && row.request===turn.requestId)
        return {...result,target,entries:[],handoff:turn.selectedHandoff};
      throw Error('Handoff changed');
    }
    if (!turn || turn.queued?.refused || turn.target || turn.survey || turn.intervention || core.isRosterRequest(turn.question) ||
        turn.revision !== state.revision || turn.question !== input.question ||
        turn.session.peerDispatchRun !== turn.requestId) throw Error('No matching foreground question');
    const instruction = core.resolveAssignment(rows, turn.question);
    if ((input.action === 'assignment') !== !!instruction) throw Error('Mismatched user intent');
    const id = instruction?.id ?? core.resolveProgressQuestion(rows, turn.question);
    if (!id || core.progressTarget(targets.map(row => row.id), id) !== id) throw Error('Target not selected');
    const member = state.targets.find(t => t.id === id);
    if (!member || isWechatRequest(turn.requestId) && !this.wechat.matchesQuestion(turn.requestId,member,input.action))
      throw Error('Target missing');
    let withdrawal:string|null|undefined;
    if (turn.queued) {
      const identity = progressScope(member);
      const assignment = instruction && this.assignmentAction(cap.source,member,state.revision,turn.question,instruction);
      const scope = assignment?.actionScope ?? actionProof('progress',cap.source,turn.question,identity);
      if (!this.matchesQueued(turn,scope) || !identity || !instruction && turn.queued.progress !== identity)
        throw Error('Queued target or instruction changed');
      withdrawal = assignment?.withdrawal;
    }
    turn.target = member;
    const check = async () => {
      const task = await this.current(member);
      if (!task || await this.secretaryId(state) !== cap.source.id || !current() ||
          this.turn !== turn || turn.session.peerDispatchRun !== turn.requestId ||
          this.locks.has(id) || this.locks.has(cap.source.id)) throw Error('Question expired');
      return task;
    };
    const task = await check();
    if (instruction) {
      const auth = {source: cap.source, target: member, revision: state.revision,
        requestId: turn.requestId, original: turn.question};
      const receipt = instruction.action === 'dispatch'
        ? await this.assignments.dispatch({...auth, work: instruction.work,
          ...(instruction.goal && {goal:{title:targets.find(t=>t.id===id)!.title}})}, check)
        : await this.assignments.inspect(auth, instruction.action,withdrawal);
      const supervised = instruction.action === 'dispatch' && instruction.goal && turn.revision === state.revision + 1;
      if (supervised) state.revision = turn.revision;
      await check();
      const response = {...result, id, ...receipt,...(supervised && {supervised:true,revision:turn.revision})};
      if (isWechatRequest(turn.requestId)) turn.phoneAnswer = {report:core.assignmentNotice(response,turn.revision,id)};
      return response;
    }
    turn.progress = true;
    const target = targets.find(row => row.id === id)!;
    // Two distinct names may still be indistinguishable on the phone.
    const namesake = isWechatRequest(turn.requestId) && rows.some(row=>row.id!==id &&
      (displayTitle(row.title)===target.title || row.id===target.title));
    const facts = await this.inquiries.observe(task, check);
    if (isWechatRequest(turn.requestId)) {
      await check();
      const stop = this.phoneDecision(member,turn.requestId,turn.revision);
      // A fresh statement from an idle on-demand conversation can explain
      // a stop. It cannot supply the missing plan or a right to intervene.
      const latest = facts.entries.at(-1);
      const brief = stop?.brief ?? (!facts.gap && latest?.role === 'assistant' &&
        this.inquiries.status(task) === 'idle' && core.wechatDecisionProblem(latest.text)
        ? {reason:'text' as const,detail:latest.text} : undefined);
      if (brief) {
        const taskName = {id,title:clean(target.title)};
        const readOnly = core.wechatDecisionBrief(taskName,{...brief,namesake});
        const reference = namesake ? stop?.reference : undefined;
        const report = reference ? core.wechatDecisionBrief(taskName,{...brief,namesake,reference}) : readOnly;
        const waitId = this.watchdog.waitId(member);
        turn.phoneAnswer = {report,stop:{waitId,revision:turn.revision,readOnly}};
        if (waitId) this.wechat.confirmRead(turn.requestId,member);
        return {...result,target,...facts};
      }
    }
    // Only a real, directly addressed user read can claim a lightweight
    // handoff. Neither a status query nor a background inquiry can claim it.
    if(cap.source.roleId && core.receiptHandoff && !turn.queued && !isWechatRequest(turn.requestId)){
      await check();
      const row=this.store.handoff(cap.source,member,state.revision);
      if(row && row.status!=='consumed'){
        const fingerprint=digest([cap.source.roleId,state.revision,id,row.assignment,turn.question]);
        if(row.request===turn.requestId && row.fingerprint!==fingerprint)throw Error('Request conflict');
        const gap={...result,target,entries:[],gap:'unknown'};
        if(row.status!=='ready' || !row.nativeRunId || !['accepted','running','settled'].includes(String(row.state)))return gap;
        const assignment=String(row.assignment);
        const scope={source:cap.source.id,target:id,binding:member.binding,membership:member.epoch??0,revision:state.revision,assignment};
        const db=this.store.assignmentStorage();
        const steps=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='assignment_steps' AND type='table'").get() ?
          db.prepare("SELECT seq,at,state FROM assignment_steps WHERE assignmentId=? AND verifiedRun=1 ORDER BY seq DESC LIMIT 24")
            .all(assignment).reverse():[];
        const replies=await this.assignments.handoffEvidence(task,String(row.nativeRunId));
        await check();
        const live=this.store.handoff(cap.source,member,state.revision);
        if(!live||live.status!=='ready'||live.assignment!==assignment||live.nativeRunId!==row.nativeRunId)return gap;
        const original=clean(String(row.original)),work=clean(String(row.work));
        const restrictions=String(row.requestId).startsWith('project-')?[original.split('\n',1)[0]]:[];
        const lines=steps.map(s=>({id:assignment+'-'+s.seq,at:String(s.at),role:'assistant' as const,text:'委托状态 '+String(s.state)}));
        for(const entry of replies) {
          const text=clean(entry.text);
          if(!entry.id||!text.trim())continue;
          const match=facts.entries.find(e=>e.role==='assistant'&&e.text===text);
          lines.push({id:entry.id,at:match?.at??'',role:'assistant',text});
        }
        const packet=core.receiptHandoff(scope,{...scope,original,work,restrictions},lines,turn.requestId,[]);
        if(!packet)return gap;
        const handoff=JSON.stringify(packet);
        const release=this.workspaces.backupWriterFence?.beginWriter('platform');
        try{
          this.store.bindHandoff(cap.source.roleId,id,state.revision,assignment,turn.requestId,fingerprint,digest(handoff));
          turn.handoffRole=cap.source.roleId;
          turn.selectedHandoff=handoff;
        }finally{release?.();}
        return {...result,target,entries:[],handoff};
      }
    }
    const contact = facts.gap && facts.gap !== "unknown" ? await this.inquiries.ask({source:cap.source,direct:true,
      target:member, title:target.title, requestId:turn.requestId, original:turn.question}, check) : undefined;
    await check();
    if (isWechatRequest(turn.requestId)) {
      // Bind the direct answer to this reading even when a replacement
      // engine overlooks its context. Keep the compact form for a simple
      // named result. Gaps and namesakes need the attributed, ID-bound form.
      turn.phoneAnswer = core.wechatProgressReply({...facts,id,title:clean(target.title),engine:task.engine??'pi',
        watching:activeWatch(member.watch),status:this.inquiries.status(task),contact},namesake);
      if (facts.gap!=='unknown') this.wechat.confirmRead(turn.requestId,member);
    }
    return {...result, target, ...facts, contact};
  }

  async close() {
    this.wechat.stop();
    this.capability = undefined;
    this.turn = undefined;
    await this.tail;
    await this.surveys.close();
    await this.inquiries.close();
    await this.watchdog.close();
    this.store.close();
  }
}
