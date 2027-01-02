import {currentTestInput,type InputContext} from '../../../src/host/input-context.js';
import {launchWitness} from '../../../src/host/executor-rollback.js';
import { PiSubagents } from "./subagents.js";
import {statusEnvironment,type WorkStatus} from '../../../src/host/work-status.js';
import {configuredGoalRoot,goalPlusBusy,goalPlusCapability,goalPlusDispatch,startGoalPlus} from './goal.js';
import {DeliveryCancelledError,type NativeGoal,type NativeRun} from '../../../src/host/agent-adapter.js';
import {isDesktopTool,privateSummary,projectDesktopEvent} from '../../../src/host/history-redaction.js';
import {bounded,preparationExecution,preparationBudget} from '../../../src/host/preparation-execution.js';
import {spawn,type ChildProcess} from 'node:child_process';
import {classifyOpenFailure,NativeLaunchError,preparationFailure} from '../../../src/host/native-launch.js';
import {ownedNativeAuditClose} from '../../../src/host/native-audit-process.js';
import {BackupError} from '../../../src/host/backup.js';
import {persistNativeHistoryObservation,persistNativeNormalClose,type NativeHistoryObservation} from '../../../src/host/native-source-handoff.js';
import type {WriterAdmissionFence} from '../../../src/host/backup.js';
import type {NativeWriterCustody} from '../../../src/host/native-custody.js';
import type { HostPiRuntime } from './pi-runtime.js';
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSourceLines, readStableSource, sourceHash, unknownHistory } from "../../../src/host/native/history-source.js";
import { nativeHistoryJob, nativeHistoryNeedsWorker } from "../../../src/host/native/history-pool.js";
import type { AgentHistoryRead,AgentUsageRecord } from "../../../src/host/agent-adapter.js";
import { RpcClient, SessionManager, parseSkillBlock } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import type {
  CommandInfo,
  ContextBreakdown,
  ExtensionInfo,
  HistoryEntry,
  ImageInput,
  JsonValue,
  ModelChoice,
  SessionState,
  SessionStats,
  SessionSummary,
  UiResponse,
} from "../../../src/shared/protocol.js";

import type { AgentHistory as PiHistory, AgentSessionListing as PiSessionListing, AgentModels as PiModels, AgentSession as PiSession, AgentSessionFactory as PiSessionFactory } from "../../../src/host/agent-adapter.js";
export type { AgentHistory as PiHistory, AgentSessionListing as PiSessionListing, AgentModels as PiModels, AgentSession as PiSession, AgentSessionFactory as PiSessionFactory } from "../../../src/host/agent-adapter.js";


const piHistoryObservations=new WeakMap<object,NativeHistoryObservation[]>();
export function piNativeHistoryObservation(subject:object){const rows=piHistoryObservations.get(subject);return rows?structuredClone(rows):undefined;}
const piWriterProvenance=new WeakMap<object,{custody:NativeWriterCustody;fence?:WriterAdmissionFence}>();
export function piFactoryWriterBinding(factory:unknown){return typeof factory==='object'&&factory!==null?piWriterProvenance.get(factory):undefined;}

export interface RpcPiSessionFactoryOptions {
  writerFence?:WriterAdmissionFence;
  nativeCustody?:NativeWriterCustody;
  runtime?: HostPiRuntime;
  instructions?:(id?:string)=>Promise<string|undefined>;
  runtimeIdForSession?: (id:string)=>string;
  cwd?: string;
  agentDir?: string;
  sessionDir?: string;
  cliPath?: string;
  provider?: string;
  model?: string;
  /** Exact provider/model IDs selectable through this Host; absent means unrestricted. */
  allowedModels?: string[];
  /** Protected transport supports exactly this enrolled native provider. */
  providerOnly?:string;
  args?: string[];
  /** Additional native Pi extensions loaded for every Host session. */
  extensions?: string[];
  /** Additional Pi skills loaded for every Host session. */
  skills?: string[];
  env?: Record<string, string>;
  extensionsForSession?: (id:string)=>Promise<string[]>;
  coffeeTools?:(id:string)=>Promise<import('../../../src/host/tool-registry/client.js').CoffeeEndpoint|undefined>;
  workStatus?:(id:string)=>Promise<WorkStatus|undefined>;
  envForSession?: (id:string) => Promise<Record<string,string>>;
  cwdForSession?: (id: string, existing: boolean) => Promise<string>;
}

/**
 * Environment entries that belong to the Control Plane Relay. They must not
 * cross the Host boundary into a child Pi process, especially when the local
 * `all` mode co-locates Relay and Host for smoke testing.
 */
export const HOST_STRIPPED_ENV_KEYS = [
  "PI_COFFEE_UPSTREAM_KEY",
  "PI_COFFEE_SERPER_KEY",
  "PI_COFFEE_RELAY_TOKENS",
  "SERPER_API_KEY",
  "PI_COFFEE_ASSIST_CLI","PI_COFFEE_ASSIST_TOKEN","PI_COFFEE_ASSIST_URL",
  "PI_COFFEE_WORK_NODE","PI_COFFEE_WORK_STATUS","PI_COFFEE_WORK_STATUS_URL","PI_COFFEE_WORK_STATUS_TOKEN",
  "PI_COFFEE_DESKTOP_LOGIN_CLI","COFFEE_TOOLS_URL","COFFEE_TOOLS_TOKEN","COFFEE_DESKTOP_TOKEN","COFFEE_DESKTOP_URL","COFFEE_DESKTOP_ACCESS",
  "PI_COFFEE_GITEA_CLIENT_SECRET",
  // Host-side Gitea forge token (workspace/git helper); never inherit into Agent children.
  "PI_COFFEE_GITEA_TOKEN",
  "PI_COFFEE_GITEA_ACCOUNTS_FILE",
  // The Host's GitHub API token (ADR-0022); Agents push with the VM's own Git credentials.
  "PI_COFFEE_GITHUB_TOKEN",
  "PI_COFFEE_GITHUB_CLIENT_SECRET",
  "PI_COFFEE_HOST_TOKEN",
  "PI_COFFEE_REPOSITORY_ROLLBACK_FENCE",
] as const;

/**
 * Build the RpcClient env overlay. RpcClient merges this object over its own
 * process.env; explicit undefined values therefore remove Relay credentials
 * from the spawned child without mutating the parent process environment.
 */
export function buildHostChildEnv(
  overrides: Record<string, string> = {},
): Record<string, string> {
  // Provider registration is needed for Gemini, not its optional search/image tools.
  const env: Record<string, string | undefined> = { ANTIGRAVITY_NO_EXTRA_TOOLS: '1', ...overrides };
  for (const key of HOST_STRIPPED_ENV_KEYS) env[key] = undefined;
  // The versioned secretary may inherit a launcher's ordinary Chat env.
  // Override all three keys before Pi or any other extension can read them.
  if (env.PI_COFFEE_MISHU_PROTOCOL !== undefined) {
    env.PI_COFFEE_PEER_TOKEN = undefined;
    env.PI_COFFEE_PEER_URL = undefined;
    env.PI_COFFEE_PEER_CLI = undefined;
  }
  // Upstream child launcher resolves the same installed Pi, never a legacy PATH shim.
  env.PI_SUBAGENT_PI_BINARY = undefined;
  env.PI_COFFEE_PI_CLI = undefined;
  env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT = dirname(dirname(resolvePiCliPath()));
  return env as Record<string, string>;
}

/** Adapter around the original Pi agent's documented RPC client. */
export class RpcPiSessionFactory implements PiSessionFactory {
  private readonly options: RpcPiSessionFactoryOptions;

  constructor(options: RpcPiSessionFactoryOptions = {}) {
    if(options.allowedModels && (options.allowedModels.length===0 || options.allowedModels.some(id=>!/^([^\s/]+)\/(\S+)$/.test(id))))throw new Error("Pi allowedModels must contain exact provider/model IDs");
    this.options = {...options};if(new.target===RpcPiSessionFactory&&options.nativeCustody)piWriterProvenance.set(this,Object.freeze({custody:options.nativeCustody,fence:options.writerFence}));
  }

  /** Only the incumbent factory supplies private directory, provider and
   * environment policy. Package metadata cannot inject any of them. */
  forRelease(release:import('../../../src/host/executor-handoff.js').ExecutorRelease){
    if(release.engine!=='pi'||!release.extensions?.some(entry=>entry.commands?.includes('coffee-workspace-jobs'))||
       !this.options.args?.includes('--no-extensions')||!this.options.nativeCustody||
       !this.options.sessionDir||!this.options.agentDir)throw Error('Unverified Pi release');
    return new RpcPiSessionFactory({...this.options,cliPath:release.cli.path,runtime:undefined,
      extensions:release.extensions.map(item=>item.path)});
  }

  async preparePiExecutor(input:Pick<import('./pi-executor.js').PiExecutorOptions,
      'workspaces'|'taskId'|'user'|'version'|'cli'|'extensions'|'writers'|'fallback'>){
    const {sessionDir,agentDir,nativeCustody}=this.options;
    if(!nativeCustody||!sessionDir||!agentDir)throw Error('Pi execution roots unavailable');
    const {PiExecutorReplacement}=await import('./pi-executor.js');
    return new PiExecutorReplacement({...input,sessionDir,agentDir,nativeCustody,policy:this.options});
  }

