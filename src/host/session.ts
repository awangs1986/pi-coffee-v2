import {releasing,requireIdleExecution, type ExecutorRelease, type ExecutorReplacement, type HandoffContext, type HandoffResult} from './executor-handoff.js';
import type {BusinessLease} from './business-controller.js';
import {BackgroundRuns} from './background-runs.js';
import {automatedConversationRequest} from '../shared/conversation-relay.js';
import {remoteInput} from '../shared/runner-input.js';
import {bindTestRequest,openTestDirectory,type AdministratorTestRequest} from './administrator-test.js';
import {RecentHistoryPager} from './recent-history.js';
import {QueueStore} from './queue-store.js';
import {runLifecycle} from '../shared/run-lifecycle.js';
import {InputQueue} from "./input-queue.js";
import { createHash, randomUUID } from "node:crypto";
import { subagentThinkingLevel } from "../shared/protocol.js";
import {DeliveryCancelledError,type GoalCapability,type NativeGoal,type NativeRun} from './agent-adapter.js';
import type {
  ClientFrame,
  CommandInfo,
  ExtensionInfo,
  EventResume,
  ImageInput,
  JsonValue,
  ServerFrame,
  SessionState,
  SubagentDetail,
  SessionStats,
  SessionSummary,
  UiResponse,
} from "../shared/protocol.js";
import type { AgentSessionListing as PiSessionListing, AgentHistory as PiHistory, AgentModels as PiModels, AgentSessionFactory as PiSessionFactory, AgentSession as PiSession } from "./agent-adapter.js";

export class ControlUncertainError extends Error {}

interface ControlReceipt {
  operation:'ui_response'|'abort';
  controlEpoch:string;
  dialogCursor?:number;
  state:'pending'|'confirmed'|'uncertain';
}

export interface SessionSink {
  send(frame: ServerFrame): void;
}

export interface HostSessionOptions {
  writesBlocked?:()=>boolean;
  historyPageEntries?:()=>number;
  acquireBusiness?:(id:string,imageCount:number)=>Promise<BusinessLease>;
  historyReadScope?:symbol;
  queueStore?:QueueStore;
  completionForHistory?:(id:string)=>Promise<string|null>;
  turnInstructions?:(id:string)=>Promise<string|undefined>;
  endDelivery?:(id:string)=>void;
  continueDelivery?:(id:string,requestId:string)=>void;
  releaseTemporary?:(id:string,requestId:string)=>void;
  confirmDelivery?:(id:string,requestId:string,queuedTarget?:string)=>Promise<void>;
  queueTarget?:(id:string,requestId?:string)=>Promise<string|undefined>;
  beforeDelivery?:(id:string,text:string,requestId?:string,images?:ImageInput[],steer?:boolean,queuedTarget?:string)=>Promise<boolean|void|NativeGoal>;
  resolveWorkPromptLinks?:(id:string,text:string)=>Promise<import('./gitea-work-links.js').FileLink[]>;
  id?: string;
  factory: PiSessionFactory;
  eventBufferSize?: number;
  /** Stop the Pi process after this long with no browser attached and nothing running. 0 disables. */
  idleTimeoutMs?: number;
  onIdle?: (session: HostSession) => void;
  onHistory?: (id:string,history:PiHistory)=>Promise<void>;
  /** Record each Host-started turn before native delivery, including queued turns. */
  onEvent?: (id:string,event:JsonValue)=>void;
  onCommand?:(id:string,requestId:string,state:"accepted"|"delivering"|"running"|"settled"|"uncertain"|"cancelled",mode?:string,text?:string,inputDigest?:string,sshmeRelation?:string)=>Promise<unknown>;
  onNativePromptAccepted?: (id:string,requestId:string,nativeRunId:string)=>Promise<void>;
  onRun?: (id:string,state:"running"|"interrupted",requestId?:string)=>Promise<void>;
  /** Called when a run starts or settles (the conversation list's running flag / counts change). */
  onLifecycle?: (session: HostSession) => void;
  /**
   * How often to re-read the agent's state while a turn this Host did not
   * start is running (e.g. the VM admin's terminal drives the same Codex
   * thread). No events reach us for such a turn, so its end is polled.
   */
  externalPollMs?: number;
}

export interface SessionOpenResult {
  session: HostSession;
  history: PiHistory;
  completionId?: string|null;
  recentPage?:{olderCursor:string|null;coverage:"recent"};
  replay: ServerFrame[];
  resumedAfter?: number;
  resync?: { oldestCursor: number; newestCursor: number };
}

/**
 * In-process owner of one original Pi session. Durability lives in Pi's own
 * session file in the User VM: this object can be stopped when idle and
 * recreated later without losing the conversation.
 */
export class HostSession {
  async goalCapability():Promise<GoalCapability> {
    const adapter=this.ready();
    return adapter.goalCapability && adapter.startGoal ? adapter.goalCapability() : 'unavailable';
  }
  readRunEvidence(runId?:string){return this.pi?.readRunEvidence?.(runId);}
  readonly id: string;
  private readonly writesBlocked?:()=>boolean;
  private assertWritable(){
    if(this.writesBlocked?.())throw Error('Host maintenance');
  }
  private readonly historyPageEntries?:HostSessionOptions['historyPageEntries'];
  private readonly acquireBusiness?:HostSessionOptions['acquireBusiness'];
  private business?:BusinessLease;
  // A queued follow-up is admitted before ACK. The lease stays in the
  // resident owner, never in the serialized queue or browser projection.
  private readonly queuedBusiness=new Map<string,BusinessLease>();
  private releaseUnusedLeases(){
    if(!this.queuedBusiness.size)return;
    const live=new Set(this.inputs.items.filter(item=>item.status!=='failed').map(item=>item.requestId));
    for(const [id,lease] of this.queuedBusiness){
      if(live.has(id))continue;
      this.queuedBusiness.delete(id);
      lease.release();
    }
  }
  get businessDigest(){ return this.business?.digest; }
  private releaseBusiness() {
    if (!this.stopping && (this.sendingControls.size || this.uncertainControls.size)) return;
    this.business?.release();
    this.business=undefined;
  }
  private readonly inputs:InputQueue;
  private readonly queueStore?:QueueStore;
  private queueLoaded=false;
  private readonly turnInstructions?:HostSessionOptions['turnInstructions'];
  private readonly endDelivery?:HostSessionOptions['endDelivery'];
  private readonly continueDelivery?:HostSessionOptions['continueDelivery'];
  private nativeRun?:NativeRun;
  private admittedGoal?:{goal:symbol;requestId:string};
  private readonly releaseTemporary?:HostSessionOptions['releaseTemporary'];
  private readonly beforeDelivery?:HostSessionOptions['beforeDelivery'];
  private readonly confirmDelivery?:HostSessionOptions['confirmDelivery'];
  private readonly resolveWorkPromptLinks?:HostSessionOptions['resolveWorkPromptLinks'];
  private readonly factory: PiSessionFactory;
  private readonly eventBufferSize: number;
  private readonly idleTimeoutMs: number;
  private readonly onIdle?: (session: HostSession) => void;
  private readonly completionForHistory?:HostSessionOptions["completionForHistory"];
  private readonly onHistory?: (id:string,history:PiHistory)=>Promise<void>;
  private readonly onRun?: HostSessionOptions["onRun"];
  private readonly onEvent?: HostSessionOptions["onEvent"];
  private readonly onCommand?:HostSessionOptions["onCommand"];
  private readonly onNativePromptAccepted?:HostSessionOptions["onNativePromptAccepted"];
  private readonly runCommands=new Set<string>();
  private deliveryGeneration=0;
  // Adapter retirement changes deliveryGeneration itself. A validated Stop
  // or account logout must still fence the Web input across that change.
  private admissionEpoch=0;
  invalidateAdmission(){
    this.admissionEpoch++;
    this.administratorTest?.cancel();
  }
  get commandGeneration():number {return this.deliveryGeneration;}
  assertCommandGeneration(generation:number):void {this.assertDelivery(generation);}
  private assertDelivery(generation:number):void {
    if(generation!==this.deliveryGeneration)throw new DeliveryCancelledError();
    this.assertSupervised();
  }
  private historyExport:Promise<void>=Promise.resolve();
  private recentPager?:RecentHistoryPager;
  private recentOwner?:PiSession;
  private readonly historyReadScope:symbol;
  displayPage(mode:"compact"|"detailed",cursor?:string,viewer?:AbortSignal){
    if(this.stopping)throw Error("history_page_expired");
    const pi=this.ready();
    if(!pi.getHistoryPage||!pi.getHistoryBinding)throw Error("history_page_unavailable");
    if(this.recentOwner!==pi){
      this.recentPager?.close();
      this.recentPager=new RecentHistoryPager(pi,this.historyReadScope,()=>this.lastMessageEndCursor,this.historyPageEntries);
      this.recentOwner=pi;
    }
    return this.recentPager!.page(mode,cursor,viewer);
  }
  displayBinding(){return this.pi?.getHistoryBinding?.();}
  displayContent(token:string){if(!this.recentPager||this.recentOwner!==this.pi)throw Error("history_page_expired");return this.recentPager.content(token);}
  private readonly onLifecycle?: (session: HostSession) => void;
  private readonly sinks = new Set<SessionSink>();
  private readonly events: ServerFrame[] = [];
  private pi?: PiSession;
  // The scoped HostSession owns the native adapter independently of all
  // business connections. Each adapter installation fences earlier controls.
  private workerInstance = randomUUID();
  private executorVersion?: string;
  private replacing = false;
  private writerUnknown = false;
  // Preserve the last identity for a frozen task without closing it twice.
  private adapterReleased = false;
  private ownerEpoch = randomUUID();
  servedBy(digest:string){return this.pi?.executorDigest===digest&&this.execution()?.state==='connected';}
  async launchedWith(release:ExecutorRelease){
    const session=this.pi;
    return !!session&&await session.matchesExecutor?.(release)===true&&session===this.pi&&this.execution()?.state==='connected';
  }
  executorGeneration(){return this.pi?.executorDigest??'initial';}
  execution() {
    const native = this.pi?.executionIdentity?.();
    if (!native) return undefined;
    return {
      ...native, workerInstance: this.workerInstance, version: this.executorVersion,
      ownerEpoch: createHash('sha256').update(JSON.stringify([this.ownerEpoch, native.engine, native.nativeId])).digest('hex'),
      state: this.writerUnknown || this.stopping || !this.started || this.transportLost || this.interrupted
        ? 'unknown' as const : native.state,
      cursor: this.cursor, requestId: this.currentRequestId, businessDigest: this.businessDigest,
    };
  }
  assertSupervised() {
    if (this.writerUnknown || this.replacing || (this.stopping && !this.recoveryPromise) || this.pi?.executionIdentity?.().state === 'unknown') {
      throw Error('Execution supervision unknown');
    }
  }
  assertOwner(expected: string) {
    const live = this.execution();
    if (!live || live.ownerEpoch !== expected || live.state !== 'connected') {
      throw Error('Execution owner unavailable or changed');
    }
  }
  private unsubscribe?: () => void;
  private cursor = 0;
  private streamEpoch = randomUUID();
  get eventEpoch(){return this.streamEpoch;}
  /** Cursor of the latest completed message; everything up to here is in the durable history. */
  private lastMessageEndCursor = 0;
  private state: SessionState = { isStreaming: false, messageCount: 0 };
  private activeRequestId?: string;
  // Private to this HostSession. Neither the queue nor a resumed adapter can hydrate it.
  private administratorTest?:ReturnType<typeof bindTestRequest>;
  private goalChanges=0;
  private compacting = false;
  private handoffAbort?:AbortController;
  /** Extension dialogs awaiting an answer, keyed by request id. */
  private readonly pendingUi = new Map<string, ServerFrame>();
  private readonly answeringUi = new Set<string>();
  private turnToken: string = randomUUID();
  get controlEpoch() { return this.turnToken; }
  private readonly sendingControls = new Set<string>();
  private readonly uncertainControls = new Set<string>();
  private terminalRevision=0;
  private controlRevision = 0;
  controlHandoff() {
    return {revision:this.controlRevision, sending:this.sendingControls.size,
      uncertain:this.uncertainControls.size, dialogs:this.pendingUi.size};
  }
  private readonly controls = new Map<string, {digest: string; result: Promise<{businessDigest?: string}>; receipt:ControlReceipt}>();
  controlReceipt(requestId:string){
    const entry=this.controls.get(requestId);
    return entry?{...entry.receipt}:{state:'unknown' as const};
  }
  private started = false;
  private stopping = false;
  private interrupted = false;
  private transportLost = false;
  private recoveryPromise?: Promise<void>;
  private startPromise?: Promise<void>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  /** A run settled while no browser was attached; cleared when one attaches. */
  private unseenSettle = false;
  private readonly externalPollMs: number;
  private externalTimer?: ReturnType<typeof setTimeout>;

