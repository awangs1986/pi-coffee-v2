import {backupOperationId,type BackupPlugin} from './backup-plugin.js';
import type {BackupRestore} from './backup-restore.js';
import {sourceDescription,type BackupSource} from './backup-source.js';
import {PluginPolicy} from '../shared/plugin-policy.js';
import {hostPluginInventory} from './plugin-inventory.js';
import {historyPressure,historyPressureFields,HistoryReadBusy} from './recent-history-queue.js';
import {MaintenanceGate} from '../shared/maintenance.js';
import {maintenanceBinding,observeMaintenance,type MaintenanceRoots} from './maintenance-evidence.js';
import {sha} from './restore-files.js';
import {lstat,realpath} from 'node:fs/promises';
import {accountStorage} from './storage-usage.js';
import {ExecutorDrains} from './executor-drain.js';
import {coldRoute,unresolvedHandoffs,type ExecutorRelease,type ExecutorReplacement,type HandoffResult,type HandoffTarget} from './executor-handoff.js';
import {ControlUncertainError} from './session.js';
import type {BusinessLease,HostBusinessController} from './business-controller.js';
import type {ToolReleases} from './tool-registry/releases.js';
import {timed, type ServiceTiming} from '../shared/service-timing.js';
import {CoffeeTools,desktopScope,hostScope} from './tool-registry/service.js';
import {launchFields,unavailableAgent} from './native-launch.js';
import {desktopDirectory} from './desktop-provider.js';
import {desktopFacts,type DesktopSnapshot,type ReceiptScope} from './desktop-journal.js';
import type {ManagedProvider as DesktopProvider} from './desktop-authority.js';
import {bounded,preparationExecution} from './preparation-execution.js';
import {fileURLToPath} from 'node:url';
import {automatedConversationRequest, parsePeerInput, PEER_PATH, RELAY_REQUEST_PREFIX} from '../shared/conversation-relay.js';
import {PeerAccess} from './peer-access.js';
import { ConversationRelayStore, RelayError, relayContext, relayDenied, relayGeneration, relayReady } from './conversation-relay.js';
import { publicDesktopPlugin, publicPluginReleases, type PluginRelease } from '../shared/plugin-release.js';
import { AnswerDeliveries, DELIVERY_MESSAGE_KEY } from './answer-deliveries.js';
import {blocksTaskInteraction,holdTaskLifecycle,requireTaskIdle} from './task-lifecycle.js';
import {checkRepositoryRevision,repositoryError,taskRepositoryGate,workspaceResult} from './task-repository-gate.js';
import {TaskPreparation,type PreparationBudgets} from './task-preparation.js';
import {createCompletionSpeech} from './completion-speech.js';
import type {PersonalRecoveryCollection} from './personal-recovery-collection.js';
import {withBackupRequestIdentity} from './backup-request-identity.js';
import {BackupCoordinator,BackupError,DEFERRED_BACKUP_ENGINES,LEGACY_BACKUP_SCOPE,type RecoveryPublication} from './backup.js';
import type {AccountRecoveryCoordinator} from './account-recovery.js';
import type {RestoreCoordinator} from './restore.js';
import {restoreConflict,type RestoreStage} from './restore-conflict.js';
import type {BackupRepository} from './backup-repository.js';
import type {GiteaBackupJob} from './gitea-backup.js';
import type {BackupJobRunner,BackupInventoryConnection} from './backup-job-runner.js';
import {QueueStore} from './queue-store.js';
import {isTranscriptEvent} from '../../public/display-events.js';
import {administratorTestDescription} from '../../public/administrator-test.js';
import {isWorkConnectionAction,readRunnerInput,remoteInput} from '../shared/runner-input.js';
import {parseRequestTarget} from '../shared/http.js';
import {compactEntry,compactEvent} from "./conversation-projection.js";
import {canLoadLegacyMishu,MishuStateError} from './mishu-state.js';
import {loadMishu, MishuRoster, type MishuInstallation, type MishuPlugin} from './mishu-roster.js';
import {MishuCoreSlot} from './mishu-core-release.js';
import {isRosterDispatch} from './mishu-assignment.js';
import {isWechatRequest} from './mishu-wechat-inbox.js';
import {isInquiry} from "./mishu-inquiry.js";
import {withMishuRoles} from './mishu-role.js';
import {readBusinessRelease,readReleaseIdentity} from '../shared/release.js';
import {readDiskBackupStatus,readDiskBackupSample} from './disk-backup-monitor.js';
import {runLifecycle} from '../shared/run-lifecycle.js';
import type {MishuCoordinator} from './mishu.js';
import {createRequire} from 'node:module';
import {dirname} from 'node:path';
import type {GitHubAccounts} from './github-accounts.js';
import {join} from "node:path";
import {ConversationIndex,ConversationIndexError} from "./conversation-index.js";
import {takeoverId,type TakeoverState} from "./takeover.js";

import type { RunnerManager } from "./runners.js";
import {connectionSettings,PendingConnectionCleanup} from './work-connections.js';
import {editTarget,readTargets,summarizeTargets} from './test-targets.js';
import {connectionIdentity,assistanceWorkspace,ExpiredAssistancePage,UnconfirmedAssistanceRevocation} from './sshme-continuity.js';
import { createHash, randomUUID } from "node:crypto";
import { SkillManager, type SkillManagerOptions } from "./skills.js";
import { capabilitiesFor } from "../shared/protocol.js";
import type { PiRuntimeStatus } from './pi-runtime.js';
import { readJson, json } from "../shared/http.js";
import type { Conversation, Workspaces } from "./workspaces.js";

import { createServer, type IncomingMessage, type ServerResponse, type Server as HttpServer } from "node:http";
import { URL } from "node:url";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
  decodeClientFrame,
  CHAT_ENGINES,
  CONTEXT_RESET_ENGINES,
  parseAgentEngine,
  storedEngine,
  encodeFrame,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  type ClientFrame,
  type HistoryEntry,
  type JsonValue,
  type ServerFrame,
} from "../shared/protocol.js";

import { normalizeUsername, USER_HEADER, ACTOR_HEADER, taskNamespace } from "../shared/identity.js";

import { PI_ONLY_ENGINES, type AgentSessionFactory as PiSessionFactory } from "./agent-adapter.js";

import { HostSession, HostSessionRegistry, SessionBusyError, type SessionSink } from "./session.js";
import type { TransferServer } from "./transfer.js";
import { inspectExecutionCapability, type ExecutionCapability } from "./execution-capability.js";

/**
 * Everything that is private to one Browser User inside the shared User VM:
 * the Pi factory (its own cwd and session store) and the directory uploads
 * land in. Pi's model account (agent dir / auth) is deliberately not part of
 * this: the VM is logged in once and every user's Pi shares that login.
 */
export interface UserScope {
  factory: PiSessionFactory;
  /** Root for this user's inbox / downloads; the transfer server's workdir when omitted. */
  workdir?: string;
  workspaces?: Workspaces;
  skills?: SkillManagerOptions;
  githubAccounts?: GitHubAccounts;
  runners?: RunnerManager;
  sshme?: RunnerManager;
}

export type BackupScheduleAccess=Pick<BackupJobRunner,'status'|'configure'>;
export type BackupRepositoryAccess=Pick<BackupRepository,'status'|'configure'|'exportRecoveryPackage'|'verifyRecoveryPackage'|'rotateRecoveryKey'|'backup'|'recoverInterruptedOperation'|'previewRetention'|'executeRetention'|'retentionPlans'|'recoveryPins'>&Partial<Pick<BackupRepository,'recoveryPoints'>>;
export interface HostServerOptions {
  maintenanceRoots?:MaintenanceRoots;
  maintenanceWrites?:()=>boolean;
  personalSource?: () => Promise<{known:boolean;reason?:string;requalifiedAt?:number}>;
  maintenanceFile?:string;
  pluginPolicyFile?:string;
  pluginOperators?:readonly string[];
  timing?: ServiceTiming;
  business?: HostBusinessController;
  desktopProvider?: DesktopProvider;
  toolReleases?: ToolReleases;
  collaborationScopes?: string;
  preparationBudgets?:PreparationBudgets;
  /** Trusted source coordinator; omitted until native writer custody is verified. */
  backupPlugin?:BackupPlugin;
  backupSource?:BackupSource;
  backupRestore?:BackupRestore;
  backup?: {gitea?:GiteaBackupJob;giteaProfile?:string;collection?:PersonalRecoveryCollection;personal?:boolean;coordinator:BackupCoordinator; restore?:RestoreCoordinator; accountRecovery?:AccountRecoveryCoordinator; repository?:BackupRepositoryAccess; repositoryForActor?:(actor:string|undefined,dataScope:string)=>BackupRepositoryAccess|undefined; configureRepositoryForActor?:(actor:string|undefined,dataScope:string)=>Promise<void>; schedule?:BackupScheduleAccess; scheduleForActor?:(actor:string|undefined,dataScope:string)=>BackupScheduleAccess|undefined; scheduleConnection?:BackupInventoryConnection; binary?:string; activationUnavailable?:string; administrator?:string; scopes?:string[]};


  releaseDir?:string;
  nativeBackupHealth?:(scope:string)=>Promise<import('../shared/service-health.js').NativeBackupHealth>;
  diskBackupStatusDir?: string;
  runtimeStatus?: () => PiRuntimeStatus;
  piExtensionRoots?:()=>readonly string[];
  pluginProvenance?: (mishuEligible: boolean) => Promise<PluginRelease[]>;
  host?: string;
  port?: number;
  token?: string;
  /** Factory for connections that carry no user identity (single-user / local smoke). */
  factory: PiSessionFactory;
  /**
   * Per-user isolation inside the one Host (ADR-0010). Called once per Gitea
   * login name the Web Server forwards; the returned scope is cached. When
   * omitted, every connection shares `factory`.
   */
  scopeForUser?: (user: string) => UserScope | Promise<UserScope>;
  /**
   * Refuse connections that carry no user identity. Multi-user deployments
   * set this so a misconfigured Web Server cannot open the shared root scope.
   */
  requireUser?: boolean;
  /** Existing saved coordination scopes; recovery starts only after runtime HTTP listens. */
  savedMishuScopes?: () => AsyncIterable<string | undefined>;
  mishuEnabled?: boolean;
  /** Explicit compatibility for embedders of the original coordinator only. */
  mishuLegacy?: boolean;
  sharedSkillOwner?: string;
  /** Additional authenticated identities allowed to manage the shared native Skill library. */
  sharedSkillManagers?: string[];
  eventBufferSize?: number;
  /** Stop idle Pi processes after this long; the conversation stays in Pi's session store. */
  idleTimeoutMs?: number;
  /** LocalSend v2 transfer endpoint on the User VM; browsers are told about it after `opened`. */
  transfer?: TransferServer;
  workspaces?: Workspaces;
  skills?: SkillManagerOptions;
  githubAccounts?: GitHubAccounts;
  runners?: RunnerManager;
  sshme?: RunnerManager;

  /** Poll interval for turns driven outside this Host (terminal take-over); default 3 s. */
  externalPollMs?: number;
  /** Deadline for auxiliary native reads; they never occupy the task command queue. */
  metadataTimeoutMs?: number;
  /** Durable display index; defaults to the user workspace metadata directory. */
  conversationIndexRoot?: string;
  syncProtocolV2?: boolean;
}

const REPOSITORY_UNAVAILABLE={configured:false,enabled:false,errorCode:'repository_status_unavailable',activationUnavailable:'Backup repository service is unavailable; configuration and coverage cannot be confirmed',jobs:[],points:[]};
async function repositoryStatus(factory:()=>BackupRepositoryAccess|undefined,scope:string,activationUnavailable?:string){
  try{const repository=factory();return repository?{...await repository.status(scope),...(activationUnavailable?{activationUnavailable}:{})}:undefined;}catch{return {...REPOSITORY_UNAVAILABLE};}
}
async function retentionStatus(factory:()=>BackupRepositoryAccess|undefined,scope:string){
  try{const repository=factory();if(!repository)return undefined;const [plans,pins]=await Promise.all([repository.retentionPlans(scope),repository.recoveryPins(scope)]);return {available:true,plans,pins};}catch{return {available:false,errorCode:'retention_status_unavailable',plans:[],pins:[]};}
}
function repositoryClientOrUnavailable(factory:()=>BackupRepositoryAccess|undefined):BackupRepositoryAccess|undefined{
  try{return factory();}catch{
    const unavailable=async():Promise<never>=>{throw new BackupError('repository_status_unavailable','Backup repository service unavailable');};
    return {status:unavailable,configure:unavailable,exportRecoveryPackage:unavailable,verifyRecoveryPackage:unavailable,rotateRecoveryKey:unavailable,backup:unavailable,recoverInterruptedOperation:unavailable,previewRetention:unavailable,executeRetention:unavailable,retentionPlans:unavailable,recoveryPins:unavailable};
  }
}

/** A factory is authoritative even when unavailable; never reuse the privileged
 * worker object as an HTTP/socket fallback. */
function scopedSchedule(factory:()=>BackupScheduleAccess|undefined):BackupScheduleAccess{
  const require=()=>{const value=factory();if(!value)throw new BackupError('schedule_unavailable','Schedule service unavailable');return value;};
  return {status:scope=>require().status(scope),configure:input=>require().configure(input)};
}
async function scheduleStatus(schedule:BackupScheduleAccess,scope:string){try{return await schedule.status(scope);}catch{return {available:false,errorCode:'schedule_status_unavailable',workerState:'unknown'};}}

/** A user's registry plus the bookkeeping the server keeps beside it. */
interface UserSlot {
  preparation?:TaskPreparation;
  speech?:ReturnType<typeof createCompletionSpeech>;
  authenticatedActor?:string;
  authenticatedAdministrator?:string;
  backupAdministrator?:string;
  backup?:BackupCoordinator;
  restore?:RestoreCoordinator;
  repository?:BackupRepositoryAccess;
  schedule?:BackupScheduleAccess;
  repositoryActivationUnavailable?:string;
  mishu?:MishuCoordinator;
  roster?:MishuRoster;
  user: string | undefined;
  workdir?: string;
  factory: PiSessionFactory;
  registry: HostSessionRegistry;
  index?: ConversationIndex;
  broadcastTimer?: ReturnType<typeof setTimeout>;
  workspaces?: Workspaces;
  skills?: SkillManager;
  githubAccounts?: GitHubAccounts;
  runners?: RunnerManager;
  sshme?: RunnerManager;
  lifecycleLocks: Set<string>;
  executorHolds: Map<string,()=>void>;
  workspaceReads: Map<string, Promise<unknown>>;
  artifactHolds:Map<string,{active:number;release:()=>void}>;
  answerDeliveries?: AnswerDeliveries;

}

// Return only the Host operation identity and bounded result flags. Native
// IDs, files, secrets, evidence digests and arbitrary provider text stay local.
function publicDesktopReceipt(state:DesktopSnapshot){
 const op=state.operation;
 const safeId=(value:string)=>typeof value==='string'&&/^[a-f0-9-]{36}$/i.test(value)?value:undefined;
 const safeFile=(value?:string)=>value&&['disk_verified','observed','changed','missing','mismatch','unchanged','file_unavailable','receipt_unavailable'].includes(value)?value:undefined;
 const status=(value:unknown)=>value==='delivered'||value==='verified'||value==='refused'?value:'effect_unknown';
 const display=state.displayReturned===false?'unconfirmed':state.display==='failed'?'failed':
  state.display==='returned'?'returned':state.display==='not_requested'?'not_requested':'unconfirmed';
 const progress=op?.progress;
 const file=safeFile(op?.fileEvidence?.state);
 const document=state.document;
 const checked=safeFile(document?.file);
 return {
  confirmed:state.confirmed===true,display,
  ...(typeof state.displayReturned==='boolean'?{displayReturned:state.displayReturned}:{}),
  outcome:state.outcome==='none'?'none':status(state.outcome),
  revision:Number.isSafeInteger(state.revision)?state.revision:0,
  ...(document&&checked&&safeId(document.operationId)?{document:{
   operationId:document.operationId,file:checked,
   ...(checked==='disk_verified'&&(document.progress==='waiting_reopen'||document.progress==='reopened')?{progress:document.progress}:{}),
  }}:{}),
  ...(op?{operation:{
   operationId:safeId(op.operationId),...desktopFacts(op),
   status:status(op.status),canReplay:false,
   dispatch:op.dispatch==='not_sent'||op.dispatch==='sent'?op.dispatch:'unknown',
   ...(progress&&['completed','partial','started','unknown','not_started'].includes(progress)?{progress}:{}),
   ...(file?{file}:{}),
  }}:{})
 };
}

async function backupStatuses(slot:UserSlot){
 if(!slot.workspaces)return [];
 return Promise.all((await slot.workspaces.list()).conversations.map(task=>slot.backup?slot.backup.status(slot.user??LEGACY_BACKUP_SCOPE,task.id,task.engine??'pi'):Promise.resolve({taskId:task.id,engine:task.engine??'pi',state:'unprotected',coverage:DEFERRED_BACKUP_ENGINES.includes(task.engine??'pi')?'excluded':'unavailable',checkpointId:null,captureAt:null,ageMs:null,stale:false,reason:DEFERRED_BACKUP_ENGINES.includes(task.engine??'pi')?'Deferred engine outside this release':'Native writer coverage is not verified'})));
}

export interface HostAddress {
  host: string;
  port: number;
}

/**
 * Private WebSocket listener for User VM sessions.  It owns no Pi details;
 * those live behind PiSessionFactory.
 */
export class HostServer {
  private readonly maintenance:MaintenanceGate;
  private readonly pluginPolicy:PluginPolicy;
  // Private evidence on this exact Host instance. The Supervisor owns the
  // durable operation and authorization. Never infer an acknowledgement
  // from an empty registry after a new Host has taken over.
  private lastInterrupt?:{operationId:string;generation:number;turns:string;queues:string;
    saved:string;phase:'issued'|'acknowledged'};
  private interruptEvidence(){
    const receipt=this.lastInterrupt;
    if(!receipt)return;
    const gate=this.maintenance.read();
    if(gate?.operationId===receipt.operationId&&gate.generation>=receipt.generation)return {...receipt};
  }
  private readonly host: string;
  private readonly port: number;
  private readonly token?: string;
  private readonly factory: PiSessionFactory;
  private readonly scopeForUser?: (user: string) => UserScope | Promise<UserScope>;
  private readonly requireUser: boolean;
  private readonly sharedSkillOwner?:string;
  private activeExports=0;
  private readonly registryOptions: { eventBufferSize?: number; idleTimeoutMs?: number; externalPollMs?: number };
  /** Key: normalised user name, or "" for identity-less connections. */
  private readonly slots = new Map<string, Promise<UserSlot>>();
  // Environment issuance is synchronous. Keep the scoped authority, never
  // a cached window ID or a grant that can outlive a roster change.
  private readonly peerRosters = new Map<string, Pick<MishuRoster,'permitsPeer'>>();
  private preparationScopes=new WeakMap<Workspaces,{preparation:TaskPreparation;locks:Set<string>;registries:Set<HostSessionRegistry>;slots:Set<UserSlot>}>();
  private readonly taskPreparations = new Set<Promise<void>>();
  private readonly transferTargets = new Map<string, { slot: Promise<UserSlot>; sessionId: string }>();
  private readonly transfer?: TransferServer;
  private readonly http: HttpServer;
  private readonly peerAccess:PeerAccess;
  private readonly coffee:CoffeeTools;
  private readonly detachWithdrawal?:()=>void;
  private readonly mishuHttp: HttpServer;
  private readonly sockets = new Set<HostSocket>();
  private readonly wsServer: WebSocketServer;
  private started = false;
  private closing = false;
  private closePromise?: Promise<void>;
  private savedScopeRecovery?:Promise<void>;
  private readonly apiOperations = new Set<Promise<void>>();
  private mutatingRequests=0;
  private readonly backgroundOperations = new Set<Promise<unknown>>();
  private readonly workspaces?: Workspaces;
  private execution?:ExecutionCapability;
  private readonly skillsOptions?: SkillManagerOptions;
  private readonly githubAccounts?: GitHubAccounts;
  private readonly runners?: RunnerManager;
  private readonly sshme?: RunnerManager;
  private readonly conversationIndexRoot?:string;
  private readonly syncV2Enabled:boolean;
  private readonly installation: MishuInstallation;
  private readonly coreSlot?:MishuCoreSlot;
  private mishuSuspended=false;
  suspendMishuCore(){this.mishuSuspended=true;}
  /** Trusted in-process policy owner. No executable is selected by HTTP or WS. */
  mishuCoreOwner(){
    const slot=this.coreSlot;
    if(!slot||!this.mishuEnabled||this.closing)return;
    return {baseline:slot.baseline,status:()=>slot.status(),select:(plugin:MishuPlugin,generation:number)=>{
      const idle=!this.closing&&this.mishuEnabled&&(!this.started||!this.maintenance.blocked())&&
        [...this.peerRosters.values()].every(roster=>roster instanceof MishuRoster&&roster.canSwitchCore());
      return slot.select(plugin,generation,idle);
    }};
  }
  private readonly legacyEnabled: boolean;
  private get mishuEnabled(){return !this.mishuSuspended && (this.legacyEnabled || Boolean(this.installation.plugin)) && this.options.runtimeStatus?.().mode !== 'emergency';}