  private async managedClient(options:ConstructorParameters<typeof RpcClient>[0]):Promise<RpcClient>{
    const release=this.options.writerFence?.beginWriter(this.options.nativeCustody?'native':'unmanaged-native');
    try{
      const launch=this.options.nativeCustody?await this.options.nativeCustody.prepare({engine:'pi',executable:process.execPath,args:[options?.cliPath??resolvePiCliPath()],cwd:options?.cwd,env:options?.env})
        .catch(error=>{throw preparationFailure('pi',error);}):undefined;
      const client=new RpcClient({...options,...(launch?{cliPath:launch.cliPath,env:{...options?.env,...launch.env}}:{})});
      const entries=client.getEntries.bind(client);
      client.getEntries=async(since)=>{const result=await entries(since);
        if(since===undefined&&launch&&this.options.nativeCustody?.groupLock&&this.options.sessionDir&&options?.env?.PI_CODING_AGENT_DIR){try{const state=await client.getState();if(state.sessionFile){piHistoryObservations.set(client,[{launchDirectory:launch.env.PI_COFFEE_CUSTODY_DIR,engine:'pi',roots:[this.options.sessionDir,options.env.PI_CODING_AGENT_DIR],binding:state.sessionId,sourceFile:state.sessionFile}]);await persistNativeHistoryObservation(client);}}catch{/* Optional witness failure never changes native history. */}}
        return result;};
      const stop=client.stop.bind(client);client.stop=async()=>{try{for(const row of piHistoryObservations.get(client)??[])row.normalCloseRequested=true;await persistNativeNormalClose(client).catch(()=>undefined);await stop();}finally{release?.();}};
      return client;
    }catch(error){release?.();throw error;}
  }

  /** Owned pinned native SDK read; does not initialize an Agent/provider or
   * resume a user RPC session, which can normalize native model settings. */
  async auditNativeHistory(input:{nativeId:string;cwd:string;signal:AbortSignal}):Promise<void>{
    const binding=piWriterProvenance.get(this);if(!binding?.custody.groupLock||!this.options.sessionDir||!this.options.agentDir)throw new BackupError('native_audit_unavailable','Pi audit requires concrete source custody');
    input.signal.throwIfAborted();
    const release=this.options.writerFence?.beginWriter('native');let child:ReturnType<typeof spawn>|undefined,close:(()=>Promise<void>)|undefined;
    try{
      input.signal.throwIfAborted();const launch=await binding.custody.prepare({engine:'pi',executable:process.execPath,args:[fileURLToPath(new URL('../../../src/host/pi-native-audit.mjs',import.meta.url)),this.options.sessionDir,input.nativeId,input.cwd]});
      child=spawn(process.execPath,[launch.cliPath],{cwd:dirname(binding.custody.root),env:{...process.env,...buildHostChildEnv({...this.options.env,...launch.env})},stdio:['pipe','pipe','pipe']});
      const owned=child;owned.stdin!.on('error',()=>undefined);let exited=false;let observationWrite:Promise<void>|undefined;const completion=new Promise<number|null>((ok,fail)=>{owned.once('error',fail);owned.once('exit',code=>{exited=true;ok(code);});});completion.catch(()=>undefined);
      close=ownedNativeAuditClose(launch.env.PI_COFFEE_CUSTODY_DIR,async()=>{await observationWrite?.catch(()=>undefined);if(!exited){owned.stdin!.end('cancel\n');const term=setTimeout(()=>owned.kill('SIGTERM'),1000),kill=setTimeout(()=>owned.kill('SIGKILL'),2000);try{await completion;}finally{clearTimeout(term);clearTimeout(kill);}}});
      const cancel=()=>{void close!().catch(()=>undefined);};input.signal.addEventListener('abort',cancel,{once:true});if(input.signal.aborted)cancel();
      try{
        const result=await new Promise<any>((ok,fail)=>{let text='',settled=false;owned.stdout!.on('data',chunk=>{if(settled)return;text+=String(chunk);if(text.length>65536){settled=true;fail(Error('Native audit response exceeded limit'));return;}const end=text.indexOf('\n');if(end>=0){settled=true;try{ok(JSON.parse(text.slice(0,end)));}catch{fail(Error('Invalid native audit response'));}}});completion.then(()=>fail(new BackupError('native_audit_unavailable','Native Pi SDK audit did not return history')),fail);});
        input.signal.throwIfAborted();if(result.schema!==1||!['1.1.0','1.4.0','1.6.0'].includes(result.sdkVersion)||result.sessionId!==input.nativeId||typeof result.sourceFile!=='string'||resolve(result.cwd)!==resolve(input.cwd)||!Number.isSafeInteger(result.entryCount)||result.entryCount<0||!/^[a-f0-9]{64}$/.test(result.entriesDigest))throw new BackupError('native_audit_unavailable','Native Pi SDK audit identity changed');
        const subject={};piHistoryObservations.set(subject,[{launchDirectory:launch.env.PI_COFFEE_CUSTODY_DIR,engine:'pi',roots:[this.options.sessionDir,this.options.env?.PI_CODING_AGENT_DIR??this.options.agentDir],binding:result.sessionId,sourceFile:result.sourceFile,nativeAudit:{implementation:'pi-session-manager',version:result.sdkVersion,entriesDigest:result.entriesDigest,entryCount:result.entryCount}}]);observationWrite=persistNativeHistoryObservation(subject);await observationWrite;input.signal.throwIfAborted();owned.stdin!.end('observed\n');
        if(await completion!==0)throw new BackupError('native_audit_unavailable','Native Pi SDK audit did not complete');input.signal.throwIfAborted();
      }finally{input.signal.removeEventListener('abort',cancel);await close();}
    }finally{await close?.();release?.();}
  }

  async extractMemory(_id:string,input:{sessionFile:string;prompt:string;provider:string;model:string;signal:AbortSignal}){
    const release=this.options.writerFence?.beginWriter(this.options.nativeCustody?'native':'unmanaged-native');try{return await this.extractMemoryAdmitted(_id,input);}finally{release?.();}
  }
  private async extractMemoryAdmitted(_id:string,input:{sessionFile:string;prompt:string;provider:string;model:string;signal:AbortSignal}){
    const {runPiMemoryExtraction} = await import('./pi-memory-runner.js');
    if(this.options.providerOnly&&input.provider!==this.options.providerOnly||this.options.allowedModels&&!this.options.allowedModels.includes(`${input.provider}/${input.model}`))throw Error('Selected memory model is not allowed');
    // An explicit provider registration is the sole optional extension. The normal
    // Harness, MISHU, MCP, project resources and subagents are never loaded here.
    const providerExtension=input.provider==='antigravity'?this.extensions().find(path=>path.endsWith('/pi-antigravity')):undefined;
    if(input.provider==='antigravity'&&!providerExtension)throw Error('Selected native provider unavailable for isolated memory extraction');
    const launch=this.options.nativeCustody?await this.options.nativeCustody.prepare({engine:'pi',executable:process.execPath,args:[this.options.cliPath??resolvePiCliPath()],cwd:dirname(input.sessionFile),env:this.options.env}):undefined;
    return runPiMemoryExtraction({...input,cwd:dirname(input.sessionFile),cliPath:launch?.cliPath??this.options.cliPath,agentDir:this.options.agentDir,env:{...buildHostChildEnv(this.options.env),...launch?.env},providerExtension});
  }

  private extensions(): string[] { return this.options.runtime?.extensions() ?? this.options.extensions ?? []; }
  private async startWithRecovery<T>(start: () => Promise<T>): Promise<T> {
    const startedInEmergency = this.options.runtime?.status().mode === 'emergency';
    try { return await start(); }
    catch (error) {
      if (!this.options.runtime?.recoverStartup(error, startedInEmergency)) throw error;
      return start(); // At most one retry, before any prompt has been submitted.
    }
  }

  private commandDiscovery?:Promise<CommandInfo[]>;
  async commandCatalog(engine:"pi"):Promise<CommandInfo[]> {
    if(engine!=="pi")throw new Error("This adapter only discovers Pi commands");
    if(this.commandDiscovery)return this.commandDiscovery;
    this.commandDiscovery=this.startWithRecovery(()=>this.discoverCommands());
    try{return await this.commandDiscovery;}finally{this.commandDiscovery=undefined;}
  }
  private async discoverCommands():Promise<CommandInfo[]> {
    const args=appendSkillArgs(appendExtensionArgs([...(this.options.args??[])],this.extensions()),this.options.skills??[]);
    args.push("--no-session");
    const client=await this.managedClient({cliPath:this.options.cliPath??resolvePiCliPath(),cwd:this.options.cwd,
      provider:this.options.provider,model:this.options.model,args,
      env:{PI_COFFEE_CONTEXT_CONTROL:"1",...(this.options.agentDir?{PI_CODING_AGENT_DIR:this.options.agentDir}:{}),...buildHostChildEnv(this.options.env)}});
    const session=new RpcPiSession(client,extensionPathsFromArgs(args),this.options.allowedModels,undefined,this.options.providerOnly);
    try{await session.start();return await session.getCommands();}finally{await session.stop();}
  }
  async modelCatalog(engine:"pi" | "codex"):Promise<PiModels> {
    if(engine!=="pi")throw new Error("This adapter only discovers Pi models");
    return this.startWithRecovery(()=>this.discoverModels());
  }
  private async discoverModels():Promise<PiModels> {
    const args=appendSkillArgs(appendExtensionArgs([...(this.options.args??[])],this.extensions()),this.options.skills??[]);
    // Native ephemeral mode: discover configured providers without a task or saved transcript.
    args.push("--no-session");
    const client=await this.managedClient({cliPath:this.options.cliPath??resolvePiCliPath(),cwd:this.options.cwd,
      provider:this.options.provider,model:this.options.model,args,
      env:{PI_COFFEE_CONTEXT_CONTROL:"1",...(this.options.agentDir?{PI_CODING_AGENT_DIR:this.options.agentDir}:{}),...buildHostChildEnv(this.options.env)}});
    const session=new RpcPiSession(client,extensionPathsFromArgs(args),this.options.allowedModels,undefined,this.options.providerOnly);
    try{await session.start();return await session.getModels();}finally{await session.stop();}
  }