  constructor(options: HostSessionOptions) {
    this.writesBlocked=options.writesBlocked;
    this.historyPageEntries=options.historyPageEntries;
    this.acquireBusiness=options.acquireBusiness;
    this.historyReadScope=options.historyReadScope??Symbol();
    this.endDelivery=options.endDelivery;
    this.continueDelivery=options.continueDelivery;
    this.releaseTemporary=options.releaseTemporary;
    this.confirmDelivery=options.confirmDelivery;
    this.turnInstructions=options.turnInstructions;this.beforeDelivery=options.beforeDelivery;this.queueStore=options.queueStore;
    this.id = options.id ?? randomUUID();
    this.inputs=new InputQueue({writesBlocked:options.writesBlocked,persist:options.queueStore?rows=>options.queueStore!.write(this.id,rows):undefined,busy:()=>this.executionBusy,
      releaseTemporary:requestId=>options.releaseTemporary?.(this.id,requestId),
      pinPromotion:()=>this.pinInsertion(),
      validate:async text=>{await this.ready().validateFollowUp?.(text);},
      target:options.queueTarget?requestId=>options.queueTarget!(this.id,requestId):undefined,
      deliver:async(text,images,promote,queuedRequestId,target,beginPrompt)=>{
        const generation=this.deliveryGeneration;
        const checkPromotion=promote?this.pinInsertion():undefined;
        if(options.queueTarget&&target!==await options.queueTarget(this.id,queuedRequestId)){
          if(queuedRequestId)await this.onCommand?.(this.id,queuedRequestId,'cancelled').catch(()=>undefined);
          throw Error('target_changed');
        }
        this.assertDelivery(generation);
        checkPromotion?.();
        if(this.interrupted||this.compacting||this.contextChanging||this.reportOrigin)throw new SessionBusyError();
        if(promote&&this.singleUseTurn)
          throw new DeliveryCancelledError('本轮仅借用设备一次，后续消息请单独排队。');
        if(promote&&queuedRequestId?.startsWith("mishu-dispatch-"))throw Error("Tracked assignments must remain serial; inspect their task record instead of promoting them");
        if(promote&&this.hasActiveRun){
          try {
            if(queuedRequestId)await this.onCommand?.(this.id,queuedRequestId,"delivering","steer",text);
            this.assertDelivery(generation);
            await this.deliverInsertion(text,images,generation,queuedRequestId,checkPromotion!,target);
          }catch(error){if(queuedRequestId)this.runCommands.delete(queuedRequestId);if(queuedRequestId)void this.onCommand?.(this.id,queuedRequestId,error instanceof DeliveryCancelledError?"cancelled":"uncertain").catch(()=>undefined);throw error;}
          return;
        }
        const requestId=queuedRequestId??randomUUID();await this.preparePrompt(requestId,true,undefined,images?.length??0);this.assertDelivery(generation);await this.prompt(requestId,text,images,target,beginPrompt);
      },changed:()=>{this.releaseUnusedLeases();this.onEvent?.(this.id,{type:"sync_metadata",metadata:{queue:this.inputs.items.map(item=>({id:item.id,revision:item.revision,status:item.status,imageCount:item.imageCount}))}});for(const sink of this.sinks)sink.send(this.queueFrame);this.onLifecycle?.(this);}
    });
    this.factory = options.factory;
    this.resolveWorkPromptLinks=options.resolveWorkPromptLinks;
    this.eventBufferSize = Math.max(1, options.eventBufferSize ?? 256);
    this.idleTimeoutMs = Math.max(0, options.idleTimeoutMs ?? 0);
    this.onIdle = options.onIdle;
    this.completionForHistory=options.completionForHistory;
    this.onHistory=options.onHistory;
    this.onRun=options.onRun;this.onEvent=options.onEvent;this.onCommand=options.onCommand;this.onNativePromptAccepted=options.onNativePromptAccepted;
    this.onLifecycle = options.onLifecycle;
    this.externalPollMs = Math.max(0, options.externalPollMs ?? 3000);
  }

  async start(): Promise<void> {return this.openAdapter(false);}