  constructor(private readonly options: HostServerOptions) {
    this.maintenance=new MaintenanceGate(options.maintenanceFile);
    this.pluginPolicy=new PluginPolicy(options.pluginPolicyFile);
    this.coffee=new CoffeeTools(options.desktopProvider,options.toolReleases,this.pluginPolicy);
    this.detachWithdrawal=options.desktopProvider?.subscribe?.((binding,notice)=>{
      const {scope,task,generation}=binding;
      void this.slots.get(hostScope(scope))?.then(async slot=>{
        const current=await this.desktopReceiptBinding(slot,task);
        if(current&&current.binding.scope===scope&&current.binding.generation===generation&&
           binding.target.purpose===current.binding.target.purpose&&binding.target.revision===current.binding.target.revision)
          slot.registry.get(task)?.desktopStopped(notice);
      }).catch(()=>{ /* The private receipt remains available on reconnect. */ });
    });
    this.peerAccess = new PeerAccess(options.collaborationScopes);
    this.conversationIndexRoot=options.conversationIndexRoot;
    this.syncV2Enabled=options.syncProtocolV2??process.env.PI_COFFEE_SYNC_V2!=="off";
    const requested = options.mishuEnabled === true;
    this.legacyEnabled = requested && options.mishuLegacy === true && Boolean(this.mishuExtension());
    const installed=loadMishu(requested && !options.mishuLegacy, options.runtimeStatus?.().mode === 'emergency');
    if(installed.plugin){
      this.coreSlot=new MishuCoreSlot(installed.plugin);
      this.installation={plugin:this.coreSlot.plugin};
    }else this.installation=installed;
    this.factory = options.factory;
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 8788;
    this.token = options.token;
    this.transfer = options.transfer;

    this.factory = options.factory;
    this.scopeForUser = options.scopeForUser;
    this.requireUser = options.requireUser === true;
    this.sharedSkillOwner = options.sharedSkillOwner;
    this.workspaces = options.workspaces;
    this.skillsOptions = options.skills;
    this.githubAccounts=options.githubAccounts;
    this.runners = options.runners; this.sshme = options.sshme;
    this.registryOptions = {

      eventBufferSize: options.eventBufferSize,
      ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
      ...(options.externalPollMs === undefined ? {} : { externalPollMs: options.externalPollMs }),
    };
    const handleRequest = (request:IncomingMessage, response:import("node:http").ServerResponse) => {
      if(this.closing){json(response,503,{error:"Host is stopping"});return;}
      if(request.url==='/work-status'&&['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.socket.remoteAddress??'')){
        if(this.rejectMaintenance(response))return;
        const operation=this.coffee.workStatus(request,response);
        this.apiOperations.add(operation);
        void operation.finally(()=>this.apiOperations.delete(operation));
        return;
      }
      if(request.url?.startsWith("/api/")) {
        const mutating=request.method!=='GET'||request.url.endsWith('/retry');
        if(mutating)this.mutatingRequests++;
        const operation=this.handleApi(request,response).catch(()=>{if(!response.headersSent)json(response,500,{error:"Host operation failed"});else response.destroy();});
        if(mutating)void operation.finally(()=>{this.mutatingRequests--;}).catch(()=>{});
        this.apiOperations.add(operation);
        void operation.then(()=>this.apiOperations.delete(operation),()=>this.apiOperations.delete(operation));
        return;
      }
      if (request.url === "/healthz") {
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ ok: true, role: "host", runtime:options.runtimeStatus?.(), protocolVersion: PROTOCOL_VERSION, capabilities:{mishuEnabled:this.mishuEnabled,giteaCheckouts:Boolean(this.workspaces),chatWorkspaces:Boolean(this.workspaces),ownerEnvironment:this.execution?.ownerEnvironment ?? false,passwordlessRoot:this.execution?.passwordlessRoot ?? false} }));
        return;
      }
      response.writeHead(404);
      response.end();
    };
    this.http = createServer(handleRequest);
    this.mishuHttp = createServer((request,response)=>{
      if(request.url==='/coffee-tools'){
        if(this.closing){json(response,503,{error:'Host is stopping'});return;}
        if(this.rejectMaintenance(response))return;
        const operation=this.coffee.handle(request,response);
        this.apiOperations.add(operation);
        void operation.finally(()=>this.apiOperations.delete(operation));
        return;
      }
      if (request.url === PEER_PATH) {
        if (this.closing) {json(response,503,{error:'Host is stopping'});return;}
        const operation = this.handlePeer(request,response).catch(() => {
          if (!response.headersSent) json(response,409,{error:'Conversation operation unavailable'});
        });
        this.apiOperations.add(operation);
        void operation.finally(() => this.apiOperations.delete(operation));
        return;
      }
      if(request.url!=='/api/mishu/runtime'){json(response,404,{error:'Not found'});return;}
      handleRequest(request,response);
    });
    this.wsServer = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    this.http.on("upgrade", (request, socket, head) => {try{this.handleUpgrade(request,socket,head);}catch{socket.destroy();}});
    this.wsServer.on("connection", (socket, request) => {

      // The user name was validated during the upgrade; a connection without
      // one belongs to the identity-less (single-user) slot.
      const user = normalizeUsername(request.headers[USER_HEADER]);
      const actor=normalizeUsername(request.headers[ACTOR_HEADER]);
      const owner = this.slotFor(user);
      const slot = owner.then(slot=>({...slot,authenticatedActor:actor,
        // A tokenless local Host cannot authenticate forwarded actor headers.
        authenticatedAdministrator:this.token?.trim() && actor===slot.backupAdministrator ? actor : undefined,
        ...(this.options.backup?.repositoryForActor?{repository:repositoryClientOrUnavailable(()=>this.options.backup!.repositoryForActor!(actor,user??LEGACY_BACKUP_SCOPE))}:{}),...(this.options.backup?.scheduleForActor?{schedule:scopedSchedule(()=>this.options.backup!.scheduleForActor!(actor,user??LEGACY_BACKUP_SCOPE))}:{})}));
      const hostSocket = new HostSocket(socket, slot, this.transfer, (scope, sessionId) => {
        // HTTP logout and upload imports check the canonical slot by identity.
        // The actor-specific WebSocket view is a copy, not the grant owner.
        this.transferTargets.set(scope, { slot:owner, sessionId });
      }, options.metadataTimeoutMs ?? 10000,this.syncV2Enabled,work=>this.trackBackground(work),this.mishuEnabled,()=>this.closing,this.maintenance);
      this.sockets.add(hostSocket);
      hostSocket.onClose = () => this.sockets.delete(hostSocket);
    });
  }

  /** The legacy native MCP path remains disabled. r1 uses a separate restricted Chat. */
  async mishuSourceContext(_user:string|undefined,_id:string):Promise<undefined>{return undefined;}

  async mishuRuntime(user:string|undefined,id:string):Promise<{extensions:string[];env:Record<string,string>}> {
    if(!this.mishuEnabled)return {extensions:[],env:{}};
    const slot=await this.slotFor(user);
    if(slot.roster){
      const address=this.mishuHttp.address();
      if(address&&typeof address!=='string'){
        const config=await slot.roster.configuration(id,`http://127.0.0.1:${address.port}/api/mishu/runtime`).catch(()=>undefined);
        if(config)return config;
      }
      return {extensions:[],env:{}};
    }
    if(!slot.mishu)return {extensions:[],env:{}};
    const task=await slot.workspaces?.lookup(id);if(!task||task.archived||task.workspaceRemoved||task.cleanupStarted||task.creationState&&task.creationState!=='ready'||task.takeover?.status==='preparing'||task.forking?.status==='preparing'||task.workspaceKind!=='chat'||(task.engine??'pi')!=='pi')return {extensions:[],env:{}};
    const extension=this.mishuExtension();if(!extension)return {extensions:[],env:{}};
    const address=this.mishuHttp.address();if(!address||typeof address==='string')throw Error('MISHU local interface is not listening');
    try{const env=await slot.mishu.environment(id,`http://127.0.0.1:${address.port}/api/mishu/runtime`);
      return {extensions:env.PI_COFFEE_MISHU_TOKEN?[extension]:[],env};
    }catch(error){if(error instanceof MishuStateError)return {extensions:[],env:{}};throw error;}
  }
  private mishuExtension():string|undefined {
    if(this.options.runtimeStatus?.().mode==='emergency')return undefined;
    try{return dirname(createRequire(import.meta.url).resolve('pi-coffee-mishu/package.json'));}catch{return undefined;}
  }
  /** Private operator channel only. This augments disk and device checks
   * with live admission state, without opening cold tasks or exposing IDs. */
  async maintenanceWork(interrupt?:{operationId:string;generation:number;turns:string;queues:string}){
    const roots=this.options.maintenanceRoots;
    if(!roots)throw Error('Maintenance scope unavailable');
    const slots=await Promise.all([...this.slots.values()]);
    const allTurns=()=>slots.map(slot=>[slot.user??'',slot.registry.maintenanceTurns(),slot.registry.maintenanceExecutors()] as const);
    const running=allTurns();
    const active=new Map(running.map(([name,rows])=>[name,new Map(rows.map(row=>[row.id,row.commands]))]));
    const targets=running.flatMap(([name,rows],i)=>rows.map(turn=>({turn,name,slot:slots[i],
      session:slots[i].registry.get(turn.id)!})));
    const forceScopes=[...new Set(running.filter(([,rows,owners])=>rows.length||owners.length).map(([name])=>sha(name)))].sort();
    const managed=running.reduce((sum,[,,executors])=>sum+executors.filter(([,owner])=>owner).length,0);
    const unchanged=()=>{
      if(this.slots.size!==slots.length||JSON.stringify(allTurns())!==JSON.stringify(running)||
          targets.some(({turn,session,slot})=>slot.registry.get(turn.id)!==session))
        throw Error('Maintenance changed');
    };
    const inspect=async()=>{
      const {running:disk,...cold}=await observeMaintenance(roots,active);
      const proofs=await Promise.all(targets.map(async({turn,name,slot,session})=>{
        const saved=disk.get(JSON.stringify([name,turn.id]));
        const store=slot.workspaces;
        if(!turn.eligible||!store||!slot.index||!saved?.receipt||
            [...this.preparationScopes.get(store)?.registries??[]].some(owner=>owner!==slot.registry&&owner.get(turn.id)))return;
        const owner=await this.executorIdentity(slot.user,turn.id);
        const task=await store.lookup(turn.id);
        if(!owner||owner.expectedOwnerEpoch!==turn.owner||!task?.cwd||task.runState!=='running'||
           task.lastRunStatus!=='running'||maintenanceBinding(task)!==saved.binding||
           JSON.stringify(saved.held)!==JSON.stringify(session.queueFrame.items.map(row=>row.id)))return;
        const cwd=await store.cwd(turn.id).catch(()=>undefined);
        if(!cwd||cwd!==task.cwd||await realpath(cwd)!==cwd)return;
        const directory=await lstat(cwd,{bigint:true});
        if(!directory.isDirectory())return;
        const tools=await this.toolActivity(slot.user,turn.id);
        if(tools.unknown||tools.inFlight||tools.unresolved||tools.revoking||tools.revoked)return;
        return {binding:saved.binding,receipt:saved.receipt,dev:String(directory.dev),ino:String(directory.ino),revision:tools.revision};
      }));
      unchanged();
      const turns=sha(JSON.stringify([running,proofs]));
      const live=slots.reduce((state,slot)=>{
        const summary=slot.registry.maintenanceSummary();
        state.busy+=summary.busy;
        state.writes ||= summary.writes || slot.lifecycleLocks.size>0;
        return state;
      },{busy:0,writes:!!(cold.writes||running.some(([, ,owners])=>owners.some(([, ,state])=>state==='unknown'))||this.closing||
        this.taskPreparations.size||this.mutatingRequests||this.options.backup?.coordinator.captureInFlight||
        this.transfer?.maintenanceWrites()||this.options.maintenanceWrites?.())});
      const devices=cold.devices||this.coffee.maintenanceBlocked();
      const interruptible=live.busy>0&&live.busy===targets.length&&proofs.every((proof,i)=>proof&&
        this.coffee.maintenanceToolReady(targets[i].name,targets[i].turn.id,proof.revision))&&
        !live.writes&&!devices&&!cold.queues.pending&&!cold.queues.unknown;
      return {...cold,...live,turns,devices,managed,forceScopes,interruptible};
    };
    if(!interrupt){
      const work=await inspect(),interruptReceipt=this.interruptEvidence();
      return {...work,...(interruptReceipt?{interruptReceipt}:{})};
    }
    const gate=()=>{
      const record=this.maintenance.read();
      if(record?.phase!=='interrupting'||record.deadline<=Date.now()||record.operationId!==interrupt.operationId||
        record.generation!==interrupt.generation||record.generation<=(this.lastInterrupt?.generation??0)||
        record.operationId===this.lastInterrupt?.operationId)
        throw Error('Maintenance changed');
      return record.deadline;
    };
    const check=(work:Awaited<ReturnType<typeof inspect>>)=>{
      unchanged();
      if(!work.interruptible||work.turns!==interrupt.turns||work.queues.digest!==interrupt.queues||
          this.coffee.maintenanceBlocked())throw Error('Maintenance changed');
    };
    const deadline=gate();
    const release=targets.map(({session})=>session.holdRetirement());
    try{
      check(await bounded(inspect,deadline-Date.now()));
      const histories=await bounded(()=>Promise.all(targets.map(async({session,slot,turn})=>{
        const history=await session.saveMaintenanceTurn(async snapshot=>{
          if(gate()!==deadline)throw Error('Maintenance changed');
          unchanged();
          await slot.workspaces!.exportHistory(turn.id,snapshot,true);
        });
        await Promise.all([slot.index!.flush(turn.id),slot.workspaces!.runStatuses()]);
        return history;
      })),deadline-Date.now());
      const frozen=await bounded(inspect,deadline-Date.now());
      check(frozen);
      if(histories.some(row=>!row.current())||gate()!==deadline)throw Error('Maintenance changed');
      const {operationId,generation,turns,queues}=interrupt;
      const saved=sha(JSON.stringify([operationId,generation,turns,queues,frozen.continuity,histories.map(row=>row.digest)]));
      const issued={operationId,generation,turns,queues,saved,phase:'issued' as const};
      this.lastInterrupt=issued;
      // All owners have passed the same frozen cut. Never select fresh targets
      // after an await or treat a Stop reply as proof of process exit.
      const stops=targets.map(async({session,slot,turn})=>{
        await session.interruptTurn(turn);
        const [statuses]=await Promise.all([slot.workspaces!.runStatuses(),slot.index!.flush(turn.id)]);
        if(statuses.get(turn.id)?.runStatus!=='interrupted')throw Error('Maintenance outcome unknown');
      });
      const settled=Promise.all(stops).then(()=>{
        // A delayed native terminal can attest the original request. It may
        // never authorize a new control or change another operation.
        if(this.lastInterrupt===issued)this.lastInterrupt={...issued,phase:'acknowledged'};
      });
      await bounded(()=>settled,deadline-Date.now());
      return {...frozen,saved,interruptReceipt:this.interruptEvidence(),interruptible:false,
        busy:slots.reduce((n,s)=>n+s.registry.maintenanceSummary().busy,0)};
    }finally{for(const unpin of release)unpin();}
  }
  // Trusted in-process publication only. Do not open a scope, install a
  // provider, or expose per-user grants to the resident control socket.
  managedPluginPolicy(){
    return {...(this.pluginPolicy.read()??this.pluginPolicy.snapshot()),mishu:this.mishuEnabled};
  }

  private async currentPluginInventory(){
    const inventory=await hostPluginInventory(this.options,this.installation,this.mishuEnabled);
    let policy;
    try{policy=this.pluginPolicy.read();}catch{/* leave operator controls unavailable */}
    const mask=policy??this.pluginPolicy.snapshot();
    for(const row of inventory?.plugins??[]){
      if((row.id==='runner.inspect'&&!mask.inspect)||(row.id==='desktop-runner'&&!mask.desktop)){
        row.state=row.id==='desktop-runner'&&!this.coffee.desktopReturned()?'unavailable':'disabled';
        delete row.effectiveVersion;
      }
    }
    return {inventory,policy};
  }
  private rejectMaintenance(res:ServerResponse){
    const error=this.maintenance.error();
    if(!error)return false;
    json(res,503,{error});
    return true;
  }

  private async handleApi(req: IncomingMessage, res: import("node:http").ServerResponse,admitted=false,identified=false):Promise<void> {
    if(req.url==='/api/mishu/runtime'){
      if(!this.mishuEnabled){json(res,503,{error:'MISHU is disabled on this Host'});return;}
      if(req.method!=='POST'){json(res,405,{error:'Use POST'});return;}
      const token=req.headers.authorization?.replace(/^Bearer /,'')??'';
      const slots=await Promise.all([...this.slots.values()]);
      if(this.installation.plugin){
        const address=this.mishuHttp.address();
        const owner=slots.find(s=>s.roster?.accepts(token));
        if(!address||typeof address==='string'||req.socket.localPort!==address.port||!owner?.roster||
            req.headers[USER_HEADER]!==undefined||req.headers[ACTOR_HEADER]!==undefined){
          json(res,401,{error:'Invalid MISHU capability'});return;
        }
        try{
          const input=await readJson(req,32768);
          if(this.rejectMaintenance(res))return;
          const result=await owner.roster.runtime(token,input);
          if(!this.mishuEnabled)throw Error('Disabled');
          json(res,200,result);
        }catch{json(res,409,{error:'MISHU request unavailable'});}return;
      }
      const slot=slots.find(s=>s.mishu?.accepts(token));
      if(!slot?.mishu){json(res,401,{error:'Invalid MISHU capability'});return;}
      let release:(()=>void)|undefined;try{release=slot.workspaces?.backupWriterFence?.beginWriter('platform');const input=await readJson(req,32768);if(this.rejectMaintenance(res))return;json(res,200,await slot.mishu.runtime(token,input));}catch(e){json(res,409,{error:e instanceof Error?e.message:'MISHU operation failed'});}finally{release?.();}return;
    }
    if(!this.token || req.headers.authorization !== `Bearer ${this.token}`) {json(res,401,{error:"Unauthorized"});return;}
    const rawUser=req.headers[USER_HEADER], user=normalizeUsername(rawUser);
    const rawActor=req.headers[ACTOR_HEADER],actor=normalizeUsername(rawActor);
    if(rawActor!==undefined&&!actor){json(res,400,{error:'Valid actor identity required'});return;}
    if ((rawUser!==undefined && !user) || (!user && this.requireUser)) {json(res,400,{error:"Valid user identity required"});return;}
    if(req.url==='/api/backup-source'){
      // Local service transport only. No Web proxy, caller-chosen actor, slot
      // creation or platform writer admission during a consistent read.
      res.setHeader('cache-control','no-store');
      if(req.method!=='POST'){json(res,405,{error:'Use POST'});return;}
      if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress??'')||
          actor!==(this.options.backup?.administrator??(process.env.PI_COFFEE_BACKUP_ADMIN?.trim() || "!disabled!"))||user!==actor){
        json(res,403,{error:'forbidden'});return;
      }
      const source=this.options.backupSource;
      if(!source){json(res,503,{error:'source_unavailable'});return;}
      const input=await readJson(req,1024*1024);
      if(input?.action==='describe'&&Object.keys(input).length===1){json(res,200,sourceDescription);return;}
      if(!input||Object.keys(input).length!==2){json(res,400,{error:'invalid_request'});return;}
      if(!['status','restore-status'].includes(input.action)&&this.rejectMaintenance(res))return;
      try{
        if(['restore-preview','restore-confirm','restore-status'].includes(input.action)){
          const restore=this.options.backupRestore;
          if(!restore){json(res,503,{error:'restore_unavailable'});return;}
          const reply=await withBackupRequestIdentity(actor,user,async()=>{
            if(input.action==='restore-status'&&backupOperationId(input.operationId))return restore.status(actor,input.operationId);
            if(input.action==='restore-preview'&&input.request)return restore.preview(actor,input.request);
            if(input.action==='restore-confirm'&&input.request)return restore.confirm(actor,input.request);
            throw new BackupError('invalid_request','Invalid restore request');
          });
          json(res,200,reply);return;
        }
        if(input.action==='export'&&input.request){json(res,200,await source.export(input.request));return;}
        if((input.action==='status'||input.action==='release')&&backupOperationId(input.operationId)){
          json(res,200,await source[input.action as 'status'|'release'](input.operationId));return;
        }
        json(res,400,{error:'invalid_request'});
      }catch(error){
        json(res,409,{error:error instanceof BackupError?error.code:'source_unavailable'});
      }
      return;
    }
    const preview = req.url === '/api/storage/preview';
    if (preview || req.url === '/api/storage' || req.url?.startsWith('/api/storage?')) {
      res.setHeader('cache-control','no-store');
      if (req.method !== 'GET') {json(res,405,{error:'Use GET'});return;}
      if (!preview && req.url !== '/api/storage') {json(res,400,{error:'Unexpected storage parameters'});return;}
      // Never construct a scope, run startup reconciliation or resume a task
      // to answer the disk-usage query.
      const slot = await this.slots.get(user ?? '');
      const store = user && !this.scopeForUser ? undefined : slot?.workspaces ?? (user ? undefined : this.workspaces);
      if (!store) {json(res,503,{error:'workspace_not_open'});return;}
      const viewer = new AbortController();
      res.once('close',()=>{if(!res.writableFinished)viewer.abort();});
      try {
        const report = await accountStorage(store,user ?? '',viewer.signal,preview ? id=>Boolean(slot &&
          !this.closing && !slot.registry.get(id) && !slot.lifecycleLocks.has(id) && !slot.artifactHolds.has(id) &&
          !this.transferTargets.has(transferScope(user,id))) : undefined);
        if (!res.destroyed) json(res,report?200:429,report??{error:'storage_busy'});
      } catch {if(!res.destroyed)json(res,503,{error:'storage_unavailable'});}
      return;
    }
    // Observation must not start a task registry, reconcile workspaces or probe a CLI.
    if(req.url==='/api/release-center/runtime'){
      if(req.method!=='GET'){json(res,405,{error:'Use GET'});return;}
      const [host,inventory]=await Promise.all([
        readBusinessRelease(this.options.releaseDir??process.cwd(),this.options.business),
        this.currentPluginInventory().then(value=>value.inventory),
      ]);
      json(res,200,{host,inventory});return;
    }
    if(req.url==='/api/service-health'){
      if(req.method!=='GET'){json(res,405,{error:'Use GET'});return;}
      // Never construct a scope, launch a CLI, initialize a scheduler, or
      // load a provider for a health read. Existing caches are evidence only.
      const slot=await this.slots.get(user??'')?.catch(()=>undefined);
      const factory=slot?.factory??(!user?this.factory:undefined);
      const administrator=actor===(this.options.backup?.administrator??(process.env.PI_COFFEE_BACKUP_ADMIN?.trim() || "!disabled!"));
      const [inventory,native,disk]=await Promise.all([
        this.currentPluginInventory().then(value=>value.inventory).catch(()=>undefined),
        administrator?this.options.nativeBackupHealth?.(user??LEGACY_BACKUP_SCOPE).catch(()=>undefined):undefined,
        administrator&&this.options.diskBackupStatusDir?readDiskBackupSample(this.options.diskBackupStatusDir):undefined,
      ]);
      const engines=(factory?.engineObservations?.()??[]).map(({id,checkedAt,status,available})=>
        ({id,checkedAt,status,available}));
      json(res,200,{observedAt:new Date().toISOString(),maintenance:this.maintenance.blocked(),
        session:slot?.registry.hasAttachedSession()?'attached':'unknown',inventory,engines,
        ...(administrator?{backups:{native,...disk}}:{})});
      return;
    }
    if(req.url==='/api/plugins/selection'){
      if(req.method!=='POST'){json(res,405,{error:'Use POST'});return;}
      const input=await readJson(req,2048);
      const owner=input?.owner;
      const bound=typeof owner==='string'&&actor&&user&&(
        /^id:[1-9][0-9]*$/.test(owner)&&user==='gitea-'+owner.slice(3)||
        owner==='login:'+actor&&user===actor);
      if(!bound||!this.options.pluginOperators?.includes(owner)||
        Object.keys(input).sort().join(',')!=='owner,selection'){
        json(res,403,{error:'plugin_selection_forbidden'});return;
      }
      if(this.rejectMaintenance(res))return;
      try{
        const desktop=input.selection?.plugin==='desktop-runner';
        if(desktop&&input.selection.enabled===true&&!this.coffee.desktopReturned()){
          json(res,409,{error:'desktop_stop_unconfirmed'});return;
        }
        const next=this.pluginPolicy.change(input.selection);
        if(desktop&&!next.desktop&&!await this.coffee.disableDesktop()){
          json(res,409,{error:'desktop_stop_unconfirmed'});return;
        }
        const policy=this.pluginPolicy.read();
        if(JSON.stringify(next)!==JSON.stringify(policy))throw Error();
        json(res,200,{policy});
      }catch{json(res,409,{error:'plugin_selection_changed'});}
      return;
    }
    if(req.url==='/api/plugins'){
      if(req.method!=='GET'){json(res,405,{error:'Use GET'});return;}
      const {inventory,policy}=await this.currentPluginInventory();
      json(res,200,{...inventory,policy});return;
    }
    if(req.url==='/api/history-pressure'){
      if(req.method!=='GET'){json(res,405,{error:'Use GET'});return;}
      json(res,200,historyPressure());return;
    }
    // Revocation remains available even when ordinary mutations are fenced.
    if(req.url!=='/api/revoke-files' && (req.method!=='GET' || req.url?.endsWith('/retry')) &&
      this.rejectMaintenance(res))return;
    if(req.url==='/api/mishu'&&!this.mishuEnabled){
      if(req.method==='POST'&&(await readJson(req,32768).catch(()=>undefined))?.action==='capabilities'){
        json(res,200,{schemaVersion:1,enabled:false,reason:this.installation.reason??'emergency'});return;
      }
      json(res,503,{error:'MISHU is disabled on this Host'});return;
    }
    if(req.url==='/api/backup'&&!identified)return withBackupRequestIdentity(actor,user??LEGACY_BACKUP_SCOPE,()=>this.handleApi(req,res,admitted,true));
    if(req.url==='/api/backup'&&this.options.backupPlugin&&req.method==='POST'){
      res.setHeader('cache-control','no-store');
      if(actor!==(this.options.backup?.administrator??(process.env.PI_COFFEE_BACKUP_ADMIN?.trim() || "!disabled!"))){json(res,403,{error:'Backup administrator required'});return;}
      const input=await readJson(req,1024*1024);
      const {backupPlugin,backupSource}=this.options;
      if(input?.action==='plugin-schedule-status'&&Object.keys(input).length===2){
        if(!backupSource?.managedScopes.includes(input.scope)){json(res,403,{error:'forbidden'});return;}
        try{json(res,200,await backupPlugin.scheduleStatus(input.scope));}
        catch{json(res,503,{error:'独立备份日程暂不可用。'});}
        return;
      }
      if(!backupOperationId(input?.operationId)){json(res,400,{error:'Invalid operation ID'});return;}
      try{
        if(input.action==='plugin-retention-status'&&Object.keys(input).length===3){
          const scope=input.scope;
          if(typeof scope!=='string'||![user??LEGACY_BACKUP_SCOPE,'__service_gitea__',...backupSource?.managedScopes??[]].includes(scope)){
            json(res,403,{error:'Scope unavailable'});return;
          }
          json(res,200,await backupPlugin.retentionStatus(input.operationId,scope));return;
        }
        if(input.action==='plugin-status'&&Object.keys(input).length===2){
          json(res,200,await backupPlugin.manualStatus(input.operationId,backupSource));return;
        }
        if(input.action==='plugin-run'&&Object.keys(input).length===3&&input.selection){
          if(!backupSource){json(res,503,{error:'source_unavailable'});return;}
          json(res,200,await backupPlugin.run(backupSource,input.operationId,input.selection));return;
        }
        json(res,400,{error:'Invalid backup request'});
      }catch(error){
        if(error instanceof BackupError){
          json(res,error.code==='invalid_selection'||error.code==='invalid_request'?400:409,{error:error.code});return;
        }
        json(res,503,{error:'无法核实备份状态，请稍后按原操作号查询。',operationId:input.operationId,state:'unknown'});
      }
      return;
    }
    let slot:UserSlot;
    try {slot=await this.slotFor(user);} catch {json(res,503,{error:"User scope unavailable"});return;}
    if(req.method==='POST'&&req.url!=='/api/backup'&&slot.workspaces?.backupWriterFence&&!admitted){
      try{return await slot.workspaces.backupWriterFence.runWriter('platform',()=>this.handleApi(req,res,true));}catch(error){if(error instanceof BackupError&&['writers_active','writers_unknown','capture_revoked'].includes(error.code)){json(res,409,{error:'Task storage is fenced by an unfinished recovery or source operation'});return;}throw error;}
    }
    if(req.url==='/api/completion-speech'){
      if(req.method!=='POST'){json(res,405,{error:'Use POST'});return;}
      if(!slot.speech){json(res,503,{code:'plugin_unavailable',error:'Completion speech unavailable'});return;}
      try{
        const input=await readJson(req,32768);
        if(this.rejectMaintenance(res))return;
        if(input.protocol!==2&&input.action!=='status'){json(res,426,{code:'protocol_mismatch',error:'播报组件已更新，请更新页面'});return;}
        json(res,200,await slot.speech.handle(input));
      }catch(error){
        const known=error as {code?:string;message?:string};
        if(['protocol_mismatch','invalid_request','operation_conflict','unavailable'].includes(known.code??''))json(res,known.code==='protocol_mismatch'?426:409,{code:known.code,error:known.message});
        else json(res,503,{code:'speech_unavailable',error:'播报状态暂不可用，请稍后重试'});
      }return;
    }
    if(req.url==='/api/backup'){
      if(!slot.workspaces){json(res,503,{error:'Task storage unavailable'});return;}
      const coordinator=this.options.backup?.coordinator;
      const administrator=this.options.backup?.administrator??(process.env.PI_COFFEE_BACKUP_ADMIN?.trim() || "!disabled!"),dataScope=slot.user??LEGACY_BACKUP_SCOPE;
      const plugin=this.options.backupPlugin;
      if(plugin){
        res.setHeader('cache-control','no-store');
        const canManage=actor===administrator;
        if(req.method==='GET'){
          const description=await plugin.describe().catch(()=>({available:false}));
          json(res,200,{schemaVersion:1,scope:dataScope,canManage,managedScopes:canManage?this.options.backupSource?.managedScopes??[]:[],tasks:await backupStatuses(slot),
            restores:[],accountRestores:[],excludedEngines:DEFERRED_BACKUP_ENGINES,plugin:description});
          return;
        }
        json(res,405,{error:'Use GET or POST'});return;
      }
      const repositoryFor=(target:UserSlot)=>this.options.backup?.repositoryForActor?this.options.backup.repositoryForActor(actor,target.user??LEGACY_BACKUP_SCOPE):this.options.backup?.repository;
      const status=async(target:UserSlot)=>{
        const saved=await repositoryStatus(()=>repositoryFor(target),target.user??LEGACY_BACKUP_SCOPE,this.options.backup?.activationUnavailable);
        return {schemaVersion:1,personal:this.options.backup?.personal===true,...(actor===administrator&&this.options.backup?.gitea?{gitea:await this.options.backup.gitea.status()}:{}),...(actor===administrator&&this.options.backup?.collection?{collectionRestores:await this.options.backup.collection.status(actor)}:{}),scope:target.user??LEGACY_BACKUP_SCOPE,canManage:actor===administrator,managedScopes:actor===administrator?[...new Set([dataScope,...this.options.backup?.scopes??[]])]:[],tasks:await backupStatuses(target),...(actor===administrator?{retention:await retentionStatus(()=>repositoryFor(target),target.user??LEGACY_BACKUP_SCOPE)}:{}),accountRestores:actor&&this.options.backup?.accountRecovery?await this.options.backup.accountRecovery.status(actor,target.user??LEGACY_BACKUP_SCOPE):[],restores:actor&&this.options.backup?.restore?await this.options.backup.restore.status(actor,target.user??LEGACY_BACKUP_SCOPE):[],...(saved?{repository:saved}:{}),...(this.options.backup?.configureRepositoryForActor?{repositoryConfiguration:'service-managed'}:{}),excludedEngines:DEFERRED_BACKUP_ENGINES};

      };
      const scheduleFor=(target:UserSlot)=>this.options.backup?.scheduleForActor?scopedSchedule(()=>this.options.backup!.scheduleForActor!(actor,target.user??LEGACY_BACKUP_SCOPE)):this.options.backup?.schedule;
      const scheduledStatus=async(target:UserSlot)=>{
        const schedule=scheduleFor(target);
        const nativeSource = actor === administrator && this.options.backup?.personal
          ? await this.options.personalSource?.() : undefined;
        return {...await status(target),nativeSource,...(schedule?{schedule:await scheduleStatus(schedule,target.user??LEGACY_BACKUP_SCOPE)}:{})};
      };
      if(req.method==='GET'){json(res,200,await scheduledStatus(slot));return;}


      if(req.method!=='POST'){json(res,405,{error:'Use GET or POST'});return;}
      const input=await readJson(req,8192);
      if(this.rejectMaintenance(res))return;
      if(input.action==='status'){
        if(actor!==administrator){json(res,403,{error:'Backup administration requires '+administrator});return;}
        if(typeof input.scope!=='string'||(input.scope!==LEGACY_BACKUP_SCOPE&&normalizeUsername(input.scope)!==input.scope)||(input.scope!==dataScope&&!this.options.backup?.scopes?.includes(input.scope))){json(res,403,{error:'Scope is not managed by this backup service'});return;}
        const target=await this.slotFor(input.scope===LEGACY_BACKUP_SCOPE?undefined:input.scope);if(!target.workspaces){json(res,503,{error:'Task storage unavailable'});return;}json(res,200,await scheduledStatus(target));return;
      }
      if(typeof input.action==='string'&&input.action.startsWith('gitea-')){
        res.setHeader('cache-control','no-store');
        if(actor!==administrator){json(res,403,{error:'Owner recovery required'});return;}
        const service=this.options.backup?.personal?this.options.backup.gitea:undefined;
        if(!service){json(res,409,{error:'Gitea backup is not configured'});return;}
        try{
          if(input.action==='gitea-backup'){json(res,200,await service.backup());return;}
          if(input.action==='gitea-preview'&&typeof input.jobId==='string'&&(input.mode===undefined||input.mode==='missing-only'||input.mode==='replace')){json(res,200,await service.preview(input.jobId,{mode:input.mode}));return;}
          if(input.action==='gitea-confirm'&&typeof input.id==='string'&&typeof input.digest==='string'){json(res,200,await service.confirm(input.id,input.digest));return;}
          json(res,400,{error:'Invalid Gitea action'});
        }catch(error){json(res,error instanceof BackupError?409:500,{error:error instanceof BackupError?error.code:'gitea_operation_failed'});}return;
      }
      if(input.action==='schedule-configure'){
        if(actor!==administrator){json(res,403,{error:'Backup administration requires '+administrator});return;}
        const schedule=scheduleFor(slot),connection=this.options.backup?.scheduleConnection;
        if(!schedule||!connection||this.options.backup?.activationUnavailable){json(res,409,{error:'Configure the backup worker and its Host inventory connection first'});return;}
        const allowed=new Set([dataScope,...this.options.backup?.scopes??[]]);
        if(!Array.isArray(input.scopes)||input.scopes.some((scope:unknown)=>typeof scope!=='string'||!allowed.has(scope))){json(res,403,{error:'Schedule includes an unmanaged account scope'});return;}
        try{await schedule.configure({revision:input.revision as string,scopes:input.scopes as string[],timeZone:input.timeZone as string|undefined,hour:input.hour as number|undefined,minute:input.minute as number|undefined,host:connection,...(this.options.backup?.personal?{automaticRetention:true,...(this.options.backup.giteaProfile?{giteaProfile:this.options.backup.giteaProfile}:{})}:{})});json(res,200,await scheduledStatus(slot));}
        catch(error){json(res,error instanceof BackupError?409:400,{error:error instanceof BackupError?error.message:'Invalid schedule configuration'});}return;
      }
      if(input.action==='recovery-points'){
        res.setHeader('cache-control','no-store');const scope=input.scope??dataScope;if(typeof scope!=='string'||scope!==dataScope&&(actor!==administrator||!this.options.backup?.scopes?.includes(scope))){json(res,403,{error:'Recovery catalog scope denied'});return;}
        try{const target=await this.slotFor(scope===LEGACY_BACKUP_SCOPE?undefined:scope),repository=repositoryFor(target);if(!repository?.recoveryPoints){json(res,409,{error:'Retained checkpoint catalog unavailable'});return;}json(res,200,await repository.recoveryPoints(scope,input.query as import('./recovery-point-catalog.js').RecoveryPointQuery|undefined));}catch(error){json(res,error instanceof BackupError?400:503,{error:error instanceof BackupError?error.message:'Retained checkpoint catalog unavailable'});}return;
      }
      if(this.options.backup?.personal&&typeof input.action==='string'&&input.action.startsWith('collection-')){
        res.setHeader('cache-control','no-store');if(actor!==administrator){json(res,403,{error:'Owner recovery required'});return;}
        const collection=this.options.backup.collection;if(!collection){json(res,409,{error:'Collection recovery unavailable'});return;}
        try{
          if(input.action==='collection-preview'){
            if(!Array.isArray(input.selections)||input.selections.some((s:any)=>!s||typeof s.scope!=='string'||s.scope!==dataScope&&!this.options.backup?.scopes?.includes(s.scope))){json(res,403,{error:'Collection includes an unmanaged account'});return;}
            json(res,200,await collection.preview(actor,{selections:input.selections as {scope:string;jobIds:string[]}[],mode:input.mode as 'missing-only'|'replace'|undefined}));return;
          }
          if(typeof input.id!=='string'){json(res,400,{error:'Choose a collection operation'});return;}
          if(input.action==='collection-confirm'&&typeof input.digest==='string'){json(res,200,await collection.confirm(actor,input.id,input.digest));return;}
          if(input.action==='collection-cancel'){json(res,200,await collection.cancel(actor,input.id));return;}
          json(res,400,{error:'Unknown collection action'});
        }catch(error){json(res,error instanceof BackupError&&error.code==='forbidden'?403:error instanceof BackupError?409:500,{error:error instanceof BackupError?error.message:'Collection recovery failed'});}return;
      }
      if(this.options.backup?.personal&&['account-restore-preview','account-restore-confirm'].includes(input.action as string)){
        res.setHeader('cache-control','no-store');
        if(actor!==administrator){json(res,403,{error:'Owner recovery required'});return;}
        const recovery=this.options.backup.accountRecovery;if(!recovery){json(res,409,{error:'Account recovery unavailable'});return;}
        try{
          if(input.action==='account-restore-preview'){
            const scope=input.scope??dataScope;if(typeof scope!=='string'||scope!==dataScope&&!this.options.backup.scopes?.includes(scope)){json(res,403,{error:'Recovery scope denied'});return;}
            const requested=await recovery.request(actor,scope,{jobIds:input.jobIds as string[],...(input.mode!==undefined?{mode:input.mode as 'missing-only'|'replace'}:{})});
            json(res,200,await recovery.operate(actor,requested.id,{action:'plan',revision:requested.revision}));return;
          }
          if(typeof input.id!=='string'||!Number.isSafeInteger(input.revision)||typeof input.digest!=='string'){json(res,400,{error:'Confirm the current preview'});return;}
          const result=await recovery.operate(actor,input.id,{action:'confirm',revision:input.revision as number,digest:input.digest});json(res,200,result);
          this.broadcastSessions(await this.slotFor(result.scope===LEGACY_BACKUP_SCOPE?undefined:result.scope));
        }catch(error){json(res,error instanceof BackupError&&error.code==='forbidden'?403:error instanceof BackupError?409:500,{error:error instanceof BackupError?error.message:'Account recovery failed'});}return;
      }
      if(typeof input.action==='string'&&input.action.startsWith('account-restore-')){
        res.setHeader('cache-control','no-store');const recovery=this.options.backup?.accountRecovery,action=input.action.slice('account-restore-'.length);
        if(!['request','plan','approve','publish','cancel','revise'].includes(action)){json(res,400,{error:'Unknown account recovery action'});return;}
        if(!['request','cancel'].includes(action)&&actor!==administrator){json(res,403,{error:'Account recovery approval and publication require '+administrator});return;}
        if(!recovery){json(res,409,{error:'Account recovery service unavailable'});return;}
        try{if(action==='request'){const scope=input.scope??dataScope;if(typeof scope!=='string'||scope!==dataScope&&(actor!==administrator||!this.options.backup?.scopes?.includes(scope))){json(res,403,{error:'Account recovery scope denied'});return;}json(res,200,await recovery.request(actor??'',scope,{jobIds:input.jobIds as string[],...(input.mode!==undefined?{mode:input.mode as 'missing-only'|'replace'}:{})}));return;}
          if(typeof input.id!=='string'||!Number.isSafeInteger(input.revision)){json(res,400,{error:'Choose an account operation and current revision'});return;}
          if(this.options.backup?.activationUnavailable&&['plan','publish'].includes(action)){json(res,409,{error:this.options.backup.activationUnavailable});return;}
          json(res,200,await recovery.operate(actor??'',input.id,{action:action as 'plan'|'approve'|'publish'|'cancel'|'revise',revision:input.revision as number,...(typeof input.digest==='string'?{digest:input.digest}:{})}));
        }catch(error){json(res,error instanceof BackupError&&error.code==='forbidden'?403:error instanceof BackupError?409:500,{error:error instanceof BackupError?error.message:'Account recovery operation failed'});}return;
      }
      if(this.options.backup?.personal&&['restore-preview','restore-confirm'].includes(input.action as string)){
        res.setHeader('cache-control','no-store');
        if(actor!==administrator){json(res,403,{error:'Owner recovery required'});return;}
        const restore=this.options.backup.restore;
        let stage:RestoreStage=input.action==='restore-preview'?'request':'confirm';
        if(!restore){json(res,409,restoreConflict('restore_service_unavailable',stage));return;}
        try{
          if(input.action==='restore-preview'){
            const scope=input.scope??dataScope;
            if(typeof scope!=='string'||scope!==dataScope&&!this.options.backup.scopes?.includes(scope)){json(res,403,{error:'Recovery scope denied'});return;}
            if(typeof input.taskId!=='string'||typeof input.jobId!=='string'){json(res,400,{error:'Choose a task and recovery point'});return;}
            const requested=await restore.request(actor,scope,{taskId:input.taskId,jobId:input.jobId,...(input.mode!==undefined?{mode:input.mode as 'missing-only'|'replace'}:{})});
            stage='plan';
            json(res,200,await restore.operate(actor,requested.id,{action:'plan',revision:requested.revision}));return;
          }
          if(typeof input.id!=='string'||!Number.isSafeInteger(input.revision)||typeof input.digest!=='string'){json(res,400,{error:'Confirm the current preview'});return;}
          const result=await restore.operate(actor,input.id,{action:'confirm',revision:input.revision as number,digest:input.digest});
          json(res,200,result);this.broadcastSessions(await this.slotFor(result.scope===LEGACY_BACKUP_SCOPE?undefined:result.scope));
        }catch(error){
          if(!(error instanceof BackupError))json(res,500,{error:'Restore failed'});
          else if(error.code==='forbidden')json(res,403,{error:'Recovery scope denied'});
          else json(res,409,restoreConflict(error.code,stage));
        }return;
      }
      if(typeof input.action==='string'&&input.action.startsWith('restore-')){
        res.setHeader('cache-control','no-store');const restore=this.options.backup?.restore;
        const manage=!['restore-request','restore-cancel'].includes(input.action);
        if(manage&&actor!==administrator){json(res,403,{error:'Recovery approval and publication require '+administrator});return;}
        if(!restore){json(res,409,{error:'Restore service unavailable'});return;}
        try{
          if(input.action==='restore-request'){
            const requestedScope=input.scope??dataScope;
            if(typeof requestedScope!=='string'||requestedScope!==dataScope&&(actor!==administrator||!this.options.backup?.scopes?.includes(requestedScope))){json(res,403,{error:'Recovery request scope denied'});return;}
            if(typeof input.taskId!=='string'||typeof input.jobId!=='string'){json(res,400,{error:'Choose a task and repository job'});return;}
            json(res,200,await restore.request(actor??'',requestedScope,{taskId:input.taskId,jobId:input.jobId,...(input.mode!==undefined?{mode:input.mode as 'missing-only'|'replace'}:{})}));return;
          }
          const action=input.action.slice('restore-'.length);
          if(!['plan','revise','approve','publish','cancel'].includes(action)||typeof input.id!=='string'||!Number.isSafeInteger(input.revision)){json(res,400,{error:'Choose an operation and current revision'});return;}
          // Preparation reads the encrypted key and uses the same production boundary gate.
          if(this.options.backup?.activationUnavailable&&['plan','publish'].includes(action)){json(res,409,{error:this.options.backup.activationUnavailable});return;}
          const result=await restore.operate(actor??'',input.id,{action:action as 'plan'|'revise'|'approve'|'publish'|'cancel',revision:input.revision as number,...(typeof input.digest==='string'?{digest:input.digest}:{})});json(res,200,result);
          if(action==='publish')this.broadcastSessions(await this.slotFor(result.scope===LEGACY_BACKUP_SCOPE?undefined:result.scope));
        }catch(error){const code=error instanceof BackupError?error.code:'';json(res,code==='forbidden'?403:error instanceof BackupError?409:500,{error:error instanceof BackupError?error.message:'Restore operation failed'});}return;
      }
      if(typeof input.action==='string'&&input.action.startsWith('retention-')){
        if(actor!==administrator){json(res,403,{error:'Backup administration requires '+administrator});return;}
        const allowed=new Set([dataScope,...this.options.backup?.scopes??[]]),scope=input.scope??dataScope;
        if(typeof scope!=='string'||!allowed.has(scope)){json(res,403,{error:'Unmanaged retention scope'});return;}
        if(this.options.backup?.activationUnavailable){json(res,409,{error:this.options.backup.activationUnavailable});return;}
        try{
          const target=await this.slotFor(scope===LEGACY_BACKUP_SCOPE?undefined:scope),repository=repositoryFor(target);if(!repository){json(res,409,{error:'Backup repository service unavailable'});return;}
          if(input.action==='retention-status'){const [plans,pins]=await Promise.all([repository.retentionPlans(scope),repository.recoveryPins(scope)]);json(res,200,{plans,pins});return;}
          if(input.action==='retention-preview'){
            const scopes=input.scopes??[scope];if(!Array.isArray(scopes)||!scopes.length||scopes.some((value:unknown)=>typeof value!=='string'||!allowed.has(value))){json(res,403,{error:'Retention includes an unmanaged scope'});return;}
            if(input.timeZone!==undefined&&typeof input.timeZone!=='string'){json(res,400,{error:'Invalid retention time zone'});return;}
            json(res,200,await repository.previewRetention({scopes:scopes as string[],timeZone:input.timeZone as string|undefined}));return;
          }
          if(input.action==='retention-execute'){
            if(typeof input.id!=='string'||!Number.isSafeInteger(input.revision)||typeof input.digest!=='string'){json(res,400,{error:'Provide the exact reviewed plan revision and digest'});return;}
            const plan=(await repository.retentionPlans(scope)).find(plan=>plan.id===input.id);if(!plan||plan.scopes.some(value=>!allowed.has(value))){json(res,403,{error:'Retention plan is outside the managed scope'});return;}
            json(res,200,await repository.executeRetention(input.id,input.revision as number,input.digest));return;
          }
          json(res,400,{error:'Unknown retention operation'});
        }catch(error){json(res,error instanceof BackupError?409:500,{error:error instanceof BackupError?error.message:'Retention operation failed'});}return;
      }
      if(typeof input.action==='string'&&input.action.startsWith('repository-')){
        if(actor!==administrator){json(res,403,{error:'Backup administration requires '+administrator});return;}
        res.setHeader('cache-control','no-store');
        if(this.options.backup?.activationUnavailable){json(res,409,{error:this.options.backup.activationUnavailable});return;}
        let target=slot;
        if(input.scope!==undefined&&input.scope!==dataScope){
          if(typeof input.scope!=='string'||!this.options.backup?.scopes?.includes(input.scope)){json(res,403,{error:'Scope is not managed by this backup service'});return;}
          target=await this.slotFor(input.scope===LEGACY_BACKUP_SCOPE?undefined:input.scope);
        }
        if(input.action==='repository-configure'&&this.options.backup?.configureRepositoryForActor){
          try{await this.options.backup.configureRepositoryForActor(actor,target.user??LEGACY_BACKUP_SCOPE);json(res,200,await status(target));}catch(error){json(res,409,{error:error instanceof BackupError?error.message:'Repository configuration failed'});}return;
        }
        const repository=repositoryFor(target);if(!repository){json(res,409,{error:'Encrypted repository is not configured on this Host'});return;}
        try{
          switch(input.action){
            case 'repository-configure':{
              const binary=this.options.backup?.binary;if(!binary||typeof input.destination!=='string'){json(res,409,{error:'Host requires the pinned Restic executable and an existing private destination'});return;}
              await repository.configure({binary,destination:input.destination});break;
            }
            case 'repository-export':json(res,200,{recoveryPackage:await repository.exportRecoveryPackage()});return;
            case 'repository-verify':if(typeof input.recoveryPackage!=='string'){json(res,400,{error:'Provide the saved offline recovery copy'});return;}await repository.verifyRecoveryPackage(input.recoveryPackage);break;
            case 'repository-backup':{
              if(!target.workspaces){json(res,503,{error:'Task storage unavailable'});return;}
              const tasks=(await target.workspaces.list()).conversations.filter(task=>['pi','codex'].includes(task.engine??'pi'));
              if(typeof input.taskId==='string'&&!tasks.some(task=>task.id===input.taskId)){json(res,404,{error:'Unknown task'});return;}
              if(input.checkpointId!==undefined&&(typeof input.taskId!=='string'||typeof input.checkpointId!=='string'||!/^[a-f0-9]{8}-[a-f0-9-]{27}$/.test(input.checkpointId))){json(res,400,{error:'Choose a task and valid checkpoint identity'});return;}
              const selection=[];for(const task of tasks.filter(task=>input.taskId===undefined||task.id===input.taskId)){
                const scope=target.user??LEGACY_BACKUP_SCOPE,point=await this.options.backup?.coordinator?.sealedCheckpoint(scope,task.id,input.checkpointId as string|undefined);
                if(!point){json(res,409,{error:'The selected sealed checkpoint is unavailable'});return;}
                selection.push({scope,taskId:task.id,expectedCheckpointId:point.manifest.checkpointId});
              }
              json(res,200,await repository.backup(selection));return;
            }
            case 'repository-rotate':await repository.rotateRecoveryKey();break;
            case 'repository-recover':await repository.recoverInterruptedOperation();break;
            default:json(res,400,{error:'Unknown repository operation'});return;
          }
          json(res,200,await status(target));
        }catch(error){json(res,error instanceof BackupError?409:500,{error:error instanceof BackupError?error.message:'Repository operation failed'});}return;
      }
      if(typeof input.taskId!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(input.taskId)){json(res,400,{error:'Invalid task identity'});return;}
      if(actor!==administrator){json(res,403,{error:'Backup administration requires '+administrator});return;}
      let target=slot;
      if(input.scope!==undefined&&input.scope!==dataScope){
        if(typeof input.scope!=='string'||(input.scope!==LEGACY_BACKUP_SCOPE&&normalizeUsername(input.scope)!==input.scope)||!this.options.backup?.scopes?.includes(input.scope)){json(res,403,{error:'Scope is not managed by this backup service'});return;}
        target=await this.slotFor(input.scope===LEGACY_BACKUP_SCOPE?undefined:input.scope);
      }
      const task=await target.workspaces?.lookup(input.taskId);
      if(!task){json(res,404,{error:'Unknown task'});return;}
      if(!['capture','cancel'].includes(String(input.action))){json(res,400,{error:'Unknown backup operation'});return;}
      if(!coordinator){json(res,409,{error:'Native writer coverage is not verified'});return;}
      try{
        if(input.action==='cancel'){json(res,200,{cancelled:coordinator.cancel(target.user??LEGACY_BACKUP_SCOPE,task.id)});return;}
        json(res,200,await coordinator.capture(target.user??LEGACY_BACKUP_SCOPE,task.id,task.engine??'pi'));
      }catch(error){json(res,error instanceof BackupError?409:500,{error:error instanceof BackupError?error.message:'Backup operation failed'});}return;
    }
    if(req.url==='/api/mishu'){
      if(req.method!=='POST'){json(res,405,{error:'Use POST'});return;}
      if(slot.roster){
        try{
          const input=await readJson(req,32768);
          if(this.rejectMaintenance(res))return;
          if(input.action==='capabilities')json(res,200,{schemaVersion:1,enabled:true,...slot.roster.projectCapabilities,secretaryId:await slot.roster.secretaryId()});
          else if(input.action==='submitGoal'||input.action==='goalStatus'||input.action==='dispatchGoal')json(res,200,await slot.roster.goal(input));
          else if(input.action==='openRoster')json(res,200,await slot.roster.openRoster(input.operationId,input.fromId));
          else if(input.action==='memoryChoice')json(res,200,await slot.roster.memoryChoice(input));
          else if(typeof input.action==='string'&&input.action.startsWith('wechat'))json(res,200,await slot.roster.wechat.handle(input));
          else if(input.action==='switchBrain'){
            const address=this.mishuHttp.address();
            if(!address || typeof address==='string')throw Error('MISHU unavailable');
            try {
              const result=await slot.roster.switchBrain(input,id=>slot.registry.get(id),
                'http://127.0.0.1:'+address.port+'/api/mishu/runtime');
              json(res,200,result);
              this.broadcastSessions(slot);
              if(result.replaced)for(const socket of this.sockets)
                if(socket.user===slot.user && socket.sessionId===result.secretaryId)socket.close();
            } catch {json(res,409,{error:'切换未确认，请重新打开 MISHU 核对当前 Agent 和模型，等待本轮结束后再选择。'});}
          }
          else if(input.action==='commitRoster'){
            const saved=await slot.roster.commitRoster(input, async (id,checkEmpty) => {
              if (await slot.registry.preparationConflict(id)) throw Error('Finish pending work first');
              const live = slot.registry.get(id);
              if (!live) return;
              await requireTaskIdle(live,{native:true});
              const empty = checkEmpty && live.currentState.messageCount === 0 && !(await live.getHistory()).entries.length;
              if (!this.mishuEnabled || this.closing) throw Error('MISHU unavailable');
              await slot.registry.stopIdle(id);
              for (const socket of this.sockets) if (socket.user === slot.user && socket.sessionId === id) socket.close();
              return empty;
            });
            json(res,200,saved);this.broadcastSessions(slot);
          }
          else json(res,409,{error:'Unsupported MISHU operation'});
        }catch{json(res,409,{error:'MISHU roster unavailable'});}return;
      }
      if(!slot.mishu||!this.mishuExtension()){json(res,503,{error:'MISHU plugin is not installed on this Host'});return;}
      try{
        const input=await readJson(req,32768);
        if(this.rejectMaintenance(res))return;
        if(typeof input.id!=='string'||!input.id||input.id.length>128)throw Error('Select a secretary conversation first');
        let result:unknown;
        if(input.action==='memory')result=await slot.mishu.memoryOperation(input.id,input,true);
        else if(input.action==='status')result=await slot.mishu.status(input.id);
        else if(input.action==='select'&&typeof input.selected==='boolean'){
          result=await slot.mishu.select(input.id,input.selected);
          for(const socket of this.sockets)if(socket.user===user&&socket.sessionId===input.id)socket.close();
        }else if(input.action==='memory_consolidation')result=await slot.mishu.consolidationOperation(input.id,input,true);
        else if(input.action==='usage')result=await slot.mishu.usage(input.id,input);
        else if(input.action==='evidence')result=await slot.mishu.evidence(input.id,input);
        else if(input.action==='setup_open')result=await slot.mishu.browserSetup(input.id);
        else if(input.action==='setup_lookup')result=await slot.mishu.browserLookup(input.id,input);
        else if(input.action==='setup_confirm')result=await slot.mishu.browserConfirm(input.id,input);
        else if(input.action==='followups')result=await slot.mishu.browserFollowups(input.id,input);
        else if(input.action==='collaboration')result=await slot.mishu.browserCollaboration(input.id,input);
        else if(input.action==='clarifications')result=await slot.mishu.browserClarifications(input.id,input);
        else if(input.action==='inspect'&&['status','tasks','disable'].includes(String(input.operation)))result=await slot.mishu.browserInspect(input.id,String(input.operation));
        else throw Error('Use /mishu-setup explicitly inside the selected conversation');
        json(res,200,result);
      }catch(e){json(res,409,{error:e instanceof Error?e.message:'MISHU operation failed'});}return;
    }
    const readUrl=new URL(req.url??'/', 'http://host');
    const uploadReceipt=/^\/api\/conversations\/([A-Za-z0-9_-]{1,256})\/upload-receipt$/.exec(readUrl.pathname);
    if(uploadReceipt){
      if(req.method!=='GET'){json(res,405,{error:'Use GET'});return;}
      const uploadId=readUrl.searchParams.get('uploadId'),fileId=readUrl.searchParams.get('fileId');
      if(!uploadId||!fileId||![uploadId,fileId].every(id=>/^[A-Za-z0-9_-]{1,256}$/.test(id))||readUrl.searchParams.size!==2){
        json(res,400,{error:'Invalid upload identity'});return;
      }
      const conversationId=uploadReceipt[1],scope=transferScope(user,conversationId);
      const receipt=slot.workspaces&&!slot.lifecycleLocks.has(conversationId)
        ? await this.transfer?.uploadReceipt(scope,slot.workspaces,conversationId,uploadId,fileId).catch(()=>undefined)
        : undefined;
      json(res,200,{conversationId,uploadId,fileId,...(receipt??{state:'unknown'})});return;
    }
    const controlReceipt=/^\/api\/conversations\/([A-Za-z0-9_-]{1,256})\/control-receipt$/.exec(readUrl.pathname);
    if(controlReceipt){
      if(req.method!=='GET'){json(res,405,{error:'Use GET'});return;}
      const requestId=readUrl.searchParams.get('requestId');
      if(!requestId || !/^[A-Za-z0-9_-]{1,256}$/.test(requestId) || readUrl.searchParams.size!==1){
        json(res,400,{error:'Invalid control identity'});return;
      }
      // Never open a native session to recover a receipt. After replacement
      // or process loss the old owner's in-memory result remains unknown.
      const conversationId=controlReceipt[1];
      const receipt=slot.registry.get(conversationId)?.controlReceipt(requestId)??{state:'unknown'};
      json(res,200,{conversationId,requestId,...receipt});return;
    }
    const desktopReceipt=/^\/api\/conversations\/([A-Za-z0-9_-]{1,128})\/desktop-receipt$/.exec(readUrl.pathname);
    if(desktopReceipt){
      res.setHeader('cache-control','no-store');
      if(req.method!=='GET'){json(res,405,{error:'Use GET'});return;}
      if(readUrl.search){json(res,400,{error:'No receipt selector allowed'});return;}
      const id=desktopReceipt[1];
      try{
        const access=await this.desktopReceiptBinding(slot,id);
        if(!access||!this.options.desktopProvider?.lastStop){json(res,404,{error:'Desktop receipt unavailable'});return;}
        const snapshot=await this.options.desktopProvider.lastStop(access.binding);
        // The provider read can outlive the grant, device or task generation.
        const current=await this.desktopReceiptBinding(slot,id);
        if(current?.key!==access.key){json(res,404,{error:'Desktop receipt unavailable'});return;}
        json(res,200,{conversationId:id,binding:access.key,receipt:snapshot?{...publicDesktopReceipt(snapshot),purpose:access.binding.target.purpose}:null});
      }catch{json(res,503,{error:'Desktop receipt unavailable'});}
      return;
    }
    const deliveryRoute = /^\/api\/conversations\/([A-Za-z0-9_-]{1,256})\/deliveries$/.exec(readUrl.pathname);
    if (deliveryRoute) {
      if (req.method !== 'GET') { json(res, 405, { error: 'Use GET' }); return; }
      const keys = readUrl.searchParams.getAll('key');
      if (keys.length > 40 || keys.some(key => !DELIVERY_MESSAGE_KEY.test(key))) {
        json(res, 400, { error: 'Invalid answer identities' }); return;
      }
      const deliveries = await slot.answerDeliveries?.list(deliveryRoute[1], new Set(keys));
      if (!deliveries) { json(res, 404, { error: 'Conversation unavailable' }); return; }
      json(res, 200, { deliveries });
      return;
    }
    const exportRoute=/^\/api\/conversations\/([a-zA-Z0-9-]+)\/native-export$/.exec(readUrl.pathname);
    if(exportRoute){
      res.setHeader('cache-control','no-store');if(req.method!=='GET'){json(res,405,{error:'Use GET'});return;}
      if(this.activeExports>=2){json(res,429,{error:'Export busy'});return;}
      const id=exportRoute[1],session=slot.registry.get(id),task=await slot.workspaces?.lookup(id);
      if(!session||!task||task.engine!=='codex'||task.archived||task.cleanupStarted||task.workspaceRemoved||slot.lifecycleLocks.has(id)){json(res,409,{error:'Open an active Codex conversation first'});return;}
      const binding=session.displayBinding(),taskBinding=task.nativeBinding?.id,cursor=session.currentCursor;this.activeExports++;
      try{const text=await session.exportConversation();const current=await slot.workspaces!.lookup(id);if(session.isBusy||session.currentCursor!==cursor||!current||current.archived||current.cleanupStarted||current.workspaceRemoved||current.nativeBinding?.id!==taskBinding||slot.registry.get(id)!==session||session.displayBinding()!==binding)throw Error('Conversation changed during export');
        res.writeHead(200,{'content-type':'text/markdown; charset=utf-8','content-disposition':'attachment; filename="conversation-'+id+'.md"'});res.end(text);
      }catch{json(res,409,{error:'Export failed or conversation changed; original records retained'});}finally{this.activeExports--;}
      return;
    }
    const executionRoute = /^\/api\/conversations\/([A-Za-z0-9_-]{1,128})\/execution$/.exec(readUrl.pathname);
    if (executionRoute) {
      res.setHeader('cache-control','no-store');
      if (req.method !== 'GET') { json(res,405,{error:'Use GET'}); return; }
      const execution = slot.registry.get(executionRoute[1])?.execution();
      if (!execution) { json(res,404,{error:'Execution unavailable'}); return; }
      json(res,200,{conversationId: executionRoute[1], ...execution});
      return;
    }
    const syncRoute=/^\/api\/conversations\/([^/]+)\/(meta|page|changes|content|commands|recent-page|recent-content)$/.exec(readUrl.pathname);
    if(syncRoute){
      res.setHeader('cache-control','no-store');
      if(req.method!=='GET'){json(res,405,{error:'Use GET'});return;}
      if((!slot.index||!this.syncV2Enabled)&&!syncRoute[2].startsWith('recent-')){json(res,503,{error:'sync_unavailable'});return;}
      try {
        const id=decodeURIComponent(syncRoute[1]);if(!id||id.length>256||/[\/\\\x00]/.test(id)){json(res,400,{error:'invalid_conversation'});return;}
        const recovered=await slot.workspaces?.lookup(id);if(recovered?.recoveryReceipt)await slot.index?.recover(id,recovered.recoveryReceipt.operationId);
        if(slot.workspaces && ((!recovered&&!slot.registry.get(id))||await slot.workspaces.isArchived(id))){json(res,404,{error:'conversation_unavailable'});return;}
        const args=Object.fromEntries(readUrl.searchParams);if(args.displayMode!==undefined&&!['compact','detailed'].includes(args.displayMode)){json(res,400,{error:'invalid_display_mode'});return;}if(args.cursor?.length>4096){json(res,400,{error:'invalid_cursor'});return;}
        let value:unknown;
        if(syncRoute[2].startsWith('recent-')){
          const session=slot.registry.get(id),task=await slot.workspaces?.lookup(id);
          if(!session||task?.nativeBinding?.id&&session.displayBinding()!==task.nativeBinding.id){json(res,409,{error:'history_page_expired'});return;}
          if(syncRoute[2]==='recent-page'){
            if(res.destroyed)return;
            const viewer=new AbortController(),detach=()=>viewer.abort();
            res.once('close',detach);
            try{value=await session.displayPage(args.displayMode==='detailed'?'detailed':'compact',args.cursor,viewer.signal);}
            catch(error){if(res.destroyed)return;throw error;}
            finally{res.off('close',detach);}
            if(res.destroyed)return;
            if(slot.registry.get(id)!==session){json(res,409,{error:'history_page_expired'});return;}
          }else value=session.displayContent(args.token??'');
          if(slot.workspaces){const current=await slot.workspaces.lookup(id);if(!current||current.archived||current.cleanupStarted||current.workspaceRemoved||current.nativeBinding?.id!==task?.nativeBinding?.id){json(res,409,{error:'history_page_expired'});return;}}
        }
        else if(syncRoute[2]==='meta')value=await slot.index!.meta(id);
        else if(syncRoute[2]==='page')value=await slot.index!.page(id,args);
        else if(syncRoute[2]==='changes')value=await slot.index!.changes(id,args);
        else if(syncRoute[2]==='commands')value=await slot.index!.commands(id,args);
        else value=await slot.index!.content(id,args);
        json(res,200,value);
      }catch(error){
        if(error instanceof HistoryReadBusy){json(res,503,{error:error.message,...historyPressureFields(error)});return;}
        const code=error instanceof ConversationIndexError?error.code:syncRoute[2].startsWith('recent-')&&error instanceof Error&&['history_page_expired','history_read_busy','history_page_too_large'].includes(error.message)?error.message:'index_unavailable';json(res,['reset_required','entity_changed','entity_deleted','conversation_deleted','history_page_expired'].includes(code)?409:code.startsWith('invalid')||code==='limit_too_small'?400:503,{error:code,...(error instanceof ConversationIndexError?error.meta:{})});}
      return;
    }
    if(req.url === "/api/revoke-files" && req.method === "POST") {
      // A failed disk revocation must not leave transfers or temporary
      // credentials live. The gateway will retry an unacknowledged logout.
      slot.registry.invalidateAdmissions();
      this.coffee.revokeTemporary(user??'');
      const failed=await slot.sshme?.revokeAssistance().then(()=>false,()=>true);
      await this.coffee.revalidate(user??'');
      for(const [grant,target] of this.transferTargets)if(await target.slot===slot){
        await this.transfer?.revoke(grant);this.transferTargets.delete(grant);
      }
      if(failed)json(res,503,{error:'sshme_revocation_pending'});
      else json(res,200,{ok:true});
      return;
    }
    if (req.url === '/api/release' && req.method === 'GET') {
      const monitorDirectory = this.options.diskBackupStatusDir;
      const backupOwner = this.options.backup?.administrator ?? (process.env.PI_COFFEE_BACKUP_ADMIN?.trim() || "!disabled!");
      const [release, plugins, diskBackup] = await Promise.all([
        readReleaseIdentity(this.options.releaseDir ?? process.cwd()),
        this.options.pluginProvenance?.(Boolean(slot.mishu || slot.roster) && this.options.runtimeStatus?.().mode!=='emergency').catch(()=>undefined),
        actor === backupOwner && monitorDirectory ? readDiskBackupStatus(monitorDirectory) : undefined,
      ]);
      // Minimal/legacy Hosts without an inventory keep the original response.
      const provider=this.options.desktopProvider;
      const desktopPlugin=provider || this.options.pluginProvenance
        ? publicDesktopPlugin({...provider?.delivery,...desktopDirectory(provider)}) : undefined;
      const effective=plugins?.map(row=>row.name==='pi-coffee-mishu'&&row.state==='conditional'&&this.coreSlot?
        {...row,effectiveVersion:this.coreSlot.status().version}:row);
      const worker=this.options.business?.observe?await readBusinessRelease(this.options.releaseDir??process.cwd(),this.options.business):undefined;
      json(res,200,{...(worker?{hostBusinessCommit:worker.commit,hostBusinessVersion:worker.version}:{}),hostBackendCommit:release.commit,hostVersion:release.version,hostPlugins:publicPluginReleases(effective),desktopPlugin,diskBackup});
      return;
    }
    if(req.url === '/api/runtime' && req.method === 'GET') {
      json(res,200,this.options.runtimeStatus?.() ?? {mode:'normal'});return;
    }
    const engineRoute = /^\/api\/engines\/((?!directory(?:\/|$))[a-z][a-z0-9-]{0,49})(\/retry)?$/.exec(req.url ?? '');
    if (req.url === '/api/engines' || req.url === '/api/engines/directory' || engineRoute) {
      if (req.method !== 'GET') { json(res, 405, { error: 'Method not allowed' }); return; }
      res.setHeader('cache-control', 'no-store');
      const { factory } = slot;
      try {
        if (engineRoute) {
          // A removed plugin can still have a stored task. Status must not load its module.
          const id = storedEngine(engineRoute[1]);
          const engine = factory.engineAvailability
            ? await (engineRoute[2] ? factory.engineAvailability(id, true) : factory.engineAvailability(id))
            : (await factory.engines?.() ?? PI_ONLY_ENGINES).find(row => row.id === id);
          json(res, 200, { engine });
          return;
        }
        const directory=factory.engineDirectory?.();
        const engines = req.url === '/api/engines/directory'
          ? directory ?? PI_ONLY_ENGINES.map(({ id, name }) => ({ id, name }))
          : await factory.engines?.() ?? PI_ONLY_ENGINES;
        json(res, 200, {
          desktop: desktopDirectory(this.options.desktopProvider),
          runtime: this.options.runtimeStatus?.(), independentReadiness: req.url === '/api/engines/directory' || undefined, engines, chatEngines: directory?.filter(row=>row.chat).map(row=>row.id)??CHAT_ENGINES, mishuEnabled: this.mishuEnabled && Boolean(slot.mishu || slot.roster),
          mishuRosterVersion:this.mishuEnabled && slot.roster ? 1 : undefined,
          mishuSecretaryId:this.mishuEnabled ? await slot.roster?.secretaryId().catch(()=>undefined) : undefined,
          mishuRoster:this.mishuEnabled ? await slot.roster?.summary().catch(()=>undefined) : undefined,
          contextResetEngines: factory.contextResetEngines?.() ?? (factory.prepareContextReset ? ['pi'] : []),
          takeover: Boolean(factory.prepareTakeover)&&(!directory||['pi','codex'].every(id=>directory.some(row=>row.id===id&&row.enabled))), clearChatContext: Boolean(factory.prepareContextReset),
          forkModes: Object.fromEntries((directory??PI_ONLY_ENGINES).map(({ id }) => [id, factory.forkModes?.(id) ?? []])),
        });
      } catch { json(res, 503, { error: 'Agent discovery unavailable' }); }
      return;
    }
    if(req.url === '/api/github-accounts') {
      if(!slot.githubAccounts){json(res,404,{error:'GitHub account management is unavailable'});return;}
      if(req.method!=='POST'){json(res,405,{error:'Use POST'});return;}
      try {const input=await readJson(req);if(this.rejectMaintenance(res))return;json(res,200,await slot.githubAccounts.handle(input));}
      catch {json(res,409,{error:'GitHub authorization failed; check the account or reconnect it'});}return;
    }
    if(req.url === "/api/runners" || req.url === "/api/sshme") {
      const manager=req.url === "/api/sshme" ? slot.sshme : slot.runners;
      if(!manager){json(res,404,{error:"Runner management is unavailable on this Host"});return;}
      if(req.method!=="POST"){json(res,405,{error:"Use POST for scoped runner requests"});return;}
      try {
        const personal=req.url==='/api/sshme';
        const input=personal?await readJson(req,1024*1024):await readRunnerInput(req);
        if(this.rejectMaintenance(res))return;
        if(!personal&&isWorkConnectionAction(input.action)){
          const task=typeof input.conversationId==='string'?await slot.workspaces?.lookup(input.conversationId):undefined;
          if(this.closing||!relayReady(task)||task.id!==input.conversationId||task.workspaceKind!=='project'||slot.lifecycleLocks.has(task.id)||this.rejectMaintenance(res)){
            if(!res.headersSent)json(res,409,{error:'temporary_target_unavailable'});
            return;
          }
          try{
            const project=connectionIdentity(task);
            if(input.action!=='temporary'){
              if(!slot.sshme)throw Error('invalid_connection');
              res.setHeader('cache-control','no-store');
              const stores=slot.sshme.connectionStores(task.id,project,task.projectId),generation=temporaryGeneration(task);
              const current=stores[0].store.editorFence(()=>
                !this.closing&&!slot.lifecycleLocks.has(task.id)&&relayReady(task)&&temporaryGeneration(task)===generation);
              if(input.action==='select_target'){
                const result=await editTarget(stores,input,generation,current);
                json(res,result.status==='verified'?200:409,result);return;
              }
              const testChoices=input.action==='connection_settings'?
                await readTargets(stores).then(summarizeTargets,()=>({unavailable:true})):undefined;
              json(res,200,{...await connectionSettings(stores,input,generation,current),testChoices});
              return;
            }
            const store=slot.sshme?.forConversation(task.id).connections;
            const modes=Array.isArray(input.retention)?input.retention:[input.retention];
            if(Array.isArray(input.retention)&&(!Array.isArray(input.targets)||modes.length!==input.targets.length)||
              input.retention!==undefined&&modes.some((mode:unknown)=>mode!=='once'&&mode!=='conversation'))throw Error('invalid_retention');
            const persistent=modes.includes('conversation');
            if(persistent&&!store)throw Error('invalid_retention');
            // Bind exactly the text and image fields the WS decoder will deliver.
            const frame=decodeClientFrame(JSON.stringify({v:PROTOCOL_VERSION,type:'prompt',
              requestId:'web-temporary-'+randomUUID(),text:input.text,images:input.images}));
            if(frame.type!=='prompt'||frame.text.trimStart().startsWith('/'))throw Error('invalid_temporary_target');
            json(res,200,this.coffee.temporary.prepare(user??'',task.id,temporaryGeneration(task),frame.text,input.targets,frame.images??[],
              persistent?await store!.snapshot(project):undefined,Array.isArray(input.retention)?modes:undefined));
          }
          catch(error){
            if(error instanceof PendingConnectionCleanup)json(res,409,{error:'connection_cleanup_pending'});
            else json(res,400,{error:input.action==='temporary'?'invalid_temporary_target':'invalid_connection'});
          }
          return;
        }
        if(input.action==='desktopReport'){
          if(personal||Object.keys(input).some(key=>key!=='action'&&key!=='eventId')||
            typeof input.eventId!=='string'||input.eventId.length!==36){
            json(res,400,{error:'invalid_report_query'});return;
          }
          // Only the authenticated Host scope may select open Work channels.
          try{
            const report=await this.coffee.desktopReport(user??'',input.eventId);
            json(res,200,{report:report??null});
          }catch{
            json(res,503,{error:'desktop_report_unavailable'});
          }
          return;
        }
        const taskId=input.conversationId,workspace=slot.workspaces,transfer=this.transfer;
        if(personal&&slot.lifecycleLocks.has(taskId)&&input.action!=='list')
          throw Error('任务正在切换，请稍后重试');
        const bindUploads=personal&&typeof taskId==='string'&&workspace&&transfer
          ? (files:unknown,manifest:string)=>transfer.bindAssistanceUploads(transferScope(user,taskId),workspace,taskId,files,manifest)
          : undefined;
        if(personal&&input.action==='sshme'&&Object.hasOwn(input,'continuation')){
          // A legacy Work page automatically forwarded every ordinary message.
          // Never infer a personal operation from that format or client-supplied kind.
          const task=typeof taskId==='string'?await workspace?.lookup(taskId):undefined;
          if(!task||task.archived||task.workspaceKind!=='chat')
            throw Error('旧版连续协助无法确认本次目标，未发送。请保存草稿，更新页面后重新确认。');
        }
        if(personal&&input.action==='resume_testing'){
          const task=typeof taskId==='string'?await workspace?.lookup(taskId):undefined;
          if(!relayReady(task)||task.workspaceKind!=='project'||slot.registry.get(task.id)?.blocksProjectRoute)
            throw Error('请先等待当前 Work 任务空闲后再切回测试机');
        }
        const result=personal?await manager.forConversation(taskId,assistanceWorkspace(workspace,taskId)).handle(input,bindUploads):await manager.handleWeb(input,this.options.desktopProvider?.targetPlatforms);
        if(personal&&['save','delete','sshme','end_sshme','resume_testing'].includes(input.action))await this.coffee.revalidate(user??'',taskId);
        if(!personal&&['desktop','delete','save'].includes(input.action)){
          await this.coffee.revalidate(user??'');
          const tasks=new Set([...this.sockets].filter(s=>s.user===user).map(s=>s.sessionId));
          for(const id of tasks)if(id)slot.registry.get(id)?.announce({type:'desktop_receipt_changed'});
        }
        const provider=this.options.desktopProvider,platforms=provider?.targetPlatforms;
        json(res,200,!personal&&input.action==='list'?{...result as object,
          deviceDesktopReady:desktopDirectory(provider).availability==='registered',
          ...(platforms?{deviceDesktopPlatforms:[...platforms]}:{})}:result);
      }
      catch(error){json(res,409,{error:error instanceof Error ? error.message : "Runner operation failed",
        ...(error instanceof ExpiredAssistancePage?{code:'sshme_page_expired'}:
          error instanceof UnconfirmedAssistanceRevocation?{code:'sshme_revocation_pending'}:{})});}
      return;
    }
    if(req.url === "/api/skills") {
      if(!slot.skills){json(res,404,{error:"Skill management is not configured on this Host"});return;}
      if(req.method!=="POST"){json(res,405,{error:"Use POST for scoped Skill requests"});return;}
      try {
        const input=await readJson(req);
        if(this.rejectMaintenance(res))return;
        if(input.scope==='user' && user && user!==this.sharedSkillOwner && !this.options.sharedSkillManagers?.includes(user)){json(res,403,{error:'Shared Skills require owner or shared Skill manager access; select project scope for task Skills'});return;}
        if(slot.factory.engineDirectory?.().every(agent=>agent.id!==input.engine))throw new Error('Skills are unavailable for this Agent on this Host');
        if(input.action==='reload') {
          const id=input.conversationId,task=typeof id==='string'?await slot.workspaces?.lookup(id):undefined;
          if(!task || task.archived || (task.engine??'pi')!==input.engine)throw new Error('Select an active Task using this Agent');
          await slot.skills.handle({...input,action:'list'});
          if(slot.lifecycleLocks.has(id))throw new Error('Task lifecycle operation in progress');
          const release=holdTaskLifecycle(slot.lifecycleLocks,[id]);
          try {
            const live=slot.registry.get(id);
            if(live){
              await requireTaskIdle(live);
              await slot.registry.stopIdle(id);
              for(const socket of this.sockets)if(socket.user===slot.user && socket.sessionId===id)socket.close();
            }
            json(res,200,{ok:true,reloaded:Boolean(live),activation:'Skills will be discovered when the Agent next opens; conversation history is retained.'});
          }finally{release();}
        } else if(input.scope==='project' && ['install','update','enable','disable','disable_native','restore_native'].includes(input.action)) {
          const id=input.conversationId;
          if(typeof id!=='string' || slot.lifecycleLocks.has(id))throw new Error('Project lifecycle operation in progress');
          const release=holdTaskLifecycle(slot.lifecycleLocks,[id]);
          try {
            const live=slot.registry.get(id);
            await requireTaskIdle(live);
            json(res,200,await slot.skills.handle(input));
          }finally{release();}
        } else json(res,200,await slot.skills.handle(input));
      }
      catch(e){json(res,409,{error:e instanceof Error?e.message:"Skill operation failed"});}
      return;
    }
    const ws=slot.workspaces;
    if(!ws || req.url!=="/api/workspace") {json(res,404,{error:"Project workspace mode is not configured"});return;}
    let releaseLifecycle: (()=>void) | undefined;
    let releaseRepository: (()=>void) | undefined;
    let managingRepositories=false;
    let creation: BusinessLease | undefined;
    const admitCreation = async (engine: string, chat: boolean) => {
      if (!this.options.business) return;
      creation = this.options.business.acquire();
      await creation.admit({kind:'create', engine, workspace:chat?'chat':'project', imageCount:0});
      const directory=slot.factory.engineDirectory?.();
      if(directory&&!directory.some(row=>row.enabled&&row.id===engine&&(!chat||row.chat)))
        throw Error('Agent unavailable after admission');
      res.setHeader('x-pi-coffee-host-business', creation.digest);
    };
    try {
      if(req.method === "GET") {
        const state=await ws.list();
        this.options.timing?.workspaceRead(res);
        const active=new Set(await slot.sshme?.savedTasks().catch(()=>slot.sshme?.resumableTasks()));
        json(res,200,{...state,...(slot.sshme?{sshmeActive:state.conversations.filter(c=>active.has(c.id)&&relayReady(c)).map(c=>c.id)}:{}),
          capabilities:{...state.capabilities,taskRepositories:true,...(slot.sshme?{sshmeResume:true,sshmePlainInput:true,...(slot.runners?{workConnections:true}:{})}:{})}});return;
      }
      if(req.method!=="POST") {json(res,405,{error:"Method not allowed"});return;}
      const input=await readJson(req);
      if(this.rejectMaintenance(res))return;
      managingRepositories=input.action==='task_repositories'||input.action==='task_repository_change';
      if(input.action==='task_repository_change'){
        const id=input.id;
        if(typeof id!=='string'||!id||id.length>200||!['switch','add','branch'].includes(input.operation))throw Error('Invalid task repository change');
        releaseLifecycle=holdTaskLifecycle(slot.lifecycleLocks,[id]);
        const updated=await taskRepositoryGate(ws).change(id,()=>this.changeTaskRepository(slot,ws,id,input));
        json(res,200,updated);return;
      }
      if(['task_repositories','status','changes','change_file','files'].includes(input.action)){
        if(typeof input.id!=='string'||!input.id||input.id.length>200)throw Error('Select a Work task');
        releaseRepository=await taskRepositoryGate(ws).enterRead(input.id);
        if(this.closing||res.destroyed)return;
        if(input.action==='task_repositories'){
          json(res,200,await this.workspaceRead(slot,JSON.stringify(['task_repositories',input.id]),()=>ws.taskRepositories(input.id)));return;
        }
        if(input.action!=='files')checkRepositoryRevision(await ws.lookup(input.id),input.expectedRevision);
      }
      if(input.action==='clear_chat_context'){
        const id=input.id;
        if(typeof id!=='string'||!id||id.length>200||typeof input.expectedNativeId!=='string'||!input.expectedNativeId||input.expectedNativeId.length>200||typeof input.operationId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.operationId))throw new Error('Invalid context reset request');
        const task=await ws.lookup(id);
        if(!task||task.workspaceKind!=='chat'||!CONTEXT_RESET_ENGINES.includes(task.engine??'pi')||task.archived||task.creationState!=='ready'||task.workspaceRemoved||task.cleanupStarted||task.fork&&task.fork.status!=='completed')throw new Error('Only an active Pi or Codex Chat can clear context');
        if(slot.lifecycleLocks.has(id))throw new Error('Task lifecycle operation in progress');
        if(task.contextReset?.id===input.operationId){json(res,200,task);return;}
        if((task.nativeBinding?.id??id)!==input.expectedNativeId)throw new Error('Context changed; refresh before clearing');
        if(!slot.factory.prepareContextReset)throw new Error('Chat context reset unavailable on this Host');
        releaseLifecycle=holdTaskLifecycle(slot.lifecycleLocks,[id]);
        const session=(await slot.registry.open(id)).session;
        if(session.isBusy||session.pendingUiRequests.length)throw new Error('Finish running and queued instructions before clearing context');
        const history=await session.getHistory();
        if(!history.entries.length){json(res,200,task);return;}
        const listing=(await slot.registry.list()).find(row=>row.id===id);
        this.coffee.revokeTemporary(user??'',id);
        slot.sshme?.retireConversation(id);
        await slot.mishu?.revokeConversation(id);
        await slot.roster?.revokeConversation(id);
        await session.clearContext({id:input.operationId,expectedNativeId:input.expectedNativeId,title:listing?.name||listing?.preview||'Chat'});
        const changed=await ws.lookup(id),source=await slot.factory.readHistory?.(id);
        await slot.index?.reconcile(id,[],{binding:source?.binding??`pi:${changed!.nativeBinding!.id}:original`,sourceGeneration:source?.sourceGeneration,sourceFreshness:'current',checkedAt:new Date().toISOString()});
        for(const socket of this.sockets)if(socket.user===slot.user&&socket.sessionId===id)socket.close();
        json(res,200,changed);void this.broadcastSessions(slot);return;
      }
      if(input.action==='preparation_start'){
        if(!slot.preparation)throw Error('Preparation unavailable');
        if (input.kind==='create-chat' || input.kind==='create-work') {
          await admitCreation(parseAgentEngine(input.engine),input.kind==='create-chat');
        }
        json(res,202,workspaceResult(await slot.preparation.start(input)));return;
      }
      if(input.action==='preparation_cancel'){if(!slot.preparation)throw Error('Preparation unavailable');json(res,200,workspaceResult(await slot.preparation.cancel(input.operationId,input.expectedRevision)));return;}
      if(input.action==='preparation_resume'){if(!slot.preparation)throw Error('Preparation unavailable');json(res,200,workspaceResult(await slot.preparation.resume(input.operationId,input.expectedRevision)));return;}
      if(input.action==='preparation_get'){if(!slot.preparation)throw Error('Preparation unavailable');json(res,200,workspaceResult(await slot.preparation.get(input.operationId)));return;}
      if(input.action==='fork'){
        if(!slot.preparation||!['native','handoff'].includes(input.mode))throw Error('Invalid Fork request');
        const operation=await slot.preparation.start({operationId:input.targetId,targetTaskId:input.targetId,sourceId:input.id,kind:input.mode==='native'?'native-fork':'handoff-fork',acceptDrift:input.acceptDrift});
        json(res,operation.status==='accepted'?202:200,workspaceResult({...operation,id:operation.targetTaskId}));return;
      }
      if(input.action==='github_task_bind'){
        const id=input.id;
        if(typeof id!=='string')throw new Error('Select a Work task');
        if(slot.lifecycleLocks.has(id))throw new Error('Task lifecycle operation in progress');
        const release=holdTaskLifecycle(slot.lifecycleLocks,[id]);let stopped=false;
        try {
          await ws.validateTaskGitHubBinding(id,input.accountId);
          const live=slot.registry.get(id)??(await slot.registry.open(id)).session;
          await requireTaskIdle(live,{native:true});
          await slot.registry.stopIdle(id);stopped=true;await slot.factory.resetTaskRuntime?.(id);
          const bound=await ws.bindTaskGitHubAccount(id,input.accountId);
          this.coffee.revokeTemporary(user??'',id);
          json(res,200,workspaceResult(bound));
        }finally{
          release();
          if(stopped)for(const socket of this.sockets)if(socket.user===slot.user&&socket.sessionId===id)socket.close();
        }return;
      }
      if(input.action==='github_bind'){
        const ids=(await ws.list()).conversations.filter(c=>c.projectId===input.projectId).map(c=>c.id);
        if(ids.some(id=>slot.lifecycleLocks.has(id)))throw new Error('Project lifecycle operation in progress');
        const release=holdTaskLifecycle(slot.lifecycleLocks,ids);
        try {
          for(const id of ids){const live=slot.registry.get(id)??(await slot.registry.open(id)).session;await requireTaskIdle(live);}
          for(const id of ids){await slot.registry.stopIdle(id);await slot.factory.resetTaskRuntime?.(id);for(const socket of this.sockets)if(socket.user===slot.user&&socket.sessionId===id)socket.close();}
          const bound=await ws.bindGitHubProject(input.projectId,input.accountId);
          for(const id of ids)this.coffee.revokeTemporary(user??'',id);
          json(res,200,bound);
        }finally{release();}return;
      }
      if(input.action==='takeover'){
        const id=input.id;
        if(typeof id!=='string'||input.acceptDrift!==true||!['pi','codex'].includes(input.engine)||!['pi','codex'].includes(input.expectedEngine))throw new Error('Confirm context drift and select Pi or Codex');
        const task=await ws.lookup(id);
        if(!task||task.workspaceKind!=='project'||task.archived||task.engine!==input.expectedEngine||task.engine===input.engine)throw new Error('Select an active Work task with an unchanged source Agent');
        if(!slot.factory.prepareTakeover)throw new Error('Agent takeover unavailable on this Host');
        if(slot.lifecycleLocks.has(id))throw new Error('Task lifecycle operation in progress');
        releaseLifecycle=holdTaskLifecycle(slot.lifecycleLocks,[id]);
        const readiness=slot.factory.engineAvailability?await slot.factory.engineAvailability(input.engine):(await slot.factory.engines?.())?.find(e=>e.id===input.engine);if(!readiness?.available)throw unavailableAgent(readiness);
        const session=(await slot.registry.open(id)).session;
        await requireTaskIdle(session);
        const listing=(await slot.registry.list()).find(s=>s.id===id);
        const title=listing?.name||listing?.preview;
        const operation:TakeoverState={...(title?{title}:{}),id:takeoverId(),from:input.expectedEngine,to:input.engine,status:'preparing',at:new Date().toISOString()};
        this.coffee.revokeTemporary(user??'',id);
        slot.sshme?.retireConversation(id);
        await slot.mishu?.revokeConversation(id);
        await slot.roster?.revokeConversation(id);
        await ws.beginTakeover(id,operation);
        // Host owns this operation after HTTP returns. A disconnected viewer never retries it.
        const release=releaseLifecycle;
        const takeover = session.takeover(operation).then(async()=>{
          for(const socket of this.sockets)if(socket.user===slot.user&&socket.sessionId===id)socket.close();
        }).catch(async(error)=>{
          await ws.updateTakeover(id,operation.id,{status:'failed',error:error instanceof Error?error.message:'Takeover failed'});
        }).finally(()=>{release();void this.broadcastSessions(slot);}).catch(()=>console.warn('Takeover status could not be saved; inspect the task before retrying'));
        this.taskPreparations.add(takeover);
        void takeover.finally(()=>this.taskPreparations.delete(takeover));
        releaseLifecycle=undefined;json(res,202,operation);return;
      }
      // Reject mutating lifecycle operations while the parent is streaming. External commands remain trusted VM operations.
      const target=input.id;
      if(input.action==="conversation" || input.action==="continue") {
        const engine=parseAgentEngine(input.engine);
        const existing=target ? await ws.lookup(target) : undefined;
        if (!existing) await admitCreation(engine, input.workspaceKind==='chat');
        if(existing && (existing.engine ?? "pi")!==engine)throw new Error("Task Agent is fixed at creation");
        if(!existing && input.action==='conversation' && input.workspaceKind==='chat' && !CHAT_ENGINES.includes(engine))throw new Error('Choose a Chat-capable Agent or use Work');
        const available=slot.factory.engineAvailability?await slot.factory.engineAvailability(engine):(await slot.factory.engines?.() ?? PI_ONLY_ENGINES).find(item=>item.id===engine);
        if(!existing && !available?.available)throw unavailableAgent(available);
      }
      if(input.action==="delete" && target) {
        const task=await ws.lookup(target);
        if(task?.takeoverSegments?.length)throw new Error("Takeover history is retained; archive this Task instead");
        if(task?.engine && task.engine!=="pi")throw new Error("Native cleanup is unavailable; Workspace and native history are retained. Archive this Task instead.");
      }
      if(target && !["files","changes","change_file","status","sidebar_move","sidebar_pin","sidebar_collapse","sidebar_display"].includes(input.action)) {
        if(slot.lifecycleLocks.has(target) || (input.action!=="archive" && slot.registry.get(target)?.isBusy))throw new Error("Stop the source conversation before changing its lifecycle");
        releaseLifecycle=holdTaskLifecycle(slot.lifecycleLocks,[target]);
      }
      if(target && (["checkpoint","sync","pull_request","delete"].includes(input.action) || input.action==="conversation" && slot.registry.get(target))) {
        const c=await ws.lookup(target);
        if(['checkpoint','sync','pull_request'].includes(input.action))checkRepositoryRevision(c,input.expectedRevision);
        if(slot.registry.get(target) || (!c?.creationState || c.creationState==='ready') && !c?.workspaceRemoved && !c?.cleanupStarted) {
          const opened=slot.registry.get(target) ?? (await slot.registry.open(target)).session;
          if(opened.isBusy)throw new Error("Source conversation is busy");
          const background=await opened.backgroundState();
          if(!background.known || background.active>0)throw new Error("Workspace has active/queued children or their status is unknown. Wait for completion, or have the VM owner inspect and reconcile interrupted native work; no task was stopped.");
          if(opened.isBusy)throw new Error("Source conversation resumed while checking background work");
          // Stop only a verified idle parent before mutating its workspace; never stop children to satisfy a lock.
          if(!c?.engine || c.engine==="pi") {
            await slot.registry.stopIdle(target);
            for(const socket of this.sockets)if(socket.user===slot.user && socket.sessionId===target)socket.close();
          }
        }
      }
      let result:unknown;
      switch(input.action) {
        case "sidebar_move": {
          if(typeof input.id!=="string" || input.id.length>200 || !input.id)throw new Error("Invalid conversation");
          if(!await ws.lookup(input.id) && !(await slot.registry.list()).some(s=>s.id===input.id))throw new Error("Unknown conversation");
          result=await ws.moveSidebar(input.id,input.projectId);break;
        }
        case "completion_read": {
          if(Object.keys(input).sort().join(',')!=='action,reads')throw Error('Invalid completion read request');
          result=await ws.acknowledgeCompletions(input.reads);break;
        }
        case "sidebar_pin": {
          if(typeof input.id!=="string"||!input.id||input.id.length>200||typeof input.pinned!=="boolean")throw new Error('Invalid pin preference');
          if(!await ws.lookup(input.id)&&!(await slot.registry.list()).some(s=>s.id===input.id))throw new Error('Unknown conversation');
          if(await ws.isArchived(input.id))throw new Error('Restore the conversation before pinning it');
          result=await ws.pinSidebar(input.id,input.pinned);break;
        }
        case "sidebar_group_create": result=await ws.createSidebarGroup(input.name);break;
        case "sidebar_group_delete": result=await ws.deleteSidebarGroup(input.groupId);break;
        case "conversation_display": result=await ws.displayConversation(input.mode);break;
        case "sidebar_display": result=await ws.displaySidebar(input.showGroups);break;
        case "sidebar_collapse": result=await ws.collapseSidebar(input.projectId,input.collapsed);break;
        case "files": {
          if(!this.transfer || !await ws.lookup(input.id))throw new Error("Unknown workspace or file service unavailable");
          if(slot.lifecycleLocks.has(input.id))throw new Error("Workspace lifecycle operation in progress");
          await ws.dataRoot(input.id);
          const scope=transferScope(user,input.id);
          const token=this.transfer.issueToken(scope,slot.workdir,input.id,ws,slot.factory.resolveArtifact?path=>this.trackBackground(resolveTaskArtifact(slot,input.id,path)):undefined);
          this.transferTargets.set(scope,{slot:Promise.resolve(slot),sessionId:input.id});
          result={url:this.transfer.publicUrl(),sessionId:input.id,scope,token,inbox:await this.transfer.inbox(scope),maxFileBytes:this.transfer.limits.maxFileBytes,maxBatchBytes:this.transfer.limits.maxBatchBytes};break;
        }
        case "changes": {
          const turn=input.scope==='turn';
          if(turn && input.repositoryId!==undefined && (typeof input.repositoryId!=='string'||input.repositoryId.length>64))throw Error('Invalid review repository');
          result=await this.workspaceRead(slot,JSON.stringify(['changes',input.id,turn,turn?input.repositoryId:null]),
            ()=>turn ? ws.turnChanges(input.id,input.repositoryId) : ws.changes(input.id));
          break;
        }
        case "change_file": result=await ws.changeFile(input.id,input);break;
        case "status": result=await this.workspaceRead(slot,JSON.stringify(['status',input.id,input.refresh!==false]),()=>ws.syncStatus(input.id,input.refresh!==false));break;
        case "branches": result=await ws.branches(input.projectId);break;
        case "discover": result=await ws.discover();break;
        case "gitea_repos": result=await ws.giteaRepositories();break;
        case "gitea_project": result=await ws.registerGiteaProject(input.repository);break;
        case "github_repos": result=await ws.githubRepositories(input.accountId);break;
        case "github_project": result=await ws.registerGitHubProject(input.repository,input.accountId);break;
        case "project": result=await ws.createProject(input.name,input.url);break;
        case "bind_project": {
          const ids=(await ws.list()).conversations.filter(c=>c.projectId===input.projectId).map(c=>c.id);
          result=await ws.bindProjectRepository(input.projectId,input.repoUrl,input.repoId,input.webUrl);
          for(const id of ids)this.coffee.revokeTemporary(user??'',id);
          break;
        }
        case "import": {
          if(!this.transfer || typeof input.scope!=="string" || typeof input.file!=="string")throw new Error("Upload a ZIP to a conversation inbox first");
          const target=this.transferTargets.get(input.scope);
          if(!target || await target.slot!==slot)throw new Error("Unknown upload scope");
          result=await ws.createProject(input.name,undefined,await this.transfer.importPath(input.scope,input.file));break;
        }
        case "conversation":
          if(input.workspaceKind && !['chat','project'].includes(input.workspaceKind))throw new Error('Invalid workspace kind');
          result=input.workspaceKind==='chat' ? await ws.createChatConversation(input.id,parseAgentEngine(input.engine)) : await ws.createConversation(input.projectId,input.branch,input.id,parseAgentEngine(input.engine));break;
        case "continue": result=await ws.continueFrom(input.projectId,input.sourceBranch,input.sourceSha,input.id,parseAgentEngine(input.engine));break;
        case "migration_plan": result=await ws.migrationPlan(input.id);break;
        case "migrate": result=await ws.migrateConversation(input.id);this.coffee.revokeTemporary(user??'',input.id);break;
        case "checkpoint": result=await ws.checkpoint(input.id,input.paths,input.message);break;
        case "sync": result=await ws.pushCheckpoint(input.id);break;
        case "pull_request": result=await ws.openPullRequest(input.id,input.title);break;
        case "archive":
        case "restore": {
          if(input.action==="archive"){await slot.mishu?.revokeConversation(input.id);await slot.roster?.revokeConversation(input.id);}
          if(await ws.lookup(input.id)) result=await ws.archive(input.id,input.action==="archive",false);
          else {
            if(!(await slot.registry.list()).some(s=>s.id===input.id))throw new Error("Unknown conversation");
            result=await ws.archiveLegacy(input.id,input.action==="archive");
          }
          if(input.action==='archive'){
            this.coffee.revokeTemporary(user??'',input.id);
            await slot.sshme?.revokeConversation(input.id);
          }
          break;
        }
        case "delete": {
          await slot.roster?.revokeConversation(input.id);
          await this.transfer?.quiesce(transferScope(user,input.id));
          // Cleanup fails closed if LSP cannot be loaded: do not delete a tree
          // that might still have a daemon using it. Basic conversations remain available.
          await (await import('pi-coffee-lsp')).stopLspDaemon(taskNamespace(user,input.id));
          // Called only after exact confirmation and workspace safety checks.
          // Keep the archived record until private cleanup and history succeed.
          const removeHistory=async()=>{
            await slot.sshme?.deleteConversation(input.id);
            return slot.registry.delete(input.id);
          };
          if(await ws.lookup(input.id)) result=await ws.deleteWorkspace(input.id,input.confirmation,removeHistory,input.includeLocalFiles===true);
          else {
            if(input.id!==input.confirmation || !await ws.isArchived(input.id))throw new Error("Archive and confirm the exact conversation ID first");
            await removeHistory();await ws.archiveLegacy(input.id,false);result={ok:true,retained:["legacy workspace","uploads"]};
          }
          this.coffee.revokeTemporary(user??'',input.id);
          await slot.index?.remove(input.id);
          break;
        }
        default: throw new Error("Unknown workspace action");
      }
      json(res,200,workspaceResult(result));
      // A sessions notification makes every open browser read the workspace.
      // Answering its reads must not invalidate that same snapshot again.
      if (!['files','changes','change_file','status','branches','gitea_repos','github_repos','migration_plan'].includes(input.action)) this.broadcastSessions(slot);
    } catch(e) {json(res,409,{error:managingRepositories?repositoryError(e):e instanceof Error ? e.message : "Workspace operation failed",...launchFields(e)});}
    finally {creation?.release();releaseRepository?.();releaseLifecycle?.();}

  }

  /** Reopen the same native task with fresh cwd handles and Git credentials.
   * The task binding and history survive. No other workspace authority is touched. */
  private async changeTaskRepository(slot:UserSlot,ws:Workspaces,id:string,input:Record<string,unknown>){
    const task=await ws.lookup(id);
    checkRepositoryRevision(task,input.expectedRevision,true);
    if(task.workspaceKind!=='project'||!task.taskRoot||task.archived||task.creationState!=='ready'||task.cleanupStarted||task.workspaceRemoved||
      task.fork&&task.fork.status!=='completed'||task.forking?.status==='preparing'||task.takeover?.status==='preparing'){
      throw Error('Select an active Work task with an independent workspace');
    }
    await ws.assertPreparationReady(task);
    if(task.runState==='running'||task.nativeBinding?.state==='starting'||task.nativeBinding?.writers==='unknown')throw Error('Task has active or unconfirmed work');
    const owners=this.preparationScopes.get(ws)?.slots??new Set([slot]);
    const rejectQueues=async()=>{
      for(const owner of owners)if(await owner.registry.preparationConflict(id))throw Error('Finish running work, queued instructions and pending questions before switching repositories');
    };
    // In particular, never start a cold adapter with a durable queue: startup
    // can itself resume delivery to the old workspace.
    await rejectQueues();
    if(![...owners].some(owner=>owner.registry.get(id))&&task.nativeBinding?.id)await slot.registry.connect(id);
    for(const owner of owners){
      const live=owner.registry.get(id);
      if(!live)continue;
      await requireTaskIdle(live);
      const native=await live.readNativeState();
      if(native.isStreaming||native.isCompacting||native.pendingMessageCount||native.runningSubagents)throw Error('Native task is busy');
    }
    await rejectQueues();
    if(this.closing)throw Error('Host is stopping');
    const affected=new Set([...owners].map(owner=>owner.user));
    let changed=false;
    try{
      for(const owner of owners)await this.transfer?.quiesce(transferScope(owner.user,id));
      for(const owner of owners)await owner.registry.stopIdle(id);
      for(const factory of new Set([...owners].map(owner=>owner.factory)))await factory.resetTaskRuntime?.(id);
      if((task.engine??'pi')==='pi'){
        const {stopLspDaemon}=await import('pi-coffee-lsp');
        for(const owner of owners)await stopLspDaemon(taskNamespace(owner.user,id));
      }
      checkRepositoryRevision(await ws.lookup(id),input.expectedRevision,true);
      const result=await ws.changeTaskRepository(id,input);
      for(const owner of owners){
        this.coffee.revokeTemporary(owner.user??'',id);
        await owner.sshme?.revokeConversation(id);
      }
      changed=true;
      return result;
    }finally{
      // Existing clients reconnect and issue open for the same task. If staging
      // failed they still need a fresh runtime for the original checkout.
      for(const socket of this.sockets)if(affected.has(socket.user)&&socket.sessionId===id)socket.close();
      if(changed)for(const owner of owners)this.broadcastSessions(owner);
    }
  }

  /**
   * The registry for one user, created on first contact. Each user's sidebar
   * mirrors only that user's store: list pushes stay inside the slot.
   */
  private slotFor(user: string | undefined): Promise<UserSlot> {
    const key = user ?? "";
    const existing = this.slots.get(key);
    if (existing) return existing;
    const created = (async (): Promise<UserSlot> => {
      const scope: UserScope = user !== undefined && this.scopeForUser !== undefined
        ? await this.scopeForUser(user)
        : { factory: this.factory, githubAccounts:this.githubAccounts, workspaces: this.workspaces, skills: this.skillsOptions, runners: this.runners, sshme: this.sshme };
      const indexRoot=scope.workspaces?join(scope.workspaces.root,'.coffee','conversation-index'):this.conversationIndexRoot;
      const speech=scope.workspaces&&process.env.PI_COFFEE_COMPLETION_SPEECH!=='off'?createCompletionSpeech(join(scope.workspaces.root,'.coffee','completion-speech'),scope.workspaces,()=>scope.factory.list()):undefined;
      const sharedPreparation=scope.workspaces?this.preparationScopes.get(scope.workspaces):undefined;
      const lifecycleLocks=sharedPreparation?.locks??new Set<string>();
      const executorHolds=new Map<string,()=>void>();
      if (scope.workspaces && !sharedPreparation) {
        for (const id of await unresolvedHandoffs(scope.workspaces.root)) {
          const unlock=holdTaskLifecycle(lifecycleLocks,[id]);
          const unfreeze=taskRepositoryGate(scope.workspaces).blockUnresolved(id);
          executorHolds.set(id,()=>{unfreeze();unlock();});
        }
      }
      let mishu: MishuCoordinator | undefined;
      // The two paths never share a coordinator, operational state or runtime token.
      // A connected role can outlive its initial enablement, including a
      // switch to emergency mode without a new HTTP or WebSocket handshake.
      const rosterActive = () => this.mishuEnabled && !this.closing;
      const roster = this.installation.plugin && scope.workspaces && (user===undefined || this.scopeForUser)
        ? new MishuRoster(this.installation.plugin, scope.workspaces, scope.factory, lifecycleLocks, key, rosterActive) : undefined;
      if (roster) this.peerRosters.set(key,roster);
      else if (this.installation.reason === 'emergency' && scope.workspaces && (user===undefined || this.scopeForUser))
        this.peerRosters.set(key,MishuRoster.emergencyPeerGuard(scope.workspaces,key));
      const sessionFactory = roster ? withMishuRoles(scope.factory, roster, () => {
        const address = this.mishuHttp.address();
        if (!address || typeof address === 'string' || !this.mishuEnabled) throw Error('MISHU unavailable');
        return 'http://127.0.0.1:' + address.port + '/api/mishu/runtime';
      }) : scope.factory;
      const index=indexRoot?new ConversationIndex({
        root: indexRoot,
        commandRoot: scope.workspaces ? join(scope.workspaces.root, '.coffee', 'command-journal') : undefined,
        commandFence: scope.workspaces?.backupWriterFence,
        userScope:key,factory:sessionFactory,onChange:meta=>{for(const socket of this.sockets)if(socket.user===user&&socket.sessionId===meta.conversationId)socket.send({v:1,type:'sync_changed',sessionId:meta.conversationId,conversationId:meta.conversationId,bindingEpoch:meta.bindingEpoch,headRevision:meta.headRevision,sourceFreshness:meta.sourceFreshness});}}):undefined;
      if (this.legacyEnabled && scope.workspaces && await canLoadLegacyMishu(join(scope.workspaces.root,'.coffee','mishu'))) {
        const {MishuCoordinator} = await import('./mishu.js');
        mishu = new MishuCoordinator(
          join(scope.workspaces.root, '.coffee', 'mishu'),
          scope.workspaces,
          lifecycleLocks,
          scope.factory.mishuSourceCapabilities?.bind(scope.factory),
        );
      }
      const answerDeliveries = scope.workspaces ? new AnswerDeliveries(scope.workspaces, id => {
        for (const socket of this.sockets) if (socket.user === user && socket.sessionId === id) {
          socket.send({v:1,type:'answer_deliveries_changed',sessionId:id});
        }
      }) : undefined;
      const business = this.options.business;
      const registry = new HostSessionRegistry({
        writesBlocked:this.options.maintenanceFile===undefined?undefined:()=>this.maintenance.blocked(),
        historyPageEntries: business ? () => business.historyPageEntries : undefined,
        acquireBusiness: business ? async (id, imageCount) => {
          const lease = business.acquire();
          try {
            const task = await scope.workspaces?.lookup(id);
            const engine=task?.engine??'pi',workspace=task?.workspaceKind??'chat';
            const binding=(row:typeof task)=>JSON.stringify([row?.id,row?.createdAt,row?.cwd,row?.projectId,
              row?.engine??'pi',row?.workspaceKind??'chat',row?.contextReset?.id,row?.recoveryReceipt?.operationId]);
            const original=binding(task),native=task?.nativeBinding?.id;
            // Only the core closes over task and scope. Queued leases retain the
            // selected policy generation, never the right to write an old binding.
            const revalidate=async()=>{
              const live=await scope.workspaces?.lookup(id);
              if(scope.workspaces&&(!live||live.archived||live.workspaceRemoved||live.cleanupStarted||
                 live.takeover?.status==='preparing'||binding(live)!==original||
                 native&&native!==live.nativeBinding?.id))
                throw Error('Task changed during admission');
              const directory=scope.factory.engineDirectory?.();
              if(directory&&!directory.some(row=>row.enabled&&row.id===engine&&(workspace!=='chat'||row.chat)))
                throw Error('Agent unavailable after admission');
            };
            await lease.admit({kind:'prompt',engine,workspace,imageCount});
            await revalidate();
            return {...lease,revalidate};
          } catch (error) { lease.release(); throw error; }
        } : undefined,
        resolveWorkPromptLinks:scope.workspaces?async(id,text)=>await roster?.role(id)?[]:scope.workspaces!.resolveWorkPromptLinks(id,text):undefined,
        turnInstructions:speech? id=>speech.prepare(id):undefined,queueStore:scope.workspaces?new QueueStore(join(scope.workspaces.root,'.coffee','input-queues'),scope.workspaces.backupWriterFence,async id=>(await scope.workspaces!.lookup(id))?.recoveryReceipt?.operationId):undefined, factory: sessionFactory, ...this.registryOptions, endDelivery:id=>this.coffee.end(key,id),
        releaseTemporary:(id,requestId)=>this.coffee.temporary.revoke(key,id,requestId),
        continueDelivery:(id,requestId)=>this.coffee.continueGoal(key,id,requestId),
        confirmDelivery:(id,requestId,target)=>this.coffee.confirmDelivery(key,id,requestId,target),
        queueTarget:scope.runners?async(id,requestId)=>{
          const {temporary,personalOnly}=remoteInput(requestId);
          if(temporary||personalOnly||await roster?.role(id)||(await scope.workspaces?.lookup(id))?.workspaceKind!=='project')return;
          return scope.runners!.boundTarget(id).then(target=>target?.revision??'none',()=> 'invalid-testing-config');
        }:undefined,
        beforeDelivery:scope.workspaces?async(id,text,requestId,images,steer,queuedTarget)=>{
          if (requestId && isWechatRequest(requestId)) {
            if (!this.mishuEnabled || images?.length || steer || !roster?.wechat.permits(id,requestId,text) ||
                await roster.secretaryId() !== id || lifecycleLocks.has(id) || !roster.wechat.permits(id,requestId,text))
              throw Error('WeChat admission expired');
            return;
          }
          if (await roster?.role(id)) {
            if (requestId && (isRosterDispatch(requestId)||isInquiry(requestId))) throw Error('Secretary role cannot be a dispatch target');
            return;
          }
          const assistance = await this.coffee.begin(key,id,text,requestId??'',images,steer,queuedTarget);
          if (requestId && (isRosterDispatch(requestId)||isInquiry(requestId))) {
            if (!this.mishuEnabled || !roster || images?.length || steer) throw Error('MISHU dispatch unavailable');
            if (isInquiry(requestId)) await roster.admitInquiry(id,requestId,text);
            else {
              const goal = await roster.admitAssignment(id,requestId,text);
              roster.watchdog.admitted(id,requestId,text);
              return goal;
            }
          }
          if (requestId) roster?.watchdog.admitted(id,requestId,images?.length || steer ? undefined : text);
          return assistance;
        }:undefined, onEvent:(id,event)=>{
        const delivery = answerDeliveries?.observe(id, event);
        if (delivery) void this.trackBackground(delivery);
        index?.event(id,event);mishu?.event(id,event);
        roster?.wechat.observe(id,event);
        roster?.watchdog.event(id,event);
        try {roster?.assignments.observeProject(id,event);} catch { /* Missing observation stays unverified. */ }
        const admit=speech?.event(id,event);
        const status=event&&typeof event==='object'&&!Array.isArray(event)?runLifecycle(event.type):undefined;
        if(status==='settled')void this.trackBackground(this.coffee.settle(key,id)).catch(()=>console.warn('Desktop completion check unavailable'));
        else if(status==='interrupted')this.coffee.end(key,id);
        if(status&&scope.workspaces)void this.trackBackground(scope.workspaces.recordRunStatus(id,status)).then(async()=>{await admit?.().catch(()=>undefined);this.broadcastSessions(slot);},()=>console.warn('Run status could not be saved'));
      },onNativePromptAccepted:async(id,requestId,nativeRunId)=>{
        if (isRosterDispatch(requestId)) {
          try {roster?.assignments.nativeAccepted(id, requestId, nativeRunId);}
          catch { /* The independent native index can still record acceptance. */ }
        }
        if(!index)return;
        await this.trackBackground(index.nativePromptAccepted(id,requestId,nativeRunId).then(receipt=>{
          for(const socket of this.sockets) {
            if(socket.user===user&&socket.sessionId===id)socket.send({v:1,type:'native_prompt_accepted',sessionId:id,requestId,bindingEpoch:receipt.bindingEpoch});
          }
        }));
      },onCommand:async(id,requestId,state,mode,text,inputDigest,sshmeRelation)=>{
        const remember=state==='accepted'?this.coffee.rememberInput(key,id,requestId,scope.sshme,sshmeRelation):undefined;
        if(state==='cancelled'||state==='uncertain'||state==='settled')this.coffee.forgetInput(key,id,requestId);
        if (state==='cancelled'||state==='uncertain') answerDeliveries?.cancel(id,requestId);
        if(state==='accepted'&&remoteInput(requestId).temporary)this.coffee.temporary.admitted(key,id,requestId);
        if((state==='cancelled'||state==='uncertain')&&remoteInput(requestId).temporary)
          this.coffee.temporary.revoke(key,id,requestId);
        if(state==='cancelled')scope.sshme?.discardAssociation(id,requestId);
        if (isRosterDispatch(requestId)) roster?.assignments.command(id, requestId, state);
        if (isInquiry(requestId)) roster?.inquiries.command(id, requestId, state);
        if(state==='cancelled'||state==='uncertain'||state==='settled')roster?.endQuestion(id,requestId,state==='settled');
        await mishu?.command(id,requestId,state,mode,text);await index?.command(id,requestId,state,mode,inputDigest);
        remember?.();
        if(state==='delivering'&&mode==='prompt'&&text)await roster?.prepareExpression(id,requestId,text);
        if (state==='delivering' && mode==='prompt') await answerDeliveries?.begin(id,requestId).catch(()=>undefined);
      }, ...(scope.workspaces ? {
        runStatuses:()=>scope.workspaces!.runStatuses(),
        onHistory:async(id,history)=>{await scope.workspaces!.exportHistory(id,history);index?.scheduleAudit(id,true);},
        onRun:async(id,state,requestId)=>{
          if(!await roster?.role(id))await this.trackBackground(scope.workspaces!.markRun(id,state,requestId));
        },
      } : {}) });
      roster?.onReport((sessionId,entry) => {
        if (this.closing || !this.mishuEnabled) return;
        index?.event(sessionId, {type:'sync_entity',entry});
        for (const socket of this.sockets) if (socket.user === user && socket.sessionId === sessionId)
          socket.send({v:1,type:'mishu_report',sessionId,entry});
      });
      roster?.assignments.attach(registry, rosterActive, index);
      mishu?.attach(registry);mishu?.attachIndex(index);mishu?.attachHistoryReader(scope.factory.readHistory?.bind(scope.factory));mishu?.attachMemoryExtractor(scope.factory.extractMemory?.bind(scope.factory));
      mishu?.onWatch(frame=>{if(this.closing)return;for(const socket of this.sockets)if(socket.user===user)socket.send({v:1,type:'mishu_watch',...(frame.type==='panel'?{panel:{counts:frame.panel.counts,items:frame.panel.items.slice(0,50).map(i=>({key:i.key,kind:i.kind,conv:i.conv,text:i.text,link:i.link,priority:i.priority}))}}:{notice:{text:frame.notice.text,link:frame.notice.link,conv:frame.notice.conv,kind:frame.notice.rule}})});});
      const slot: UserSlot = { user, roster, speech, backupAdministrator:this.options.backup?.administrator??(process.env.PI_COFFEE_BACKUP_ADMIN?.trim() || "!disabled!"),restore:this.options.backup?.restore,schedule:this.options.backup?.schedule,backup:this.options.backup?.coordinator,repository:this.options.backup?.repository,repositoryActivationUnavailable:this.options.backup?.activationUnavailable, mishu, githubAccounts:scope.githubAccounts, index, factory: scope.factory, registry, workspaces:scope.workspaces, runners:scope.runners, sshme:scope.sshme, skills:scope.skills ? new SkillManager(scope.skills,scope.workspaces) : undefined, lifecycleLocks, executorHolds, workspaceReads:new Map(),artifactHolds:new Map(),answerDeliveries, ...(scope.workdir === undefined ? {} : { workdir: scope.workdir }) };
      if(scope.workspaces){
        if(sharedPreparation){sharedPreparation.registries.add(registry);sharedPreparation.slots.add(slot);slot.preparation=sharedPreparation.preparation;}
        else{
          const registries=new Set([registry]),owners=new Set([slot]);
          const preparation=new TaskPreparation({sourceBusy:async id=>(await Promise.all([...registries].map(r=>r.preparationConflict(id)))).some(Boolean),budgets:this.options.preparationBudgets,workspaces:scope.workspaces,factory:scope.factory,locks:lifecycleLocks,changed:()=>{for(const owner of owners)this.broadcastSessions(owner);}});
          this.preparationScopes.set(scope.workspaces,{preparation,locks:lifecycleLocks,registries,slots:owners});slot.preparation=preparation;
        }
      }
      await slot.preparation?.ready();
      if (roster) {
        roster.watchdog.onChange = () => this.broadcastSessions(slot);
        roster.watchdog.attach(registry);
        roster.wechat.attach(registry);
        // Restore the original phone route before reconciling late replies.
        roster.inquiries.attach(registry, rosterActive);
      }
      registry.onChange((session) => {
        if(this.closing)return;
        this.broadcastSessions(slot);
        if(session)mishu?.sessionChanged(session.id,{queued:session.queueFrame.items.filter(i=>!i.readOnly).length,running:session.isBusy,...(session.attention?{attention:session.attention}:{})});
        if(session?.wasInterrupted&&slot.workspaces) void this.trackBackground(slot.workspaces.markRun(session.id,"interrupted")).catch(()=>undefined);
        if(slot.workspaces)void this.trackBackground(slot.workspaces.settleRuns(id=>registry.get(id)?.wasInterrupted ? undefined : registry.get(id)?.isBusy)).catch(()=>undefined);
      });
      return slot;
    })();
    this.slots.set(key, created);
    created.catch(() => {this.slots.delete(key); this.peerRosters.delete(key);});
    return created;
  }

  private async desktopReceiptBinding(slot:UserSlot,id:string){
    const provider=this.options.desktopProvider,scope=desktopScope(slot.user??'');
    if(!provider||!slot.runners||!slot.workspaces||provider.accepts?.(scope,id)===false)return;
    const task=await slot.workspaces.lookup(id);
    if(!relayReady(task)||task.workspaceKind!=='project'||!['pi','codex'].includes(task.engine??'pi'))return;
    const generation=relayGeneration(task);
    const privateRoute=await this.coffee.privateReceipt(slot.user??'',id,generation);
    if(privateRoute===null)return;
    if(privateRoute){
     const {purpose,revision,version}=privateRoute;
     const binding:ReceiptScope={scope,task:id,generation,target:{purpose,revision}};
     return {binding,key:createHash('sha256').update(JSON.stringify([binding,version])).digest('hex')};
    }
    const target=await slot.runners.boundTarget(id).catch(()=>undefined);
    if(!target||target.purpose!=='testing'||
       !(provider.targetPlatforms?.has(target.platform)??target.windows))return;
    const grant=await slot.runners.desktopPermission();
    if(!grant||grant.revision!==target.revision||!await target.valid()||!await grant.current())return;
    const binding:ReceiptScope={scope,task:id,generation:relayGeneration(task),target:{purpose:'testing',revision:target.revision}};
    const key=createHash('sha256').update(JSON.stringify([binding,grant.id])).digest('hex');
    return {binding,key};
  }

  /** Trusted release control only. A missing live slot is never opened to
   * satisfy a probe. The same gates also cover relay, preparation and restore. */
  private readonly drains=new ExecutorDrains({
    session:async target=>(await this.slots.get(target.user??''))?.registry.get(target.taskId),
    tools:target=>this.toolActivity(target.user,target.taskId),
    handoff:(target,next)=>this.handoffTask(target,next),
  });
  /** Private operator inspection. Never call slotFor or open a cold task. */
  async executorIdentity(user:string|undefined,taskId:string):Promise<HandoffTarget|undefined>{
    const slot=await this.slots.get(user??'');
    if(!slot||slot.user!==user||!slot.registry.get(taskId))return;
    const task=await slot.workspaces?.lookup(taskId);
    const live=slot.registry.get(taskId)?.execution();
    if(this.closing||!this.started||!relayReady(task)||slot.lifecycleLocks.has(taskId)||
       live?.state!=='connected'||!live.nativeId||live.engine!==(task.engine??'pi')||
       (task.nativeBinding?.id??(live.engine==='pi'?taskId:undefined))!==live.nativeId||
       (task.nativeBinding&&(task.nativeBinding.state!=='bound'||task.nativeBinding.writers==='unknown')))return;
    return {user,taskId,engine:live.engine,expectedOwnerEpoch:live.ownerEpoch,expectedNativeId:live.nativeId};
  }
  async executorActivity(user:string|undefined,release:ExecutorRelease,taskId?:string){
    const slot=await this.slots.get(user??'');
    if(this.closing||!this.started||!slot||slot.user!==user||!slot.factory.executorAdmission)throw Error('Executor unavailable');
    const digest=createHash('sha256').update(JSON.stringify(release)).digest('hex');
    return {...slot.registry.executorActivity(release.engine,digest),
      ...(taskId?{selectedTask:slot.registry.get(taskId)?.servedBy(digest)===true}:{}),
      admitting:slot.factory.executorAdmission(release.engine)===digest};
  }
  async prepareExecutorAdmission(user:string|undefined,release:ExecutorRelease,source?:{target:HandoffTarget;fallback:ExecutorRelease}){
    const slot=await this.slots.get(user??'');
    if(this.closing||!this.started||!slot||slot.user!==user||!slot.factory.prepareExecutorAdmission)
      throw Error('Executor unavailable');
    if(source){
      const {target,fallback}=source;
      const session=slot.registry.get(target.taskId);
      if(target.user!==user||target.engine!==release.engine||fallback.engine!==release.engine||
         !session||!await session.launchedWith(fallback)||session.execution()?.ownerEpoch!==target.expectedOwnerEpoch||
         session.execution()?.nativeId!==target.expectedNativeId)throw Error('Unverified previous executor');
    }
    const commit=await slot.factory.prepareExecutorAdmission(release);
    return ()=>{if(this.closing||!this.started)throw Error('Host unavailable');commit();};
  }
  async restoreExecutorRelease(user:string|undefined,taskId:string,input:ExecutorRelease){
    if(this.closing||!this.started||(this.requireUser&&!user)||
       (user!==undefined&&(!this.scopeForUser||normalizeUsername(user)!==user)))throw Error('Invalid executor scope');
    const release=structuredClone(input),slot=await this.slotFor(user),store=slot.workspaces;
    const unlock=slot.executorHolds.get(taskId);
    if(!unlock||!store||!slot.factory.restoreExecutor||slot.registry.get(taskId)||slot.user!==user)
      throw Error('No cold executor route');
    slot.executorHolds.delete(taskId);
    try{
      const task=await store.lookup(taskId),engine=release.engine;
      if(!relayReady(task)||(task.engine??'pi')!==engine||task.runState==='running'||task.lastRunStatus==='running')
        throw Error('Unavailable executor binding');
      const expectedNativeId=task.nativeBinding?.id??(engine==='pi'?taskId:undefined);
      if(!expectedNativeId)throw Error('Unbound executor');
      const binding={user,taskId,engine,expectedNativeId,cwd:task.cwd,workspaceKind:task.workspaceKind??'chat',
        recoveryGeneration:task.recoveryReceipt?.operationId};
      const proof=await coldRoute(store.root,binding,release);
      const install=await slot.factory.restoreExecutor(proof.binding,release,proof.sourceDigest);
      if(this.closing||slot.registry.get(taskId))throw Error('Cold owner changed');
      install();
      unlock();
      return true;
    }catch(error){slot.executorHolds.set(taskId,unlock);throw error;}
  }

  async drainRelease(input:HandoffTarget,release:ExecutorRelease,options?:{intervalMs?:number;fallback?:ExecutorRelease;
    deadline?:number;authorize?:()=>Promise<boolean>}){
    const target=Object.freeze({...input});
    const current=await this.executorIdentity(target.user,target.taskId);
    const slot=await this.slots.get(target.user??'');
    if(!current||!slot?.factory.prepareExecutor||current.engine!==target.engine||
       current.expectedOwnerEpoch!==target.expectedOwnerEpoch||current.expectedNativeId!==target.expectedNativeId)
      throw Error('Executor owner unavailable or changed');
    const replacement=await slot.factory.prepareExecutor(target,release,options?.fallback);
    if(options?.authorize){
      const preflight=replacement.preflight.bind(replacement);
      replacement.preflight=async(ctx,matches)=>{
        await preflight(ctx,matches);
        if(!await options.authorize!()||Date.now()>=(options.deadline??Infinity))throw Error('Executor authorization changed');
      };
    }
    return this.drainExecutor(target,replacement,options);
  }
  retiringExecutors(){return this.drains.observe();}
  drainExecutor(target:HandoffTarget,next:ExecutorReplacement,options?:{intervalMs?:number;deadline?:number;authorize?:()=>Promise<boolean>}){
    if(this.closing||!this.started||next.engine!==target.engine||!next.version)throw Error('Invalid executor retirement');
    return this.drains.start(target,next,options);
  }

  handoffTask(target: HandoffTarget, replacement?: ExecutorReplacement): Promise<HandoffResult> {
    const work = this.performHandoff(Object.freeze({...target}),replacement);
    const pending = work.then(()=>{},()=>{});
    this.taskPreparations.add(pending);
    void pending.then(()=>this.taskPreparations.delete(pending));
    return work;
  }

  private async performHandoff(target:HandoffTarget,replacement?:ExecutorReplacement):Promise<HandoffResult> {
    const {user, taskId, engine, expectedNativeId, expectedOwnerEpoch} = target;
    const blocked = (reason:string): HandoffResult => ({status:'blocked', reason});
    if (!this.started || this.closing || !taskId || !expectedNativeId || !expectedOwnerEpoch ||
        !['pi','codex'].includes(engine) || (this.requireUser && !user) ||
        (replacement && (replacement.engine !== engine || !replacement.version))) return blocked('invalid_target');
    const slot = await this.slots.get(user ?? '');
    const store = slot?.workspaces, session = slot?.registry.get(taskId);
    if (!slot || slot.user !== user || !store || !session) return blocked('not_open');
    if (slot.lifecycleLocks.has(taskId) || session.hasActiveRun || session.pendingUiRequests.length)
      return blocked('task_busy');
    const releases: Array<()=>void> = [];
    try {
      releases.push(holdTaskLifecycle(slot.lifecycleLocks, [taskId]));
      const repository=taskRepositoryGate(store).tryHoldIdle(taskId);
      if (!repository) return blocked('task_busy');
      releases.push(repository.release);
      const read = async () => {
        const task = await store.lookup(taskId);
        if (!relayReady(task) || (task.engine ?? 'pi') !== engine || task.nativeBinding?.writers === 'unknown' ||
            task.nativeBinding && task.nativeBinding.state !== 'bound' ||
            (task.nativeBinding?.id ?? (engine === 'pi' ? task.id : undefined)) !== expectedNativeId)
          throw Error('Binding unavailable');
        // The registry write can still be pending after the foreground settles.
        if (task.runState === 'running' || task.lastRunStatus === 'running' ||
            !await slot.index?.commandsReady(taskId,task.recoveryReceipt?.operationId)) return;
        return task;
      };
      const task = await read();
      if (!task) return blocked('task_busy');
      const identity = (row:NonNullable<typeof task>) => JSON.stringify([row.cwd,row.workspaceKind,row.nativeBinding,
        row.repositoryRevision,row.preparationId,relayGeneration(row)]);
      const baseline = identity(task);
      const observed = await this.toolActivity(user, taskId);
      if (observed.unknown) return blocked('tools_unknown');
      const toolHold = this.coffee.holdHandoff(user??'',taskId,observed.revision);
      releases.push(toolHold.release);
      const verify = async () => {
        const current = await read();
        if (!current || baseline !== identity(current)) throw Error('Binding changed');
        const tools = await this.toolActivity(user, taskId);
        if (tools.unknown || tools.inFlight || tools.unresolved || tools.revoking || tools.revoked ||
            this.closing || slot.registry.get(taskId) !== session ||
            [...this.preparationScopes.get(store)?.registries ?? []].some(owner=>owner!==slot.registry && owner.get(taskId)))
          throw Error('Task handoff unavailable');
        toolHold.assertHeld();
      };
      if (replacement && store.backupWriterFence) releases.push(store.backupWriterFence.beginWriter('platform'));
      const result = await session.handoff({...target,cwd:task.cwd,workspaceKind:task.workspaceKind??'chat',
        recoveryGeneration:task.recoveryReceipt?.operationId},replacement,verify,store.root,toolHold.assertHeld);
      // An unresolved release retains this task's lifecycle and transfer
      // gates. Other tasks and the global backup admission remain available.
      if (result.status === 'unknown') {
        repository.unresolved();
        releases.splice(0,2);
      }
      return result;
    } catch { return blocked('task_unavailable'); }
    finally { for(const release of releases.reverse())release(); }
  }

  // Host control plane only. Never expose a revocation or task lookup tool to agents.
  private async requireToolOwner(user:string|undefined,task:string){
    if(this.closing||(!user&&this.requireUser)||(user!==undefined&&normalizeUsername(user)!==user))
      throw Error('Invalid tool scope');
    const slot=await this.slotFor(user);
    if(!await slot.workspaces?.lookup(task)||(!slot.runners&&!slot.sshme))throw Error('Unknown tool task');
  }
  async ownedToolActivity(user:string|undefined,task:string){
    await this.requireToolOwner(user,task);
    return this.toolActivity(user,task);
  }
  async revokeOwnedTools(user:string|undefined,task:string,authorize?:()=>Promise<boolean>){
    await this.requireToolOwner(user,task);
    if((authorize&&!await authorize())||this.closing)throw Error('Revocation authority changed');
    await this.revokeTools(user,task);
    return this.toolActivity(user,task);
  }
  revokeTools(user:string|undefined,task:string){
    this.coffee.temporary.revoke(user??'',task);
    const roots=this.slotFor(user).then(async slot=>{
      await slot.sshme?.revokeConversation(task);
      return [slot.runners?.root,slot.sshme?.root];
    });
    return this.coffee.revokeTools(user??'',task,roots);
  }
  async toolActivity(user:string|undefined,task:string){
    const slot=await this.slots.get(user??'');
    const coldScope=!slot&&user!==undefined&&this.scopeForUser;
    const roots=slot?[slot.runners?.root,slot.sshme?.root]:coldScope?[]:[this.runners?.root,this.sshme?.root];
    const status=await this.coffee.toolActivity(user??'',task,...roots);
    return coldScope?{...status,unknown:true}:status;
  }

  async coffeeForTask(user:string|undefined,id:string,includeAssistance=false){
    const channel=await this.taskChannel(user,id,includeAssistance,false);
    if(channel?.url)return {...channel,url:channel.url};
  }
  // Used only if the registry callback returned no channel. The reader
  // owns the same Work lifecycle, without publishing any action token.
  async workStatusForTask(user:string|undefined,id:string){
    const channel=await this.taskChannel(user,id,false,true);
    if(channel?.workStatus)return {...channel.workStatus,dispose:channel.dispose,codexBound:channel.codexBound,
      toolsRestored:()=>!this.closing&&!!this.mishuHttp.address()};
  }
  private async taskChannel(user:string|undefined,id:string,includeAssistance:boolean,statusOnly:boolean){
    if(this.closing||preparationExecution.getStore())return;
    const slot=await this.slotFor(user),task=await slot.workspaces?.lookup(id);
    if(!relayReady(task))return;
    const assistanceOnly=task.workspaceKind==='chat';
    if(assistanceOnly&&(!includeAssistance||!slot.sshme))return;
    const engine=task.engine??'pi';
    if(engine!=='pi'&&engine!=='codex')return;
    const address=statusOnly?undefined:this.mishuHttp.address();
    const url=address&&typeof address!=='string'?'http://127.0.0.1:'+address.port+'/coffee-tools':undefined;
    const listener=this.http.address();
    const statusUrl=!assistanceOnly&&listener&&typeof listener!=='string'&&['127.0.0.1','0.0.0.0','::'].includes(listener.address)?
      'http://127.0.0.1:'+listener.port+'/work-status':undefined;
    if(statusOnly?!statusUrl:!url)return;
    const workspace=task.cwd,kind=task.workspaceKind;
    const projectIdentity=assistanceOnly?undefined:connectionIdentity(task);
    slot.sshme?.forConversation(id,assistanceWorkspace(slot.workspaces,id));
    let generation=relayGeneration(task),nativeId=task.nativeBinding?.id;
    let retained=[...(task.retainedNativeIds??[])];
    const {rebindGeneration,...endpoint}=this.coffee.open(url,{
      scope:user??'',task:id,engine,generation,assistanceOnly,workspace,manager:assistanceOnly?undefined:slot.runners,sshme:slot.sshme,requireInputSnapshot:true,
      projectIdentity,projectId:task.projectId,
      statusUrl,
      transfer:assistanceOnly?undefined:this.transfer,
      temporaryGeneration:async()=>{
        const now=await slot.workspaces?.lookup(id);
        if(!this.closing&&!slot.lifecycleLocks.has(id)&&relayReady(now)&&now.id===id&&now.cwd===workspace&&
            now.workspaceKind==='project'&&relayGeneration(now)===generation)return temporaryGeneration(now);
      },
      current:async()=>{
        const now=await slot.workspaces?.lookup(id);
        return !this.closing&&relayReady(now)&&relayGeneration(now)===generation&&
          (!projectIdentity||connectionIdentity(now)===projectIdentity);
      }
    });
    if(engine!=='codex')return {...endpoint,codexBound:undefined};
    return {...endpoint,codexBound:async(next:string,previous?:string)=>{
      // An initial binding does not change relayGeneration. An empty Codex
      // replacement appends exactly the old ID. No other transition can renew.
      if(!previous){nativeId??=next;return;}
      if(previous!==nativeId||next===previous||retained.includes(next))return;
      const now=await slot.workspaces?.lookup(id),history=now?.retainedNativeIds;
      if(this.closing||!relayReady(now)||now.id!==id||now.engine!==engine||now.cwd!==workspace||now.workspaceKind!==kind||
        now.nativeBinding?.state!=='bound'||now.nativeBinding.id!==next||
        !history||history.length!==retained.length+1||history.at(-1)!==previous||!retained.every((value,index)=>history[index]===value)||
        relayGeneration({...now,retainedNativeIds:retained})!==generation)return;
      const updated=relayGeneration(now);
      if(!rebindGeneration(generation,updated))return;
      this.coffee.revokeTemporary(user??'',id);
      generation=updated;nativeId=next;retained=[...history];
    }};
  }

  private permitsPeer(user:string|undefined,id:string) {
    if (!this.installation.plugin && this.installation.reason !== 'emergency') return true;
    return this.peerRosters.get(user ?? '')?.permitsPeer(id) === true;
  }

  peerEnvironment(scope:string|undefined, task:Conversation):Record<string,string> {
    const address = this.mishuHttp.address();
    if (!address || typeof address === 'string' || !this.peerAccess.partner(scope ?? 'default')) return {};
    if (!this.permitsPeer(scope, task.id)) return {};
    const token = this.peerAccess.issue({scope:scope ?? 'default',id:task.id,generation:relayGeneration(task)});
    return token ? {PI_COFFEE_PEER_URL:`http://127.0.0.1:${address.port}${PEER_PATH}`, PI_COFFEE_PEER_TOKEN:token,
      PI_COFFEE_PEER_CLI:fileURLToPath(new URL('./peer-tool.js',import.meta.url))} : {};
  }

  private async handlePeer(req:IncomingMessage, res:ServerResponse) {
    res.setHeader('Cache-Control','no-store');
    if (req.method !== 'POST') {json(res,405,{error:'Use POST'});return;}
    try {
      const source = this.peerAccess.verify(req.headers.authorization);
      let body;
      try {body = await readJson(req,110*1024,10000);} catch {throw new RelayError(400,'Invalid conversation request');}
      const input = parsePeerInput(body);
      if (!input) throw new RelayError(400,'Invalid action, target, text or requestId');
      const scope = this.peerAccess.partner(source.scope)!;
      const sender = await this.slotFor(source.scope === 'default' ? undefined : source.scope);
      const mutation = ['start','send','stop'].includes(input.action);
      if(mutation&&this.rejectMaintenance(res))return;
      const dispatchRun = mutation ? sender.registry.get(source.id)?.peerDispatchRun : undefined;
      const validateSource = async () => {
        const task = await sender.workspaces?.lookup(source.id);
        // Promotion of an existing Chat does not change its native generation.
        if (!relayReady(task) || relayGeneration(task) !== source.generation ||
            !this.permitsPeer(sender.user,source.id)) throw relayDenied();
        if (mutation && (!dispatchRun || sender.registry.get(source.id)?.peerDispatchRun !== dispatchRun)) {
          throw new RelayError(409,'Dispatch requires a current locally initiated turn');
        }
      };
      await validateSource();
      const target = await this.slotFor(scope === 'default' ? undefined : scope);
      const ws = target.workspaces;
      if (!ws || !sender.workspaces || ws.root === sender.workspaces.root) throw relayDenied();
      if (input.action === 'list') {
        const tasks = (await ws.list()).conversations.filter(relayReady);
        const summaries = new Map((await target.registry.list()).map(row => [row.id,row]));
        const query = input.query?.trim().toLowerCase() ?? '';
        const matches = tasks.map(task => {
          const row = summaries.get(task.id);
          return {id:task.id,title:(row?.name || task.takeoverTitle || row?.preview || task.id).slice(0,160),
            engine:task.engine ?? 'pi', updatedAt:task.lastActivityAt ?? row?.updatedAt ?? task.createdAt};
        }).filter(row => row.id.includes(query) || row.title.toLowerCase().includes(query))
          .sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
        await validateSource();
        json(res,200,{conversations:matches.slice(0,50),truncated:matches.length>50});return;
      }
      const operate = async () => {
        const release = mutation ? holdTaskLifecycle(target.lifecycleLocks,[input.target]) : undefined;
        try {
          const task = await ws.lookup(input.target);
          if (!relayReady(task)) throw relayDenied();
          const session = target.registry.get(task.id);
          const generation = relayGeneration(task);
          const validate = async () => {
            await validateSource();
            const current = await ws.lookup(task.id);
            if (!relayReady(current) || relayGeneration(current) !== generation) throw relayDenied();
          };
          if (input.action === 'context') {
            const cursor = input.cursor;
            const nativeCursor = cursor?.startsWith('live:') ? cursor.slice(5) : undefined;
            const live = session && !cursor?.startsWith('index:') &&
              await Promise.resolve().then(() => session.displayPage('compact',nativeCursor)).catch(() => undefined);
            if (nativeCursor && !live) throw new RelayError(409,'History cursor expired; read the recent page again');
            const page = live || await target.index?.peerPage(task.id,cursor?.slice(6));
            if (!page || !live && page.sourceFreshness !== 'current' && !page.entries.length) {
              throw new RelayError(409,'Conversation history is not ready');
            }
            await validate();
            return {...relayContext(page),freshness:live ? 'current' : page.sourceFreshness,
              olderCursor:page.olderCursor ? (live ? 'live:' : 'index:')+page.olderCursor : null};
          }
          if (input.action === 'stop') {
            const run = session?.currentRequestId;
            if (!session || !run) return {stopped:false};
            await validate();
            await session.abort(run);
            return {stopped:true};
          }
          if (!('requestId' in input)) throw relayDenied();
          const store = new ConversationRelayStore(ws.root,task.id);
          const state = await store.read();
          const identity = {source:source.scope+'/'+source.id,sourceGeneration:source.generation,
            targetGeneration:generation,requestId:input.requestId};
          const observe = async (id:string) => {
            const command = (await target.index?.commands(task.id,{requestId:id}))?.commands?.[0]?.state;
            if (['settled','cancelled','uncertain'].includes(command)) return command;
            const live = target.registry.get(task.id);
            if (live?.currentRequestId === id && live.hasActiveRun) return 'running';
            const row = live?.queueFrame.items.find(item => item.requestId === id);
            if (row) return row.status === 'failed' ? 'uncertain' : 'queued';
            if (command === 'running') return 'running';
          };
          if (input.action === 'delivery') {
            const receipt = await store.delivery(state,identity,observe);
            await validate();
            return receipt;
          }
          const text = '[PI Coffee 协作消息 '+identity.source+']\n'+input.text;
          return await store.deliver(state,identity,{action:input.action,text:input.text,attributed:text},async () => {
            const capabilities = await target.factory.capabilities?.(task.id) ?? capabilitiesFor(task.engine ?? 'pi');
            if (!capabilities.followUp) throw new RelayError(409,'Target does not support queued input');
            if (input.action === 'start' && session?.isBusy) throw new RelayError(409,'Target is busy; use send to queue');
            await ws.cwd(task.id);
            const live = await target.registry.connect(task.id);
            await validate();
            if (live.wasInterrupted || input.action === 'start' && live.isBusy) throw new RelayError(409,'Target is interrupted or busy');
            return async id => {
              await validate();
              if (input.action === 'start' && live.isBusy) throw new RelayError(409,'Target is busy');
              await live.enqueue('follow_up',text,undefined,id);
            };
          },observe);
        } finally {release?.();}
      };
      const fence = ws.backupWriterFence;
      const result = fence && mutation ? await fence.runWriter('platform',operate) : await operate();
      json(res,200,result);
    } catch (error) {
      if (error instanceof RelayError) json(res,error.status,{error:error.message});
      else json(res,409,{error:'Conversation is unavailable or delivery is unconfirmed. Retry using the same requestId.'});
    }
  }

  private workspaceRead(slot: UserSlot, key: string, read: () => Promise<unknown>): Promise<unknown> {
    const existing = slot.workspaceReads.get(key);
    if (existing) return existing;
    const pending = read().finally(() => { slot.workspaceReads.delete(key); });
    slot.workspaceReads.set(key, pending);
    return pending;
  }

  private trackBackground<T>(work:Promise<T>):Promise<T> {
    this.backgroundOperations.add(work);
    void work.then(()=>this.backgroundOperations.delete(work),()=>this.backgroundOperations.delete(work));
    return work;
  }

  private broadcastSessions(slot: UserSlot): void {
    if (this.closing || slot.broadcastTimer !== undefined) return;
    slot.broadcastTimer = setTimeout(() => {void this.trackBackground((async () => {
      slot.broadcastTimer = undefined;
      const targets = [...this.sockets].filter((socket) => socket.user === slot.user);
      if (targets.length === 0) return;
      try {
        const sessions = await slot.registry.list();
        const mishuRoster = this.mishuEnabled ? await slot.roster?.summary().catch(()=>undefined) : undefined;
        for (const socket of targets) socket.send({ v: 1, type: "sessions", sessions, mishuRoster });
      } catch {
        // Listing is best-effort; the browser can still ask explicitly.
      }
    })());}, 150);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.execution=await inspectExecutionCapability();
    // Fail closed: the Host transport carries prompts and Pi events. Without a
    // bearer token, anything that can reach the port owns the User VM's Pi.
    // Loopback-only binds are the documented local smoke exception.
    if (!isLoopback(this.host) && (this.token === undefined || this.token.length === 0)) {
      throw new Error(
        `Refusing to bind the Host to ${this.host} without PI_COFFEE_HOST_TOKEN; set a transport token or bind to 127.0.0.1`,
      );
    }
    await timed(this.options.timing, 'listen', () => this.bindListeners());
    this.started = true;
    if(this.mishuEnabled&&this.options.savedMishuScopes)this.savedScopeRecovery=this.recoverSavedMishuScopes();
  }

  private async bindListeners() {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.http.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.http.off("error", onError);
        resolve();
      };
      this.http.once("error", onError);
      this.http.once("listening", onListening);
      this.http.listen(this.port, this.host);
    });
    try {
      await new Promise<void>((resolve,reject)=>{
        const failed=(error:Error)=>reject(error);
        this.mishuHttp.once('error',failed);
        this.mishuHttp.listen(0,'127.0.0.1',()=>{this.mishuHttp.off('error',failed);resolve();});
      });
    }catch(error){await new Promise<void>(resolve=>this.http.close(()=>resolve()));throw error;}
  }

  private async recoverSavedMishuScopes():Promise<void> {
    try {
      for await(const user of this.options.savedMishuScopes!()){
        if(this.closing)break;
        if(user!==undefined&&(!this.scopeForUser||normalizeUsername(user)!==user))continue;
        try {
          const slot=await this.slotFor(user);
          // Load one scoped store at a time; model notification work remains
          // serial per secretary through the existing coordinator scheduler.
          await slot.mishu?.recoveryReady();
        }catch{console.warn('[pi-coffee] MISHU saved-scope recovery unavailable; stored state retained, other scopes continue.');}
      }
    }catch{console.warn('[pi-coffee] MISHU saved-scope discovery unavailable; stored state retained.');}
  }

  /** Controlled live-owner seam for independent restoration jobs. */
  async prepareRestoreScope(user:string|undefined){await this.slotFor(user);}
  async withRestorePublication<T>(user:string|undefined,taskId:string,run:()=>Promise<T>,operationId?:string,options:{deferMetadata?:boolean}={}):Promise<T>{
    const slot=await this.slotFor(user);if(slot.lifecycleLocks.has(taskId)||slot.registry.get(taskId)?.isBusy)throw new BackupError('target_busy','Task has live execution or lifecycle work');
    const release=holdTaskLifecycle(slot.lifecycleLocks,[taskId]);try{this.coffee.revokeTemporary(user??'',taskId);await slot.sshme?.revokeConversation(taskId);await slot.registry.stopIdle(taskId);if(!options.deferMetadata){await slot.mishu?.retireRecoveryAuthority(taskId);await slot.roster?.revokeConversation(taskId);if(operationId)await slot.index?.recover(taskId,operationId);}const result=await run();this.broadcastSessions(slot);return result;}finally{release();}
  }
  /** Only the coordinator holding this task's lifecycle lane and the exact
   * physical publication capability may retire live authority/display epochs. */
  async prepareRecoveryPublication(user:string|undefined,context:RecoveryPublication&{taskId:string}):Promise<void>{
    const slot=await this.slotFor(user),fence=slot.workspaces?.backupWriterFence;
    if(!slot.lifecycleLocks.has(context.taskId)||slot.registry.get(context.taskId)?.isBusy||!fence)throw new BackupError('recovery_publication_required','Recovery metadata requires the held task lifecycle and publication lease');
    await fence.runRecoveryPublication(context,async()=>{await slot.mishu?.retireRecoveryAuthority(context.taskId,context);await slot.roster?.revokeConversation(context.taskId);await slot.index?.recover(context.taskId,context.operationId);});
  }
  address(): HostAddress {
    const address = this.http.address();
    if (address === null || typeof address === "string") {
      throw new Error("HostServer is not listening");
    }
    return { host: this.host, port: address.port };
  }

  /** Publish a Host-originated event (transfer progress, …) to a live Session's browsers. */
  announce(scope: string, event: JsonValue): void {
    const target = this.transferTargets.get(scope);
    if (target) void target.slot.then((slot) => slot.registry.get(target.sessionId)?.announce(event)).catch(() => undefined);
  }

  close(): Promise<void> {
    if (!this.started) return Promise.resolve();
    return this.closePromise ??= this.finishClose().finally(() => { this.closePromise = undefined; });
  }

  private async finishClose(): Promise<void> {
    this.closing = true;
    this.drains.close();
    await this.coffee.close();
    this.detachWithdrawal?.();
    const httpClosed = Promise.all([this.http,this.mishuHttp].map(server=>new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());})));
    for (const socket of this.sockets) socket.close();
    this.sockets.clear();
    await timed(this.options.timing, 'taskWait', () => this.closeTasks(), {
      api:this.apiOperations.size, preparations:this.taskPreparations.size, background:this.backgroundOperations.size,
    });
    this.preparationScopes=new WeakMap();
    this.wsServer.close();
    await httpClosed;
    this.started = false;
    this.closing = false;
  }

  private async closeTasks() {
    // A disconnected HTTP client does not cancel its workspace mutation. Wait
    // for its finally block to release the durable lock before main exits.
    await Promise.allSettled([...this.apiOperations]);
    // Startup discovery may be awaiting a scope constructor. Fence its iterator
    // before taking the registry snapshot so shutdown also owns that last slot.
    await this.savedScopeRecovery;
    const slots = await Promise.allSettled([...this.slots.values()]);
    this.slots.clear();
    this.peerRosters.clear();
    this.transferTargets.clear();
    for (const slot of slots) {
      if (slot.status !== "fulfilled") continue;
      if (slot.value.broadcastTimer !== undefined) clearTimeout(slot.value.broadcastTimer);
      // Cancel reconstruction before waiting for takeover recovery. The registry
      // remains owned until that recovery finishes, including a reopened source.
      await slot.value.factory.cancelTakeovers?.().catch(() => undefined);
      await slot.value.preparation?.close();
    }
    await Promise.allSettled([...this.taskPreparations]);
    for (const slot of slots) {
      if (slot.status !== "fulfilled") continue;
      await slot.value.mishu?.close();
      await slot.value.roster?.close();
      await slot.value.registry.close();
    }
    // Detaching a browser does not cancel a started open, metadata read or
    // workspace bookkeeping callback. Stop native sessions first so their RPCs
    // can settle, then drain those owned operations before releasing the index.
    // Native model-turn promises are owned by the sessions, never this queue.
    while(this.backgroundOperations.size)await Promise.allSettled([...this.backgroundOperations]);
    for (const slot of slots) {
      if (slot.status !== "fulfilled") continue;
      await slot.value.index?.close();
      await slot.value.factory.close?.().catch(() => undefined);
      await slot.value.githubAccounts?.close();
    }
  }

  private handleUpgrade(request: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): void {
    if (this.closing) { socket.destroy(); return; }
    const requestUrl=parseRequestTarget(request.url);
    if(!requestUrl){socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');return;}
    if (requestUrl.pathname !== "/host") {
      socket.destroy();
      return;
    }
    if (!isAuthorized(request, this.token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    // A forwarded identity must be a safe directory segment; fail closed
    // rather than mapping a strange name onto the wrong user's data.
    const rawUser = request.headers[USER_HEADER],rawActor=request.headers[ACTOR_HEADER];
    if ((rawActor!==undefined&&normalizeUsername(rawActor)===undefined) || (rawUser !== undefined && normalizeUsername(rawUser) === undefined) || (rawUser === undefined && this.requireUser)) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if(this.maintenance.blocked()){socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');return;}
    this.wsServer.handleUpgrade(request, socket, head, (websocket) => {
      this.wsServer.emit("connection", websocket, request);
    });
  }
}

/** Same task lifecycle authority as Fork/cleanup; duplicate image fetches share one copy. */
function resolveTaskArtifact(slot:UserSlot,id:string,path:string):Promise<string|undefined>{
 const key=JSON.stringify(['native-artifact',id,path]),existing=slot.workspaceReads.get(key);
 if(existing)return existing.then(value=>typeof value==='string'?value:undefined);
 let held=slot.artifactHolds.get(id);
 if(!held){held={active:0,release:holdTaskLifecycle(slot.lifecycleLocks,[id],'artifact-import')};slot.artifactHolds.set(id,held);}
 const group=held;group.active++;
 const pending=Promise.resolve().then(()=>slot.factory.resolveArtifact?.(id,path)).finally(()=>{slot.workspaceReads.delete(key);if(--group.active===0){slot.artifactHolds.delete(id);group.release();}});
 slot.workspaceReads.set(key,pending);return pending;
}

// A restricted Chat can use the Host's serial Web queue. It still has
// neither native steering nor a native follow-up channel.
function secretaryCapabilities(engine:'pi'|'codex') {
  return {...capabilitiesFor(engine), ...(engine==='codex'
    ? {followUp:true,thinking:true,tools:false,stats:true,speed:false,contextPreset:false} : {})};
}

class HostSocket implements SessionSink {
  private readonly socket: WebSocket;
  private readonly slot: Promise<UserSlot>;
  private readonly transfer?: TransferServer;
  /** Resolved from `slot` before the first frame is handled. */
  private registry!: HostSessionRegistry;
  private factory!:PiSessionFactory;
  private mishu?:MishuCoordinator;
  private roster?:MishuRoster;
  private workdir?: string;
  private workspaces?: Workspaces;
  private lifecycleLocks = new Set<string>();
  user: string | undefined;
  private session?: HostSession;
  private opened = false;
  private closed = false;
  private listing=false;
  private readonly metadataReads=new Map<string,Promise<ServerFrame>>();
  private metadataEpoch=0;
  private syncProtocol?:2;
  private displayRead?:Promise<unknown>;
  private displayEpoch=0;
  private recentHistory=false;
  private readonly connectionLifetime=new AbortController();
  private displayMode:"compact"|"detailed"="detailed";
  private bindingEpoch?:string;
  private attachedOwner?:string;
  private recoveryGeneration?:string;
  private index?:ConversationIndex;
  private messageQueue: Promise<void>;
  private urgentControls=0;
  private incomingPrompt?:{id:string;epoch:string;generation:number};
  private reservedPrompt?:{id:string;epoch:string};
  // Legacy frames carry no turn token. Once two turns have been exposed on
  // this connection a delayed bare Stop cannot identify either one safely.
  private observedTurn?:string|null;
  private readonly observedDialogs=new Map<string,number|null>();
  private observeControl(frame:ServerFrame){
    if (!('controlEpoch' in frame) || !frame.controlEpoch || frame.controlEpoch!==this.session?.controlEpoch)return;
    if ((frame.type==='opened' && (frame.state.isStreaming||frame.state.isCompacting)) ||
        (frame.type==='ack' && frame.operation==='prompt') ||
        (frame.type==='event' && (this.session.hasActiveRun||this.session.currentState.isCompacting))) {
      if(this.observedTurn===undefined)this.observedTurn=frame.controlEpoch;
      else if(this.observedTurn!==frame.controlEpoch)this.observedTurn=null;
    }
    if(frame.type!=='event')return;
    const event=frame.event;
    if(!event || typeof event!=='object' || Array.isArray(event) ||
       (event.type!=='extension_ui_request' && event.type!=='native_request') ||
       typeof event.id!=='string' || !this.session.hasPendingUi(event.id))return;
    const seen=this.observedDialogs.get(event.id);
    if(seen===undefined && this.observedDialogs.size<4096)this.observedDialogs.set(event.id,frame.cursor);
    else if(seen!==undefined && seen!==frame.cursor)this.observedDialogs.set(event.id,null);
  }
  onClose: () => void = () => undefined;


  constructor(socket: WebSocket, slot: Promise<UserSlot>, transfer?: TransferServer, private readonly registerTransfer?: (scope: string, sessionId: string) => void, private readonly metadataTimeoutMs=10000,private readonly syncV2Enabled=true,private readonly trackOperation:(work:Promise<unknown>)=>void=()=>undefined,private readonly mishuEnabled=false,private readonly isClosing=()=>false,private readonly maintenance?:MaintenanceGate) {

    this.socket = socket;
    this.slot = slot;
    this.transfer = transfer;
    // Frames queue behind the slot so a user's very first connection cannot
    // race its own registry creation.
    this.messageQueue = this.slot.then((resolved) => {
      this.user = resolved.user;
      this.registry = resolved.registry;this.index=resolved.index;
      this.factory=resolved.factory;this.mishu=resolved.mishu;this.roster=resolved.roster;
      this.workdir = resolved.workdir;
      this.workspaces = resolved.workspaces;
      this.lifecycleLocks = resolved.lifecycleLocks;
    }).catch((error) => {
      this.send({ v: 1, type: "error", code: "user_unavailable", message: error instanceof Error ? error.message : "User scope unavailable", fatal: true });
      this.close();
    });
    socket.on("message", (data) => {
      if(this.closed)return;
      let decoded:ClientFrame|undefined;
      const receivedGeneration=this.session?.commandGeneration;
      // Authenticated connection-level liveness must not wait for native open or task controls.
      try {
        const frame=decodeClientFrame(rawDataToBytes(data));decoded=frame;
        if(frame.type==='ping'){
          this.send({v:1,type:'pong',nonce:frame.nonce});return;
        }
      } catch { /* The ordered decoder reports malformed frames. */ }

      if(this.rejectMaintenance(decoded))return;
      // Stop and pending answers must not queue behind durable prompt acceptance.
      // The normal handler still enforces identity, lifecycle and pending-request checks.
      if(this.opened&&!this.closed){
        try {
          const frame=decodeClientFrame(rawDataToBytes(data));decoded=frame;
          if(frame.type==='abort'||frame.type==='ui_response'){
            if(this.urgentControls>=16){this.send({v:1,type:'error',code:'control_busy',message:'Too many pending control requests',...rid(frame)});return;}
            this.urgentControls++;
            this.trackOperation(this.handleMessage(data,frame).finally(()=>{this.urgentControls--;}));return;
          }
        }catch{/* The ordered decoder reports malformed input consistently. */}
      }
      // Stop can arrive in the same socket batch, before the ordered handler
      // has even started its asynchronous scope and admission checks.
      const incoming=decoded?.type==='prompt' && !decoded.mode && this.session && !this.session.hasActiveRun && !this.incomingPrompt
        ? {id:decoded.requestId,epoch:this.session.controlEpoch,generation:this.session.commandGeneration} : undefined;
      if(incoming)this.incomingPrompt=incoming;
      const owner=this.session;
      let insertion:(()=>void)|undefined;
      if(owner&&(decoded?.type==='prompt'&&decoded.mode==='steer'||decoded?.type==='queue_action'&&decoded.action==='promote')){
        const active=decoded.type==='prompt'||(decoded.insertionState===undefined?owner.hasActiveRun:decoded.insertionState==='active');
        const assertTurn=owner.pinInsertion(decoded.controlEpoch,active);
        insertion=()=>{if(this.session!==owner)throw new NotOpenError();assertTurn();};
      }
      this.messageQueue = this.messageQueue.then(() => this.handleMessage(data,decoded,receivedGeneration,insertion)).catch(() => undefined)
        .finally(()=>{if(incoming&&this.incomingPrompt===incoming)this.incomingPrompt=undefined;});
      this.trackOperation(this.messageQueue);
    });
    socket.on("close", () => void this.detach());
    socket.on("error", () => void this.detach());
  }

  get sessionId():string|undefined {return this.session?.id;}

  send(frame: ServerFrame): void {
    if (frame.type === 'history' && this.roster && !frame.syncProtocol)
      frame = {...frame,entries:this.roster.withReports(frame.sessionId,frame.entries)};
    if(frame.type==='native_prompt_accepted'&&this.bindingEpoch&&frame.bindingEpoch!==this.bindingEpoch)return;
    if(this.syncProtocol===2&&frame.type==='event'&&frame.event&&typeof frame.event==='object'&&!Array.isArray(frame.event)&&isTranscriptEvent(frame.event))return;
    if(['history','event'].includes(frame.type))frame={...frame,displayMode:this.displayMode} as ServerFrame;
    if(this.displayMode==='compact'){
      if(frame.type==='history')frame={...frame,entries:frame.entries.map(compactEntry).filter(Boolean)};
      if(frame.type==='event'){const event=compactEvent(frame.event);if(!event)return;frame={...frame,event};}
    }
    if(frame.type==='sync_changed'&&this.syncProtocol!==2)return;
    if(frame.type==='sync_changed'&&this.bindingEpoch&&frame.bindingEpoch!==this.bindingEpoch){this.send({v:1,type:'error',code:'binding_changed',message:'Conversation binding changed. Reopen to continue.',fatal:true});this.close();return;}
    if(this.syncProtocol===2&&this.session&&this.bindingEpoch)frame={...frame,conversationId:this.session.id,bindingEpoch:this.bindingEpoch};
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) return;
    try {
      this.socket.send(encodeFrame(frame));
      this.observeControl(frame);
    } catch {
      void this.detach();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.close();
    void this.detach();
  }

  /** Display reads never occupy the prompt lane. One underlying read per socket. */
  private refreshDisplay(frame:Extract<ClientFrame,{type:'set_display_mode'}>):void {
    if(this.displayRead){this.send({v:1,type:'error',code:'display_busy',message:'Previous display read is still pending; retry after it settles',...rid(frame)});return;}
    const target=this.session!,id=target.id,binding=this.bindingEpoch,epoch=++this.displayEpoch,cursor=target.currentCursor;
    this.displayMode=frame.mode;
    let expired=false;
    const current=()=>!this.closed&&this.session===target&&this.bindingEpoch===binding&&this.displayEpoch===epoch;
    const release=this.workspaces?taskRepositoryGate(this.workspaces).enter(id):undefined;
    const work=this.syncProtocol===2&&this.index
      ? this.index.page(id,{displayMode:frame.mode}).then(page=>({page,legacy:undefined}))
      : this.registry.open(id,undefined,this.recentHistory?this.displayMode:undefined,undefined,this.connectionLifetime.signal).then(legacy=>({page:undefined,legacy}));
    this.displayRead=work;
    if(release)void work.then(release,release);
    const timer=setTimeout(()=>{expired=true;if(current())this.send({v:1,type:'error',code:'display_read_timeout',message:'Display history read timed out; native task continues',...rid(frame)});},this.metadataTimeoutMs);timer.unref();
    void work.then(result=>{
      if(expired||!current())return;
      // A live frame may already be painted. Never replace it with an older snapshot.
      if(target.currentCursor!==cursor){this.send({v:1,type:'error',code:'display_stale',message:'Conversation advanced during display read; retry the selected mode',...rid(frame)});return;}
      if(result.page){
        const page=result.page;
        if(page.bindingEpoch!==binding)throw new Error('Conversation binding changed; reopen before reading history');
        this.send({v:1,type:'history',sessionId:id,...page,displayRefresh:true,syncProtocol:2,leafId:page.entries.at(-1)?.id??null,truncated:Boolean(page.olderCursor)});
      }else if(result.legacy){
        const snapshot=result.legacy;
        const entries=frame.mode==='compact'?snapshot.history.entries.map(compactEntry).filter(Boolean):snapshot.history.entries;
        this.send({...boundedHistoryFrame(id,entries,snapshot.history.leafId),displayRefresh:true,completionId:snapshot.completionId,...(snapshot.recentPage?{recentPage:snapshot.recentPage,truncated:Boolean(snapshot.recentPage.olderCursor)}:{})});
        for(const replay of snapshot.session.filterReplay(snapshot.replay))if(replay.type==='event'&&isTranscriptEvent(replay.event))this.send(replay);
        if(snapshot.resync)this.send({v:1,type:'resync_required',sessionId:id,...snapshot.resync});
      }
      this.send(target.queueFrame);this.send({v:1,type:'ack',operation:'set_display_mode',...rid(frame)});
    }).catch(error=>{if(!expired&&current())this.send({v:1,type:'error',code:error instanceof HistoryReadBusy?'history_read_busy':'display_unavailable',...historyPressureFields(error),message:'Display history unavailable; native task continues',...rid(frame)});})
      .finally(()=>{clearTimeout(timer);if(this.displayRead===work)this.displayRead=undefined;});
  }

  /** Auxiliary reads share work, have a deadline, and cannot block prompts or answers. */
  private readMetadata(frame:ClientFrame,key:string,run:()=>Promise<ServerFrame>):void {
    const target=this.session,epoch=this.metadataEpoch;
    const scopedKey=epoch+':'+key;
    let read=this.metadataReads.get(scopedKey);
    if(!read){
      if(this.metadataReads.size>=16){this.send({v:1,type:'error',code:'metadata_unavailable',operation:frame.type,message:'Too many pending metadata reads',...rid(frame)});return;}
      let timer:ReturnType<typeof setTimeout>;
      const release=target&&this.workspaces?taskRepositoryGate(this.workspaces).enter(target.id):undefined;
      const work=Promise.resolve().then(run).finally(release);
      this.trackOperation(work);
      read=Promise.race([work,new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('Auxiliary Agent read timed out')),this.metadataTimeoutMs);timer.unref();
      })]);
      this.metadataReads.set(scopedKey,read);
      // Keep the shared entry until the actual read settles, even after the deadline.
      // Repeated polls must not accumulate underlying reads if an adapter hangs.
      void work.then(()=>{clearTimeout(timer);this.metadataReads.delete(scopedKey);},()=>{clearTimeout(timer);this.metadataReads.delete(scopedKey);});
    }
    void read.then(value=>{
      if(this.session===target&&this.metadataEpoch===epoch)this.send({...value,...rid(frame)});
    },error=>{
      if(this.session===target&&this.metadataEpoch===epoch)this.send({v:1,type:'error',code:'metadata_unavailable',operation:frame.type,message:error instanceof Error?error.message:'Auxiliary Agent read failed',...rid(frame)});
    });
  }

  private rejectMaintenance(frame?:ClientFrame){
    if(!frame || ['list_sessions','get_backup_status','get_state','get_queue','close'].includes(frame.type))return false;
    const code=this.maintenance?.error();
    if(!code)return false;
    if(frame.type==='prompt')this.session?.discardUnacceptedTemporary(frame.requestId);
    this.send({v:1,type:'error',code,message:'Host 暂停接收新请求，请保留草稿。',...rid(frame)});
    return true;
  }

  private async handleMessage(data: RawData,decoded?:ClientFrame,receivedGeneration?:number,insertion?:()=>void): Promise<void> {
    if (this.closed || this.registry === undefined) return;
    let frame: ClientFrame;
    try {
      frame = decoded??decodeClientFrame(rawDataToBytes(data));
    } catch (error) {
      this.send({
        v: 1,
        type: "error",
        code: error instanceof Error && "code" in error ? String(error.code) : "invalid_frame",
        message: error instanceof Error ? error.message : "Invalid frame",
        fatal: true,
      });
      this.socket.close(1008, "invalid frame");
      return;
    }

    if(this.rejectMaintenance(frame))return;
    let releaseRepository:(()=>void)|undefined;
    try {
      if (frame.type !== 'open' && frame.type !== 'close') {
        this.session?.assertSupervised();
        if ((this.attachedOwner || frame.ownerEpoch) && 'sessionId' in frame && frame.sessionId && frame.sessionId !== this.session?.id) {
          throw Error('Execution owner cannot target another task');
        }
        if (this.attachedOwner) this.registry.requireOwner(this.session?.id, this.attachedOwner);
        if (frame.ownerEpoch) this.registry.requireOwner(this.session?.id, frame.ownerEpoch);
      }
      if(frame.type==='prompt'&&receivedGeneration!==undefined)this.session?.assertCommandGeneration(receivedGeneration);
      if(this.syncProtocol===2&&this.session&&!['open','list_sessions','get_backup_status','close'].includes(frame.type)){
        if(frame.conversationId!==this.session.id||frame.bindingEpoch!==this.bindingEpoch)throw new Error('Conversation identity changed; reopen before sending this command');
      }
      if (!['list_sessions', 'get_backup_status', 'get_state', 'get_queue'].includes(frame.type)) {
        const targetId = frame.type === 'open' ? frame.sessionId
          : 'sessionId' in frame ? frame.sessionId ?? this.session?.id : this.session?.id;
        // An empty Codex thread can be rebound by a context-preset change.
        const requiresExclusive = frame.type === 'delete_session' || frame.type === 'set_context'
          || (frame.type === 'compact' && frame.mode === 'handoff');
        if (targetId && (requiresExclusive ? this.lifecycleLocks.has(targetId) : blocksTaskInteraction(this.lifecycleLocks, targetId))) {
          throw new Error('Task lifecycle operation in progress');
        }
        if(targetId&&this.workspaces)releaseRepository=taskRepositoryGate(this.workspaces).enter(targetId);
      }
      switch (frame.type) {
        case "open":
          await this.open(frame);
          break;
        case "get_backup_status": {
          const slot=await this.slot;await withBackupRequestIdentity(slot.authenticatedActor,this.user??LEGACY_BACKUP_SCOPE,async()=>{const repository=await repositoryStatus(()=>slot.repository,this.user??LEGACY_BACKUP_SCOPE,slot.repositoryActivationUnavailable);this.send({v:1,type:'backup_status',scope:this.user??LEGACY_BACKUP_SCOPE,...(slot.authenticatedActor&&slot.restore?{restores:JSON.parse(JSON.stringify(await slot.restore.status(slot.authenticatedActor,this.user??LEGACY_BACKUP_SCOPE)))}:{}),...(slot.authenticatedActor===slot.backupAdministrator?{retention:JSON.parse(JSON.stringify(await retentionStatus(()=>slot.repository,this.user??LEGACY_BACKUP_SCOPE)??null))}:{}),tasks:await backupStatuses(slot),...(repository?{repository:JSON.parse(JSON.stringify(repository))}:{}),...(slot.schedule?{schedule:JSON.parse(JSON.stringify(await scheduleStatus(slot.schedule,this.user??LEGACY_BACKUP_SCOPE)))}:{})});});break;

        }
        case "list_sessions":
          // Allowed before open: the sidebar needs the list to choose from.
          if(!this.listing){
            this.listing=true;
            this.trackOperation(this.registry.list().then(sessions=>this.send({v:1,type:"sessions",sessions}),()=>this.send({v:1,type:"error",code:"list_unavailable",message:"Conversation list is temporarily unavailable; the current task remains connected",...rid(frame)})).finally(()=>{this.listing=false;}));
          }
          break;
        case "delete_session":
          if(this.workspaces) throw new Error("Use the archive screen and explicit workspace deletion confirmation");
          // Allowed before open: deleting from the sidebar must not require
          // attaching to the conversation first.
          if (!(await this.registry.delete(frame.sessionId))) {
            this.send({ v: 1, type: "error", code: "unknown_session", message: "No such conversation", ...rid(frame) });
            break;
          }
          if (this.session?.id === frame.sessionId) {
            this.session = undefined;
            this.opened = false;
          }
          await this.index?.remove(frame.sessionId);
          this.send({ v: 1, type: "ack", operation: "delete_session", ...rid(frame) });
          break;
        case "rename_session":
          if (frame.sessionId !== undefined && frame.sessionId !== this.session?.id) {
            await this.registry.rename(frame.sessionId, frame.name);
          } else {
            if (!this.session || !this.opened) throw new NotOpenError();
            await this.registry.rename(this.session.id, frame.name);
          }
          this.send({ v: 1, type: "ack", operation: "rename_session", ...rid(frame) });
          break;
        case "get_queue":
          if(!this.session||!this.opened)throw new NotOpenError();
          this.send(this.session.queueFrame);break;
        case "queue_action": {
          await this.assertRecoveryInput(frame);
          if(!this.session||!this.opened)throw new NotOpenError();
          if(frame.text && administratorTestDescription(frame.text)!==null)throw Error('请在空闲的 Work 对话中直接发送管理员测试命令。');
          if(blocksTaskInteraction(this.lifecycleLocks,this.session.id)||await this.workspaces?.isArchived(this.session.id))throw new Error('Conversation is unavailable');
          if(frame.action==='promote'){
            if(!insertion)throw new NotOpenError();
            insertion();
          }
          try {await this.session.changeQueue(frame);this.send({v:1,type:'ack',operation:'queue_action',requestId:frame.requestId});}
          finally {this.send(this.session.queueFrame);}
          break;
        }
        case "prompt":
          await this.prompt(frame,insertion);
          break;
        case "abort":
          await this.abort(frame);
          break;
        case "get_command_catalog": {
          if(!this.factory.commandCatalog)throw new Error("Command discovery unavailable on this Host; update Host to preview Skills before starting a task");
          this.readMetadata(frame,frame.type+":"+frame.engine,async()=>({v:1,type:"command_catalog",engine:frame.engine,commands:await this.factory.commandCatalog!(frame.engine)}));
          break;
        }
        case "get_model_catalog": {
          if(!this.factory.modelCatalog)throw new Error("Model discovery unavailable on this Host");
          this.readMetadata(frame,frame.type+":"+frame.engine,async()=>({v:1,type:"model_catalog",engine:frame.engine,...await this.factory.modelCatalog!(frame.engine)}));
          break;
        }
        case "get_models": {
          if (!this.session || !this.opened) throw new NotOpenError();
          const target=this.session;
          this.readMetadata(frame,frame.type,async()=>({v:1,type:"models",...await target.getModels()}));
          break;
        }
        case "set_model":
          if (!this.session || !this.opened) throw new NotOpenError();
          await this.session.setModel(frame.provider, frame.id);this.metadataEpoch++;
          this.send({ v: 1, type: "ack", operation: "set_model", ...rid(frame) });
          break;
        case "set_display_mode": {
          if(!this.session||!this.opened)throw new NotOpenError();
          this.refreshDisplay(frame);break;
        }
        case "set_speed": {
          if(!this.session||!this.opened)throw new NotOpenError();
          if(blocksTaskInteraction(this.lifecycleLocks,this.session.id)||await this.workspaces?.isArchived(this.session.id))throw new Error('Conversation is unavailable');
          await this.session.setSpeed(frame.mode);this.metadataEpoch++;
          this.send({v:1,type:'ack',operation:'set_speed',...rid(frame)});
          const target=this.session;
          this.readMetadata(frame,'get_models',async()=>({v:1,type:'models',...await target.getModels()}));
          break;
        }
        case "set_context":
          if (!this.session || !this.opened) throw new NotOpenError();
          await this.session.setContextPreset(frame.preset);
          this.send({v:1,type:"ack",operation:"set_context",...rid(frame)});
          this.metadataEpoch++;
          const target=this.session;
          this.readMetadata(frame,"get_models",async()=>({v:1,type:"models",...await target.getModels()}));
          break;
        case "set_thinking":
          if (!this.session || !this.opened) throw new NotOpenError();
          await this.session.setThinkingLevel(frame.level);this.metadataEpoch++;
          this.send({ v: 1, type: "ack", operation: "set_thinking", ...rid(frame) });
          break;
        case "agent_command": {
          if(!this.session||!this.opened)throw new NotOpenError();
          const target=this.session;
          if(blocksTaskInteraction(this.lifecycleLocks,target.id)||await this.workspaces?.isArchived(target.id))throw Error('Conversation is unavailable');
          if(frame.name==='goal'&&!frame.args.trim()){
            this.readMetadata(frame,'get_goal',async()=>({v:1,type:'agent_command_result',sessionId:target.id,name:'goal',text:await target.runCommand('goal','')}));
            break;
          }
          const text=await target.runCommand(frame.name,frame.args);
          if(this.session===target)this.send({v:1,type:'agent_command_result',sessionId:target.id,name:frame.name,text,...rid(frame)});
          break;
        }
        case "get_commands": {
          if (!this.session || !this.opened) throw new NotOpenError();
          const target=this.session;
          this.readMetadata(frame,frame.type,async()=>({v:1,type:"commands",commands:await target.getCommands()}));
          break;
        }
        case "get_extensions": {
          if (!this.session || !this.opened) throw new NotOpenError();
          const target=this.session;
          this.readMetadata(frame,frame.type,async()=>({v:1,type:"extensions",sessionId:target.id,extensions:await target.getExtensions()}));
          break;
        }
        case "get_stats": {
          if (!this.session || !this.opened) throw new NotOpenError();
          const target=this.session;
          this.readMetadata(frame,frame.type,async()=>({v:1,type:"stats",sessionId:target.id,stats:await target.getStats()}));
          break;
        }
        case "compact": {
          if (!this.session || !this.opened) throw new NotOpenError();
          const target=this.session;
          // Keep the socket responsive to abort/reconnect while the session owns the operation.
          this.trackOperation(target.compact(frame.mode).then(()=>{
            if(this.session===target)this.send({v:1,type:"ack",operation:"compact",...rid(frame)});
          },error=>{
            if(this.session===target)this.send({v:1,type:"error",code:error instanceof SessionBusyError ? "busy" : "operation_failed",message:error instanceof Error ? error.message : "Compaction failed",...rid(frame)});
          }));
          break;
        }
        case "ui_response": {
          if (!this.session || !this.opened) throw new NotOpenError();
          this.session.assertDialogOwner(this.connectionLifetime.signal);
          const receipt = await this.session.control(frame,cursor=>{
            if(frame.dialogCursor===undefined && this.observedDialogs.get(frame.id)!==cursor)
              throw Error('Dialog target is ambiguous. Reopen the current question.');
          });
          if (!receipt) {
            this.send({ v: 1, type: "error", code: "unknown_ui_request", message: "That dialog is no longer waiting for an answer", ...rid(frame) });
            break;
          }
          // Success means the native adapter accepted the answer, not merely that it arrived.
          this.send({ v: 1, type: "ack", operation: "ui_response", ...rid(frame), ...receipt });
          break;
        }
        case "ping":
          // Connection-level keepalive: answer before a Session is opened.
          this.send({ v: 1, type: "pong", nonce: frame.nonce });
          break;
        case "close":
          this.socket.close(1000, "client closed");
          break;
      }
    } catch (error) {
      if(frame.type==='prompt')this.session?.discardUnacceptedTemporary(frame.requestId);
      this.send({
        v: 1,
        type: "error",
        code: error instanceof HistoryReadBusy?'history_read_busy':error instanceof ControlUncertainError ? 'control_uncertain' : error instanceof BackupError ? error.code : error instanceof ConversationIndexError ? error.code : error instanceof SessionBusyError
          ? "busy"
          : error instanceof NotOpenError
            ? "not_open"
            : "operation_failed",
        message: error instanceof Error ? error.message : "Operation failed",
        ...historyPressureFields(error),
        ...launchFields(error),
        ...(frame.type==='prompt'&&error instanceof SessionBusyError?{runActive:Boolean(this.session?.hasActiveRun)}:{}),
        ...rid(frame),
      });
    }finally{releaseRepository?.();}
  }

  private async open(frame: Extract<ClientFrame, { type: "open" }>): Promise<void> {
    if (this.opened) {
      this.send({ v: 1, type: "error", code: "already_open", message: "Connection is already open" });
      return;
    }
    // An owner-bound open is attach-only. It never allocates an executor.
    if (frame.ownerEpoch) this.registry.requireOwner(frame.sessionId, frame.ownerEpoch);
    if(frame.sessionId && await this.workspaces?.isArchived(frame.sessionId))throw new Error("Restore the archived conversation first");
    const task=frame.sessionId ? await this.workspaces?.lookup(frame.sessionId) : undefined;
    if(task?.engine && task.engine!=="pi" && frame.nativeProtocol!==1)throw new Error("This Task requires a native-Agent capable client");
    const listed=frame.sessionId && !task ? (await this.registry.list()).find(s=>s.id===frame.sessionId) : undefined;
    if(frame.sessionId && this.workspaces && !task && !listed)throw new Error("Unknown Task: conversation unavailable");
    if(task?.recoveryReceipt)await this.index?.recover(task.id,task.recoveryReceipt.operationId);
    const role = frame.sessionId ? await this.roster?.role(frame.sessionId) : undefined;
    const engine=role?.engine ?? task?.engine ?? listed?.engine ?? "pi";
    if(role && engine !== 'pi' && frame.nativeProtocol !== 1)throw Error('This Agent requires a native-capable client');
    // Resolve asynchronous metadata before taking the history/replay snapshot.
    // Nothing may yield between that snapshot, attaching and sending its replay.
    const sessionId = frame.sessionId ?? randomUUID();
    const capabilities = role ? secretaryCapabilities(role.engine)
      : await this.factory.capabilities?.(sessionId) ?? capabilitiesFor(engine);
    if (this.closed) return;
    this.displayMode=frame.displayMode??"detailed";this.recentHistory=frame.recentHistory===true;
    let syncPage:any;
    let useSync=!role&&frame.syncProtocol===2&&this.syncV2Enabled&&Boolean(this.index);
    if(useSync){
      syncPage=await this.index!.page(sessionId,{displayMode:this.displayMode});
      // Do not enroll an unverified source. When a same-binding audit explicitly
      // found missing durable user history, keep showing the retained index with
      // unknown freshness rather than reopening the known-incomplete native view.
      if(!syncPage.lastSourceCheckAt || (syncPage.sourceFreshness!=='current'&&syncPage.retainedUserHistory!==true)){useSync=false;syncPage=undefined;}
    }
    if(this.closed)return;
    if (frame.ownerEpoch) this.registry.requireOwner(sessionId, frame.ownerEpoch);
    else {
      const retirement=this.registry.idleRetirement(sessionId);
      if(retirement){
        try{await bounded(()=>retirement,Math.min(10000,this.metadataTimeoutMs));}
        catch{throw Error('Execution supervision unknown');}
        if(this.closed||this.isClosing())return;
        if(blocksTaskInteraction(this.lifecycleLocks,sessionId))throw Error('Task lifecycle operation in progress');
      }
    }
    const result = useSync ? await (async()=>{
      const retained=syncPage.retainedUserHistory===true;
      const session=await this.registry.connect(sessionId);
      syncPage=await this.index!.page(sessionId,{displayMode:this.displayMode});
      // A retained transcript is owner-sensitive. Reconfirm the exact source
      // binding and connected native identity before pairing it with controls.
      if(retained||syncPage.retainedUserHistory===true){
        const execution=session.execution();
        syncPage=await bounded(()=>this.index!.retainedDisplayPage(sessionId,{displayMode:this.displayMode},execution),Math.min(10000,this.metadataTimeoutMs)).catch(()=>undefined);
        const current=session.execution();
        if(!execution||current?.ownerEpoch!==execution.ownerEpoch||current?.state!=='connected')syncPage=undefined;
      }
      // Native startup can yield long enough for another audit to invalidate
      // the admission snapshot. Recheck the page that will actually be sent.
      if(!syncPage?.lastSourceCheckAt || (syncPage.sourceFreshness!=='current'&&syncPage.retainedUserHistory!==true)){
        useSync=false;syncPage=undefined;
        if (frame.ownerEpoch) this.registry.requireOwner(sessionId, frame.ownerEpoch);
        return this.registry.open(sessionId,frame.after,this.recentHistory?this.displayMode:undefined,frame.resume,this.connectionLifetime.signal);
      }
      return {session,history:{entries:syncPage.entries,leafId:syncPage.entries.at(-1)?.id??null},completionId:null,recentPage:undefined,replay:[] as ServerFrame[],resync:undefined};
    })() : await this.registry.open(sessionId, frame.after,this.recentHistory?this.displayMode:undefined,frame.resume,this.connectionLifetime.signal);
    void this.index?.recentDisplay(sessionId,Boolean(result.recentPage)).catch(()=>undefined);
    this.syncProtocol=useSync?2:undefined;
    // Switching away while native history loads must not leave a phantom subscriber.
    if(this.closed){result.session.detach(this);return;}
    this.metadataEpoch++;
    if (frame.ownerEpoch) {
      this.registry.requireOwner(sessionId, frame.ownerEpoch);
      this.attachedOwner = frame.ownerEpoch;
    }
    this.session = result.session;this.bindingEpoch=syncPage?.bindingEpoch;this.recoveryGeneration=task?.recoveryReceipt?.operationId;
    this.opened = true;
    const state = result.session.currentState;
    // Attach before replaying. No await occurs between these operations, so a
    // Pi event cannot be delivered to this socket ahead of the opened frame.
    result.session.attach(this);
    this.send({
      v: 1,
      type: "opened",
      ownerEpoch: result.session.execution()?.ownerEpoch,
      controlEpoch: result.session.controlEpoch,
      ...(this.recoveryGeneration?{recoveryGeneration:this.recoveryGeneration}:{}),
      ...(syncPage?{syncProtocol:2 as const,bindingEpoch:syncPage.bindingEpoch,baseRevision:syncPage.baseRevision}:{}),
      engine,
      capabilities,
      sessionId: result.session.id,
      cursor: result.session.currentCursor,
      ...(!syncPage?{eventEpoch:result.session.eventEpoch}:{}),
      ...('resumedAfter' in result && result.resumedAfter!==undefined?{resumedAfter:result.resumedAfter}:{}),
      state,
    });
    this.send(syncPage?{v:1,type:'history',sessionId:result.session.id,entries:syncPage.entries,leafId:result.history.leafId,truncated:Boolean(syncPage.olderCursor),syncProtocol:2,bindingEpoch:syncPage.bindingEpoch,baseRevision:syncPage.baseRevision,headRevision:syncPage.headRevision,lastSourceCheckAt:syncPage.lastSourceCheckAt,snapshotId:syncPage.snapshotId,olderCursor:syncPage.olderCursor,sourceFreshness:syncPage.sourceFreshness}:{...boundedHistoryFrame(result.session.id, this.displayMode==='compact'?result.history.entries.map(compactEntry).filter(Boolean):result.history.entries, result.history.leafId),completionId:result.completionId,...(result.recentPage?{recentPage:result.recentPage,truncated:Boolean(result.recentPage.olderCursor)}:{})});
    if(syncPage)this.index!.scheduleAudit(sessionId,true);

    if (result.resync) {
      this.send({
        v: 1,
        type: "resync_required",
        sessionId: result.session.id,
        oldestCursor: result.resync.oldestCursor,
        newestCursor: result.resync.newestCursor,
      });
    }
    // Native acceptance may settle while the asynchronous opening snapshot is
    // returning. Recheck the question state immediately before sending replay.
    const replay = result.session.filterReplay(result.replay);
    for (const frame of replay) this.send(frame);
    if(result.session.queueFrame.items.length)this.send(result.session.queueFrame);
    // A dialog Pi is still blocked on must reach this browser even if the
    // request itself predates the replay window (e.g. after a reload).
    const replayed = new Set(replay.map((frame) => (frame.type === "event" ? frame.cursor : -1)));
    for (const pending of result.session.pendingUiRequests) {
      if (pending.type === "event" && !replayed.has(pending.cursor)) this.send(pending);
    }
    // Transfer inbox preparation may yield; finish replaying before live events resume.
    if (this.transfer && (!this.workspaces || task)) {
      const scope = transferScope(this.user,result.session.id);
      const token = this.transfer.issueToken(scope, this.workdir, result.session.id, this.workspaces,this.factory.resolveArtifact?path=>{const work=this.slot.then(slot=>resolveTaskArtifact(slot,result.session.id,path));this.trackOperation(work);return work;}:undefined);
      this.registerTransfer?.(scope, result.session.id);


      this.send({
        v: 1,
        type: "transfer",
        sessionId: result.session.id,
        url: this.transfer.publicUrl(),

        scope,
        token,
        inbox: await this.transfer.inbox(scope),

        maxFileBytes: this.transfer.limits.maxFileBytes,
        maxBatchBytes: this.transfer.limits.maxBatchBytes,
      });
    }
  }

  private async assertRecoveryInput(frame:ClientFrame){
    if(!this.session)return;const generation=(await this.workspaces?.lookup(this.session.id))?.recoveryReceipt?.operationId;
    if(generation&&(this.recoveryGeneration!==generation||frame.recoveryGeneration!==generation))throw new BackupError('recovery_generation_required','This task was restored. Review its current history and explicitly submit a new input; old pending messages remain drafts.');
  }
  private async prompt(frame: Extract<ClientFrame, { type: "prompt" }>,insertion?:()=>void): Promise<void> {
    if (frame.requestId.startsWith(RELAY_REQUEST_PREFIX) || isRosterDispatch(frame.requestId) || isInquiry(frame.requestId) || isWechatRequest(frame.requestId))
      throw Error('Reserved Host request ID');
    if (frame.mode === 'steer' && this.session?.currentRequestId && isWechatRequest(this.session.currentRequestId))
      throw Error('Wait for the current WeChat answer before steering');
    if (/^\/setup-mishu(?:\s|$)/i.test(frame.text.trim()) || this.roster && /^\/mishu(?:-|\s|$)/i.test(frame.text.trim()))
      throw Error('Use the MISHU selector in the Browser. This command cannot be sent to an Agent.');
    if((!this.mishuEnabled || !this.mishu && !this.roster) &&
       (/^\/mishu(?:-|\s|$)/i.test(frame.text.trim())||/^(?:mishu-|notification-)/.test(frame.requestId)))throw Error('MISHU is disabled on this Host');
    const originSession=this.session,originGeneration=originSession?.commandGeneration;
    // Bind the original wire input, before Work links or SSHME can transform it.
    const inputDigest = createHash('sha256').update(JSON.stringify([
      frame.mode ?? 'prompt', frame.text, frame.images ?? [], frame.recoveryGeneration ?? null,
      // A timed watch depends on this zone. Preserve the existing digest for ordinary prompts.
      ...(frame.timeZone === undefined ? [] : [frame.timeZone]),
      ...(frame.sshmeRelation===undefined?[]:[{sshmeRelation:frame.sshmeRelation}]),
    ])).digest('hex');
    await this.assertRecoveryInput(frame);
    if(this.workspaces && this.session && await this.workspaces.isArchived(this.session.id)) throw new Error("Restore the archived conversation first");
    if(this.session && blocksTaskInteraction(this.lifecycleLocks,this.session.id))throw new Error("Conversation lifecycle operation in progress");
    if (!this.session || !this.opened) throw new NotOpenError();
    const task=await this.workspaces?.lookup(this.session.id);
    if(task)await this.workspaces!.cwd(this.session.id);
    const description=administratorTestDescription(frame.text);
    let administratorTest;
    if(description!==null){
      const {authenticatedAdministrator:actor,user}=await this.slot;
      if(!actor)throw Error('只有已认证的管理员可以临时授权 Host 测试。');
      if(!description)throw Error('请输入 /administrator test 和测试任务描述，请勿嵌套命令。');
      const remote=remoteInput(frame.requestId);
      if(frame.mode||automatedConversationRequest(frame.requestId)||remote.sshme||remote.temporary||frame.sshmeRelation)
        throw Error('请直接发送管理员测试命令，不能排队、插话或与临时登录和 SSHME 混用。');
      if(!relayReady(task)||task.workspaceKind!=='project'||!['pi','codex'].includes(task.engine??'pi')||await this.roster?.role(task.id))
        throw Error('管理员测试仅适用于 Pi 或 Codex 的普通 Work 对话。');
      const signal=this.connectionLifetime.signal;
      if(signal.aborted||this.isClosing()||this.session!==originSession)throw new NotOpenError();
      administratorTest={actor,scope:user??LEGACY_BACKUP_SCOPE,signal};
    }
    const plain = frame.mode !== 'steer' && !frame.images?.length && !frame.text.trimStart().startsWith('/');
    const queuedQuestion = plain && frame.mode === 'follow_up'
      ? await this.roster?.queuedQuestion(this.session,frame.requestId,frame.text,frame.timeZone) : undefined;
    if(originSession&&originGeneration!==undefined)originSession.assertCommandGeneration(originGeneration);
    if (frame.mode === "steer" || frame.mode === "follow_up") {
      // Follow-ups remain editable in the Host until native delivery; steering is native.
      // Only a follow-up may become a new prompt when its predecessor ended.
      if(frame.mode==='steer'){
        if(!insertion||this.session!==originSession)throw new NotOpenError();
        insertion();
      }
      if (this.session.hasActiveRun) {
        const session=this.session;
        // A one-operation loan cannot be inherited by an insertion.
        // Choose the queued path before writing or acknowledging its mode.
        const mode=frame.mode==='steer'&&(session.singleUseTurn||remoteInput(frame.requestId).temporary)
          ?'follow_up':frame.mode;
        // The queue may still look empty while checking capabilities or
        // committing the command receipt. Keep ownership across both awaits.
        return session.withQueueAdmission(async()=>{
          if (mode === "steer" && !session.isStreaming) throw new SessionBusyError();
          if(mode==='steer'){await this.mishu?.validateSteer(session.id);insertion!();}
          // Durable acceptance precedes ACK; native/queue events still follow it.
          await session.acceptCommand(frame.requestId,mode,inputDigest,frame.sshmeRelation);
          if(mode==='steer'){
            this.send({v:1,type:"ack",operation:mode,requestId:frame.requestId});
            return session.enqueue(mode,frame.text,frame.images,frame.requestId,true,undefined,undefined,insertion);
          }
          const role=await this.roster?.role(session.id);
          const capabilities=role ? secretaryCapabilities(role.engine) :
            await this.factory.capabilities?.(session.id)??capabilitiesFor((await this.workspaces?.lookup(session.id))?.engine??'pi');
          if(!capabilities.followUp)throw new Error('Queueing unavailable for this Agent');
          if(originSession&&originGeneration!==undefined)originSession.assertCommandGeneration(originGeneration);
          const {sshme}=await this.slot;
          await session.enqueue(mode, frame.text, frame.images,frame.requestId,true,()=>{
            sshme?.holdQueuedAssociation(session.id,frame.requestId);
            this.send({v:1,type:"ack",operation:"follow_up",requestId:frame.requestId});
          },queuedQuestion);
        });
      }
    }
    if((await this.workspaces?.lookup(this.session.id))?.engine==='codex'&&/^\/mishu(?:-|\s|$)/.test(frame.text.trim()))throw Error('Use the MISHU application controls in the Browser; this command is not a native Codex prompt');
    const session=this.session;
    if(originGeneration!==undefined)session.assertCommandGeneration(originGeneration);
    await session.preparePrompt(frame.requestId,false,inputDigest,frame.images?.length??0,epoch=>{
      this.reservedPrompt={id:frame.requestId,epoch};
    },'web',frame.sshmeRelation,administratorTest);
    // Acknowledgement means the command crossed the seam and was accepted;
    // lifecycle events continue asynchronously after it.
    this.send({ v: 1, type: "ack", operation: "prompt", requestId: frame.requestId, controlEpoch:session.controlEpoch, businessDigest:session.businessDigest });
    // Yield one turn after the acknowledgement. This gives every transport a
    // deterministic command/event ordering even when a test adapter emits its
    // first Pi event synchronously.
    setImmediate(() => {
      const setup=frame.text.trim()==='/mishu-setup';
      if(frame.text.trim()==='/mishu-followups')this.mishu?.beginFollowups(session.id,frame.requestId);
      if(frame.text.trim()==='/mishu-questions')this.mishu?.beginClarifications(session.id,frame.requestId);

      if(frame.text.trim()==='/mishu-memory')this.mishu?.beginMemory(session.id,frame.requestId);
      if(frame.text.trim()==='/mishu-history')this.mishu?.beginHistory(session.id,frame.requestId);
      if(frame.text.trim()==='/mishu-notifications')this.mishu?.beginNotifications(session.id,frame.requestId);
      if(setup)this.mishu?.beginSetup(session.id,frame.requestId);
      if(/^\/mishu-report(?:\s|$)/.test(frame.text.trim()))this.mishu?.beginReport(session.id,frame.requestId);
      if(frame.text.trim()==='/mishu-todo')this.mishu?.beginTodo(session.id,frame.requestId);
      // Tier-1 quick reply window: only the exact text of a plain, image-free, non-command prompt.
      if(plain && frame.mode!=='follow_up'){
        this.mishu?.beginQuick(session.id,frame.requestId,frame.text);
        this.roster?.beginQuestion(session,frame.requestId,frame.text,frame.timeZone);
      }
      // The preceding run may already have settled by the time a Browser
      // follow-up arrives. It still starts exactly one authenticated turn.
      void session.prompt(frame.requestId, description??frame.text, frame.images,undefined,queuedQuestion).catch((error) => {
        this.send({
          v: 1,
          type: "error",
          code: error instanceof SessionBusyError ? "busy" : "operation_failed",
          ...(error instanceof SessionBusyError?{runActive:session.hasActiveRun}:{}),
          message: error instanceof Error ? error.message : "Prompt failed",
          requestId: frame.requestId,
        });
      }).finally(()=>{this.mishu?.endFollowups(session.id,frame.requestId);this.mishu?.endMemory(session.id,frame.requestId);this.mishu?.endClarifications(session.id,frame.requestId);this.mishu?.endHistory(session.id,frame.requestId);this.mishu?.endSetup(session.id,frame.requestId);this.mishu?.endNotifications(session.id,frame.requestId);this.mishu?.endReport(session.id,frame.requestId);this.mishu?.endTodo(session.id,frame.requestId);this.mishu?.endQuick(session.id,frame.requestId);});
    });
  }

  private async abort(frame: Extract<ClientFrame, { type: "abort" }>): Promise<void> {
    if (!this.session || !this.opened) throw new Error("Connection must be opened first");
    const session=this.session;
    const receipt = await session.control(frame,()=>{
      const incoming=this.incomingPrompt, reserved=this.reservedPrompt;
      const local=reserved?.epoch===session.controlEpoch && session.currentRequestId===reserved.id
        ? reserved.id : incoming?.epoch===session.controlEpoch && incoming.generation===session.commandGeneration &&
          !session.hasActiveRun ? incoming.id : undefined;
      if(!frame.promptRequestId){
        if(frame.controlEpoch || this.observedTurn===session.controlEpoch ||
           (this.observedTurn===undefined && local))return;
        throw Error('Stop target is ambiguous. Reopen the current task.');
      }
      if(local===frame.promptRequestId)return;
      throw Error('Target prompt changed; nothing stopped');
    },()=>this.roster?.stopProgress(session));
    this.send({ v: 1, type: "ack", operation: "abort", ...receipt, ...(frame.requestId === undefined ? {} : { requestId: frame.requestId }) });
  }

  private async detach(): Promise<void> {
    this.connectionLifetime.abort();
    if (this.closed) {
      this.session?.detach(this);
      this.onClose();
      return;
    }
    this.closed = true;
    this.session?.detach(this);
    this.onClose();
  }
}