  async create(options: { sessionId: string; workspaceSessionId?:string; requireExisting?:boolean }): Promise<PiSession> {
    return this.startWithRecovery(()=>this.createOnce(options));
  }
  /** Private release path. The manager already qualified one native v3 file.
   * Do not resolve by ID again, start a fresh session or retry another runtime. */
  resumeExact(sessionId:string, workspaceSessionId:string, path:string):Promise<PiSession> {
    return this.createOnce({sessionId,workspaceSessionId,requireExisting:true},path);
  }


  isolatedChat(root:string, runtime?:{extensions:string[];env:Record<string,string>}) {
    const cwd = join(root, 'chat');
    // Keep the account's provider/model policy and writer custody. Do not
    // inherit the project cwd, instructions, tools, credentials or Pi thread.
    const chat = new RpcPiSessionFactory({...this.options, cwd, sessionDir:join(root,'sessions'),
      cwdForSession:undefined, coffeeTools:undefined, workStatus:undefined, instructions:undefined,
      extensionsForSession:async () => runtime?.extensions ?? [],
      envForSession:async () => ({...runtime?.env, PI_COFFEE_INITIAL_MODE:'chat',
        PI_COFFEE_WORKSPACE_CWD:cwd, PI_COFFEE_DATA_ROOT:cwd}),
    });
    return {
      open: (sessionId:string, {requireExisting}:{requireExisting:boolean}) => chat.create({sessionId,requireExisting}),
      read: (sessionId:string) => chat.readHistory(sessionId),
    };
  }

  private async createOnce(options: { sessionId: string; workspaceSessionId?:string; requireExisting?:boolean }, exactFile?:string): Promise<PiSession> {
    const args = appendSkillArgs(
      appendExtensionArgs([...(this.options.args ?? [])], [...this.extensions(),...await this.options.extensionsForSession?.(options.workspaceSessionId??options.sessionId)??[]]),
      this.options.skills ?? [],
    );
    const environment={...this.options.env,...await this.options.envForSession?.(options.workspaceSessionId??options.sessionId)};
    const coffee=!preparationExecution.getStore()
      ?await this.options.coffeeTools?.(options.workspaceSessionId??options.sessionId):undefined;
    const reader=environment.PI_COFFEE_INITIAL_MODE==='work'&&!preparationExecution.getStore()&&!coffee?.assistanceOnly?
      coffee?coffee.workStatus:await this.options.workStatus?.(options.workspaceSessionId??options.sessionId):undefined;
    const instructions=environment.PI_COFFEE_INITIAL_MODE==='chat'?undefined:await this.options.instructions?.(options.workspaceSessionId??options.sessionId);
    if(instructions)args.push("--append-system-prompt",instructions);
    const cliPath=this.options.cliPath??resolvePiCliPath();
    const matches=this.options.nativeCustody&&!exactFile&&args.includes('--no-extensions')
      ?await launchWitness('pi',cliPath,extensionPathsFromArgs(args)):undefined;
    // Final integration hook enforces zero-system Chat; Work retains Host guidance.
    appendExtensionArgs(args, [fileURLToPath(new URL(`./pi-environment-extension.${import.meta.url.endsWith('.ts') ? 'ts' : 'js'}`, import.meta.url))]);
    // Resume from the durable store when the conversation already exists there;
    // only a genuinely new conversation gets a fresh file with our id.
    const existing = exactFile ? {path:exactFile} : (await this.listWithPaths()).find((session) => session.id === options.sessionId);
    if(options.requireExisting&&!existing)throw new Error("Native Pi history is missing; restore its original store before reopening this task");
    const resumeContext=options.requireExisting&&existing?.path?SessionManager.open(existing.path).buildSessionContext():undefined;
    if (!args.includes("--session") && !args.includes("--session-id")) {
      if (existing?.path !== undefined) args.push("--session", existing.path);
      else args.push("--session-id", options.sessionId);
    }
    if (this.options.sessionDir !== undefined) {
      args.push("--session-dir", this.options.sessionDir);
    }
    const dispatchToken=randomUUID();
    const client = await this.managedClient({
      cliPath,
      cwd: this.options.cwdForSession ? await this.options.cwdForSession(options.workspaceSessionId ?? options.sessionId, existing !== undefined) : this.options.cwd,
      // Global defaults seed new sessions only. Pi restores existing choices
      // natively; passing defaults here overrides them on child recreation.
      provider: existing ? undefined : this.options.provider,
      model: existing ? undefined : this.options.model,
      env: {
        ...(this.options.agentDir === undefined ? {} : { PI_CODING_AGENT_DIR: this.options.agentDir }),
        ...buildHostChildEnv(environment),
        ...(reader||coffee&&environment.PI_COFFEE_INITIAL_MODE==='work'?{PI_COFFEE_WORK_NODE:process.execPath}:{}),
        ...statusEnvironment(reader),
        ...(coffee?.assistanceOnly?{PI_COFFEE_ASSIST_URL:coffee.url,PI_COFFEE_ASSIST_TOKEN:coffee.token,
          PI_COFFEE_ASSIST_CLI:fileURLToPath(new URL('../../../src/host/tool-registry/assist.js',import.meta.url))}:
          coffee&&environment.PI_COFFEE_INITIAL_MODE==='work'?{COFFEE_TOOLS_URL:coffee.url,COFFEE_TOOLS_TOKEN:coffee.token,
           PI_COFFEE_DESKTOP_LOGIN_CLI:fileURLToPath(new URL('../../../src/host/tool-registry/desktop-ssh.js',import.meta.url))}:{}),
        PI_COFFEE_DISPATCH_CONTROL: dispatchToken,
        PI_COFFEE_CONTEXT_CONTROL: "1",
        PI_COFFEE_ROOT_SESSION: this.options.runtimeIdForSession?.(options.workspaceSessionId ?? options.sessionId) ?? options.sessionId,
      },
      args,
    });
    const work=environment.PI_COFFEE_INITIAL_MODE==='work'&&!coffee?.assistanceOnly&&!preparationExecution.getStore();
    const session = new RpcPiSession(client, extensionPathsFromArgs(args), this.options.allowedModels, dispatchToken,this.options.providerOnly,work);
    if(matches)session.matchesExecutor=async release=>{
      if(!release.extensions||!await matches(release))return false;
      await verifyPiExtensions(session,release.extensions);
      return true;
    };
    session.releaseCoffee=coffee?.dispose??reader?.dispose;
    if(this.options.coffeeTools&&!coffee)session.toolsRestored=reader?.toolsRestored;
    try{
      await bounded(()=>session.start(exactFile ? {file:exactFile,id:options.sessionId} : undefined),preparationBudget(120000),preparationExecution.getStore()?.signal);
      // Pi applies defaults when resuming a branch with no messages. Restore the
      // native branch settings captured before startup, without injecting text.
      if(resumeContext&&!resumeContext.messages.length){
        if(resumeContext.model)await session.setModel(resumeContext.model.provider,resumeContext.model.modelId);
        if(resumeContext.thinkingLevel)await session.setThinkingLevel(resumeContext.thinkingLevel);
      }
      return session;
    }catch(error){await session.stop().catch(()=>undefined);throw error;}
  }

  async resetNative(sourceNativeId:string,options:{sessionId:string;cwd:string;workspaceSessionId:string}):Promise<PiSession>{
    const release=this.options.writerFence?.beginWriter('platform');try{return await this.resetNativeAdmitted(sourceNativeId,options);}finally{release?.();}
  }
  private async resetNativeAdmitted(sourceNativeId:string,options:{sessionId:string;cwd:string;workspaceSessionId:string}):Promise<PiSession>{
    const source=(await this.listWithPaths()).find(row=>row.id===sourceNativeId);
    if(!source)throw new Error('Native Pi history is unavailable; no context was cleared');
    if((await this.listWithPaths()).some(row=>row.id===options.sessionId))throw new Error('Reset destination already exists');
    // Native tree APIs preserve evidence while creating an empty active branch.
    const copy=SessionManager.forkFrom(source.path,options.cwd,this.options.sessionDir,{id:options.sessionId});
    copy.resetLeaf();copy.appendSessionInfo('Chat');
    return this.create({sessionId:options.sessionId,workspaceSessionId:options.workspaceSessionId,requireExisting:true});
  }
  async forkNative(sourceNativeId:string,options:{sessionId:string;cwd:string;sourceCwd:string}):Promise<PiSession>{
    const release=this.options.writerFence?.beginWriter('platform');try{return await this.forkNativeAdmitted(sourceNativeId,options);}finally{release?.();}
  }
  private async forkNativeAdmitted(sourceNativeId:string,options:{sessionId:string;cwd:string;sourceCwd:string}):Promise<PiSession>{
    const source=(await this.listWithPaths()).find(row=>row.id===sourceNativeId);
    if(!source)throw new Error('Native Pi source history is unavailable; no replacement was created');
    if((await this.listWithPaths()).some(row=>row.id===options.sessionId))throw new Error('Native Fork destination already exists');
    SessionManager.forkFrom(source.path,options.cwd,this.options.sessionDir,{id:options.sessionId});
    return new RpcPiSessionFactory({...this.options,cwd:options.cwd,cwdForSession:undefined}).create({sessionId:options.sessionId,workspaceSessionId:options.sessionId,requireExisting:true});
  }