  private async openAdapter(refreshTools:boolean): Promise<void> {
    this.assertSupervised();
    if (this.interrupted || this.transportLost || refreshTools || this.recoveryPromise) {
      // All views of this Host session must join a single retirement. Keep
      // their sinks attached while replacing only the failed adapter.
      const recovery=this.recoveryPromise??=this.closeAdapter(true).then(async()=>{
        if(refreshTools)await this.factory.resetTaskRuntime?.(this.id);
        this.interrupted=false;
        this.transportLost=false;
      });
      try {await recovery;} finally {if(this.recoveryPromise===recovery)this.recoveryPromise=undefined;}
    }
    if (this.started) return;
    if (this.startPromise) return this.startPromise;
    this.stopping = false;
    this.startPromise = (async () => {
      if(!this.queueLoaded){this.inputs.restore(await this.queueStore?.read(this.id)??[]);this.queueLoaded=true;}
      this.pi = await this.factory.create({ sessionId: this.id });
      this.observeAdapter(this.pi);
      this.executorVersion=this.pi.executorVersion;
      try {
        this.state = await this.pi.getState();
        // Reopening a retired adapter establishes a new control epoch. A
        // failed Stop on the exited process cannot reserve this idle one.
        if(!this.hasActiveRun&&this.uncertainControls.size){
          this.terminalRevision++;
          this.uncertainControls.clear();this.controlRevision++;
        }
        this.started = true;this.inputs.resume();
        this.watchExternalTurn();
      } catch (error) {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        await this.pi.stop();
        this.pi = undefined;
        throw error;
      }
    })();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = undefined;
    }
  }

  async prepare(after?: number,displayMode?:"compact"|"detailed",resume?:EventResume,viewer?:AbortSignal): Promise<SessionOpenResult> {
    await this.start();
    if (!this.pi) throw new Error("Session is not ready");
    if(after!==undefined && after>this.cursor)throw new Error("Future session cursor");
    // Capture a proven completion boundary BEFORE asynchronous export. A completion
    // racing the history RPC requires another read, never an invented watermark.
    let recentPage:SessionOpenResult["recentPage"];let history:PiHistory;let historyCursor:number;let completionId:string|null;let attempts=0;
    do {
      historyCursor=this.lastMessageEndCursor;
      completionId=await this.completionForHistory?.(this.id)??null;
      if(displayMode&&this.pi.getHistoryPage&&this.pi.getHistoryBinding){const page=await this.displayPage(displayMode,undefined,viewer);history=page;recentPage={olderCursor:page.olderCursor,coverage:"recent"};}
      else history=await this.pi.getHistory();
      if(historyCursor===this.lastMessageEndCursor)break;
      if(++attempts>=3)throw new Error("History changed while loading; retry the read");
    } while(true);
    if(!recentPage)await this.exportHistory(history);
    // The durable history already contains every completed message, so the
    // browser only needs the events of the message that is still in flight.
    // A returning browser's `after` cursor can only move that boundary later.
    const oldestCursor = this.events[0]?.type === "event" ? this.events[0].cursor : this.cursor + 1;
    // Never drop deltas for a new adapter, a future or expired cursor, or
    // a message that has since moved into authoritative native history.
    const resumedAfter = resume && resume.eventEpoch===this.eventEpoch && this.state.isStreaming &&
      resume.after>historyCursor && resume.after<=this.cursor && resume.after>=oldestCursor-1
      ? resume.after : undefined;
    const replayFrom = resumedAfter ?? Math.max(after ?? 0, historyCursor);
    const resync = replayFrom < oldestCursor - 1
      ? { oldestCursor, newestCursor: this.cursor }
      : undefined;
    const replay = resync
      ? []
      : this.filterReplay(this.events.filter((frame) => frame.type === "event" && frame.cursor > replayFrom));
    return { session: this, history, completionId, resumedAfter, ...(recentPage?{recentPage}:{}), replay, ...(resync === undefined ? {} : { resync }) };
  }

  attach(sink: SessionSink): void {
    this.sinks.add(sink);
    if (this.unseenSettle) {
      this.unseenSettle = false;
      this.onLifecycle?.(this); // the list's "finished" flag just cleared
    }
    this.clearIdleTimer();
  }

  detach(sink: SessionSink): void {
    this.sinks.delete(sink);
    this.scheduleIdleCheck();
  }

  get currentState(): SessionState {
    const {subagents,subagentsAt:_,...state}=this.state;
    return { ...state, ...publicChildren(subagents), isStreaming: this.hasActiveRun, isCompacting: this.compacting };
  }

  get currentCursor(): number {
    return this.cursor;
  }

  get isStreaming(): boolean {
    return this.state.isStreaming;
  }

  /** Includes the interval between Host admission and the first native event. */
  get hasActiveRun(): boolean {
    return this.state.isStreaming || this.activeRequestId !== undefined;
  }

  get hasSinks(): boolean {
    return this.sinks.size > 0;
  }


  /** What the conversation list should say about this session's need for the user. */
  get attention(): "waiting" | "finished" | undefined {
    if (this.pendingUi.size > 0) return "waiting";
    if (this.unseenSettle) return "finished";
    return undefined;
  }
  /** Internal callback stays outside public queue rows and cannot be edited/steered. */
  enqueueNotification(title:string,deliver:()=>Promise<void>,cancel:()=>Promise<void>){return this.inputs.addInternal('MISHU 汇报：'+title,deliver,cancel);}
  cancelNotification(id:string,requestId?:string){if(this.inputs.cancelInternal(id)&&requestId)void this.onCommand?.(this.id,requestId,'cancelled').catch(()=>undefined);}
  private reportOrigin=false;
  /** Host-controlled run classification; never populated from model fields. */
  setReportOrigin(){if(!this.activeRequestId)throw Error('Report requires reserved command');this.reportOrigin=true;}
  get isReportRun(){return this.reportOrigin;}
  /** Host request currently owning the native run (undefined when idle). */
  get currentRequestId(){return this.activeRequestId;}
  get soleCommand(){
    return this.activeRequestId && this.runCommands.size===1 && this.runCommands.has(this.activeRequestId)
      ? this.activeRequestId : undefined;
  }
  // A duplicate Web request can fail while its accepted original is still
  // waiting in the queue. Never withdraw credentials from that original.
  discardUnacceptedTemporary(requestId:string){
    if(remoteInput(requestId).temporary&&requestId!==this.activeRequestId&&
       !this.inputs.items.some(row=>row.requestId===requestId))this.releaseTemporary?.(this.id,requestId);
  }
  get singleUseTurn(){return !!this.administratorTest||remoteInput(this.activeRequestId).singleUse;}
  get peerDispatchRun():string|undefined {
    if (this.administratorTest || this.reportOrigin || !this.activeRequestId || automatedConversationRequest(this.activeRequestId) ||
        [...this.runCommands].some(automatedConversationRequest)) return;
    return this.activeRequestId;
  }
  private contextChanging=false;
  private get executionBusy(): boolean { return this.writerUnknown || this.replacing || this.contextChanging || this.compacting || this.hasActiveRun || this.sendingControls.size>0 || this.uncertainControls.size>0; }
  get isTransitioning():boolean {return this.replacing||this.writerUnknown||this.contextChanging||this.compacting;}
  get isBusy():boolean {return this.executionBusy||this.inputs.active||this.inputs.items.length>0;}
  // An unsent parked draft owns no running operation. Keep the original
  // busy guard for destructive actions and do not mutate or replay drafts.
  get blocksProjectRoute():boolean {return this.executionBusy||this.inputs.blocksWebPrompt;}
  /** Synchronous queue evidence for the task owner. Does not start a native adapter. */
  queueHandoff(){return this.inputs.handoff();}
  private maintenanceStop?:{epoch:string;requestId:string;finish:(receipt:Promise<unknown>|undefined)=>void};
  maintenanceTurn(){
    const live=this.execution(),background=this.backgroundHandoff(),control=this.controlHandoff();
    const requestId=this.activeRequestId,queue=this.queueHandoff();
    return {id:this.id,epoch:this.controlEpoch,requestId,commands:[...this.runCommands],owner:live?.ownerEpoch,worker:live?.workerInstance,
      native:live?.nativeId,engine:live?.engine,run:this.nativeRun?.id,control:control.revision,
      queue:queue.revision,background:background.revision,
      eligible:Boolean(live?.state==='connected'&&requestId&&this.runCommands.size===1&&this.runCommands.has(requestId)&&
        !this.maintenanceStop&&!this.isTransitioning&&this.state.isStreaming&&!this.state.isCompacting&&
        !this.state.runningSubagents&&!this.state.pendingMessageCount&&background.known&&!background.children&&!background.goal&&
        !control.sending&&!control.uncertain&&!control.dialogs&&this.controls.size<4096&&
        queue.ready&&!queue.pending&&!queue.failed&&!queue.unknown)};
  }
  async saveMaintenanceTurn(save:(history:PiHistory)=>Promise<void>){
    const adapter=this.ready(),cursor=this.lastMessageEndCursor;
    await Promise.all([this.inputs.flush(),this.historyExport]);
    // backgroundState() on Pi sends a real prompt. Read the existing foreground
    // state only; a native Stop is never evidence of final writer retirement.
    const state=await adapter.getState();
    if(!state.isStreaming||state.isCompacting||state.pendingMessageCount||state.runningSubagents)
      throw Error('Maintenance changed');
    const history=await adapter.getHistory();
    if(adapter!==this.pi||this.lastMessageEndCursor!==cursor)throw Error('Maintenance changed');
    await save(history);
    return {digest:createHash('sha256').update(JSON.stringify(history)).digest('hex'),
      current:()=>this.pi===adapter&&this.lastMessageEndCursor===cursor};
  }
  async interruptTurn(turn:ReturnType<HostSession['maintenanceTurn']>){
    const {epoch,requestId,owner}=turn;
    if(!requestId||!owner||!turn.eligible||JSON.stringify(this.maintenanceTurn())!==JSON.stringify(turn))
      throw Error('Maintenance changed');
    let finish!:(receipt:Promise<unknown>|undefined)=>void;
    const terminal=new Promise<{receipt?:Promise<unknown>}>(resolve=>{finish=receipt=>resolve({receipt});});
    await this.control({v:1,type:'abort',controlEpoch:epoch,requestId:randomUUID(),preserveQueue:true},
      ()=>this.assertOwner(owner),()=>{this.maintenanceStop={epoch,requestId,finish};});
    // An interrupt RPC may acknowledge before the native turn has stopped.
    const {receipt}=await terminal;
    if(!receipt)throw Error('Maintenance outcome unknown');
    await receipt;
  }
  withQueueAdmission<T>(operation:()=>Promise<T>){return this.inputs.admitting(operation);}
  get wasInterrupted(): boolean { return this.interrupted; }
  // Native MCP and Pi tools are fixed at launch. Reattach only a
  // status-only client at a proven idle boundary, before admitting input.
  private async restoreToolsWhenIdle(admission:number){
    const adapter=this.pi,token=this.turnToken;
    const idle=()=>this.admissionEpoch===admission&&this.started&&!this.stopping&&!this.interrupted&&!this.transportLost&&
      !this.isBusy&&!this.pendingUi.size&&!this.answeringUi.size&&!this.business&&!this.retirePins&&
      this.pi===adapter&&this.turnToken===token;
    if(!adapter||!idle())return;
    this.assertWritable();
    const state=await adapter.getState().catch(()=>undefined);
    if(!idle()||!state||state.isStreaming||state.isCompacting||state.pendingMessageCount)return;
    const jobs=await this.backgroundState().catch(()=>undefined);
    if(!idle()||!jobs?.known||jobs.active||!adapter.toolsRestored?.())return;
    this.assertWritable();
    this.contextChanging=true;
    try{await this.openAdapter(true);}
    finally{this.contextChanging=false;}
  }
  private bindAdministratorTest(request:AdministratorTestRequest,requestId:string){
    const epoch=this.turnToken,adapter=this.ready(),nativePid=adapter.administratorTestPid?.();
    if(!request.actor||!request.scope||request.signal.aborted||!nativePid||!adapter.promptWithContext||
        !this.testIsExclusive()||this.activeRequestId!==requestId)
      throw new DeliveryCancelledError('本轮无法单独授权 Host 测试，请确认当前 Work 空闲且连接有效。');
    this.administratorTest=bindTestRequest(request,this.id,requestId,epoch,nativePid,()=>{
      // Fence suspended sends too. Never interrupt a later turn, even if Stop fails.
      if(this.turnToken===epoch&&this.activeRequestId===requestId)
        void this.abort(undefined,true).catch(()=>undefined);
    });
  }
  private testIsExclusive(){
    const background=this.backgroundHandoff();
    return background.known&&!background.children&&!background.goal&&!this.goalChanges&&
      !this.pendingUi.size&&!this.answeringUi.size&&!this.state.pendingMessageCount&&!this.state.runningSubagents;
  }
  assertDialogOwner(signal:AbortSignal){
    const test=this.administratorTest;
    if(test&&(test.revoked||test.signal!==signal||signal.aborted||Date.now()>=test.expiresAt))
      throw new DeliveryCancelledError('临时测试只接受发起连接的答复。');
  }
  private endAdministratorTest(){
    this.administratorTest?.revoke();
    this.administratorTest=undefined;
  }

  async preparePrompt(requestId: string,fromQueue=false,inputDigest?:string,imageCount=0,reserved?:(epoch:string)=>void,origin:'internal'|'web'='internal',sshmeRelation?:string,administratorTest?:AdministratorTestRequest): Promise<void> {
    if(administratorTest&&(origin!=='web'||fromQueue||sshmeRelation||automatedConversationRequest(requestId)||
       remoteInput(requestId).sshme||remoteInput(requestId).temporary))
      throw new DeliveryCancelledError('Host 测试只允许管理员直接发送。');
    const admission=this.admissionEpoch;
    if(!fromQueue&&this.transportLost)await this.start();
    else if(!fromQueue&&origin==='web'&&this.pi?.toolsRestored?.())await this.restoreToolsWhenIdle(admission);
    if(!fromQueue&&admission!==this.admissionEpoch)throw new DeliveryCancelledError('Work input cancelled before admission');
    const generation=this.deliveryGeneration;
    this.assertWritable();
    this.reservePrompt(requestId,fromQueue,origin);
    reserved?.(this.turnToken);
    let lease:BusinessLease|undefined;
    try {
      if(administratorTest)this.bindAdministratorTest(administratorTest,requestId);
      if (this.acquireBusiness) {
        if(fromQueue) {
          lease=this.queuedBusiness.get(requestId);
          this.queuedBusiness.delete(requestId);
        }
        lease ??= await this.acquireBusiness(this.id, imageCount);
        this.assertDelivery(generation);
      }
      this.assertWritable();
      if(!fromQueue&&admission!==this.admissionEpoch)throw new DeliveryCancelledError('Work input cancelled before admission');
      if(!fromQueue)await this.onCommand?.(this.id,requestId,"accepted","prompt",undefined,inputDigest,sshmeRelation);
      this.assertDelivery(generation);
      await this.onRun?.(this.id,"running",requestId);
      this.assertDelivery(generation);
      this.business = lease;
    }catch(error){
      lease?.release();
      this.releaseReservation(requestId);
      if(error instanceof DeliveryCancelledError){void this.onCommand?.(this.id,requestId,"cancelled").catch(()=>undefined);if(!this.activeRequestId)void this.onRun?.(this.id,"interrupted").catch(()=>undefined);}
      throw error;
    }
  }


  reservePrompt(requestId: string,fromQueue=false,origin:'internal'|'web'='internal'): void {
    if (this.interrupted) throw new Error("Agent was interrupted. Reopen the conversation before retrying; the previous request was not replayed.");
    if (!this.pi || !this.started) throw new Error("Session is not ready");
    if (this.executionBusy) throw new SessionBusyError();
    if (!fromQueue) {
      // An explicit Web prompt may start alongside parked drafts. Keep
      // maintenance, background dispatch and destructive lifecycle checks strict.
      const direct=origin==='web'&&!automatedConversationRequest(requestId);
      if(direct && this.inputs.needsReconciliation)
        throw Error('旧消息的投递结果不明，请先核对历史并处理待确认的消息。新消息未发送。');
      if(direct ? this.inputs.blocksWebPrompt : this.isBusy)throw new SessionBusyError();
    }
    this.turnToken = randomUUID();
    this.activeRequestId = requestId;
    this.onLifecycle?.(this);
  }

  private releaseReservation(requestId: string): void {
    if (this.activeRequestId !== requestId) return;
    this.endAdministratorTest();
    this.activeRequestId = undefined;
    if (!this.state.isStreaming) this.releaseBusiness();
    this.onLifecycle?.(this);
    this.inputs.wake();
  }

  async prompt(requestId: string, text: string, images?: ImageInput[],queuedTarget?:string,beginPrompt?:()=>void): Promise<void> {
    if (!this.pi || !this.started) throw new Error("Session is not ready");
    if (this.activeRequestId !== requestId) throw new Error("Prompt was not reserved");
    const generation=this.deliveryGeneration;
    const test=this.administratorTest;
    try {
      beginPrompt?.();
      await this.onCommand?.(this.id,requestId,"delivering","prompt",text);this.assertDelivery(generation);this.runCommands.add(requestId);
      if(this.turnInstructions){
        const instruction=await this.turnInstructions(this.id).catch(()=>undefined);
        this.assertDelivery(generation);
        await this.ready().setTurnInstructions?.(instruction).catch(()=>undefined);
        this.assertDelivery(generation);
      }
      const acceptance=await this.deliverBoundPrompt(text,(value,goal,context)=>{
        if(test){
          const adapter=this.ready();
          if(test!==this.administratorTest||test.revoked||test.signal.aborted||test.sessionId!==this.id||
             test.requestId!==requestId||this.activeRequestId!==requestId||test.epoch!==this.turnToken||
             test.expiresAt<=Date.now()||test.directory||!adapter.promptWithContext||!this.testIsExclusive()||
             test.nativePid!==adapter.administratorTestPid?.()||goal||context?.kind==='assistance'||value.trimStart().startsWith('/'))
            throw new DeliveryCancelledError('本轮 Host 测试授权已失效。');
          test.directory=openTestDirectory(test.nativePid,test.expiresAt,this.factory.administratorTestCodex?.());
          return adapter.promptWithContext(value,images,{...test.directory.context,links:context?.links});
        }
        if (goal) {
          const adapter = this.ready();
          if (!adapter.startGoal || requestId!==goal.operationId || images?.length) throw Error('Goal admission changed');
          return adapter.startGoal({...goal,authorize:async()=>{
            await goal.authorize();
            this.assertDelivery(generation);
            if (this.activeRequestId!==requestId || this.ready()!==adapter || this.pendingUi.size)
              throw Error('Goal session changed');
          }});
        }
        const adapter=this.ready();
        if(context&&adapter.promptWithContext)return adapter.promptWithContext(value,images,context);
        if(context?.kind==='assistance')throw new DeliveryCancelledError('SSH assistance is unavailable');
        return adapter.prompt(value,images,requestId.startsWith("mishu-dispatch-")?{runId:requestId}:undefined);
      },generation,requestId,images,false,queuedTarget);
      if(acceptance && generation===this.deliveryGeneration) {
        // A receipt write failure must not turn an admitted native prompt into a delivery error.
        void this.onNativePromptAccepted?.(this.id,requestId,acceptance.nativeRunId).catch(()=>undefined);
      }
    } catch (error) {
      this.releaseReservation(requestId);
      this.runCommands.delete(requestId);
      const cancelled=error instanceof DeliveryCancelledError;
      const receipt=this.onCommand?.(this.id,requestId,cancelled?"cancelled":"uncertain").catch(()=>undefined);
      if(!cancelled)await receipt;
      else void receipt;
      if(!this.activeRequestId)void this.onRun?.(this.id,"interrupted").catch(()=>undefined);
      throw error;
    }
  }

  private async deliverBoundPrompt<T>(text:string,deliver:(value:string,goal?:NativeGoal,context?:import('./input-context.js').InputContext)=>Promise<T>,generation:number,requestId?:string,images?:ImageInput[],steer=false,queuedTarget?:string,checkTurn?:()=>void):Promise<T>{
    this.assertWritable();
    const original=text;
    const isPrompt=!text.trimStart().startsWith('/');
    const {temporary,personal,associated}=remoteInput(requestId);
    let context:import('./input-context.js').InputContext|undefined;
    if(!steer&&isPrompt&&requestId&&!personal&&!associated&&!automatedConversationRequest(requestId)&&this.resolveWorkPromptLinks&&/https?:\/\//i.test(text)){
      const links=await this.resolveWorkPromptLinks(this.id,text).catch(()=>[]);
      if(links.length)context={kind:'links',links};
      this.assertDelivery(generation);
    }
    try {
      if(this.business?.revalidate){
        await this.business.revalidate();
        this.assertDelivery(generation);
        checkTurn?.();
      }
      if(isPrompt||temporary||personal||associated){
        try{
          checkTurn?.();
          if(temporary&&(!isPrompt||steer))throw Error('temporary_target_expired');
          const assist=await this.beforeDelivery?.(this.id,original,requestId,images,steer,queuedTarget);
          this.assertDelivery(generation);
          if((associated||temporary)&&assist!==false)throw Error('SSH assistance request expired');
          if (assist && typeof assist === 'object') {
            if (steer || !requestId?.startsWith('mishu-dispatch-r1-') || requestId!==assist.operationId)
              throw Error('Invalid goal delivery');
            this.assertWritable();
            return await deliver(original,assist);
          }
          if(personal){
            const adapter=this.ready();
            if(assist!==true||!adapter.promptWithContext)throw Error('SSH assistance is unavailable');
            if(!steer){
              context={kind:'assistance'};
              await this.confirmDelivery?.(this.id,requestId!,queuedTarget);
            }
          }
        }catch(error){
          if(steer&&!personal&&error instanceof Error&&error.message==='sshme_confirmation_required')
            throw new DeliveryCancelledError('当前轮次无法接收这条协助插话，未发送。请等本轮结束后再发送。');
          if(temporary)throw new DeliveryCancelledError('临时 SSH 目标或请求已失效，未发送。请核对目标并作为新请求发送。');
          if(!personal&&!associated||error instanceof DeliveryCancelledError)throw error;
          // No native input has been attempted. Only this phase can certify
          // cancellation; never classify an exception from deliver() this way.
          const detail=error instanceof Error?error.message:'';
          const reason=/^(?:SSH assistance (?:request expired|is unavailable)|target_changed|turn_changed|协助请求已过期或目标已变，请重新确认 \/sshme|协助附件已变更或上传凭据已过期，请重新上传|连接配置或凭据已改变，请重新确认 \/sshme)$/.test(detail)?detail:'协助准备失败';
          throw new DeliveryCancelledError(detail.startsWith('SSHME 请求未发送到 Codex')?detail:
            'SSHME 请求未发送，未执行远程操作。'+reason+'。');
        }
      }
      else if(!steer)this.endDelivery?.(this.id);
      this.assertDelivery(generation);
      this.assertWritable();
      return await deliver(original,undefined,context);
    }catch(error){if(!steer)this.endDelivery?.(this.id);throw error;}
  }

  acceptCommand(requestId:string,mode:string,inputDigest?:string,sshmeRelation?:string){
    return this.withQueueAdmission(async()=>{
      const generation=this.deliveryGeneration;
      this.assertWritable();
      await this.onCommand?.(this.id,requestId,"accepted",mode,undefined,inputDigest,sshmeRelation);
      if(generation!==this.deliveryGeneration)void this.onCommand?.(this.id,requestId,"cancelled").catch(()=>undefined);
      this.assertDelivery(generation);
    });
  }

  /** Capture synchronously, before admission, persistence, or tool setup can yield. */
  pinInsertion(expectedEpoch=this.turnToken,expectedActive=this.hasActiveRun):()=>void {
    const generation=this.deliveryGeneration;
    return ()=>{
      this.assertDelivery(generation);
      if(this.compacting||this.contextChanging)throw new SessionBusyError();
      if(expectedEpoch!==this.turnToken||expectedActive!==this.hasActiveRun||
          expectedActive&&!this.isStreaming||this.stopping||this.interrupted)
        throw new DeliveryCancelledError('目标轮次尚未就绪或已变化，插话未发送。');
    };
  }

  private async deliverInsertion(text:string,images:ImageInput[]|undefined,generation:number,
      id:string|undefined,checkTurn:()=>void,target?:string){
    checkTurn();
    await this.deliverBoundPrompt(text,value=>{
      checkTurn();
      // A terminal during profile preparation must not settle an unsent insertion.
      if(id)this.runCommands.add(id);
      return this.ready().steer(value,images);
    },generation,id,images,true,target,checkTurn);
  }

  /** Join a busy run: steer interrupts after current tool calls, follow_up waits for the end. */
  enqueue(mode: "steer" | "follow_up", text: string, images?: ImageInput[],requestId?:string,accepted=false,onQueued?:()=>void,beginPrompt?:()=>void,checkTurn?:()=>void): Promise<void> {
    return this.withQueueAdmission(()=>this.enqueueAdmitted(mode,text,images,requestId,accepted,onQueued,beginPrompt,checkTurn??(mode==='steer'?this.pinInsertion(undefined,true):undefined)));
  }
  private async enqueueAdmitted(mode: "steer" | "follow_up", text: string, images?: ImageInput[],requestId?:string,accepted=false,onQueued?:()=>void,beginPrompt?:()=>void,checkTurn?:()=>void): Promise<void> {
    if (!this.pi || !this.started) throw new Error("Session is not ready");
    if (this.compacting || this.contextChanging || this.reportOrigin && mode === "steer") throw new SessionBusyError();
    if(mode==='steer'&&(this.singleUseTurn||remoteInput(requestId).temporary))mode='follow_up';
    const generation=this.deliveryGeneration;
    this.assertWritable();
    if(requestId&&!accepted)await this.onCommand?.(this.id,requestId,"accepted",mode);
    try {
      this.assertDelivery(generation);
      if (mode === "steer") {
        if(requestId)await this.onCommand?.(this.id,requestId,"delivering","steer",text);
        this.assertDelivery(generation);
        await this.deliverInsertion(text,images,generation,requestId,checkTurn!);
      }else{
        const id=requestId??randomUUID();
        let lease:BusinessLease|undefined;
        try {
          if(this.acquireBusiness)lease=await this.acquireBusiness(this.id,images?.length??0);
          this.assertDelivery(generation);
          await this.inputs.add(text,images,id,()=>{
            if(lease){this.queuedBusiness.set(id,lease);lease=undefined;}
            onQueued?.();
          },beginPrompt);
        }finally{lease?.release();}
      }
    }catch(error){if(requestId&&mode==='steer')this.runCommands.delete(requestId);if(requestId)void this.onCommand?.(this.id,requestId,error instanceof DeliveryCancelledError?"cancelled":"uncertain").catch(()=>undefined);throw error;}
  }

  get queueFrame():Extract<ServerFrame,{type:'queue_state'}>{return {v:1,type:'queue_state',sessionId:this.id,items:this.inputs.items};}
  async changeQueue(action:import('../shared/protocol.js').QueueAction){
    if(this.interrupted||this.compacting||this.contextChanging||this.reportOrigin)throw new SessionBusyError();
    if(action.action==='promote'&&this.singleUseTurn)
      throw Error('本轮仅借用设备一次，消息已保留在队列中。');
    const queued=this.inputs.items.find(item=>item.id===action.id);
    if(queued?.requestId?.startsWith('mishu-dispatch-')&&action.action!=='cancel')throw Error('Tracked assignments cannot be edited, promoted or moved; stop the task and inspect its original dispatch');
    // Removing a local row cannot prove an uncertain native send failed.
    const command=action.action==='cancel'&&!this.inputs.unconfirmed(action.id)?queued?.requestId:undefined;
    await this.withQueueAdmission(async()=>{
      await this.inputs.change(action);
      if(command)await this.onCommand?.(this.id,command,"cancelled");
    });
  }
  async abort(expectedRequestId?:string,preserveQueue=false): Promise<void> {
    if(this.handoffAbort&&expectedRequestId===undefined){this.handoffAbort.abort();return;}
    if(expectedRequestId!==undefined&&this.activeRequestId!==expectedRequestId)throw Error('Target run changed; nothing stopped');
    this.admittedGoal=undefined;
    this.administratorTest?.revoke();
    if(expectedRequestId!==undefined&&!this.administratorTest){if(!this.pi||!this.started)throw Error('Session is not ready');this.endDelivery?.(this.id);await this.pi.abort();return;}
    if(expectedRequestId!==undefined)preserveQueue=true;
    if (!this.pi || !this.started) throw new Error("Session is not ready");
    // Fence every suspended pre-native send before calling the adapter. Neither
    // a queued ledger write nor a slow native delivery response may delay Stop.
    this.endDelivery?.(this.id);
    this.admissionEpoch++;
    this.deliveryGeneration++;
    const cancelled=this.inputs.items.filter(item=>!preserveQueue||item.readOnly).map(item=>item.requestId).filter((id):id is string=>Boolean(id)&&!this.runCommands.has(id!));
    if(this.activeRequestId&&!this.runCommands.has(this.activeRequestId)){cancelled.push(this.activeRequestId);this.endAdministratorTest();this.activeRequestId=undefined;this.releaseBusiness();}
    if(preserveQueue)this.inputs.holdAfterStop();else this.inputs.clear();
    const nativeAbort=this.pi.abort();
    void this.inputs.waitForDelivery();
    for(const id of new Set(cancelled))void this.onCommand?.(this.id,id,"cancelled").catch(()=>undefined);
    await nativeAbort;await this.inputs.flush();
  }

  async rename(name: string): Promise<void> {
    if (this.compacting||this.contextChanging)throw new SessionBusyError();
    if (!this.pi || !this.started) throw new Error("Session is not ready");
    await this.pi.rename(name);
    this.state = { ...this.state, sessionName: name };
    this.scheduleIdleCheck();
  }

  /** The urgent lane stays local to this owner. It cannot wait behind
   * business IPC or a blocked prompt journal before reaching native Stop. */
  async control(frame: Extract<ClientFrame,{type:'ui_response'|'abort'}>, assertTarget:(cursor?:number)=>void, beforeAbort?:()=>void) {
    const answer: UiResponse | undefined = frame.type === 'ui_response' ? {
      id: frame.id, ...(frame.value !== undefined ? {value:frame.value} : {}),
      ...(frame.confirmed !== undefined ? {confirmed:frame.confirmed} : {}),
      ...(frame.cancelled ? {cancelled:true} : {}),
    } : undefined;
    const digest = createHash('sha256').update(JSON.stringify([frame.type, frame.controlEpoch,
      frame.type==='ui_response' ? [frame.dialogCursor,answer] : [frame.preserveQueue,frame.promptRequestId]])).digest('hex');
    const previous = frame.requestId && this.controls.get(frame.requestId);
    if (previous) {
      if (previous.digest !== digest) throw Error('Control request ID already used with different input');
      return previous.result;
    }
    if (frame.controlEpoch && frame.controlEpoch !== this.turnToken) throw Error('Control belongs to an earlier turn');
    if(frame.type==='abort'){
      if(this.maintenanceStop?.epoch===this.controlEpoch)throw new ControlUncertainError('Maintenance Stop pending');
      assertTarget();
    }
    let occurrence = 'abort:' + this.turnToken;
    if (frame.type === 'ui_response') {
      const pending = this.pendingUi.get(frame.id);
      if (pending?.type !== 'event') return;
      assertTarget(pending.cursor);
      if (frame.dialogCursor !== undefined && frame.dialogCursor !== pending.cursor) throw Error('Dialog occurrence changed');
      if (isRecord(pending.event) && pending.event.required && !frame.cancelled && !frame.value?.trim()) {
        throw Error('Answer text is required');
      }
      // Invalid choices have not crossed the native boundary. The user can
      // correct the same prompt without retrying an uncertain dispatch.
      const question=pending.event;
      if(isRecord(question)&&question.type==='native_request'&&question.method==='select'&&
         Array.isArray(question.options)&&!frame.cancelled&&
         (typeof frame.value!=='string'||!question.options.includes(frame.value))){
        throw Error('Choose a listed approval decision');
      }
      occurrence = 'dialog:' + pending.cursor;
    }
    if (this.sendingControls.has(occurrence) || this.uncertainControls.has(occurrence)) {
      throw new ControlUncertainError('Control delivery unconfirmed. Inspect the original turn.');
    }
    if (frame.requestId && this.controls.size >= 4096) throw Error('Control receipt capacity reached');
    const businessDigest = this.businessDigest;
    const terminal=this.terminalRevision,owner=this.ownerEpoch;
    const dispatch = async () => {
      this.sendingControls.add(occurrence);
      this.controlRevision++;
      try {
        if (frame.type === 'abort') {
          // Invalidate only a validated, non-replayed Stop. Native Stop must
          // still run if retiring the foreground lookup fails.
          try { beforeAbort?.(); }
          finally { await this.abort(undefined,frame.preserveQueue); }
        }
        else if (!await this.respondUi(answer!)) throw Error('Answer is already being processed or the question has ended');
        return {businessDigest};
      } catch (error) {
        if(owner===this.ownerEpoch&&terminal===this.terminalRevision)this.uncertainControls.add(occurrence);
        throw new ControlUncertainError(error instanceof Error ? error.message : 'Control delivery unconfirmed');
      } finally {
        this.sendingControls.delete(occurrence);
        this.controlRevision++;
        if (!this.hasActiveRun) this.releaseBusiness();
        this.inputs.wake();
      }
    };
    const receipt:ControlReceipt={operation:frame.type,controlEpoch:this.controlEpoch,
      dialogCursor:frame.type==='ui_response'?frame.dialogCursor:undefined,state:'pending'};
    const result = dispatch();
    if (frame.requestId) {
      this.controls.set(frame.requestId,{digest,result,receipt});
      void result.then(()=>{receipt.state='confirmed';},()=>{receipt.state='uncertain';});
    }
    return result;
  }

  hasPendingUi(id: string): boolean {
    return this.pendingUi.has(id);
  }

  /**
   * Publish a Host-originated event (e.g. transfer progress) on the same
   * ordered stream as Pi's events, so browsers see one consistent timeline.
   */
  announce(event: JsonValue): void {
    if (!this.started) return;
    this.handlePiEvent(event);
  }

  /** Answer a pending extension dialog; unknown ids are ignored (already answered or timed out). */
  async respondUi(response: UiResponse): Promise<boolean> {
    const answered = this.pendingUi.get(response.id);
    if (!answered || this.answeringUi.has(response.id)) return false;
    this.answeringUi.add(response.id);
    try {await this.ready().respondUi(response);if(this.pendingUi.get(response.id)===answered)this.pendingUi.delete(response.id);this.onEvent?.(this.id,{type:"sync_pending",requests:this.pendingUiRequests.map(frame=>({id:frame.type==="event"&&isRecord(frame.event)?String(frame.event.id):""}))});this.onLifecycle?.(this);return true;}
    finally {this.answeringUi.delete(response.id);}

  }

  /** Dialogs Pi is still blocked on; re-sent to every browser that opens the Session. */
  get pendingUiRequests(): ServerFrame[] {
    return [...this.pendingUi.values()];
  }

  /** An old question is a historical event, not a new request for user input. */
  filterReplay(frames: ServerFrame[]): ServerFrame[] {
    return frames.filter(frame => {
      if (frame.type !== "event" || !isRecord(frame.event) ||
          !["extension_ui_request", "native_request"].includes(String(frame.event.type)) ||
          !isDialogMethod(frame.event.method) || typeof frame.event.id !== "string") return true;
      // Match the actual pending occurrence, including when an extension reuses an id.
      return this.pendingUi.get(frame.event.id) === frame;
    });
  }

  private readonly backgroundRuns=new BackgroundRuns();
  backgroundHandoff(){return this.backgroundRuns.snapshot();}
  async backgroundState():Promise<{known:boolean;active:number}> {
    const adapter=this.ready(),before=this.backgroundHandoff();
    if(!before.known||before.children||before.goal)return {known:before.known,active:before.children+Number(Boolean(before.goal))};
    const native=await adapter.backgroundState?.();
    if(!native||this.pi!==adapter||this.backgroundHandoff().revision!==before.revision||
       !Number.isSafeInteger(native.active)||native.active<0)return {known:false,active:0};
    return native;
  }

  /** Called only inside the manager's scoped lifecycle and repository gates.
   * Keep the queue, subscriptions and control receipts in this HostSession. */
  async handoff(
    target: Omit<HandoffContext,'history'|'models'>,
    replacement: ExecutorReplacement | undefined,
    verify: () => Promise<void>,
    root:string,
    assertTools:()=>void,
  ): Promise<HandoffResult> {
    const source = this.pi;
    const blocked = {status:'blocked',reason:'task_not_idle'} as const;
    if (!source || this.executionBusy || this.business || this.pendingUi.size || this.answeringUi.size) return blocked;
    const queue = this.queueHandoff(), background = this.backgroundHandoff(), control = this.controlHandoff();
    if (!queue.ready || !background.known || background.children || background.goal) return blocked;
    const cursor = this.cursor, generation = this.deliveryGeneration;
    const unchanged = () => {
      assertTools();
      if (this.stopping || this.transportLost || this.interrupted || this.cursor !== cursor ||
          this.queueHandoff().revision !== queue.revision || this.backgroundHandoff().revision !== background.revision ||
          this.controlHandoff().revision !== control.revision || this.hasActiveRun || this.pendingUi.size)
        throw Error('Task changed during observation');
    };
    const check = () => {
      unchanged();
      this.assertOwner(target.expectedOwnerEpoch);
      if (this.pi !== source || this.deliveryGeneration !== generation) throw Error('Owner changed');
    };
    this.replacing = true;
    this.clearIdleTimer();
    let candidate: PiSession | undefined;
    const discard = async () => {
      const failed = candidate;
      candidate = undefined;
      if (!failed) return;
      try {
        if (this.pi === failed) {
          const detach = this.unsubscribe;
          this.unsubscribe = undefined;
          detach?.();
        }
      } finally {
        await failed.stop();
        if (this.pi === failed) this.adapterReleased = true;
      }
    };
    let commit: Awaited<ReturnType<typeof releasing>> | undefined;
    try {
      check();
      if(replacement)await this.historyExport;
      await requireIdleExecution(source, target, replacement?'transfer':'probe');
      await verify();
      check();
      if (!replacement) return {status:'ready',ownerEpoch:target.expectedOwnerEpoch};
      const context: HandoffContext = Object.freeze({...target, models:await source.getModels(), history:await source.getHistory()});
      const {version:next,rollbackVersion:previous} = replacement;
      // An incompatible release requires a new operator decision, not an
      // automatic retry when the next activity poll runs.
      try { await replacement.preflight(context,source.matchesExecutor); }
      catch { return {status:'blocked',reason:'preflight_failed'}; }
      commit = await releasing(root,context,next,previous,replacement.route?.digest,replacement.rollbackRoute?.digest);
      await requireIdleExecution(source, target);
      await verify();
      check();

      // The old owner becomes non-writable before the first await involved
      // in teardown. No replacement can start on a failed or unproven close.
      this.writerUnknown = true;
      this.deliveryGeneration++;
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      this.recentPager?.close();
      this.recentPager = undefined;
      this.recentOwner = undefined;
      await source.stop();
      this.adapterReleased = true;
      await this.factory.resetTaskRuntime?.(this.id);
      if (await replacement.writers(context, 'source') !== 'quiescent') throw Error('Old writers unresolved');
      await verify();
      unchanged();
      let status:'switched'|'rolled_back' = 'switched';
      let version = next;
      let state:SessionState;
      try {
        candidate = await replacement.resume(context);
        state = await requireIdleExecution(candidate, target);
      } catch (error) {
        // A rejected resume may already have launched a native process.
        // Only its adapter can prove closure, compatibility and no writes.
        await discard();
        if (!previous?.trim() || !replacement.rollback ||
            await replacement.writers(context,'candidate') !== 'quiescent') throw error;
        await verify();
        unchanged();
        candidate = await replacement.rollback(context);
        if (!candidate) throw error;
        state = await requireIdleExecution(candidate, target);
        status = 'rolled_back';
        version = previous;
      }
      await verify();
      unchanged();
      this.pi = candidate;
      this.adapterReleased = false;
      this.observeAdapter(candidate);
      this.state = state;
      this.workerInstance = randomUUID();
      this.executorVersion = version;
      this.events.length = 0;
      this.lastMessageEndCursor = this.cursor;
      const ownerEpoch = this.execution()?.ownerEpoch;
      const installed = () => {
        unchanged();
        const live = this.pi?.executionIdentity?.();
        if (!ownerEpoch || ownerEpoch === target.expectedOwnerEpoch || this.pi !== candidate ||
            live?.state !== 'connected' || live.engine !== target.engine || live.nativeId !== target.expectedNativeId)
          throw Error('Replacement unavailable');
      };
      installed();
      try {
        const route=status==='switched'?replacement.route:replacement.rollbackRoute;
        await commit(status,ownerEpoch,route?.sourceDigest());
        installed();
        route?.commit();
      } catch (error) {
        // A journal rename can succeed before its directory sync fails.
        await commit('releasing').catch(()=>undefined);
        throw error;
      }
      this.writerUnknown = false;
      return {status,version,ownerEpoch};
    } catch {
      if (!this.writerUnknown) { await commit?.('cancelled'); return blocked; }
      await discard().catch(()=>undefined);
      return {status:'unknown',reason:'writer_unconfirmed'};
    } finally {
      this.replacing = false;
      if (!this.writerUnknown && !this.hasSinks) this.scheduleIdleCheck();
    }
  }

  async takeover(operation:import('./takeover.js').TakeoverState):Promise<void>{
    if(!this.factory.prepareTakeover)throw new Error('Agent takeover unavailable on this Host');
    return this.replaceContext(async original=>this.factory.prepareTakeover!(this.id,operation,await original.getHistory()));
  }
  async clearContext(operation:{id:string;expectedNativeId:string;title:string}):Promise<void>{
    if(!this.factory.prepareContextReset)throw new Error('Chat context reset unavailable on this Host');
    return this.replaceContext(async original=>this.factory.prepareContextReset!(this.id,operation,await original.getModels()));
  }
  /** Replace only at a verified idle boundary. The caller owns the task lifecycle lock. */
  async replaceContext(prepare:(original:PiSession)=>Promise<{session:PiSession;commit():Promise<void>;rollback():Promise<void>}>):Promise<void>{
    if(this.isBusy||this.pendingUi.size)throw new SessionBusyError();
    this.contextChanging=true;this.clearIdleTimer();this.onLifecycle?.(this);
    const original=this.ready();let sourceStopped=false,committed=false;let prepared:Awaited<ReturnType<typeof prepare>>|undefined;
    try{
      const state=await original.getState(),background=await this.backgroundState();
      if(state.isStreaming||state.isCompacting||state.pendingMessageCount||!background.known||background.active)throw new Error('Source has active or unknown work');
      prepared=await prepare(original);
      const nextState=await prepared.session.getState();
      const finalState=await original.getState(),finalBackground=await original.backgroundState?.();
      if(finalState.isStreaming||finalState.isCompacting||finalState.pendingMessageCount||!finalBackground?.known||finalBackground.active)throw new Error('Source resumed during takeover; it was not stopped');
      sourceStopped=true;await original.stop();
      await prepared.commit();committed=true;
      this.unsubscribe?.();this.pi=prepared.session;this.observeAdapter(this.pi);
      this.events.length=0;this.lastMessageEndCursor=this.cursor;this.state=nextState;this.unseenSettle=false;this.deliveryGeneration++;
      await this.exportHistory();
    }catch(error){
      if(!committed)await prepared?.rollback().catch(()=>undefined);
      if(sourceStopped&&!committed&&this.started){this.unsubscribe?.();this.pi=await this.factory.create({sessionId:this.id});this.observeAdapter(this.pi);this.state=await this.pi.getState();}
      // The committed binding is changed only after preparation succeeds.
      throw error;
    }finally{this.contextChanging=false;this.onLifecycle?.(this);this.scheduleIdleCheck();}
  }
  readNativeState():Promise<SessionState>{return this.ready().getState();}
  getHistory():Promise<import("./agent-adapter.js").AgentHistory>{return this.ready().getHistory();}
  getModels(): Promise<PiModels> { return this.ready().getModels(); }
  setModel(provider: string, id: string): Promise<void> { if(this.compacting||this.contextChanging)throw new SessionBusyError(); return this.ready().setModel(provider, id); }
  async setSpeed(mode:import('../shared/protocol.js').CodexSpeed):Promise<void>{
    if(this.isBusy)throw new SessionBusyError();
    const adapter=this.ready();if(!adapter.setSpeed)throw new Error('This Agent does not support speed settings');
    this.contextChanging=true;
    try{await adapter.setSpeed(mode);}finally{this.contextChanging=false;}
  }
  async setContextPreset(preset:import('../shared/protocol.js').ContextPreset):Promise<void>{
    if(this.isBusy)throw new SessionBusyError();
    const adapter=this.ready();if(!adapter.setContextPreset)throw new Error('Context settings require an updated Host and Agent');
    this.contextChanging=true;
    try{await adapter.setContextPreset(preset);}finally{this.contextChanging=false;}
  }
  setThinkingLevel(level: string): Promise<void> { if(this.compacting||this.contextChanging)throw new SessionBusyError(); return this.ready().setThinkingLevel(level); }
  async exportConversation():Promise<string>{if(this.isBusy)throw new SessionBusyError();const history=await this.ready().getHistory();let bytes=0;const parts:string[]=[];for(const entry of history.entries){if(entry.kind!=="user"&&entry.kind!=="assistant")continue;const block=`## ${entry.kind==='user'?'User':'Assistant'}\n\n${entry.text}\n\n`;bytes+=Buffer.byteLength(block);if(bytes>32*1024*1024)throw Error("Conversation export exceeds 32 MiB");parts.push(block);}return parts.join('');}
  async runCommand(name:string,args:string):Promise<string>{
    const goalChange=name==='goal'&&!!args;
    if((goalChange&&this.administratorTest)||(name==='plan'&&args!=='status'&&this.isBusy))throw new SessionBusyError();
    const adapter=this.ready();
    if(!adapter.runCommand)throw Error("Native commands are unavailable for this Agent");
    if(this.compacting||this.contextChanging)throw new SessionBusyError();
    if(goalChange)this.goalChanges++;
    try{
      const result=JSON.stringify(await adapter.runCommand(name,args),null,2);
      if(Buffer.byteLength(result)>65536)throw Error("Command result exceeds the display limit; use narrower native queries");
      return result;
    }finally{if(goalChange)this.goalChanges--;}
  }
  getCommands(): Promise<CommandInfo[]> { return this.ready().getCommands(); }
  getExtensions(): Promise<ExtensionInfo[]> { return this.ready().getExtensions(); }
  getStats(): Promise<SessionStats> { return this.ready().getStats(); }
  async compact(mode?:"handoff"): Promise<void> {
    if(mode==='handoff'){
      if(!this.factory.prepareHandoff)throw new Error('Manual Handoff unavailable on this Host');
      if(this.isBusy||this.pendingUi.size)throw new SessionBusyError();
      const controller=new AbortController();this.handoffAbort=controller;
      let success=false,message:string|undefined;
      try{
        await this.replaceContext(async original=>{
          this.compacting=true;this.announce({type:'context_operation',active:true,mode:'handoff'});
          return this.factory.prepareHandoff!(this.id,original,controller.signal);
        });success=true;
      }catch(error){message=error instanceof Error?error.message:'Handoff failed';throw error;}
      finally{this.compacting=false;this.handoffAbort=undefined;this.announce({type:'context_operation',active:false,mode:'handoff',success,...(message?{message}:{})});this.onLifecycle?.(this);this.scheduleIdleCheck();}
      return;
    }
    const pi=this.ready();
    if(this.isBusy)throw new SessionBusyError();
    this.compacting=true;this.clearIdleTimer();
    this.announce({type:"context_operation",active:true});this.onLifecycle?.(this);
    let success=false, message:string|undefined;
    try {await pi.compact();await this.exportHistory(await pi.getHistory());success=true;}
    catch(error) {message=error instanceof Error ? error.message : "Compaction failed";throw error;}
    finally {
      this.compacting=false;
      this.announce({type:"context_operation",active:false,success,...(message ? {message} : {})});this.onLifecycle?.(this);
      this.scheduleIdleCheck();
    }
  }

  private ready(): PiSession {
    this.assertSupervised();
    if (!this.pi || !this.started) throw new Error("Session is not ready");
    return this.pi;
  }

  private stopPromise?: Promise<void>;
  stop(): Promise<void> {
    return this.stopPromise ??= this.closeAdapter(false);
  }

  private async closeAdapter(keepSinks:boolean): Promise<void> {
    // A socket may detach while the adapter is draining. It must not re-arm
    // the ten-minute idle timer after shutdown has cleared it.
    this.stopping = true;
    this.endAdministratorTest();
    this.recentPager?.close();this.recentPager=undefined;this.recentOwner=undefined;
    this.endDelivery?.(this.id);
    this.deliveryGeneration++;
    this.inputs.stop();
    this.clearIdleTimer();
    if (this.externalTimer !== undefined) clearTimeout(this.externalTimer);
    this.externalTimer = undefined;
    if (this.startPromise) {
      try {
        await this.startPromise;
      } catch {
        // A failed startup has already cleaned up its adapter.
      }
    }
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    try{await this.inputs.flush();await this.historyExport;}finally{if(this.pi&&!this.adapterReleased)await this.pi.stop();}
    this.releaseBusiness();
    for(const lease of this.queuedBusiness.values())lease.release();
    this.queuedBusiness.clear();
    this.pi = undefined;
    this.started = false;
    if(!keepSinks)this.sinks.clear();
  }

  /**
   * A turn is running that nobody prompted through this Host (take-over of a
   * terminal thread). Poll the adapter until it reports idle, then publish the
   * settle the browsers are waiting for.
   */
  private watchExternalTurn(): void {
    if (this.stopping || this.externalTimer !== undefined || this.externalPollMs === 0) return;
    if (!this.state.isStreaming || this.activeRequestId !== undefined) return;
    this.externalTimer = setTimeout(async () => {
      this.externalTimer = undefined;
      if (!this.pi || !this.started) return;
      // Our own events may have settled it meanwhile.
      if (!this.state.isStreaming || this.activeRequestId !== undefined) return;
      try {
        const adapter=this.pi,fresh=await adapter.getState();
        if(this.pi!==adapter||this.interrupted||this.transportLost)return;
        if (!fresh.isStreaming) {
          this.state = { ...this.state, ...fresh, isStreaming: true };
          this.handlePiEvent({ type: "agent_settled" });
          return;
        }
      } catch {
        // Transient; try again next tick.
      }
      this.watchExternalTurn();
    }, this.externalPollMs);
    this.externalTimer.unref?.();
  }

  private scheduleIdleCheck(): void {
    this.clearIdleTimer();
    if (this.stopping || !this.started || this.idleTimeoutMs === 0 || this.onIdle === undefined) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      void this.checkIdle();
    }, this.idleTimeoutMs);
  }

  private retirePins=0;
  holdRetirement(){
    this.retirePins++;
    this.clearIdleTimer();
    let released=false;
    return ()=>{
      if(released)return;
      released=true;
      if(--this.retirePins===0)this.scheduleIdleCheck();
    };
  }

  private async checkIdle(): Promise<void> {
    if (this.retirePins || this.stopping || !this.started || this.hasSinks || this.isBusy) return;
    const revision=this.backgroundHandoff().revision;
    let background: { known: boolean; active: number };
    try {
      background = await this.backgroundState();
    } catch {
      background = { known: false, active: 0 };
    }
    // A browser may reconnect or a child may resume the parent during the probe.
    if (this.retirePins || this.stopping || !this.started || this.hasSinks || this.isBusy) return;
    if (revision===this.backgroundHandoff().revision && background.known && background.active === 0) this.onIdle?.(this);
    else this.scheduleIdleCheck();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private observeAdapter(adapter:PiSession){
    this.streamEpoch = randomUUID();
    this.turnToken = randomUUID();
    this.ownerEpoch = randomUUID();
    this.nativeRun=undefined;
    this.admittedGoal=undefined;
    this.unsubscribe=adapter.onEvent((event,run)=>{
      if(this.pi!==adapter||this.stopping||this.interrupted||this.transportLost)return;
      if(event&&typeof event==='object'&&'type' in event&&event.type==='agent_process_exit'){
        if(this.hasActiveRun||this.runCommands.size||this.pendingUi.size){
          this.handlePiEvent({type:'run_interrupted'});
        }else{
          this.transportLost=true;
          this.inputs.pause();
          this.scheduleIdleCheck();
        }
        return;
      }
      this.handlePiEvent(event,run);
    });
  }

  desktopStopped({confirmed,outcome,display,displayReturned,operationId,revision}:import('./desktop-authority.js').DesktopWithdrawal){
    if(!this.started||this.stopping)return;
    this.handlePiEvent({type:'desktop_stopped',confirmed:confirmed===true,
      outcome:['none','verified','refused','delivered','effect_unknown'].includes(outcome)?outcome:'effect_unknown',
      ...(display&&['not_requested','unconfirmed','returned','failed'].includes(display)?{display}:{}),
      ...(typeof displayReturned==='boolean'?{displayReturned}:{}),
      ...(operationId&&/^[a-f0-9-]{36}$/i.test(operationId)?{operationId}:{}),
      ...(Number.isSafeInteger(revision)?{revision}:{}),
    });
  }
  private handlePiEvent(event: unknown,run?:NativeRun): void {
    let safeEvent:JsonValue;
    if(event && typeof event==='object' && 'type' in event && event.type==='subagent_count'){
      const count='count' in event && counter(event.count) ? event.count : 0;
      const details=publicChildren('subagents' in event?event.subagents:undefined);
      this.backgroundRuns.updateChildren('count' in event?event.count:undefined,details.subagents,
        this.ownerEpoch+':'+(this.activeRequestId??'unbound'));
      this.state={...this.state,runningSubagents:count,subagents:details.subagents};
      safeEvent={type:'subagent_count',count,...details};
    }else safeEvent=toJsonValue(event);
    if(isRecord(safeEvent)&&safeEvent.type==='goal_updated')this.backgroundRuns.updateGoal(safeEvent.goal);
    if(isRecord(safeEvent)&&safeEvent.type==='goal_unavailable')this.backgroundRuns.updateGoal(undefined);
    if(this.administratorTest&&isRecord(safeEvent)&&
        ['subagent_count','goal_updated','goal_unavailable'].includes(String(safeEvent.type))){
      const background=this.backgroundHandoff();
      if(!background.known||background.children||background.goal)this.administratorTest.cancel();
    }
    const runPhase=isRecord(safeEvent)?runLifecycle(safeEvent.type):undefined;
    if(runPhase==='running'&&run){
      if(this.nativeRun?.id===run.id)return;
      const prior=this.admittedGoal;
      if(run.source==='goal'&&prior&&run.goal===prior.goal&&!this.nativeRun&&!this.activeRequestId){
        // Install the waitable turn before announcing it. A reservation,
        // queue delivery or answer is already owned by the original run.
        this.continueDelivery?.(this.id,prior.requestId);
      }else if(run.source!=='resume'){
        this.admittedGoal=run.source==='delivery'&&run.goal&&this.activeRequestId?
          {goal:run.goal,requestId:this.activeRequestId}:undefined;
      }
      this.nativeRun=run;
    }else if(runPhase==='settled'||runPhase==='interrupted'){
      if(run&&this.nativeRun&&run.id!==this.nativeRun.id)return;
      this.endAdministratorTest();
      if(!run||runPhase==='interrupted'||isRecord(safeEvent)&&safeEvent.aborted===true)this.admittedGoal=undefined;
      this.nativeRun=undefined;
    }
    const cancelled=isRecord(safeEvent)&&safeEvent.type==='agent_settled'&&safeEvent.aborted===true;
    const stop=runPhase==='settled'||runPhase==='interrupted'?this.maintenanceStop:undefined;
    if(stop)this.maintenanceStop=undefined;
    const confirmed=cancelled&&stop?.epoch===this.controlEpoch&&
      stop.requestId===this.activeRequestId&&this.runCommands.size===1&&this.runCommands.has(this.activeRequestId);
    try{this.onEvent?.(this.id,confirmed?{type:'run_interrupted'}:safeEvent);}catch{/* Display ingestion must never interrupt native execution. */}
    if(runPhase){
      const status=confirmed?'cancelled':runPhase==='interrupted'||cancelled?'uncertain':runPhase;
      for(const requestId of this.runCommands){
        const write=this.onCommand?.(this.id,requestId,status);
        if(confirmed)stop.finish(write);
        void write?.catch(()=>undefined);
      }
      if(stop&&!confirmed)stop.finish(undefined);
      if(status!=='running')this.runCommands.clear();
    }
    let settled = false;
    if(isRecord(safeEvent)&&safeEvent.type==='compaction_end'){this.recentPager?.close();this.recentPager=undefined;this.recentOwner=undefined;}
    let lifecycle = false;
    if (isRecord(safeEvent) && typeof safeEvent.type === "string") {
      if ((safeEvent.type === "agent_interrupted" || safeEvent.type === "run_interrupted")) {
        this.interrupted = true;this.unseenSettle=false;this.inputs.pause();
        this.state = {...this.state,isStreaming:false};
        this.activeRequestId = undefined;this.reportOrigin=false;
        this.pendingUi.clear();
        // A reopened browser must not replay the dead run's agent_start/deltas
        // as though it were still streaming; durable history remains authoritative.
        this.lastMessageEndCursor = this.cursor;
        this.clearIdleTimer();
        this.onLifecycle?.(this);
        for (const sink of this.sinks) sink.send({v:1,type:"error",code:safeEvent.type==="agent_interrupted"?"pi_interrupted":"agent_interrupted",fatal:true,message:"Agent exited unexpectedly. This run was interrupted and was not replayed. Reopen the conversation, inspect the saved results, and retry explicitly."});
        return;
      }
      if ((safeEvent.type === "agent_start" || safeEvent.type === "run_started")) {
        if (!this.activeRequestId && !this.state.isStreaming) this.turnToken = randomUUID();
        this.unseenSettle=false;
        this.state = { ...this.state, isStreaming: true };
        lifecycle = true;
      }
      if ((safeEvent.type === "agent_settled" || safeEvent.type === "run_completed")) {
        this.state = { ...this.state, isStreaming: false };
        this.activeRequestId = undefined;this.reportOrigin=false;
        settled = true;
        lifecycle = true;
        // A native terminal closes the turn even if the control response
        // was lost. Retain the request ledger to reject replays.
        this.terminalRevision++;
        if(this.uncertainControls.size){this.uncertainControls.clear();this.controlRevision++;}
        // Whatever dialogs were open have been answered or timed out by now.
        this.pendingUi.clear();
        if (this.sinks.size === 0 && !(safeEvent.type === "agent_settled" && safeEvent.aborted === true)) this.unseenSettle = true;
      }
    }
    this.cursor += 1;
    // Pi appends a message to its session file when the message ends, so from
    // this cursor on the durable history is complete up to and including it.
    if (isRecord(safeEvent) && (safeEvent.type === "message_end" || (safeEvent.type === "agent_settled" || safeEvent.type === "run_completed"))) {
      this.lastMessageEndCursor = this.cursor;
    }
    const frame: ServerFrame = {
      v: 1,
      type: "event",
      controlEpoch: this.controlEpoch,
      sessionId: this.id,
      cursor: this.cursor,
      event: safeEvent,
      ...(this.activeRequestId === undefined ? {} : { requestId: this.activeRequestId }),
    };
    // Device authorization can change before a later attachment. Replay only
    // a read hint, never a stop receipt from an earlier device or grant.
    this.events.push(isRecord(safeEvent)&&safeEvent.type==='desktop_stopped'
      ? {...frame,event:{type:'desktop_receipt_changed'}} : frame);
    while (this.events.length > this.eventBufferSize) this.events.shift();
    if (isRecord(safeEvent) && (safeEvent.type === "extension_ui_request" || safeEvent.type === "native_request") && typeof safeEvent.id === "string" && isDialogMethod(safeEvent.method)) {
      this.pendingUi.set(safeEvent.id, frame);
      lifecycle = true; // the list's "waiting" flag changed
    }
    for (const sink of this.sinks) sink.send(frame);
    if (settled) {this.releaseBusiness();void this.refreshState();void this.exportHistory();this.scheduleIdleCheck();this.inputs.wake();}
    if (lifecycle) this.onLifecycle?.(this);
  }

  private exportHistory(history?:PiHistory):Promise<void>{
    if(!this.onHistory)return Promise.resolve();
    const pi=this.pi;
    this.historyExport=this.historyExport.then(async()=>{
      if(history)await this.onHistory!(this.id,history);
      else if(pi)await this.onHistory!(this.id,await pi.getHistory());
    }).catch(()=>{console.warn('Task history export unavailable for '+this.id+'; native history remains authoritative');});
    return this.historyExport;
  }
  private async refreshState(): Promise<void> {
    if (!this.pi) return;
    try {
      const cursor=this.cursor,adapter=this.pi;const state=await adapter.getState();
      if(this.cursor===cursor&&this.pi===adapter&&!this.interrupted&&!this.transportLost)this.state=state;
    } catch {
      // The authoritative lifecycle event has already been forwarded. A
      // transient state refresh failure must not tear down a live session.
    }
  }
}