function rid(frame: ClientFrame): { requestId?: string } {
  return "requestId" in frame && typeof frame.requestId === "string" ? { requestId: frame.requestId } : {};
}

class NotOpenError extends Error {
  constructor() {
    super("Connection must be opened first");
    this.name = "NotOpenError";
  }
}

/**
 * The history frame must respect MAX_FRAME_BYTES. Keep the newest entries and
 * flag truncation; older conversation stays in the User VM's session file.
 */
function boundedHistoryFrame(sessionId: string, entries: HistoryEntry[], leafId: string | null): Extract<ServerFrame,{type:"history"}> {
  const budget = MAX_FRAME_BYTES - 4096;
  let kept = entries;
  let truncated = false;
  const measure = (list: HistoryEntry[]) => Buffer.byteLength(JSON.stringify(list), "utf8");
  while (kept.length > 0 && measure(kept) > budget) {
    kept = kept.slice(Math.max(1, Math.floor(kept.length / 4)));
    truncated = true;
  }
  return { v: 1, type: "history", sessionId, entries: kept, leafId, truncated };
}

function isLoopback(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function isAuthorized(request: IncomingMessage, token?: string): boolean {
  if (token === undefined) return true;
  const authorization = request.headers.authorization;
  return authorization === `Bearer ${token}`;
}

function rawDataToBytes(data: RawData): Uint8Array {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return data;
}

// Binding the first native thread is part of starting a Work task. Only a
// replacement, recovery, project change or context reset retires its generation.
function temporaryGeneration(task:Conversation):string {
  return createHash('sha256').update(JSON.stringify([task.id,relayGeneration(task),task.workspaceKind,
    task.projectId,task.cwd,task.repositoryRevision,task.repositoryKey,task.githubAccountId,task.engine??'pi'])).digest('hex');
}
function transferScope(user:string|undefined,id:string):string { return user===undefined ? id : createHash("sha256").update(JSON.stringify([user,id])).digest("hex"); }