  async list(): Promise<PiSessionListing[]> {
    return (await this.listWithPaths()).map(({ path: _path, ...listing }) => listing);
  }

  async readHistory(sessionId: string): Promise<AgentHistoryRead> {
    const binding = `pi:${sessionId}`;
    if (nativeHistoryNeedsWorker) return nativeHistoryJob("pi", { sessionId, options: { cwd: this.options.cwd, sessionDir: this.options.sessionDir } }).catch(() => unknownHistory(binding));
    try {
      const found = (await this.listWithPaths()).filter(session => session.id === sessionId);
      if (found.length !== 1) return unknownHistory(binding);
      const source = await readStableSource(found[0].path);
      const rows = await parseSourceLines(source.text);
      const header = rows[0];
      if (header?.type !== "session" || header.id !== sessionId || ![2, 3].includes(header.version)) return unknownHistory(binding);
      const entries = rows.slice(1);
      // Native v2/v3 tree records have durable IDs. Never invent positional IDs.
      if (entries.some(entry => typeof entry.id !== "string" || !entry.id)) return unknownHistory(binding);
      const leafId = entries.at(-1)?.id ?? null;
      const byId = new Map(entries.map(entry => [entry.id, entry]));
      if (byId.size !== entries.length) return unknownHistory(binding);
      const children = new Map<string | null, number>();
      for (const entry of entries) children.set(entry.parentId ?? null, (children.get(entry.parentId ?? null) ?? 0) + 1);
      const branches: string[] = [], seen = new Set<string>();
      let entry = leafId === null ? undefined : byId.get(leafId);
      let currentModel:AgentHistoryRead['currentModel'];
      while (entry) {
        if (seen.has(entry.id)) return unknownHistory(binding);
        seen.add(entry.id);
        if (!currentModel) {
          const model = entry.type === 'model_change' ? entry :
            entry.type === 'message' && entry.message?.role === 'assistant' ? entry.message : undefined;
          const id = model?.modelId ?? model?.model;
          if (typeof model?.provider==='string' && typeof id==='string') currentModel={provider:model.provider,id};
        }
        if ((children.get(entry.parentId ?? null) ?? 0) > 1) branches.push(entry.id);
        if (entry.parentId != null && !byId.has(entry.parentId)) return unknownHistory(binding);
        entry = entry.parentId == null ? undefined : byId.get(entry.parentId);
      }
      return { currentModel, usage:projectPiUsage(entries),history: projectHistory(entries, leafId, { preserveToolContent: true }), binding: `${binding}:${source.identity}:${sourceHash(JSON.stringify(branches.reverse()))}`, sourceGeneration: source.generation, sourceFreshness: "current", checkedAt: new Date().toISOString() };
    } catch { return unknownHistory(binding); }
  }

  async supportsDispatchCorrelation(_sessionId:string){return true;}
  async supportsReadOnlyInquiry(_sessionId:string){return true;}

  async readRunEvidence(sessionId:string,runId?:string):Promise<import('../../../src/host/agent-adapter.js').AgentRunEvidence> {
    let result=await this.readRunEvidenceSnapshot(sessionId,runId);
    // Pi appends across several writes. Retry one inconclusive read after the
    // writer can settle; never reuse a stale fact or replay native execution.
    if(result.freshness==='unknown'){
      await new Promise(resolve=>setTimeout(resolve,20));
      result=await this.readRunEvidenceSnapshot(sessionId,runId);
    }
    return result;
  }

  private async readRunEvidenceSnapshot(sessionId:string,runId?:string):Promise<import('../../../src/host/agent-adapter.js').AgentRunEvidence> {
    const unknown={supported:true,freshness:'unknown' as const,state:'uncertain' as const,runId,reason:'Native run evidence unavailable; no execution replay'};
    try{
      const found=(await this.listWithPaths()).filter(s=>s.id===sessionId);if(found.length!==1)return unknown;
      const source=await readStableSource(found[0].path),rows=await parseSourceLines(source.text);
      if(rows[0]?.type!=='session'||rows[0].id!==sessionId||![2,3].includes(rows[0].version))return unknown;
      const byId=new Map(rows.slice(1).map(e=>[e.id,e]));if(byId.size!==rows.length-1)return unknown;
      const branch:Record<string,any>[]=[],seen=new Set<string>();let leaf=rows.at(-1);
      while(leaf?.id){if(seen.has(leaf.id))return unknown;seen.add(leaf.id);branch.unshift(leaf);if(leaf.parentId&&!byId.has(leaf.parentId))return unknown;leaf=byId.get(leaf.parentId);}
      const markers=branch.filter(e=>e.type==='custom'&&e.customType==='coffee-native-run'&&e.data?.version===1);
      const marker=runId?markers.find(e=>e.data.runId===runId):markers.at(-1);
      if(marker&&markers.filter(e=>e.data.runId===marker.data.runId).length!==1)return unknown;
      if(!marker||typeof marker.data.runId!=='string'||marker.parentId!==marker.data.baselineId||(marker.data.baselineId!==null&&!byId.has(marker.data.baselineId)))return {...unknown,reason:'This run has no provable native correlation marker'};
      const report=marker.data.origin==='task-report';
      const start=branch.indexOf(marker),range=[];let settled=false,inputSeen=false,closedByBoundary=false,aborted:boolean|undefined;
      for(const e of branch.slice(start+1)){
        if(e.type==='custom'&&e.customType==='coffee-native-run'){closedByBoundary=true;break;}
        if(report&&e.type==='custom_message'&&['coffee-task-report','coffee-clarification-answer'].includes(e.customType)&&e.details?.processingId===marker.data.runId){inputSeen=true;continue;}
        if(e.type==='message'&&e.message?.role==='user'){if(inputSeen||report){closedByBoundary=true;break;}inputSeen=true;continue;}
        if(e.type==='custom'&&e.customType==='coffee-native-settled'&&e.data?.runId===marker.data.runId){
          if(e.data.aborted!==undefined&&typeof e.data.aborted!=='boolean')return unknown;
          settled=true;aborted=e.data.aborted;break;
        }
        range.push(e);
      }
      if(!inputSeen)return unknown;
      const messages=range.filter(e=>e.type==='message'&&e.message?.role==='assistant');
      const entries=messages.map(e=>({id:e.id,revision:sourceHash(JSON.stringify(e.message)),text:Array.isArray(e.message.content)?e.message.content.filter((p:any)=>p.type==='text').map((p:any)=>p.text).join('\n'):''})).filter(e=>e.text);
      const final=messages.at(-1)?.message;
      return {supported:true,freshness:'current',runId:marker.data.runId,binding:`pi:${sessionId}:${source.identity}`,watermark:sourceHash(JSON.stringify([marker.id,entries,settled,...(aborted===undefined?[]:[aborted])])),state:aborted===true?'incomplete':settled||report&&final?.stopReason==='stop'?(final?.stopReason==='stop'&&entries.length?'reply-available':'incomplete'):closedByBoundary?'uncertain':'running',entries};
    }catch{return unknown;}
  }

  async delete(sessionId: string): Promise<boolean> {
    const release=this.options.writerFence?.beginWriter('platform');try{return await this.deleteAdmitted(sessionId);}finally{release?.();}
  }
  private async deleteAdmitted(sessionId:string):Promise<boolean>{
    const existing = (await this.listWithPaths()).find((session) => session.id === sessionId);
    if (existing === undefined) return false;
    if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(sessionId)) {
      await rm(join(dirname(existing.path), "artifacts", sessionId), { recursive: true, force: true });
    }
    await rm(existing.path, { force: true });
    return true;
  }

  /**
   * Reads Pi's own session store (one JSONL file per conversation). The Host
   * runs beside Pi in the User VM, so this is the same filesystem Pi writes
   * to; nothing here is ever copied off the VM except the summaries.
   */
  private async listWithPaths(): Promise<Array<PiSessionListing & { path: string }>> {
    const sessionDir = this.options.sessionDir;
    let infos: Awaited<ReturnType<typeof SessionManager.listAll>>;
    try {
      infos = sessionDir === undefined
        ? await SessionManager.list(this.options.cwd ?? process.cwd())
        : await SessionManager.listAll(sessionDir);
    } catch {
      // A missing or empty store is an empty list, not a broken Host.
      return [];
    }
    return infos
      .map((info) => ({
        id: info.id,
        ...(info.name === undefined || info.name.length === 0 ? {} : { name: info.name }),
        createdAt: info.created.toISOString(),
        updatedAt: info.modified.toISOString(),
        messageCount: info.messageCount,
        preview: piSessionPreview(info.firstMessage),
        path: info.path,
      }))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  }
}

/** Unwrap native Skill expansion before truncation; never edit the native transcript. */
function piSessionPreview(firstMessage: string): string {
  const text = firstMessage.trim();
  const skill = parseSkillBlock(text);
  const userText = skill ? skill.userMessage || `/skill:${skill.name}` : text;
  return userText.replace(/\s+/g, " ").trim().slice(0, 120);
}