export class SessionBusyError extends Error {
  constructor() {
    super("A prompt is already running for this session");
    this.name = "SessionBusyError";
  }
}

export class HostSessionRegistry {
  private readonly historyReadScope=Symbol();
  private readonly factory: PiSessionFactory;
  private readonly eventBufferSize: number;
  private readonly idleTimeoutMs: number;
  private readonly sessions = new Map<string, HostSession>();
  invalidateAdmissions(){for(const session of this.sessions.values())session.invalidateAdmission();}
  hasAttachedSession(){return [...this.sessions.values()].some(session=>session.hasSinks&&!session.wasInterrupted);}
  private readonly retiring=new WeakMap<HostSession,Promise<void>>();
  private readonly opening=new WeakMap<HostSession,{pending:number;unclaimed:boolean}>();
  private listing?:Promise<PiSessionListing[]>;
  private readonly changeListeners = new Set<(session?:HostSession) => void>();

  private readonly externalPollMs?: number;

  async supportsDispatchCorrelation(id:string){return await this.factory.supportsDispatchCorrelation?.(id)??false;}
  async readRunEvidence(id:string,runId?:string){return await this.sessions.get(id)?.readRunEvidence(runId)??await this.factory.readRunEvidence?.(id,runId)??{supported:false,freshness:'unknown' as const,state:'uncertain' as const,reason:'Engine has no verified passive run evidence capability'};}
  constructor(private options: { continueDelivery?:HostSessionOptions['continueDelivery'];writesBlocked?:HostSessionOptions['writesBlocked'];historyPageEntries?:HostSessionOptions['historyPageEntries'];acquireBusiness?:HostSessionOptions['acquireBusiness'];endDelivery?:HostSessionOptions['endDelivery'];releaseTemporary?:HostSessionOptions['releaseTemporary'];confirmDelivery?:HostSessionOptions['confirmDelivery'];queueTarget?:HostSessionOptions['queueTarget']; turnInstructions?:HostSessionOptions['turnInstructions'];queueStore?:QueueStore;runStatuses?:()=>Promise<Map<string,Pick<SessionSummary,"runStatus"|"completionId"|"completedAt"|"readCompletionId">>>; beforeDelivery?:HostSessionOptions['beforeDelivery']; resolveWorkPromptLinks?:HostSessionOptions['resolveWorkPromptLinks']; onCommand?:HostSessionOptions["onCommand"]; onNativePromptAccepted?:HostSessionOptions["onNativePromptAccepted"]; onEvent?:HostSessionOptions["onEvent"]; onRun?:HostSessionOptions["onRun"]; onHistory?:(id:string,history:PiHistory)=>Promise<void>; factory: PiSessionFactory; eventBufferSize?: number; idleTimeoutMs?: number; externalPollMs?: number }) {
    this.factory = options.factory;
    this.eventBufferSize = options.eventBufferSize ?? 256;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 10 * 60 * 1000;
    this.externalPollMs = options.externalPollMs;
  }

  executorActivity(engine:'pi'|'codex',digest:string){
    let current=0,previous=0,busy=0;
    const generations=new Set<string>();
    for(const session of this.sessions.values()){
      if(session.execution()?.engine!==engine)continue;
      generations.add(session.executorGeneration());
      if(session.servedBy(digest))current++;
      else previous++;
      if(session.isBusy||session.pendingUiRequests.length)busy++;
    }
    return {current,previous,busy,generations:generations.size};
  }
  /** Admission-only read: never opens an interactive source or drains its queue. */
  maintenanceTurns(){
    return [...this.sessions.values()].filter(session=>session.hasActiveRun).map(session=>session.maintenanceTurn());
  }
  maintenanceExecutors(){
    return [...this.sessions].flatMap(([id,session])=>{
      const execution=session.execution();
      return [[id,execution?.ownerEpoch,execution?.state??'unknown'] as const];
    });
  }
  maintenanceSummary(){
    let busy=0,writes=false;
    for(const session of this.sessions.values()){
      const queue=session.queueHandoff(),control=session.controlHandoff();
      if(session.hasActiveRun)busy++;
      const background=session.backgroundHandoff();
      if(!session.hasActiveRun&&(!background.known||background.children||background.goal||
          session.currentState.pendingMessageCount||session.currentState.runningSubagents))writes=true;
      if(control.sending||control.uncertain||control.dialogs||session.isTransitioning||!queue.ready||
         queue.pending||queue.unknown||queue.failed||(!session.hasActiveRun&&session.isBusy&&!queue.held))writes=true;
    }
    return {busy,writes};
  }
  async interruptManaged(){
    const running=[...this.sessions.values()].filter(session=>session.hasActiveRun);
    if(this.maintenanceSummary().writes)throw Error('Maintenance changed');
    // Use the same turn-bound delivery guard as an interactive Stop. Until
    // a native reply or terminal event arrives the operation is still pending.
    await Promise.all(running.map(session=>session.control({
      v:1,type:'abort',controlEpoch:session.controlEpoch,preserveQueue:true,
    },()=>{})));
    return running.length;
  }
  async preparationConflict(id:string):Promise<boolean>{
    const live=this.sessions.get(id);
    return Boolean(live?.isBusy||live?.pendingUiRequests.length)||(await this.options.queueStore?.read(id)??[]).length>0;
  }
  /** Fires whenever the conversation list may have changed (new, settled, renamed, deleted, retired). */
  onChange(listener: (session?:HostSession) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private notifyChange(session?:HostSession): void {
    for (const listener of this.changeListeners) {
      try { listener(session); } catch { /* a bad listener must not break the registry */ }
    }
  }

  private sessionFor(id?:string):HostSession {
    const existing=id===undefined?undefined:this.sessions.get(id);
    if(existing)return existing;
    const session=new HostSession({
      writesBlocked:this.options.writesBlocked,
      historyPageEntries:this.options.historyPageEntries,
      acquireBusiness:this.options.acquireBusiness,
      historyReadScope:this.historyReadScope,
      ...(id === undefined ? {} : { id }),
      factory: this.factory,
      queueStore:this.options.queueStore,
      endDelivery:this.options.endDelivery,confirmDelivery:this.options.confirmDelivery,
      continueDelivery:this.options.continueDelivery,
      releaseTemporary:this.options.releaseTemporary,
      queueTarget:this.options.queueTarget,turnInstructions:this.options.turnInstructions,beforeDelivery:this.options.beforeDelivery,
      eventBufferSize: this.eventBufferSize,
      idleTimeoutMs: this.idleTimeoutMs,
      ...(this.externalPollMs === undefined ? {} : { externalPollMs: this.externalPollMs }),
      onIdle: idle=>{
        this.retiring.set(idle,this.retire(idle).finally(()=>this.retiring.delete(idle)));
      },
      onLifecycle: (session) => this.notifyChange(session),
      completionForHistory:this.options.runStatuses?async id=>{const metadata=(await this.options.runStatuses!()).get(id);return metadata?.runStatus==='settled'?metadata.completionId??null:null;}:undefined,
      onHistory:this.options.onHistory,
      onRun:this.options.onRun,
      onEvent:this.options.onEvent,onCommand:this.options.onCommand,onNativePromptAccepted:this.options.onNativePromptAccepted,
      resolveWorkPromptLinks:this.options.resolveWorkPromptLinks,
    });
    this.sessions.set(session.id, session);
    return session;
  }

  // Two tabs may share a process while still waiting for different display
  // projections. Neither has a sink yet. Only the last failed opener may retire it.
  private async usingSession<T>(id:string|undefined,work:(s:HostSession)=>Promise<T>,notifyNew=false):Promise<T>{
    const existing=id===undefined?undefined:this.sessions.get(id);
    const session=this.sessionFor(id);
    const claim=this.opening.get(session)??{pending:0,unclaimed:!existing};
    claim.pending++;this.opening.set(session,claim);
    try {
      const result=await work(session);
      if(claim.unclaimed){claim.unclaimed=false;if(notifyNew)this.notifyChange();}
      return result;
    } finally {
      if(--claim.pending===0){
        this.opening.delete(session);
        if(claim.unclaimed&&this.sessions.get(session.id)===session&&!session.hasSinks&&!session.isBusy){
          await session.stop().then(() => {
            if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
          }, () => { /* An unconfirmed stop retains ownership. */ });
        }
      }
    }
  }

  /** v2 control attachment does not load, project or export full native history. */
  async connect(id:string):Promise<HostSession>{
    return this.usingSession(id,async session=>{await session.start();return session;});
  }

  async open(id?:string,after?:number,displayMode?:"compact"|"detailed",resume?:EventResume,viewer?:AbortSignal):Promise<SessionOpenResult>{
    return this.usingSession(id,session=>session.prepare(after,displayMode,resume,viewer),true);
  }

  /** Rename any conversation; a stored-but-idle one is resumed for the call. */
  async rename(id: string, name: string): Promise<void> {
    await this.usingSession(id,async session=>{
      // Naming needs the native binding, not the full transcript projection/export.
      await session.start();await session.rename(name);
    });
    this.notifyChange();
  }

  /** Delete a conversation from the store, stopping its Pi process first. */
  async delete(id: string): Promise<boolean> {
    if (this.sessions.get(id)?.isBusy) throw new SessionBusyError();
    const live = this.sessions.get(id);
    if (live) await live.stop();
    const removed = await this.factory.delete(id);
    if (live && this.sessions.get(id) === live) this.sessions.delete(id);
    this.notifyChange();
    return removed || live !== undefined;
  }

  /** Durable conversations from the store, decorated with what is live right now. */
  async list(): Promise<SessionSummary[]> {
    // Share only an in-flight read within this user's registry. Never cache a
    // completed result or its live running/queue/attention decoration.
    const stored = await (this.listing ??= this.factory.list().finally(() => {
      this.listing = undefined;
    }));
    const known = new Set(stored.map((item) => item.id));
    // Pi writes the session file at startup; a conversation nobody has spoken
    // in yet is noise in a shared list (the opening browser shows it locally).
    const summaries: SessionSummary[] = stored

      .filter((item) => item.messageCount > 0 || this.sessions.get(item.id)?.hasActiveRun || item.engine && item.engine!=="pi")
      .map((item) => {
        const live = this.sessions.get(item.id);
        const attention = live?.attention;
        return { ...item, running: Boolean(live?.hasActiveRun||live?.isTransitioning), ...(live?.queueFrame.items.length?{queued:live.queueFrame.items.length}:{}), ...(attention === undefined ? {} : { attention }) };
      });

    // A conversation that was just opened has no file yet (Pi writes it with
    // the first message). Like Codex, it only appears in everyone's list once
    // it has content; the browser that opened it shows it locally meanwhile.
    for (const session of this.sessions.values()) {
      if (known.has(session.id) || (session.currentState.messageCount === 0 && !session.hasActiveRun && !session.queueFrame.items.length)) continue;
      const now = new Date().toISOString();
      summaries.unshift({
        id: session.id,
        createdAt: now,
        updatedAt: now,
        messageCount: session.currentState.messageCount,
        preview: "",
        running: session.hasActiveRun||session.isTransitioning,
        ...(session.queueFrame.items.length?{queued:session.queueFrame.items.length}:{}),
        ...(session.attention === undefined ? {} : { attention: session.attention }),
      });
    }
    const statuses=await this.options.runStatuses?.();
    return summaries.map(item=>{
      const status=statuses?.get(item.id);
      return {...item,...(status??{})};
    });
  }

  async stopIdle(id:string):Promise<void> {
    const session=this.sessions.get(id);if(!session)return;
    if(session.isBusy)throw new SessionBusyError();
    await session.stop();this.sessions.delete(id);this.notifyChange();
  }

  requireOwner(id: string | undefined, epoch: string): HostSession {
    const session = id && this.sessions.get(id);
    if (!session) throw Error('Execution owner unavailable or changed');
    session.assertOwner(epoch);
    return session;
  }

  get(id: string): HostSession | undefined {
    return this.sessions.get(id);
  }

  /** Only a natural idle close is joinable. A failed stop retains the
   * supervised registry entry, so the normal open guard still rejects it. */
  idleRetirement(id:string){
    const current=this.sessions.get(id);
    return current&&this.retiring.get(current);
  }

  private async retire(session: HostSession): Promise<void> {
    if (this.sessions.get(session.id) !== session) return;
    const empty = session.currentState.messageCount === 0;
    // Keep the registry entry until retirement finishes. A controller arriving
    // mid-stop must not create a second native adapter for the same task.
    try { await session.stop(); }
    catch { return; }
    if (this.sessions.get(session.id) !== session) return;
    // An abandoned empty conversation leaves no trace in the store.
    if (empty) await this.factory.delete(session.id).catch(() => undefined);
    if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
    this.notifyChange();
  }

  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.stop()));
    this.sessions.clear();
  }
}