/** Add `--extension path` pairs without duplicating explicitly supplied paths. */
export function appendExtensionArgs(args: string[], extensions: readonly string[]): string[] {
  for (const extension of extensions) {
    const trimmed = extension.trim();
    if (trimmed.length === 0) continue;
    const alreadyPresent = args.some((arg, index) =>
      (arg === "--extension" || arg === "-e") && args[index + 1] === trimmed,
    ) || args.includes(`--extension=${trimmed}`);
    if (!alreadyPresent) args.push("--extension", trimmed);
  }
  return args;
}

/** Add `--skill path` pairs without duplicating explicitly supplied paths. */
export function appendSkillArgs(args: string[], skills: readonly string[]): string[] {
  for (const skill of skills) {
    const trimmed = skill.trim();
    if (trimmed.length === 0) continue;
    const alreadyPresent = args.some((arg, index) => arg === "--skill" && args[index + 1] === trimmed)
      || args.includes(`--skill=${trimmed}`);
    if (!alreadyPresent) args.push("--skill", trimmed);
  }
  return args;
}

/** `--extension <path>` / `--extension=<path>` / `-e <path>` entries from a CLI arg list. */
export function extensionPathsFromArgs(args: readonly string[]): string[] {
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === "--extension" || arg === "-e") && args[i + 1]) paths.push(args[++i]);
    else if (arg.startsWith("--extension=")) paths.push(arg.slice("--extension=".length));
  }
  return paths;
}

export async function verifyPiExtensions(session:PiSession,extensions:import('./pi-executor.js').PiExecutorOptions['extensions']){
  const loaded = await session.getExtensions();
  for (const entry of extensions) {
    const actual = loaded.filter(row=>row.kind==='extension' &&
      (row.path===entry.path || row.path?.startsWith(entry.path+sep)));
    if (!actual.length || entry.commands?.some(name=>!actual.some(row=>row.commands.some(command=>command.name===name))))
      throw Error('Pi command unavailable');
  }
  if (!loaded.some(row=>row.name==='pi-environment-extension' &&
      row.commands.some(command=>command.name==='coffee-speech-control')))
    throw Error('Pi environment unavailable');
}

class RpcPiSession implements PiSession {
  toolsRestored?:PiSession['toolsRestored'];
  matchesExecutor?:PiSession['matchesExecutor'];
  private readonly children = new PiSubagents((count,subagents) => {
    for (const listener of this.listeners) listener({type:'subagent_count',count,subagents});
  });
  private turnInstructionVersion='off';
  releaseCoffee?:()=>void;
  private readonly client: RpcClient;
  private readonly configuredExtensions: readonly string[];
  private readonly listeners = new Set<(event: unknown,run?:NativeRun) => void>();
  private goal?:{key:string;id:string;identity:symbol;phase:'queued'|'running'|'settled';active:boolean;repeated?:boolean};
  private goalRun?:NativeRun;
  private goalRevision=0;
  private unsubscribe?: () => void;
  private healthTimer?: ReturnType<typeof setTimeout>;
  private runGeneration = 0;
  private running = false;
  private preparingTest?:symbol;
  private testClearPending=false;
  private handoffActive = false;
  private readonly jobProbes = new Set<string>();

  constructor(client: RpcClient, configuredExtensions: readonly string[] = [], private readonly allowedModels?: readonly string[], private readonly dispatchToken?:string,private readonly providerOnly?:string,private readonly work=false) {
    this.client = client;
    this.configuredExtensions = configuredExtensions;
    this.unsubscribe = client.onEvent((event) => {
      // Our own background receipt is stored by Pi. Sending it to Host as
      // new task activity would invalidate every idle check. Forward any
      // other append, including a second response or a different nonce.
      if (event.type==='entry_appended' && event.entry.type==='custom' &&
          event.entry.customType==='coffee-workspace-jobs' && isRecord(event.entry.data) &&
          typeof event.entry.data.nonce==='string' && this.jobProbes.delete(event.entry.data.nonce)) return;
      if(event.type==='entry_appended'&&event.entry.type==='custom'&&event.entry.customType==='pi-goalplus:state'){
        this.goalRevision++;
        const dispatch=goalPlusDispatch(this.configuredExtensions,this.nativeSessionId,event.entry.data);
        const prior=this.goal;
        if(!dispatch)this.goal=undefined;
        else if(prior&&prior.key===dispatch.key&&prior.id===dispatch.id){
          if(dispatch.phase==='running'&&prior.phase==='settled')prior.repeated=true;
          if(dispatch.phase==='running'&&prior.phase==='queued'&&dispatch.active)prior.phase='running';
          if(dispatch.phase==='settled')prior.phase='settled';
          prior.active&&=dispatch.active;
        }else if(dispatch.phase==='queued'&&dispatch.active&&!this.goalRun){
          const same=prior?.active&&prior.key===dispatch.key&&prior.phase==='settled'&&prior.id===dispatch.previous;
          this.goal={...dispatch,identity:same?prior.identity:Symbol()};
        }
      }
      let run:NativeRun|undefined;
      if (event.type === "agent_start") {
        if(this.goalRun)return;
        if(this.goal?.repeated&&!this.running){delete this.goal.repeated;return;}
        if(this.goal?.phase==='running'&&this.goal.active){
          run=this.goalRun={id:this.goal.id,goal:this.goal.identity,source:this.running?'delivery':'goal'};
        }
        this.running = true;
        this.watchActiveProcess();
      } else if (event.type === "agent_settled") {
        run=this.goalRun;
        // Even an aborted terminal may belong to an older dispatch. Pi Stop
        // already invalidates the active grant before the interrupt RPC.
        if(run&&this.goal&&this.goal.phase!=='settled')return;
        this.goalRun=undefined;
        this.stopWatching();
      }
      this.children.observe(event);
      const projected=projectDesktopEvent(event);
      for (const listener of this.listeners) listener(projected,run);
    });
  }

  // The pinned RPC client exposes neither exit events nor UI replies publicly.
  // Keep access to its child in one guarded place. The close event follows
  // stdout drainage, so a final agent_settled is observed before an idle exit.
  private get child():ChildProcess|undefined {
    return (this.client as unknown as {process?:ChildProcess|null}).process??undefined;
  }
  private childExited = false;
  private readonly onChildClose=()=>{
    this.childExited = true;
    if(this.running||this.handoffActive)return;
    for(const listener of this.listeners)listener({type:'agent_process_exit'});
  };