function isDialogMethod(method: unknown): boolean {
  return method === "select" || method === "confirm" || method === "input" || method === "editor";
}

function counter(n:unknown):n is number {
  return typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
}

// Live events and opened snapshots share this allowlist. In particular never
// forward a tool result, child prompt, path or native thread metadata.
function publicChildren(value:unknown):Pick<SessionState,'subagents'|'subagentsAt'> {
  if(!Array.isArray(value))return {};
  const seen=new Set<string>(), subagents:SubagentDetail[]=[];
  for(const row of value.slice(0,64)){
    if(!row||typeof row.id!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(row.id)||seen.has(row.id)||
       !['running','completed','failed','stopped'].includes(row.status))continue;
    seen.add(row.id);
    const child:SubagentDetail={id:row.id,status:row.status};
    if(typeof row.name==='string'&&/^[^\x00-\x1f\x7f]{1,64}$/.test(row.name))child.name=row.name;
    if(typeof row.model==='string'&&/^[^\x00-\x1f\x7f]{1,128}$/.test(row.model))child.model=row.model;
    const level=subagentThinkingLevel(row.thinkingLevel);
    if(level)child.thinkingLevel=level;
    if(counter(row.tokens))child.tokens=row.tokens;
    if(counter(row.startedAt))child.startedAt=row.startedAt;
    if(row.status!=='running'&&counter(row.endedAt))child.endedAt=row.endedAt;
    subagents.push(child);
  }
  return {subagents,subagentsAt:Date.now()};
}

function toJsonValue(value: unknown, depth = 0): JsonValue {
  if (depth > 12) return "[truncated]";
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((item) => toJsonValue(item, depth + 1));
  if (typeof value === "object") {
    const output: { [key: string]: JsonValue } = {};
    for (const [key, item] of Object.entries(value)) output[key] = toJsonValue(item, depth + 1);
    return output;
  }
  return String(value);
}

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