  // Active runs retain their RPC interruption checks. Transient RPC timeouts
  // do not prove Pi died.
  private watchActiveProcess(): void {
    if (!this.running || this.healthTimer) return;
    const generation = this.runGeneration;
    this.healthTimer = setTimeout(async () => {
      this.healthTimer = undefined;
      try { await this.client.getState(); }
      catch (error) {
        if (this.running && generation === this.runGeneration && error instanceof Error && /^Agent process exited \(/.test(error.message)) {
          this.stopWatching();
          this.children.reset();
          for (const listener of this.listeners) listener({type:"agent_interrupted"});
          return;
        }
      }
      if (generation === this.runGeneration) this.watchActiveProcess();
    }, 1000);
    this.healthTimer.unref();
  }

  private stopWatching(): void {
    this.preparingTest=undefined;
    this.running = false;
    this.runGeneration++;
    if (this.healthTimer) clearTimeout(this.healthTimer);
    this.healthTimer = undefined;
  }

  async start(expected?:{file:string;id:string}): Promise<void> {
    try {
      await this.client.start();
      // RpcClient.start only waits 100 ms; a package can fail after it returns.
      // Do not expose a session (or allow a prompt) before native RPC is ready.
      const state = await this.client.getState();
      if (expected && (state.sessionId !== expected.id || state.sessionFile !== expected.file))
        throw Error('Pi resumed a different native session');
      this.nativeSessionId = state.sessionId;
      this.child?.once('close',this.onChildClose);
    } catch (error) {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      await this.client.stop().catch(()=>undefined);
      // Preserve the existing extension-only emergency retry. Never expose
      // package paths, the process stderr or the failed command to a client.
      const failure=classifyOpenFailure('pi',error);
      if(failure instanceof NativeLaunchError)throw failure;
      if(error instanceof Error&&/Failed to load extension|Extension load errors/.test(error.message))
        throw Error('Failed to load extension during Pi startup');
      throw new NativeLaunchError('pi',error instanceof Error&&/timed?\s*out/i.test(error.message)
        ?'native_initialize_timeout':'native_initialize_failed');
    }
  }

  private modelAllowed(provider:unknown,id:unknown):boolean {
    return (!this.providerOnly||provider===this.providerOnly)&&(!this.allowedModels || (typeof provider==='string' && typeof id==='string' && this.allowedModels.includes(`${provider}/${id}`)));
  }

  async setTurnInstructions(instructions:string|undefined):Promise<void>{
    if(!this.dispatchToken){if(instructions)throw Error('Native speech instruction slot unavailable');return;}
    const version=instructions===undefined?'off':(await import('../../../packages/completion-speech/profile.js')).speechProfileVersion(instructions);
    if(!version)throw Error('Unsupported speech instruction profile');
    if(version===this.turnInstructionVersion)return;
    const disposition=await this.client.prompt(`/coffee-speech-control ${this.dispatchToken} ${version}`);
    if(disposition!=='handled')throw Error('Native speech instruction slot unavailable');
    this.turnInstructionVersion=version;
  }

  goalCapability() {
    return goalPlusCapability(this.client,this.configuredExtensions);
  }

  startGoal(goal:NativeGoal) {
    return startGoalPlus(this.client,goal,(provider,id)=>this.modelAllowed(provider,id));
  }

  administratorTestPid(){
    const child=this.child;
    if(this.goalRun||this.goal&&(this.goal.active||this.goal.phase!=='settled'))return;
    if(this.work&&!this.childExited&&child?.exitCode===null&&child.signalCode===null)return child.pid;
  }

  private async clearInput(){
    const receipt=await this.client.prompt(`/coffee-dispatch-control ${this.dispatchToken} clear`).catch(()=>undefined);
    if(receipt!=='handled')throw new DeliveryCancelledError('Native input cleanup unconfirmed');
    this.testClearPending=false;
  }

  async promptWithContext(text:string,images:ImageInput[]|undefined,context:InputContext){
    if(!this.dispatchToken||text.trimStart().startsWith('/'))throw new DeliveryCancelledError('Invalid scoped input');
    const test=context.kind==='administrator-test'?context:undefined;
    if(test&&(this.running||this.preparingTest||!this.administratorTestPid()||!currentTestInput(test)))
      throw new DeliveryCancelledError('Host test input unavailable');
    const encoded=Buffer.from(JSON.stringify(context)).toString('base64url');
    const token=test?Symbol():undefined;
    if(token)this.preparingTest=token;
    let attempted=false;
    const check=test?()=>{
      if(this.preparingTest!==token||!currentTestInput(test))
        throw new DeliveryCancelledError('Host test input cancelled or expired during preparation');
    }:undefined;
    try{
      if(test&&configuredGoalRoot(this.configuredExtensions)){
        const revision=this.goalRevision;
        const busy=goalPlusBusy(this.configuredExtensions,await this.client.getEntries());
        check?.();
        if(busy!==false||revision!==this.goalRevision)throw new DeliveryCancelledError('Cannot verify an idle Pi goal for Host testing');
      }
      if(this.testClearPending){await this.clearInput();check?.();}
      attempted=true;
      const disposition=await this.client.prompt(`/coffee-dispatch-control ${this.dispatchToken} input ${sourceHash(text)} ${encoded}`);
      if(disposition!=='handled')throw Error('Input metadata unavailable');
      return await this.prompt(text,images,undefined,check);
    }catch(error){
      // An uncertain clear must not let an identical later prompt consume
      // the previous metadata. Only the idempotent clear may be retried.
      if(!attempted)throw error;
      if(test)this.testClearPending=true;
      await this.clearInput().catch(()=>undefined);
      throw error;
    }finally{if(token&&this.preparingTest===token)this.preparingTest=undefined;}
  }

  async prompt(text: string, images?: ImageInput[],correlation?:{runId:string},check?:()=>void): Promise<void> {
    if(/^\/coffee-(?:dispatch|speech)-control(?:\s|$)/.test(text.trim()))throw Error('Host dispatch control is not a user command');
    if(this.testClearPending)await this.clearInput();
    if(correlation){
      if(!this.dispatchToken||!/^mishu-dispatch-[A-Za-z0-9-]+$/.test(correlation.runId))throw Error("Unsupported native dispatch correlation");
      const disposition=await this.client.prompt(`/coffee-dispatch-control ${this.dispatchToken} ${correlation.runId} ${sourceHash(text)}`);
      if(disposition!=="handled")throw Error("Native dispatch correlation was not admitted");
    }
    if((this.allowedModels||this.providerOnly) && /^\/model(?:\s|$)/.test(text.trim())){
      const match=/^\/model\s+([^\s/]+)\/(\S+)\s*$/.exec(text.trim());
      if(!match)throw new Error('Use /model provider/model-id or the model menu. Allowed: '+(this.allowedModels?.join(', ')??this.providerOnly));
      if(images?.length)throw new Error('Send attachments separately from a model selection command');
      await this.setModel(match[1],match[2]);
      for(const listener of this.listeners)listener({type:'agent_settled'});
      return;
    }
    // The RPC package's wire image shape is intentionally the same compact
    // shape used by PI Coffee.  Keep the cast local to this adapter.
    this.running = true;
    this.watchActiveProcess();
    try {
      const disposition = await this.sendChecked({ type: "prompt", message: text, images },check);
      if(check&&disposition!=='started')throw Error('Host test input start unconfirmed');
      // A handled command owns no run. Never settle a run started by an input hook.
      if (disposition === "handled" && !(await this.client.getState()).isStreaming) {
        this.stopWatching();
        for (const listener of this.listeners) listener({type:"agent_settled"});
      }
    }
    catch (error) {
      if(correlation)await this.client.prompt(`/coffee-dispatch-control ${this.dispatchToken} clear`).catch(()=>undefined);
      this.stopWatching();throw error;
    }
  }

  async steer(text: string, images?: ImageInput[]): Promise<void> {
    await this.sendChecked({ type: "steer", message: text, images });
  }

  async validateFollowUp(text:string):Promise<void>{
    if(/^\/coffee-(?:dispatch|speech)-control(?:\s|$)/.test(text.trim()))throw Error('Host dispatch control is not a user command');
    const command=/^\/(\S+)/.exec(text)?.[1];
    if(command&&(await this.getCommands()).some(c=>c.name===command&&c.source==='extension'))throw new Error('Extension commands cannot be queued.');
    if(this.allowedModels||this.providerOnly){
      if(/^\/model(?:\s|$)/.test(text.trim()))throw new Error('Change models when the current turn has finished');
      const state=await this.client.getState();
      if(!this.modelAllowed(state.model?.provider,state.model?.id))throw new Error('Current Pi model is not allowed; select an approved model before sending');
    }
  }

  async followUp(text: string, images?: ImageInput[]): Promise<void> {
    await this.sendChecked({ type: "follow_up", message: text, images });
  }

  /** Consume public RPC disposition; failed responses reject in Pi itself. */
  private async sendChecked(command: { type: "prompt" | "steer" | "follow_up"; message: string; images?: ImageInput[] },check?:()=>void): Promise<"started" | "queued" | "handled"> {
    if(this.testClearPending)throw new DeliveryCancelledError('Native input cleanup unconfirmed');
    if(this.allowedModels||this.providerOnly){
      if(/^\/model(?:\s|$)/.test(command.message.trim()))throw new Error('Change models when the current turn has finished');
      const state=await this.client.getState();
      if(!this.modelAllowed(state.model?.provider,state.model?.id))throw new Error('Current Pi model is not allowed; select an approved model before sending');
    }
    check?.();
    if (command.type === "steer") return this.client.steer(command.message, command.images);
    if (command.type === "follow_up") return this.client.followUp(command.message, command.images);
    return this.client.prompt(command.message, command.images);
  }

  async abort(): Promise<void> {
    this.preparingTest=undefined;
    await this.client.abort();
  }

  private nativeSessionId?: string;
  executionIdentity() {
    const child = this.child;
    const state = this.childExited ? 'exited' : !child || !this.nativeSessionId ? 'unknown'
      : child.exitCode !== null || child.signalCode !== null ? 'exited' : 'connected';
    return {engine: 'pi', nativeId: this.nativeSessionId, state} as const;
  }

  async getState(): Promise<SessionState> {
    const state = await this.client.getState();
    this.nativeSessionId = state.sessionId;
    const subagents = this.children.details;
    return {
      isStreaming: state.isStreaming,
      ...(subagents.length ? {runningSubagents:this.children.count,subagents} : {}),
      ...(state.pendingMessageCount>0?{pendingMessageCount:state.pendingMessageCount}:{}),
      ...(state.isCompacting?{isCompacting:true}:{}),
      messageCount: state.messageCount,
      ...(state.sessionName === undefined ? {} : { sessionName: state.sessionName }),
    };
  }

  probeBackgroundState() {
    // Pi can prove zero workspace jobs only by writing a new native receipt.
    return {known:false,active:this.children.count};
  }

  async backgroundState():Promise<{known:boolean;active:number}> {
    // GoalPlus can be waiting between dispatches while Pi reports no
    // streaming turn. Avoid sending even a jobs command to an active goal.
    if(this.goalRun||this.goal&&(this.goal.active||this.goal.phase!=='settled'))return {known:true,active:1};
    const revision=this.goalRevision;
    const commands=await this.client.getCommands();
    if(!commands.some(c=>c.name==="coffee-workspace-jobs"))return {known:false,active:0};
    const before=await this.client.getEntries();const since=before.entries.at(-1)?.id;
    const busy=goalPlusBusy(this.configuredExtensions,before);
    if(revision!==this.goalRevision||busy===undefined)return {known:false,active:0};
    if(busy)return {known:true,active:1};
    const nonce=randomUUID();
    this.jobProbes.add(nonce);
    try { await this.client.prompt(`/coffee-workspace-jobs ${nonce}`); }
    finally { this.jobProbes.delete(nonce); }
    const result=await this.client.getEntries(since);
    if(revision!==this.goalRevision||result.entries.some(e=>e.type==='custom'&&e.customType==='pi-goalplus:state'))
      return {known:false,active:0};
    const entry=result.entries.find(e=>e.type==="custom" && e.customType==="coffee-workspace-jobs" && (e.data as any)?.nonce===nonce);
    const value=entry?.type==="custom" ? entry.data as any : undefined;
    return {known:value?.known===true && Number.isSafeInteger(value.active),active:value?.active ?? 0};
  }

  async getHistory(): Promise<PiHistory> {
    const result = await this.client.getEntries();
    return projectHistory(result.entries as unknown[], result.leafId ?? null);
  }

  async rename(name: string): Promise<void> {
    await this.client.setSessionName(name);
  }

  async getModels(): Promise<PiModels> {
    const [available, state, levels] = await Promise.all([
      this.client.getAvailableModels(),
      this.client.getState(),
      this.client.getAvailableThinkingLevels(),
    ]);
    const commands=await this.client.getCommands();
    const contextSupported=commands.some(c=>c.name==='coffee-context-window');
    const entries=contextSupported?(await this.client.getEntries()).entries:[];
    const setting=entries.filter(e=>e.type==='custom'&&e.customType==='coffee-context-window').at(-1);
    const preset=setting?.type==='custom'&&(setting.data as {preset?:string})?.preset==='maximum'?'maximum' as const:'272k' as const;
    const current = state.model as { provider?: unknown; id?: unknown } | undefined;
    return {
      ...(contextSupported?{context:{preset,limit:state.model?.contextWindow,maximum:available.find(m=>m.provider===state.model?.provider&&m.id===state.model?.id)?.contextWindow}}:{}),
      models: available.filter(model=>this.modelAllowed(model.provider,model.id)).map((model) => ({
        source: (process.env.PI_COFFEE_RELAY_PROVIDERS ?? "cpa").split(",").map(v=>v.trim()).includes(model.provider) ? "relay" as const : "native" as const,
        provider: model.provider,
        id: model.id,
        contextWindow: model.contextWindow,
        reasoning: model.reasoning,
        thinkingLevels: model.provider===current?.provider && model.id===current?.id
          ? levels.map(String)
          // Native RPC returns the model record including thinkingLevelMap;
          // RpcClient's ModelInfo declaration only lists its common fields.
          : getSupportedThinkingLevels(model as Parameters<typeof getSupportedThinkingLevels>[0]),
      })),
      current: current && this.modelAllowed(current.provider,current.id) && typeof current.provider === "string" && typeof current.id === "string"
        ? { provider: current.provider, id: current.id, source: (process.env.PI_COFFEE_RELAY_PROVIDERS ?? "cpa").split(",").map(v=>v.trim()).includes(current.provider) ? "relay" as const : "native" as const }
        : null,
      thinkingLevel: String(state.thinkingLevel),
      thinkingLevels: levels.map(String),
    };
  }

  async setModel(provider: string, id: string): Promise<void> {
    if(!this.modelAllowed(provider,id))throw new Error("Pi model is not allowed: "+provider+"/"+id);
    const context = (await this.getModels()).context;
    await this.client.setModel(provider, id);
    // Native same-model selection restores the registry model without emitting
    // model_select. Reapply the persisted Host preset through the public command.
    if (context) await this.setContextPreset(context.preset);
  }

  async setContextPreset(preset:import('../../../src/shared/protocol.js').ContextPreset):Promise<void>{
    if(!(await this.client.getCommands()).some(c=>c.name==='coffee-context-window'))throw new Error('Update Harness to use context settings');
    await this.client.prompt('/coffee-context-window '+preset);
    const settings=await this.getModels();
    if(settings.context?.preset!==preset)throw new Error('Pi did not apply the context preset');
  }

  async setThinkingLevel(level: string): Promise<void> {
    await this.client.setThinkingLevel(level as never);
  }

  async getCommands(): Promise<CommandInfo[]> {
    const commands = await this.client.getCommands();
    return commands.filter(command=>!['coffee-context-window','coffee-dispatch-control','coffee-speech-control'].includes(command.name)).map((command) => ({
      name: command.name,
      ...(command.description === undefined ? {} : { description: command.description }),
      source: command.source,
    }));
  }

  async getExtensions(): Promise<ExtensionInfo[]> {
    const commands = await this.client.getCommands() as unknown as Array<Record<string, unknown>>;
    return projectExtensions(commands, this.configuredExtensions);
  }

  async getStats(): Promise<SessionStats> {
    const stats = await this.client.getSessionStats() as unknown as Record<string, unknown>;
    let contextBreakdown:ContextBreakdown | undefined;
    const commands=await this.client.getCommands();
    if(!this.handoffActive && commands.some(command=>command.name==='coffee-context-usage')){
      const before=await this.client.getEntries();const since=before.entries.at(-1)?.id;
      const nonce=randomUUID();await this.client.prompt(`/coffee-context-usage ${nonce}`);
      const result=await this.client.getEntries(since);
      const value=result.entries.find(entry=>entry.type==='custom' && entry.customType==='coffee-context-usage' && (entry.data as any)?.nonce===nonce);
      const data=value?.type==='custom'?(value.data as any)?.breakdown:undefined;
      const ids=['system','tools','rules','skills','dynamic','subagents','conversation'] as const;
      if(data?.version===1 && data.method==='o200k_base_estimate' && ['last_request','session_preview'].includes(data.basis)
        && typeof data.model==='string' && data.model.length<=256 && typeof data.capturedAt==='string' && Number.isFinite(Date.parse(data.capturedAt))
        && Number.isSafeInteger(data.contextWindow) && data.contextWindow>0 && data.categories?.length===7
        && ids.every(id=>data.categories.some((c:any)=>c.id===id && Number.isSafeInteger(c.tokens) && c.tokens>=0))){
        const categories=ids.map(id=>({id,tokens:data.categories.find((c:any)=>c.id===id).tokens as number}));
        contextBreakdown={version:1,method:'o200k_base_estimate',basis:data.basis,model:data.model,capturedAt:data.capturedAt,contextWindow:data.contextWindow,totalTokens:categories.reduce((n,c)=>n+c.tokens,0),categories,mediaOmitted:data.mediaOmitted===true};
      }
    }
    const tokens = (stats.tokens ?? {}) as Record<string, unknown>;
    const usage = stats.contextUsage as Record<string, unknown> | undefined;
    const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    return {
      ...(contextBreakdown ? {contextBreakdown} : {}),
      userMessages: num(stats.userMessages),
      assistantMessages: num(stats.assistantMessages),
      toolCalls: num(stats.toolCalls),
      tokens: {
        input: num(tokens.input),
        output: num(tokens.output),
        cacheRead: num(tokens.cacheRead),
        cacheWrite: num(tokens.cacheWrite),
        total: num(tokens.total),
      },
      cost: num(stats.cost),
      ...(usage === undefined ? {} : {
        contextUsage: {
          tokens: typeof usage.tokens === "number" ? usage.tokens : null,
          contextWindow: num(usage.contextWindow),
          percent: typeof usage.percent === "number" ? usage.percent : null,
        },
      }),
    };
  }

  async compact(): Promise<void> {
    this.handoffActive=true;
    try {await this.performHandoff();}
    catch(error) {
      if(error instanceof Error && /^Agent process exited \(/.test(error.message)) {
        this.stopWatching();for(const listener of this.listeners)listener({type:"agent_interrupted"});
      }
      throw error;
    } finally {this.handoffActive=false;}
  }

  private async performHandoff(): Promise<void> {
    const commands = await this.client.getCommands();
    if (!commands.some(command => command.name === "handoff")) {
      throw new Error("Handoff extension is not loaded; no native fallback was requested.");
    }
    const { HANDOFF_REQUEST, HANDOFF_VERSION } = await import('context-handoff/protocol');
    const state=await this.client.getState();
    if(state.isStreaming || state.isCompacting)throw new Error("Wait for the current Pi operation to finish");
    if(!this.modelAllowed(state.model?.provider,state.model?.id))throw new Error("Current Pi model is not allowed; select an approved model before Handoff");
    const before=await this.client.getEntries(), since=before.entries.at(-1)?.id;
    const deadline=Date.now()+360_000;
    try { await this.client.compact(HANDOFF_REQUEST); }
    catch(error) {
      if(!(error instanceof Error) || !error.message.startsWith("Timeout waiting for response to compact."))throw error;
      // RpcClient waits only 30s. Keep ownership of the original request; never retry it.
      try {
        while((await this.client.getState()).isCompacting) {
          if(Date.now()>=deadline)throw new Error("Handoff exceeded its completion deadline");
          await delay(250);
        }
      } catch(waitError) {
        // If settlement cannot be observed, stop this child before releasing ownership.
        await this.client.stop();
        this.stopWatching();for(const listener of this.listeners)listener({type:"agent_interrupted"});
        throw waitError;
      }
    }
    const after=await this.client.getEntries(since);
    const committed=after.entries.find(entry=>entry.type==="compaction" &&
      (entry.details as any)?.plugin==="pi-handoff" && (entry.details as any)?.pluginVersion===HANDOFF_VERSION &&
      (entry.details as any)?.trigger==="manual");
    if(!committed || (await this.client.getState()).sessionId!==state.sessionId)
      throw new Error("Handoff did not commit in the original session; previous history is preserved.");
  }

  async respondUi(response: UiResponse): Promise<void> {
    // The documented RPC sub-protocol answers a dialog by writing an
    // `extension_ui_response` line to Pi's stdin, and Pi sends nothing back.
    const stdin = this.child?.stdin;
    if (!stdin) throw new Error("Pi process is not running");
    const payload: Record<string, unknown> = { type: "extension_ui_response", id: response.id };
    if (response.cancelled === true) payload.cancelled = true;
    else if (response.confirmed !== undefined) payload.confirmed = response.confirmed;
    else payload.value = response.value ?? "";
    stdin.write(`${JSON.stringify(payload)}\n`);
  }

  onEvent(listener: (event: unknown,run?:NativeRun) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async stop(): Promise<void> {
    this.child?.off('close',this.onChildClose);
    this.releaseCoffee?.();
    this.stopWatching();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.listeners.clear();
    await this.client.stop();
  }
}

const MAX_TOOL_RESULT_CHARS = 4000;

/**
 * Turn Pi's append-only entry tree into the flat, display-ready list the
 * browser renders. Follows the active branch (leaf → root) so abandoned
 * branches are not shown; compactions stay visible as notes because the user
 * asked to see the whole past conversation, not the model's current context.
 */
export function projectHistory(rawEntries: unknown[], leafId: string | null, options: { preserveToolContent?: boolean } = {}): PiHistory {
  const entries = rawEntries.filter(isRecord);
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of entries) if (typeof entry.id === "string") byId.set(entry.id, entry);

  let path: Record<string, unknown>[];
  if (leafId !== null && byId.has(leafId)) {
    path = [];
    let current: Record<string, unknown> | undefined = byId.get(leafId);
    const seen = new Set<string>();
    while (current && typeof current.id === "string" && !seen.has(current.id)) {
      seen.add(current.id);
      path.push(current);
      current = typeof current.parentId === "string" ? byId.get(current.parentId) : undefined;
    }
    path.reverse();
  } else {
    path = entries;
  }

  const out: HistoryEntry[] = [];
  const toolsByCallId = new Map<string, Extract<HistoryEntry, { kind: "tool" }>>();
  for (const entry of path) {
    const id = typeof entry.id === "string" ? entry.id : `entry-${out.length}`;
    const at = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
    const stamp = at === undefined ? {} : { at };
    if (entry.type === "message" && isRecord(entry.message)) {
      const message = entry.message;
      const content = message.content;
      if (message.role === "user") {
        out.push({ kind: "user", id, ...stamp, text: textOf(content), ...imageCount(content) });
      } else if (message.role === "assistant") {
        const text = textOf(content);
        if (text.length > 0) out.push({ kind: "assistant", id, ...stamp, ...(typeof message.timestamp==='number'&&Number.isSafeInteger(message.timestamp)?{sourceMessageKey:`pi-message:${message.timestamp}`} : {}),text });
        for (const block of blocksOf(content)) {
          if (block.type !== "toolCall" && block.type !== "tool_call") continue;
          const callId = stringOr(block.toolCallId, stringOr(block.id, `${id}-tool-${toolsByCallId.size}`));
          const tool: Extract<HistoryEntry, { kind: "tool" }> = {
            kind: "tool",
            id: callId,
            ...stamp,
            name: stringOr(block.toolName, stringOr(block.name, "tool")),
            args: isDesktopTool(block.toolName??block.name)?{}:toJson(block.input ?? block.arguments ?? null),
          };
          toolsByCallId.set(callId, tool);
          out.push(tool);
        }
      } else if (message.role === "toolResult" || message.role === "tool_result") {
        const callId = stringOr(message.toolCallId, "");
        const tool = toolsByCallId.get(callId);
        const fullResult = isDesktopTool(tool?.name??message.toolName)?privateSummary(content):textOf(content);
        const result = options.preserveToolContent ? fullResult : fullResult.slice(0, MAX_TOOL_RESULT_CHARS);
        // Pi's edit tool records the diff it applied; keep it so a reloaded
        // browser shows the same change view as the live one did.
        const details = isRecord(message.details) ? message.details : undefined;
        const diff = details ? stringOr(details.patch, stringOr(details.diff, "")) : "";
        if (tool) {
          tool.result = result;
          tool.isError = message.isError === true || (isDesktopTool(tool.name)&&details?.isError===true);
          if (diff.length > 0 && !isDesktopTool(tool.name)) tool.diff = options.preserveToolContent ? diff : diff.slice(0, MAX_TOOL_RESULT_CHARS * 4);
        } else {
          out.push({ kind: "tool", id, ...stamp, name: stringOr(message.toolName, "tool"), args: null, result, isError: message.isError === true });
        }
      } else if ((message.role === "custom" || message.role === "customMessage") && message.display === true) {
        const text = textOf(content);
        if (text.length > 0) out.push({ kind: "note", id, ...stamp, text });
      }
    } else if (entry.type === "compaction") {
      out.push({ kind: "note", id, ...stamp, text: "会话上下文已压缩；更早的消息仍保留在这里，但模型只看到摘要。" });
    } else if (entry.type === "branch_summary") {
      out.push({ kind: "note", id, ...stamp, text: "已从此处切换分支。" });
    }
  }
  return { entries: out, leafId };
}

/**
 * Group Pi's slash commands by the file that registered them. Every extension
 * PI Coffee passed with --extension is listed even when it registers no
 * command, because it is loaded all the same.
 */
export function projectExtensions(commands: Array<Record<string, unknown>>, configured: readonly string[]): ExtensionInfo[] {
  const byKey = new Map<string, ExtensionInfo>();
  const norm = (p: string) => p.replace(/\\/g, "/");
  for (const path of configured) {
    const key = norm(path);
    byKey.set(key, { name: displayName(path), kind: "extension", path, origin: "configured", commands: [] });
  }
  for (const command of commands) {
    const kind = command.source === "skill" ? "skill" : command.source === "prompt" ? "prompt" : "extension";
    const info = isRecord(command.sourceInfo) ? command.sourceInfo : {};
    const rawPath = typeof info.path === "string" ? info.path : typeof command.path === "string" ? command.path : undefined;
    const key = rawPath ? norm(rawPath) : `${kind}:${String(command.name)}`;
    let entry = byKey.get(key);
    if (!entry) {
      const inline = rawPath?.startsWith("<inline:");
      const rawOrigin = typeof info.source === "string" ? info.source : typeof command.location === "string" ? command.location : "unknown";
      entry = {
        name: rawPath ? (inline ? rawPath.slice("<inline:".length, -1) : displayName(rawPath)) : String(command.name),
        kind,
        ...(rawPath && !inline ? { path: rawPath } : {}),
        origin: inline ? "inline" : info.origin === "package" ? "package" : rawOrigin,
        ...(typeof info.scope === "string" ? { scope: info.scope } : {}),
        commands: [],
      };
      byKey.set(key, entry);
    }
    entry.commands.push({
      name: String(command.name),
      ...(typeof command.description === "string" && command.description.length > 0 ? { description: command.description } : {}),
    });
  }
  const order = { extension: 0, skill: 1, prompt: 2 };
  return [...byKey.values()].sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
}

function displayName(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  const file = parts[parts.length - 1] ?? path;
  // Skills are SKILL.md inside a named directory; extensions are the file itself.
  if (/^skill\.md$/i.test(file) && parts.length >= 2) return parts[parts.length - 2];
  if (/^(index|extension)\.(js|ts|mjs|cjs)$/i.test(file) && parts.length >= 2) return parts[parts.length - 2] + "/" + file;
  return file.replace(/\.(js|ts|mjs|cjs|md)$/i, "");
}

function blocksOf(content: unknown): Record<string, unknown>[] {
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return blocksOf(content)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

function imageCount(content: unknown): { imageCount?: number } {
  const count = blocksOf(content).filter((block) => block.type === "image").length;
  return count > 0 ? { imageCount: count } : {};
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function toJson(value: unknown, depth = 0): JsonValue {
  if (depth > 12) return "[truncated]";
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (Array.isArray(value)) return value.map((item) => toJson(item, depth + 1));
  if (typeof value === "object") {
    const output: { [key: string]: JsonValue } = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) output[key] = toJson(item, depth + 1);
    return output;
  }
  return value === undefined ? null : String(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolvePiCliPath(): string {
  // The published Pi package ships the CLI bundle beside its main module.
  // Keeping resolution here means the rest of the Host does not know how Pi
  // is installed (npm, pnpm, or a future vendored adapter).
  const packageEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  return join(dirname(packageEntry), "bundle", "cli.js");
}

/** Native entry identities merge live recovery and rereads without counting deltas twice. */
function projectPiUsage(entries:Record<string,any>[]):AgentUsageRecord[]{
 const rows:AgentUsageRecord[]=[];let purpose:AgentUsageRecord['purpose']='foreground';
 for(const entry of entries){
  if(entry.type==='custom'&&entry.customType==='coffee-native-run')purpose=entry.data?.origin==='task-report'?'report':'foreground';
  if(entry.type!=='message'||entry.message?.role!=='assistant'||typeof entry.id!=='string'||typeof entry.timestamp!=='string')continue;
  const m=entry.message,u=m.usage;if(!u||typeof m.model!=='string')continue;
  const row:AgentUsageRecord={callId:entry.id,model:[m.provider,m.model].filter(Boolean).join('/'),at:entry.timestamp,purpose,source:'native-log',status:String(m.stopReason??'unknown'),inputIncludesCache:false};
  // Pi initializes all counters to zero even when a provider omits usage.
  // Without nonzero native evidence those defaults cannot establish a free call.
  const hasUsage=['input','output','cacheRead','cacheWrite'].some(field=>Number.isSafeInteger(u[field])&&u[field]>0);
  if(hasUsage)for(const field of ['input','output','cacheRead','cacheWrite'] as const)if(Number.isSafeInteger(u[field])&&u[field]>=0)row[field]=u[field];
  rows.push(row);
 }
 return rows;
}
