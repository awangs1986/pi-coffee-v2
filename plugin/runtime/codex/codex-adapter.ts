import {currentTestInput,inputFacts,type InputContext} from '../../../src/host/input-context.js';
import {launchWitness} from '../../../src/host/executor-rollback.js';
import {scanForkTurns} from './fork-history.js';
import {preparationFailure} from '../../../src/host/native-launch.js';
import {nativeModeTemplate} from './mode-template.js';
import { CodexSubagents } from "./subagents.js";
import {coffeeOperationPolicy,coffeeInventory,coffeeModelImages} from './coffee-policy.js';
import {WORK_TARGET_RULE,WORK_STATUS_HINT,WORK_TOOLS_HINT as workHint} from '../../../src/host/session-instructions.js';
import {statusEnvironment,type WorkStatus} from '../../../src/host/work-status.js';
import {type CoffeeEndpoint,assistanceHint,workAssistanceHint,legacyAssistanceHints} from '../../../src/host/tool-registry/client.js';
import {nativeGui} from '../../../src/shared/desktop-policy.js';
import {ownedNativeAuditClose} from '../../../src/host/native-audit-process.js';
import {BackupError} from '../../../src/host/backup.js';
import {persistNativeHistoryObservation,persistNativeNormalClose,type NativeHistoryObservation} from '../../../src/host/native-source-handoff.js';
import {codexStore} from '../../../src/host/codex-recovery.js';
import {homedir} from 'node:os';
import type {NativeWriterCustody} from '../../../src/host/native-custody.js';
import {codexNativeCommand} from './commands.js';
import {activateGoal,codexGoal,goalCapability} from './goal.js';
import {assertForkEvidenceBudget,forkHistoryReceipt} from '../../../src/host/fork-evidence.js';
import {fileURLToPath} from "node:url";
import type {MishuSourceContext} from "../../../src/host/mishu-source.js";
import {LiveRunEvidence} from '../../../src/host/native/live-run-evidence.js';
import { createHash, randomUUID } from "node:crypto";
import type { ContextPreset, CodexSpeed } from "../../../src/shared/protocol.js";
import { codexCommands, codexSkillMention, codexSkills } from "./skills.js";
import { NativeQuestions } from "../../../src/host/native/questions.js";
import { nativeEnvironment } from "../../../src/host/native/process.js";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  CommandInfo,
  ExtensionInfo,
  ImageInput,
  JsonValue,
  RateLimits,
  RateLimitWindow,
  SessionState,
  SessionStats,
  UiResponse,
} from "../../../src/shared/protocol.js";
import {
  buildHostChildEnv,
  type PiHistory,
  type PiModels,
  type PiSession,
  type PiSessionFactory,
  type PiSessionListing,
} from "../pi/pi-adapter.js";
import { CodexAppServer, type Json, type Obj, type PendingServerRequest } from "./rpc.js";
import { countMessages, projectTurns, toIso, toolCallOf, toolResultOf, toUserInput } from "./translate.js";
import { readCodexHistory } from "./history.js";
import { unknownHistory } from "../../../src/host/native/history-source.js";
import { DeliveryCancelledError, type AgentHistoryRead, type NativeGoal, type NativePromptAcceptance, type NativeRun } from "../../../src/host/agent-adapter.js";

export { projectTurns } from "./translate.js";

/** Refresh the account meters at most this often between pushes. */
const RATE_LIMIT_TTL_MS = 60_000;
export const CODEX_QUESTION_INSTRUCTION = 'In this Web client, ask choices with request_user_input and wait for the user response before continuing. It is available in Default mode. Do not use request_user_input_async; user input is never implied by a default choice, a timeout, or an accepted notification.';

/**
 * Codex CLI behind the same seam as the original Pi (ADR-0011).
 *
 * `codex app-server` speaks newline-delimited JSON-RPC on stdio. One server
 * process serves one Browser User (one factory = one cwd); each conversation
 * is a Codex *thread*. Everything the Host and browser see is translated into
 * the small Pi event vocabulary the shell already renders — `agent_start`,
 * `message_update` deltas, `tool_execution_start/end`, `message_end`,
 * `agent_settled`, `extension_ui_request` — so nothing above this file knows
 * which agent is running.
 *
 * Login is Codex's own (`codex login` once in the VM, credentials in
 * `CODEX_HOME`); every user's server process shares it.
 */export interface CodexSessionFactoryOptions {
  nativeCustody?:NativeWriterCustody;
  instructions?:()=>Promise<string|undefined>;
  /** Host-proven empty Chat only; revoked durably before any prompt admission. */
  allowEmptyRecovery?:()=>Promise<boolean>;
  /** The user's working directory; also the `thread/list` filter. */
  cwd: string;
  /** `codex` executable; `codex` on PATH by default. */
  cliPath?: string;
  commandArgs?: string[];
  onBound?: (sessionId:string,threadId:string)=>Promise<void>;
  /** Shared Codex home (auth, config, session rollouts); Codex's default when omitted. */
  codexHome?: string;
  model?: string;
  protectedProvider?:string;
  allowedModels?:string[];
  reasoningEffort?: string;
  /** Codex sandbox for the agent's own tools; full access mirrors Pi's Execution Seam (ADR-0005). */
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  /** Restrict unattended preparation and isolated, tool-free Chat threads. */
  preparation?:boolean;
  /** Verified context for this user turn. No MCP transport or Work instructions. */
  foregroundContext?:(text:string)=>Promise<string>;
  /** `never` runs unattended; `on-request` / `untrusted` route approvals to the browser as confirm dialogs. */
  approvalPolicy?: "never" | "on-request" | "untrusted";
  /** Extra `codex app-server` arguments (e.g. `-c key=value`). */
  args?: string[];
  env?: Record<string, string>;
  coffeeTools?:()=>Promise<CoffeeEndpoint|undefined>;
  workStatus?:()=>Promise<WorkStatus|undefined>;
  envForSession?:()=>Promise<Record<string,string>>;
  mishuContext?:()=>Promise<MishuSourceContext|undefined>;
  /** Where PI Coffee session ids that predate their Codex thread are remembered (keep it beside the session store, not in the agent's cwd). */
  mappingFile?: string;
  /** Stop the user's app-server after this long with no open session; 0 keeps it for the Host's lifetime. */
  idleTimeoutMs?: number;
  metadataTimeoutMs?: number;
  clientName?: string;
  clientVersion?: string;
}

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LIST_PAGE_SIZE = 100;
/** Safety stop for a server that keeps handing out cursors (10k threads). */
const MAX_LIST_PAGES = 100;

const codexHistoryObservations=new WeakMap<object,NativeHistoryObservation[]>();
const codexLaunches=new WeakMap<object,{directory:string;home:string;sqliteHome?:string;matches?:PiSession['matchesExecutor']}>();
export function codexNativeHistoryObservation(subject:object){const rows=codexHistoryObservations.get(subject);return rows?structuredClone(rows):undefined;}
const codexWriterProvenance=new WeakMap<object,NativeWriterCustody>();
export function codexFactoryWriterCustody(factory:unknown){return typeof factory==='object'&&factory!==null?codexWriterProvenance.get(factory):undefined;}

export class CodexSessionFactory implements PiSessionFactory {
  private readonly options: CodexSessionFactoryOptions;
  private coffee?:CoffeeEndpoint;
  private workMode=false;
  private reader?:WorkStatus;
  private server?: CodexAppServer;
  private connecting?: Promise<CodexAppServer>;
  private listingReads = 0;
  private readonly failedListingsUntil=new Map<string,number>();
  private recycleMetadata=false;
  private creating = 0;
  private readonly mappingFile: string;
  /** PI Coffee session id → Codex thread id, for conversations the Host named before Codex did. */
  private mapping?: Map<string, string>;
  private readonly live = new Set<CodexSession>();
  private idleTimer?: ReturnType<typeof setTimeout>;
  /** Account meters are per login, not per thread: one cache for every session of this user. */
  private rateLimits?: RateLimits;
  private rateLimitsReadAt = 0;
  private rateLimitsUnavailable = false;
  private unsubscribeAccount?: () => void;

  constructor(options: CodexSessionFactoryOptions) {
    this.options = options.preparation?{...options,sandbox:'read-only',approvalPolicy:'never'}:{...options};if(new.target===CodexSessionFactory&&options.nativeCustody)codexWriterProvenance.set(this,options.nativeCustody);
    this.mappingFile = options.mappingFile ?? join(options.cwd, ".pi-coffee", "codex-threads.json");
  }

  /** Whether this user's app-server process is currently up (diagnostics and tests). */
  async mishuSourceCapabilities(){return {coordination:this.options.mishuContext&&!this.options.preparation?'supported' as const:'unavailable' as const,reports:'unavailable' as const,reportOutputRecovery:'unavailable' as const,reason:'Codex 全工具禁用和原生汇报输出恢复尚未验证；可人工联系和查询，自动提醒不可用'};}

  get serverRunning(): boolean {
    return this.server?.alive === true;
  }

  async readHistory(sessionId: string): Promise<AgentHistoryRead> {
    // Re-read the durable mapping: another Host or an external binding update
    // must not be hidden behind the execution factory's in-memory cache.
    let nativeId = sessionId;
    try {
      const mapping = JSON.parse(await readFile(this.mappingFile, "utf8"));
      if (typeof mapping?.[sessionId] === "string") nativeId = mapping[sessionId];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unknownHistory(`codex:${sessionId}`);
    }
    return readCodexHistory(this.options, nativeId);
  }

  private async connection(): Promise<CodexAppServer> {
    this.cancelIdleStop();
    if (this.server && this.server.alive) return this.server;
    if (this.connecting) return this.connecting;
    this.connecting = this.startConnection();
    try { return await this.connecting; }
    finally { this.connecting = undefined; }
  }

  private async nativeServer(options:ConstructorParameters<typeof CodexAppServer>[0]):Promise<CodexAppServer>{
    if(!this.options.nativeCustody)return new CodexAppServer(options);
    const matches=!this.options.commandArgs?.length&&options.args?.[0]==='app-server'
      ?await launchWitness('codex',options.cliPath):undefined;
    const launch=await this.options.nativeCustody.prepare({engine:'codex',executable:options.cliPath,args:options.args,cwd:options.cwd,env:options.env})
      .catch(error=>{throw preparationFailure('codex',error);});
    const server=new CodexAppServer({...options,cliPath:process.execPath,args:[launch.cliPath],env:{...options.env,...launch.env}});
    codexLaunches.set(server,{matches,directory:launch.env.PI_COFFEE_CUSTODY_DIR,home:options.env?.CODEX_HOME??process.env.CODEX_HOME??join(options.env?.HOME??homedir(),'.codex'),sqliteHome:options.env?.CODEX_SQLITE_HOME??process.env.CODEX_SQLITE_HOME});
    const stop=server.stop.bind(server);
    let closing:Promise<void>|undefined;
    server.stop=()=>closing??=(async()=>{
      for(const row of codexHistoryObservations.get(server)??[])row.normalCloseRequested=true;
      await persistNativeNormalClose(server).catch(()=>undefined);
      await stop();
    })();
    return server;
  }

  /** Owned metadata-only app-server. Never resumes/rebinds a thread or stops
   * this factory's user connection. Its native configuration is unchanged. */
  async auditNativeHistory(input:{nativeId:string;cwd:string;signal:AbortSignal}):Promise<void>{
    const custody=codexWriterProvenance.get(this);if(!custody?.groupLock)throw new BackupError('native_audit_unavailable','Codex audit requires concrete source custody');
    input.signal.throwIfAborted();const env={...nativeEnvironment(this.options.env),...(this.options.codexHome?{CODEX_HOME:this.options.codexHome}:{})};
    const server=await this.nativeServer({cliPath:this.options.cliPath??'codex',args:[...(this.options.commandArgs??[]),'app-server',...(this.options.args??[])],cwd:dirname(custody.root),env:Object.fromEntries(Object.entries(env).filter((entry):entry is [string,string]=>entry[1]!==undefined))});
    let observationWrite:Promise<void>|undefined;const launch=codexLaunches.get(server)!,close=ownedNativeAuditClose(launch.directory,async()=>{await observationWrite?.catch(()=>undefined);await server.stop();}),cancel=()=>{void close().catch(()=>undefined);};
    const started=server.start('pi_coffee_backup_audit','1');input.signal.addEventListener('abort',cancel,{once:true});if(input.signal.aborted)cancel();
    try{
      await started;input.signal.throwIfAborted();
      let result:Obj;try{result=await server.request('thread/read',{threadId:input.nativeId,includeTurns:true},10000) as Obj;}catch(error){input.signal.throwIfAborted();throw new BackupError('native_audit_unavailable','Codex audit history unavailable');}
      const thread=result.thread as Obj;if(thread?.id!==input.nativeId||typeof thread.cwd!=='string'||resolve(thread.cwd)!==resolve(input.cwd)||typeof thread.path!=='string'||!Array.isArray(thread.turns))throw new BackupError('native_audit_unavailable','Codex audit history identity changed');
      const roots=await codexStore({operation:'roots',home:resolve(launch.home),environmentSqliteHome:launch.sqliteHome});input.signal.throwIfAborted();
      codexHistoryObservations.set(server,[{launchDirectory:launch.directory,engine:'codex',roots:[roots.nativeHome,roots.sqliteHome],binding:input.nativeId,sourceFile:thread.path}]);observationWrite=persistNativeHistoryObservation(server);await observationWrite;input.signal.throwIfAborted();
    }finally{input.signal.removeEventListener('abort',cancel);await close();}
  }

  private async startConnection(): Promise<CodexAppServer> {
    const args = [...(this.options.commandArgs ?? []), "app-server", ...(this.options.args ?? []),...(this.options.preparation?Object.entries(forkPreparationConfig()).flatMap(([key,value])=>['-c',key+'='+JSON.stringify(value)]):[])];
    const env: Record<string, string | undefined> = {
      ...nativeEnvironment({...this.options.env,...await this.options.envForSession?.()}),
      ...(this.options.codexHome === undefined ? {} : { CODEX_HOME: this.options.codexHome }),
    };
    // Native tools stay off even when no Runner is installed or connected.
    for(const flag of desktopFlags)args.push('-c','features.'+flag+'=false');
    delete env.PI_COFFEE_ASSIST_TOKEN;
    delete env.PI_COFFEE_ASSIST_CLI;
    delete env.PI_COFFEE_ASSIST_URL;
    delete env.PI_COFFEE_DESKTOP_LOGIN_CLI;
    delete env.COFFEE_TOOLS_URL;
    delete env.COFFEE_TOOLS_TOKEN;
    delete env.PI_COFFEE_WORK_NODE;
    delete env.PI_COFFEE_WORK_STATUS;
    delete env.PI_COFFEE_WORK_STATUS_URL;
    delete env.PI_COFFEE_WORK_STATUS_TOKEN;
    delete env.COFFEE_DESKTOP_URL;
    delete env.COFFEE_DESKTOP_TOKEN;
    delete env.COFFEE_DESKTOP_ACCESS;
    (this.coffee??this.reader)?.dispose?.();
    this.coffee=this.options.preparation?undefined:await this.options.coffeeTools?.();
    this.workMode=!this.options.preparation && (env.PI_COFFEE_INITIAL_MODE==='work'||
      (!env.PI_COFFEE_INITIAL_MODE && !!this.coffee && !this.coffee.assistanceOnly));
    this.reader=this.workMode&&!this.coffee?.assistanceOnly?
      this.coffee?this.coffee.workStatus:await this.options.workStatus?.():undefined;
    // A login shell can reset PATH even when the Host has a bundled Node.
    if(this.workMode&&(this.reader||this.coffee))env.PI_COFFEE_WORK_NODE=process.execPath;
    Object.assign(env,statusEnvironment(this.reader));
    if(this.coffee?.assistanceOnly){
      env.PI_COFFEE_ASSIST_URL=this.coffee.url;
      env.PI_COFFEE_ASSIST_TOKEN=this.coffee.token;
      env.PI_COFFEE_ASSIST_CLI=fileURLToPath(new URL('../../../src/host/tool-registry/assist.js',import.meta.url));
    }else if(this.coffee){
      env.COFFEE_TOOLS_URL=this.coffee.url;env.COFFEE_TOOLS_TOKEN=this.coffee.token;
      if(this.workMode)env.PI_COFFEE_DESKTOP_LOGIN_CLI=fileURLToPath(new URL('../../../src/host/tool-registry/desktop-ssh.js',import.meta.url));
      const entry=fileURLToPath(new URL('../../../src/host/tool-registry/mcp.js',import.meta.url));
      // Only pin our transport. Do not auto-approve the generic write-capable call.
      const pinned={command:process.execPath,args:[entry],env_vars:['COFFEE_TOOLS_URL','COFFEE_TOOLS_TOKEN'],enabled:true,tool_timeout_sec:360};
      for(const [name,value] of Object.entries(pinned))args.push('-c','mcp_servers.coffee_tools.'+name+'='+JSON.stringify(value));
    }
    if (!this.options.preparation && env.PI_COFFEE_PEER_URL && env.PI_COFFEE_PEER_TOKEN) {
      const bridge = fileURLToPath(new URL('../../../src/host/peer-tool.js',import.meta.url));
      args.push('-c','mcp_servers.coffee_peer.command='+JSON.stringify(process.execPath),
        '-c','mcp_servers.coffee_peer.args='+JSON.stringify([bridge,'--mcp']),
        '-c','mcp_servers.coffee_peer.env_vars=["PI_COFFEE_PEER_URL","PI_COFFEE_PEER_TOKEN"]');
    } else {
      delete env.PI_COFFEE_PEER_URL;
      delete env.PI_COFFEE_PEER_TOKEN;
      delete env.PI_COFFEE_PEER_CLI;
    }
    const server = await this.nativeServer({
      cliPath: this.options.cliPath ?? "codex",
      args,
      cwd: this.options.cwd,
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    });
    try { await server.start(this.options.clientName ?? "pi_coffee", this.options.clientVersion ?? "0.1.0"); }
    catch (error) { await server.stop(); throw error; }
    this.server = server;
    this.rateLimits = undefined;
    this.rateLimitsReadAt = 0;
    this.rateLimitsUnavailable = false;
    this.unsubscribeAccount?.();
    this.unsubscribeAccount = server.subscribeGlobal((method, params) => {
      if (method !== "account/rateLimits/updated") return;
      const parsed = parseRateLimits(params.rateLimits);
      if (parsed) { this.rateLimits = parsed; this.rateLimitsReadAt = Date.now(); }
    });
    // The VM admin logs Codex in, not the users: say so loudly when nobody has.
    if(!this.options.protectedProvider)void server.request("getAuthStatus", {}).then((status) => {
      const method = (status as Obj | null)?.authMethod;
      if (method === null || method === undefined) {
        console.warn(`[codex] ${this.options.cwd}: no Codex login in ${this.options.codexHome ?? "~/.codex"}; run \`codex login\` as the VM owner or set an API key`);
      }
    }).catch(() => undefined);
    return server;
  }

  async modelCatalog(engine:"pi" | "codex"):Promise<PiModels> {
    if(engine!=="codex")throw new Error("This adapter only discovers Codex models");
    // A short-lived native connection lists models only: no thread/start or turn/start.
    const server=await this.nativeServer({cliPath:this.options.cliPath ?? "codex",args:[...(this.options.commandArgs??[]),"app-server",...(this.options.args??[])],cwd:this.options.cwd,
      env:Object.fromEntries(Object.entries({...nativeEnvironment(this.options.env),...(this.options.codexHome?{CODEX_HOME:this.options.codexHome}:{})}).filter((entry):entry is [string,string]=>entry[1]!==undefined))});
    try {
      await server.start("pi_coffee_models","0.1.0");
      const configResult=await server.request("config/read",{includeLayers:false},10000) as Obj;
      const config=configResult.config as Obj | undefined;
      const model=this.options.model ?? (typeof config?.model==="string" ? config.model : undefined);
      const effort=this.options.reasoningEffort ?? (typeof config?.model_reasoning_effort==="string" ? config.model_reasoning_effort : undefined);
      return {...filterProtectedCodexModels(codexModelChoices(await server.request("model/list",{},10000) as Obj,model,effort),this.options.allowedModels),context:{preset:"272k"}};
    }finally{await server.stop();}
  }

  private commandDiscovery?: Promise<CommandInfo[]>;
  async commandCatalog(engine:"pi" | "codex"):Promise<CommandInfo[]> {
    if(engine!=="codex")throw new Error("This adapter only discovers Codex Skills");
    if(this.commandDiscovery)return this.commandDiscovery;
    this.commandDiscovery=this.discoverCommands().finally(()=>{this.commandDiscovery=undefined;});
    return this.commandDiscovery;
  }
  private async discoverCommands():Promise<CommandInfo[]> {
    const server=await this.nativeServer({cliPath:this.options.cliPath ?? "codex",args:[...(this.options.commandArgs??[]),"app-server",...(this.options.args??[])],cwd:this.options.cwd,
      env:Object.fromEntries(Object.entries({...nativeEnvironment(this.options.env),...(this.options.codexHome?{CODEX_HOME:this.options.codexHome}:{})}).filter((entry):entry is [string,string]=>entry[1]!==undefined))});
    try {
      await server.start("pi_coffee_skills","0.1.0");
      return await codexCommands(server,this.options.cwd);
    }finally{await server.stop();}
  }

  private contextFile(id:string):string{return join(dirname(this.mappingFile),'codex-context',createHash('sha256').update(id).digest('hex')+'.json');}
  private async readPreferences(id:string):Promise<CodexPreferences>{
    try{
      const saved=JSON.parse(await readFile(this.contextFile(id),'utf8'));
      return {preset:saved.preset==='maximum'?'maximum':'272k',speed:saved.speed==='fast'?'fast':'standard',
        ...(typeof saved.emptyContext==='boolean'?{emptyContext:saved.emptyContext}:{}),
        ...(saved.mishuRole===true?{mishuRole:true}:{}),
        ...(saved.planMode===true?{planMode:true}:{}),
        ...(typeof saved.model==='string' && saved.model?{model:saved.model}:{}),
        ...(typeof saved.reasoningEffort==='string' && saved.reasoningEffort?{reasoningEffort:saved.reasoningEffort}:{})};
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;return {preset:'272k',speed:'standard'};}
  }
  private async savePreferences(id:string,preferences:CodexPreferences):Promise<void>{
    const file=this.contextFile(id),temp=file+'.'+randomUUID()+'.tmp';
    await mkdir(dirname(file),{recursive:true,mode:0o700});
    try{await writeFile(temp,JSON.stringify(preferences),{mode:0o600});await rename(temp,file);}
    finally{await rm(temp,{force:true});}
  }

  private async loadMapping(): Promise<Map<string, string>> {
    if (this.mapping) return this.mapping;
    try {
      const parsed = JSON.parse(await readFile(this.mappingFile, "utf8")) as Record<string, string>;
      this.mapping = new Map(Object.entries(parsed).filter(([k, v]) => typeof k === "string" && typeof v === "string"));
    } catch {
      this.mapping = new Map();
    }
    return this.mapping;
  }

  private async remember(sessionId: string, threadId: string): Promise<void> {
    const mapping = await this.loadMapping();
    mapping.set(sessionId, threadId);
    await mkdir(dirname(this.mappingFile), { recursive: true });
    await writeFile(this.mappingFile, JSON.stringify(Object.fromEntries(mapping), null, 2));
  }

  /** Every thread recorded under this user's cwd, following `nextCursor` to the end. */
  private async threads(cwd=this.options.cwd): Promise<Obj[]> {
    const server = await this.connection();
    const threads: Obj[] = [];
    let cursor: Json | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const result = await server.request("thread/list", {
        cwd,
        // Sidebar metadata must not scan/repair every rollout on each refresh.
        useStateDbOnly: true,
        limit: LIST_PAGE_SIZE,
        sortKey: "updated_at",
        sourceKinds: ["appServer", "vscode", "cli", "exec"],
        ...(cursor === undefined ? {} : { cursor }),
      },this.options.metadataTimeoutMs??10000) as Obj;
      const data = Array.isArray(result.data) ? (result.data as Obj[]) : [];
      threads.push(...data);
      const next = result.nextCursor;
      if (data.length === 0 || next === null || next === undefined || next === cursor) break;
      cursor = next;
    }
    return threads;
  }

  async create(options: { sessionId: string; requireExisting?: boolean }): Promise<PiSession> {
    this.creating++;
    try {return await this.createSession(options);}
    finally {this.creating--;this.scheduleIdleStop();}
  }

  async forkNative(sourceNativeId:string,options:{sessionId:string;cwd:string;sourceCwd:string}):Promise<PiSession>{
    if(resolve(options.cwd)!==resolve(this.options.cwd))throw new Error('Fork destination does not match its native runtime');
    const server=await this.connection();const mapping=await this.loadMapping();
    if(mapping.has(options.sessionId))throw new Error('Native Fork destination already exists');
    const source=await server.request('thread/read',{threadId:sourceNativeId,includeTurns:false}) as Obj;
    const sourceThread=source.thread as Obj;
    if(typeof sourceThread?.cwd!=='string'||resolve(sourceThread.cwd)!==resolve(options.sourceCwd))throw new Error('Native Fork source does not belong to this task');
    const effective=await checkedRuntimeConfig(server,options.cwd);
    const response=await server.request('thread/fork',{threadId:sourceNativeId,cwd:options.cwd,excludeTurns:true,config:this.sessionPolicy(effective),approvalPolicy:this.options.approvalPolicy??'never',...(this.options.sandbox?{sandbox:this.options.sandbox}:{})}) as Obj;
    const thread=response.thread as Obj;if(typeof thread?.id!=='string'||thread.id===sourceNativeId||typeof thread.cwd!=='string'||resolve(thread.cwd)!==resolve(options.cwd))throw new Error('Native Fork result did not confirm a new task identity');
    await this.remember(options.sessionId,thread.id);await this.options.onBound?.(options.sessionId,thread.id);
    return this.create({sessionId:options.sessionId});
  }

  private sessionPolicy(config:Obj):Obj{
    // Preparation never uses MCP. Regular threads retain unrelated integrations.
    const denied = blockedServers(config, Boolean(this.options.preparation),!!this.coffee&&!this.coffee.assistanceOnly);
    return {...(this.options.preparation?forkPreparationConfig():desktopConfig),
      ...(denied.length?{mcp_servers:Object.fromEntries(denied.map(name=>[name,{enabled:false}]))}:{})};
  }

  /** Single-task handoff. Reuse the reconnect path that never starts a
   * thread, rewrites the durable mapping or falls back to empty recovery. */
  async resumeExact(threadId:string,kind:'chat'|'project',models?:PiModels):Promise<PiSession>{
    if(!UUID_LIKE.test(threadId)||this.options.preparation||this.server||this.connecting||this.creating)
      throw Error('Dedicated Codex executor required');
    return this.createSession({sessionId:threadId,requireExisting:true},threadId,{kind,models});
  }

  private async createSession(options: { sessionId: string; requireExisting?: boolean }, reconnectId?:string,
      handoff?:{kind:'chat'|'project';models?:PiModels}): Promise<PiSession> {
    const server = await this.connection();
    if(handoff?.kind==='project'&&(!this.coffee||this.coffee.assistanceOnly)||handoff?.kind==='chat'&&this.coffee&&!this.coffee.assistanceOnly)
      throw Error('Wrong Codex tool scope');
    // Only this process's endpoint may observe a successful empty-thread swap.
    const codexBound=this.options.onBound?(this.coffee??this.reader)?.codexBound:undefined;
    const mapping = await this.loadMapping();
    const known = reconnectId ?? (options.requireExisting ? options.sessionId : mapping.get(options.sessionId) ?? options.sessionId);
    const preferences=await this.readPreferences(known),{preset}=preferences;
    // Keep the user's native guidance; override on resume as well to retire a removed runner pointer.
    let developerInstructions:string|undefined;
    const effective=await checkedRuntimeConfig(server,this.options.cwd);
    {
      const configured=effective.developer_instructions;
      const owned=new Set([WORK_TARGET_RULE,WORK_STATUS_HINT,workHint,assistanceHint,workAssistanceHint,...legacyAssistanceHints]);
      owned.add(CODEX_QUESTION_INSTRUCTION);
      const clean=(value:unknown)=>typeof value==='string'?value
        .split(/\r?\n/).filter(line=>!owned.has(line.trim())).join('\n').trim():undefined;
      developerInstructions=[clean(configured),clean(await this.options.instructions?.()),
        this.workMode?(this.coffee&&!this.coffee.assistanceOnly?workHint:WORK_TARGET_RULE):undefined,
        this.reader?WORK_STATUS_HINT:undefined,CODEX_QUESTION_INSTRUCTION].filter(Boolean).join('\n');
    }
    const preparationConfig=this.sessionPolicy(effective);
    if(this.coffee&&!this.coffee.assistanceOnly&&!preferences.mishuRole)Object.assign(preparationConfig,coffeeOperationPolicy(effective,
      fileURLToPath(new URL('../../../src/host/tool-registry/mcp.js',import.meta.url)),
      this.options.approvalPolicy,[...this.options.commandArgs??[],...this.options.args??[]]));
    const common = {
      ...(developerInstructions===undefined?{}:{developerInstructions}),
      config:{...nativeThreadConfig(preset),...preparationConfig,...(preferences.mishuRole?{mcp_servers:{...(preparationConfig.mcp_servers as Obj??{}),coffee_mishu:{command:process.execPath,args:[fileURLToPath(new URL('../../../src/host/mishu-mcp.mjs',import.meta.url))],enabled:false}}}:{})},
      serviceTier:preferences.speed==='fast'?'fast':'default',
      cwd: this.options.cwd,
      ...(this.options.sandbox === undefined ? {} : { sandbox: this.options.sandbox }),
      approvalPolicy: this.options.approvalPolicy ?? "never",
    };
    // Check metadata before resuming: a caller-supplied UUID may name another
    // user's thread in the shared native store. Listing by cwd is not authorization.
    let response: Obj | undefined,recoveringEmpty=false;
    const missingEmpty=async(error:unknown)=>{
      if(reconnectId!==undefined||preferences.emptyContext!==true)return false;
      if(!options.requireExisting&&!mapping.has(options.sessionId))return false;
      const message=error instanceof Error?error.message:'';
      if(!/^(?:thread not loaded:|no rollout found for thread id|no such thread\b)/i.test(message)&&message!==`invalid paginated history lineage for ${known}: missing source rollout`)return false;
      return await this.options.allowEmptyRecovery?.()===true;
    };
    if (UUID_LIKE.test(known)) {
      const owned = await this.ownsThread(server, known,handoff ? handoff.models??null : undefined).catch(async(error) => {
        if(await missingEmpty(error)){recoveringEmpty=true;return undefined;}
        if (reconnectId!==undefined||options.requireExisting) throw new Error("Native conversation is unavailable. Its binding and local files were retained; create a new task if the native history was never saved.");
        if (mapping.has(options.sessionId)) throw error;
        return undefined; // A newly generated Host id has no native thread yet.
      });
      if (owned === false) throw new Error("No such conversation");
      // Deployment defaults only seed new threads. A resumed thread keeps its
      // native selection, unless a confirmed browser choice is pending for it.
      const originalBase=owned&&preferences.mishuRole?await originalCodexBase(server,known,this.options.cwd):undefined;
      if (owned) response = await server.request("thread/resume", { threadId: known, excludeTurns:true, ...common,
        ...(originalBase===undefined?{}:{baseInstructions:originalBase}),
        ...(preferences.model?{model:preferences.model}:{}),
        config:{...common.config,...(preferences.reasoningEffort?{model_reasoning_effort:preferences.reasoningEffort}:{})},
      }).catch(async error=>{if(await missingEmpty(error)){recoveringEmpty=true;return undefined;}throw error;}) as Obj|undefined;
    }
    const resumed=Boolean(response);
    if (!response) {
      if (reconnectId!==undefined||options.requireExisting&&!recoveringEmpty) throw new Error("Native conversation is unavailable; no replacement was created");
      const initialModel=recoveringEmpty?preferences.model??this.options.model:this.options.model;
      const initialEffort=recoveringEmpty?preferences.reasoningEffort??this.options.reasoningEffort:this.options.reasoningEffort;
      response = await server.request("thread/start", { ...common, threadSource: null,
        ...(initialModel?{model:initialModel}:{}),
        config:{...common.config,...(initialEffort?{model_reasoning_effort:initialEffort}:{})},
      }) as Obj;
      const thread = response.thread as Obj;
      if (typeof thread.id === "string" && thread.id !== options.sessionId) await this.remember(options.sessionId, thread.id);
      await this.savePreferences(String(thread.id),{...preferences,emptyContext:true,
        ...(typeof response.model==='string'?{model:response.model}:initialModel?{model:initialModel}:{}),
        ...(typeof response.reasoningEffort==='string'?{reasoningEffort:response.reasoningEffort}:initialEffort?{reasoningEffort:initialEffort}:{}),
      });
    }
    if(this.options.protectedProvider&&response.modelProvider!==this.options.protectedProvider)throw Error('Native Codex provider is outside the protected transport');
    const thread = response.thread as Obj;
    if (this.options.foregroundContext && (!this.options.preparation ||
        response.approvalPolicy !== 'never' || (response.sandbox as Obj)?.type !== 'readOnly' ||
        typeof thread.cwd !== 'string' || resolve(thread.cwd) !== resolve(this.options.cwd) ||
        typeof response.model !== 'string' || !response.model || (thread.model && thread.model !== response.model)))
      throw Error('Restricted Chat settings not confirmed by the native thread');
    if(reconnectId!==undefined&&thread.id!==reconnectId)throw Error('Codex returned a different thread during reconnection');
    if(handoff&&(thread.cwd!==this.options.cwd||response.cwd!==this.options.cwd||(thread.status as Obj)?.type!=='idle'))
      throw Error('Codex did not confirm the idle workspace');
    const session = new CodexSession(server, String(thread.id), {
      allowedModels:this.options.allowedModels,
      freshEmpty:!resumed||preferences.emptyContext===true&&(!this.options.allowEmptyRecovery||await this.options.allowEmptyRecovery()),
      cwd: this.options.cwd,
      preset,
      speed:preferences.speed??'standard',
      planMode:preferences.planMode===true,
      developerInstructions,
      sandbox:this.options.sandbox,
      preparation:this.options.preparation,
      foregroundContext:this.options.foregroundContext,
      preparationConfig,
      workMode:this.workMode,
      workTools:!!this.coffee&&!this.coffee.assistanceOnly,
      workStatus:!!this.reader,
      assistOnly:!!this.coffee?.assistanceOnly,
      updateClient:this.coffee?.assistanceOnly?undefined:this.coffee?.updateClient,
      mishuContext:this.options.preparation?undefined:this.options.mishuContext,
      savePreferences:(id,values)=>this.savePreferences(id,values),
      rebind:async(id)=>{await this.remember(options.sessionId,id);await this.options.onBound?.(options.sessionId,id);},
      codexBound,
      model: typeof response.model === "string" ? response.model : resumed?preferences.model:this.options.model,
      reasoningEffort: typeof response.reasoningEffort === "string" ? response.reasoningEffort : resumed?preferences.reasoningEffort:this.options.reasoningEffort,
      approvalPolicy: this.options.approvalPolicy ?? "never",
      rateLimits: () => this.readRateLimits(),
    });
    if(this.options.coffeeTools&&!this.coffee)session.toolsRestored=this.reader?.toolsRestored;
    session.matchesExecutor=codexLaunches.get(server)?.matches;
    const history=session.getHistory.bind(session);session.getHistory=async()=>{const result=await history(!!handoff),launch=codexLaunches.get(server);if(launch&&this.options.nativeCustody?.groupLock){try{
      const metadata=await server.request('thread/read',{threadId:session.threadId,includeTurns:false}) as Obj,observed=metadata.thread as Obj;
      if(observed.id!==session.threadId||typeof observed.path!=='string')throw Error('Native history identity missing');
      const roots=await codexStore({operation:'roots',home:resolve(launch.home),environmentSqliteHome:launch.sqliteHome});
      const rows=codexHistoryObservations.get(server)??[];const observation:NativeHistoryObservation={launchDirectory:launch.directory,engine:'codex',roots:[roots.nativeHome,roots.sqliteHome],binding:session.threadId,sourceFile:observed.path};
      codexHistoryObservations.set(server,[...rows.filter(row=>row.binding!==session.threadId),observation]);await persistNativeHistoryObservation(server);
    }catch{/* Optional witness failure never changes native history. */}}return result;};
    session.absorbThread(thread);
    await session.checkCoffeeClient();
    try {
      if(handoff?.kind==='project'&&!session.toolInventoryReady)throw Error('Codex tool inventory unavailable');
      if(reconnectId===undefined){
        await this.options.onBound?.(options.sessionId,String(thread.id));
        if(typeof thread.id==='string'&&UUID_LIKE.test(thread.id))await codexBound?.(thread.id,recoveringEmpty?known:undefined);
      }
    }
    catch(error){ await session.stop(); throw error; }
    // The process can exit during discovery or persistence, before the Host
    // subscribes to exit events. Resume the exact idle binding at most once.
    // No user input has been admitted and no replacement thread is allowed.
    if(!server.alive){
      await session.stop();
      if(reconnectId!==undefined||typeof thread.id!=='string'||(thread.status as Obj|undefined)?.type!=='idle')
        throw Error('Codex exited while opening the conversation. The original binding was retained.');
      return this.createSession(options,thread.id);
    }
    this.live.add(session);
    session.onStop = () => this.release(session);
    return session;
  }

  private release(session: CodexSession): void {
    this.live.delete(session);
    this.scheduleIdleStop();
  }

  private scheduleIdleStop(): void {
    if (this.live.size > 0 || this.creating > 0 || this.listingReads > 0 || !this.options.idleTimeoutMs) return;
    this.cancelIdleStop();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.live.size === 0) void this.close();
    }, this.options.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private cancelIdleStop(): void {
    if (this.idleTimer === undefined) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  /** Rejects when Codex cannot answer: an empty sidebar must mean "no conversations", not "app-server down". */
  async list(): Promise<PiSessionListing[]> {return this.listForCwd(this.options.cwd);}

  /** Host-owned workspace paths only; never accepts a browser-supplied directory. */
  async listForCwd(cwd:string): Promise<PiSessionListing[]> {
    if((this.failedListingsUntil.get(cwd)??0)>Date.now())throw new Error('Codex metadata request recently timed out; discovery is cooling down');
    this.listingReads++;
    try { return await this.readListings(cwd); }
    catch(error){
      if(error instanceof Error && error.message.startsWith('Codex metadata request timed out:')){
        this.failedListingsUntil.set(cwd,Date.now()+60000);this.recycleMetadata=true;
      }
      throw error;
    }finally{await this.finishMetadataRead();}
  }

  private async finishMetadataRead():Promise<void>{
    this.listingReads--;
    if(this.recycleMetadata && this.listingReads===0 && this.creating===0 && this.live.size===0){this.recycleMetadata=false;await this.close();}
    else this.scheduleIdleStop();
  }

  /** Direct bound-thread metadata avoids a whole store scan for each task directory. */
  /** Read source evidence without thread/resume, interactive hooks or a model turn. */
  async inspectForkSource(id:string){
    this.listingReads++;try{
    const server=await this.connection();
    const entries:import('../../../src/shared/protocol.js').HistoryEntry[]=[];
    let projectedBytes=0;
    const thread=await scanForkTurns(server,id,this.options.cwd,'source',turn=>{
      for(const entry of projectTurns([turn])){
        projectedBytes+=Buffer.byteLength(JSON.stringify(entry))+1;
        assertForkEvidenceBudget(projectedBytes);
        entries.push(entry);
      }
    });
    const history={entries,leafId:entries.at(-1)?.id??null};forkHistoryReceipt(history);
    const preferences=await this.readPreferences(id);
    const model=preferences.model??(typeof thread.model==='string'?thread.model:undefined);
    return {history,binding:id,title:typeof thread.name==='string'?thread.name:undefined,
      settings:{...(model?{model:{provider:'codex',id:model}}:{}),thinkingLevel:preferences.reasoningEffort??(typeof thread.reasoningEffort==='string'?thread.reasoningEffort:undefined),contextPreset:preferences.preset}};
    }finally{await this.finishMetadataRead();}
  }

  async summaryForCwd(cwd:string,id:string):Promise<PiSessionListing|undefined>{
    this.listingReads++;
    try{
      const server=await this.connection();
      const result=await server.request('thread/read',{threadId:id,includeTurns:false},this.options.metadataTimeoutMs??10000) as Obj;
      const thread=result.thread as Obj|undefined;
      if(!thread || typeof thread.cwd!=='string' || resolve(thread.cwd)!==resolve(cwd))return undefined;
      const preview=typeof thread.preview==='string'?thread.preview.replace(/\s+/g,' ').trim().slice(0,120):'';
      return {id,createdAt:toIso(thread.createdAt),updatedAt:toIso(thread.updatedAt),preview,messageCount:preview?1:0,
        ...(typeof thread.name==='string'?{name:thread.name}:{}),...(typeof thread.source==='string'?{source:thread.source}:{})};
    }finally{await this.finishMetadataRead();}
  }

  private async readListings(cwd:string): Promise<PiSessionListing[]> {
    const threads = await this.threads(cwd);
    const mapping = await this.loadMapping();
    const reverse = new Map<string, string>();
    for (const [sessionId, threadId] of mapping) reverse.set(threadId, sessionId);
    return threads
      .filter((thread) => typeof thread.id === "string" && thread.parentThreadId == null)
      .map((thread) => {
        const id = String(thread.id);
        const preview = typeof thread.preview === "string" ? thread.preview.replace(/\s+/g, " ").trim().slice(0, 120) : "";
        const name = typeof thread.name === "string" && thread.name.length > 0 ? thread.name : undefined;
        // Where the thread came from: ours (appServer) or the VM admin's terminal (cli/exec).
        const source = typeof thread.source === "string" ? thread.source : undefined;
        return {
          id: reverse.get(id) ?? id,
          ...(name === undefined ? {} : { name }),
          ...(source === undefined ? {} : { source }),
          createdAt: toIso(thread.createdAt),
          updatedAt: toIso(thread.updatedAt),
          // thread/list carries no message counts; the sidebar only needs
          // "empty or not", so this is 0 / 1, never a real count.
          messageCount: preview.length > 0 ? 1 : 0,
          preview,
        };
      })
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  }

  async delete(sessionId: string): Promise<boolean> {
    const mapping = await this.loadMapping();
    const threadId = mapping.get(sessionId) ?? sessionId;
    try {
      const server = await this.connection();
      if (!(await this.ownsThread(server, threadId))) return false;
      await server.request("thread/delete", { threadId });
    } catch {
      return false;
    }
    if (mapping.delete(sessionId)) await writeFile(this.mappingFile, JSON.stringify(Object.fromEntries(mapping), null, 2)).catch(() => undefined);
    return true;
  }

  private async ownsThread(server: CodexAppServer, threadId: string,expected?:PiModels|null): Promise<boolean> {
    const result = await server.request("thread/read", { threadId, includeTurns: false }) as Obj;
    const thread = result.thread as Obj | undefined;
    if(expected!==undefined&&(thread?.id!==threadId||thread.cwd!==this.options.cwd||
       !['idle','notLoaded'].includes(String((thread.status as Obj)?.type))||
       expected&&thread.model!=null&&thread.model!==expected.current?.id||
       expected&&thread.reasoningEffort!=null&&thread.reasoningEffort!==expected.thinkingLevel))return false;
    return typeof thread?.cwd === "string" && resolve(thread.cwd) === resolve(this.options.cwd);
  }

  /**
   * The account's rolling usage windows (5h / weekly), cached briefly and
   * refreshed by `account/rateLimits/updated`. Undefined when the login has
   * none (API key) or the server cannot answer.
   */
  async readRateLimits(): Promise<RateLimits | undefined> {
    if (this.rateLimitsUnavailable) return undefined;
    if (this.rateLimits && Date.now() - this.rateLimitsReadAt < RATE_LIMIT_TTL_MS) return this.rateLimits;
    try {
      const server = await this.connection();
      const result = await server.request("account/rateLimits/read", {},10000) as Obj;
      const parsed = parseRateLimits(result.rateLimits);
      if (parsed) { this.rateLimits = parsed; this.rateLimitsReadAt = Date.now(); }
      return parsed ?? this.rateLimits;
    } catch {
      // API-key logins have no meters; do not ask again for this server process.
      if (!this.rateLimits) this.rateLimitsUnavailable = true;
      return this.rateLimits;
    }
  }

  /** Stop the user's app-server; sessions resume from Codex's rollouts next time. */
  // The composite factory already owns its per-task restart. For a
  // standalone factory never reset an app-server with another live client.
  async resetTaskRuntime(){
    if(this.coffee||!this.reader?.toolsRestored||this.live.size||this.connecting||this.creating||this.listingReads)return;
    await this.close();
  }

  async close(): Promise<void> {
    if(this.connecting)await this.connecting.catch(() => undefined);
    this.cancelIdleStop();
    this.unsubscribeAccount?.();
    this.unsubscribeAccount = undefined;
    const server = this.server;
    (this.coffee??this.reader)?.dispose?.();this.coffee=undefined;this.reader=undefined;
    this.server = undefined;
    await server?.stop();
  }
}

// Native restrictions apply before the model sees inherited history. Native
// read-only/no-network remains a backstop even if a future tool is introduced.
async function originalCodexBase(server:CodexAppServer,id:string,cwd:string):Promise<string> {
 const metadata=await server.request('thread/read',{threadId:id,includeTurns:false},10000) as Obj,thread=metadata.thread as Obj;
 if(thread?.id!==id||typeof thread.cwd!=='string'||resolve(thread.cwd)!==resolve(cwd)||typeof thread.path!=='string')throw Error('Native secretary original instructions unavailable; no replacement or role imitation');
 const file=await open(thread.path,'r');
 try {
  const bytes=Buffer.alloc(256*1024),read=await file.read(bytes,0,bytes.length,0),end=bytes.subarray(0,read.bytesRead).indexOf(10);
  if(end<0)throw Error('Native secretary instruction metadata unavailable or exceeds bound');
  const meta=JSON.parse(bytes.subarray(0,end).toString('utf8'));
  if(meta.type!=='session_meta'||meta.payload?.id!==id||resolve(meta.payload?.cwd??'')!==resolve(cwd)||typeof meta.payload?.base_instructions?.text!=='string')throw Error('Native secretary original instruction identity mismatch');
  // This marker is owned by this Adapter. The immutable first native metadata
  // normally has only the original baseline; never accumulate application roles.
  return meta.payload.base_instructions.text.split('\n\n<pi_coffee_mishu_role>\n')[0];
 }finally{await file.close();}
}

function forkPreparationConfig():Obj {
 return {web_search:'disabled',...Object.fromEntries([
  'shell_tool','unified_exec','apply_patch_freeform','js_repl','multi_agent','collab',
  'apps','connectors','plugins','hooks','codex_hooks','plugin_hooks','computer_use',
  'browser_use','remote_control','image_generation','request_permissions_tool',
 ].map(name=>['features.'+name,false]))};
}
const desktopFlags=['computer_use','browser_use','remote_control'] as const;
const desktopConfig:Obj=Object.fromEntries(desktopFlags.map(flag=>['features.'+flag,false]));

function blockedServers(config:Obj,all=false,workTools=false):string[]{
  const entries=config.mcp_servers;
  if(entries===undefined||entries===null)return [];
  if(typeof entries!=='object'||Array.isArray(entries))throw Error('desktop_policy_unverified');
  return Object.entries(entries).filter(([key,value])=>{
    if(all)return true;
    const server=value as Obj;
    if(server?.enabled===false)return false;
    if(!workTools&&key==='coffee_tools')return true;
    const declared=server?.tools&&typeof server.tools==='object'?Object.keys(server.tools):[];
    return [key,server?.url,server?.command,...(Array.isArray(server?.args)?server.args:[]),
      ...(Array.isArray(server?.enabled_tools)?server.enabled_tools:[]),...declared].some(nativeGui);
  }).map(([key])=>key);
}

async function checkedRuntimeConfig(server:CodexAppServer,cwd:string):Promise<Obj>{
  const reply=await server.request('config/read',{includeLayers:false,cwd},10000) as Obj;
  const config=reply?.config as Obj;
  const features=config?.features as Obj;
  if(desktopFlags.some(flag=>features?.[flag]!==false))throw Error('desktop_policy_unverified');
  return config;
}

function nativeThreadConfig(preset:ContextPreset):Obj {
  const limit=preset==='272k'?272000:500000;
  return {...desktopConfig,model_context_window:limit,model_auto_compact_token_limit:Math.floor(limit*0.95),'features.default_mode_request_user_input':true};
}
interface CodexPreferences {
  planMode?:boolean;
  mishuRole?:boolean;
  emptyContext?:boolean;
  preset:ContextPreset;
  speed:CodexSpeed;
  model?:string;
  reasoningEffort?:string;
}
interface CodexSessionSettings {
  allowedModels?:string[];
  planMode?:boolean;
  freshEmpty?:boolean;
  developerInstructions?:string;
  mishuContext?:()=>Promise<MishuSourceContext|undefined>;
  mishuRoleApplied?:boolean;
  preset:ContextPreset;
  speed:CodexSpeed;
  sandbox?:string;
  preparation?:boolean;
  preparationConfig:Obj;
  foregroundContext?:(text:string)=>Promise<string>;
  workMode:boolean;
  workTools?:boolean;
  workStatus?:boolean;
  assistOnly?:boolean;
  updateClient?:CoffeeEndpoint['updateClient'];
  savePreferences:(id:string,preferences:CodexPreferences)=>Promise<void>;
  rebind:(id:string)=>Promise<void>;
  codexBound?:CoffeeEndpoint['codexBound'];
  cwd: string;
  model?: string;
  reasoningEffort?: string;
  approvalPolicy: string;
  /** Account meters, owned by the factory (one login per user server). */
  rateLimits?: () => Promise<RateLimits | undefined>;
}

// One parent launch. A Stop waiting for its native ID must never move on to
// the next launch, a child thread, or another subscriber of the same process.
interface TurnLaunch {
  threadId:string;
  revision:number;
  sent:boolean;
  cancelled:boolean;
  stop?:Promise<void>;
  observedId?:string;
  facts?:string;
  expiresAt?:number;
  stopWhenKnown?:(turnId?:string)=>void;
}

class CodexSession implements PiSession {
  toolsRestored?:PiSession['toolsRestored'];
  matchesExecutor?:PiSession['matchesExecutor'];
  private readonly children = new CodexSubagents((count, subagents) => this.emit({type:'subagent_count',count,subagents}));
  private readonly tracking=new LiveRunEvidence('codex',()=>this.threadId);
  readRunEvidence(runId?:string){return this.tracking.read(runId);}
  private readonly server: CodexAppServer;
  threadId: string;
  /** Set by the factory so it can count open sessions. */
  onStop?: () => void;
  private readonly listeners = new Set<(event: unknown, run?:NativeRun) => void>();
  private unsubscribe: () => void;
  private settings:CodexSessionSettings;
  private preset:ContextPreset;
  private speed:CodexSpeed;
  private planMode=false;
  private turnInstructions?:string;
  private readonly nativeModeInstructions=new Map<string,string>();
  private readonly modeLookups=new Map<string,Promise<string>>();

  private model?: string;
  private coffeeReady=false;
  private coffeeRevision=0;
  private effort?: string;
  private preferenceWrites:Promise<void>=Promise.resolve();
  private asyncQuestion?:{questions:Obj[];ready:Promise<void>;resolve:()=>void;reject:(error:Error)=>void;paused:boolean;resuming:boolean};
  private readonly asyncQuestionItems=new Set<string>();
  private sessionName?: string;
  private nativeRun?: NativeRun;
  private get activeTurnId(){return this.nativeRun?.id;}
  private goalIdentity?:symbol;
  private readonly observedTurns=new Set<string>();
  private starting?:TurnLaunch;
  private interrupting?:{threadId:string;turnId:string;done:Promise<void>};
  private goalStarted?: (turnId:string)=>void;
  private turnRevision = 0;
  private streaming = false;
  private goal?:import('../../../src/shared/protocol.js').GoalState|null;
  private goalRevision=0;
  private messageCount = 0;
  private nativeInputSeen=false;
  private tokenUsage?: Obj;
  /** agentMessage items that streamed deltas; the completed item must not be re-emitted as text. */
  private readonly streamedItems = new Set<string>();
  private readonly toolNames = new Map<string, string>();
  /** Command output streamed so far per item, so the browser can show it live. */
  private readonly toolOutput = new Map<string, string>();
  private readonly followUps: Array<{ text: string; images?: ImageInput[] }> = [];
  private readonly questions = new NativeQuestions(event=>this.emit(event as Json));
  private readonly pendingApprovals = new Map<string, PendingServerRequest>();
  private readonly readRateLimits?: () => Promise<RateLimits | undefined>;
  private stopped = false;
  private compactionPending?: {resolve:()=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>;observed:boolean};
  private readonly cwd: string;

  constructor(server: CodexAppServer, threadId: string, settings: CodexSessionSettings) {
    this.settings=settings;this.preset=settings.preset;this.speed=settings.speed;this.planMode=settings.planMode===true;
    this.server = server;
    this.cwd = settings.cwd;
    this.threadId = threadId;
    this.model = settings.model;
    this.effort = settings.reasoningEffort;
    this.readRateLimits = settings.rateLimits;
    this.unsubscribe = server.subscribe(threadId, {
      children: this.children,
      notification: (method, params) => this.onNotification(method, params),
      request: (request) => this.onServerRequest(request),
      exit: () => this.onServerExit(),
    });
  }

  /** Seed state from a thread object (resume/start response). */
  absorbThread(thread: Obj): void {
    if (typeof thread.name === "string" && thread.name.length > 0) this.sessionName = thread.name;
    if (typeof thread.model === "string") this.model = thread.model;
    if (typeof thread.reasoningEffort === "string") this.effort = thread.reasoningEffort;
    const turns = Array.isArray(thread.turns) ? (thread.turns as Obj[]) : [];
    this.messageCount = countMessages(turns);
    const status = thread.status as Obj | undefined;
    this.streaming = status?.type === "active";
  }

  get toolInventoryReady(){return this.coffeeReady;}

  async checkCoffeeClient():Promise<void>{
    if(!this.settings.workTools)return;
    const revision=++this.coffeeRevision;
    this.coffeeReady=false;
    this.settings.updateClient?.({ready:false,images:false});
    const [ready,images]=await Promise.all([
      coffeeInventory(this.server,this.threadId),
      coffeeModelImages(this.server,this.model),
    ]);
    if(revision!==this.coffeeRevision||this.stopped||!this.server.alive)return;
    this.coffeeReady=ready;
    this.settings.updateClient?.({ready,images:ready&&images});
  }

  onEvent(listener: (event: unknown, run?:NativeRun) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: Json, run?:NativeRun): void {
    for (const listener of this.listeners) listener(event,run);
  }

  /** Keep the optional output profile in the native mode slot, without replacing native instructions. */
  async setTurnInstructions(instructions?:string):Promise<void> {
    if(this.streaming)throw Error('Cannot change turn instructions during a running Codex turn');
    this.turnInstructions=undefined;
    if(instructions)await this.ensureNativeModeInstructions();
    this.turnInstructions=instructions;
  }

  private nativeModeKey():string {return JSON.stringify([this.model,this.planMode,this.effort,this.preset]);}

  private async ensureNativeModeInstructions():Promise<void> {
    const key=this.nativeModeKey();
    if(this.nativeModeInstructions.has(key))return;
    if(!this.model)throw Error('Native Codex model unavailable for optional turn instructions');
    let lookup=this.modeLookups.get(key);
    if(!lookup){
      const model=this.model,mode=this.planMode?'plan':'default',effort=this.effort,preset=this.preset;
      lookup=checkedRuntimeConfig(this.server,this.cwd).then(config=>{
        // Nested MCP overrides replace transport tables on Codex 0.177.3.
        // Even a disabled entry must parse. Supply an inert local transport,
        // never copy a real endpoint, authentication fields or environment.
        const disabled=Object.fromEntries(blockedServers(config,true).map(name=>[name,{
          enabled:false,command:process.execPath,args:['--version'],
        }]));
        return nativeModeTemplate(this.server,{
          threadId:this.threadId,cwd:this.cwd,model,mode,effort,
          config:{...nativeThreadConfig(preset),...forkPreparationConfig(),mcp_servers:disabled},
        });
      });
      this.modeLookups.set(key,lookup);
    }
    try{
      const template=await lookup;
      if(this.stopped||this.nativeModeKey()!==key)throw Error('Codex mode changed during lookup');
      this.nativeModeInstructions.set(key,template);
    }finally{if(this.modeLookups.get(key)===lookup)this.modeLookups.delete(key);}
  }

  private turnOverrides(): Obj {
    const template=this.turnInstructions?this.nativeModeInstructions.get(this.nativeModeKey()):undefined;
    if(this.turnInstructions&&!template)throw Error('Codex mode changed before delivery');
    return {
      // Explicit standard clears any native/global Fast default for this task.
      serviceTier:this.speed==='fast'?'fast':'default',
      ...(this.model?{collaborationMode:{mode:this.planMode?'plan':'default',settings:{model:this.model,reasoning_effort:this.effort??null,developer_instructions:this.turnInstructions?template+'\n\n'+this.turnInstructions:null}}}:{}),
      ...(this.model === undefined ? {} : { model: this.model }),
      ...(this.effort === undefined ? {} : { effort: this.effort }),
    };
  }

  private async input(text: string, images?: ImageInput[]): Promise<Json[]> {
    if(/^\/[a-z][a-z0-9-]*(?:\s|$)/i.test(text.trim()))throw Error("Native command cannot be sent as conversational input");
    const input=toUserInput(text,images);
    const mention=this.settings.foregroundContext ? undefined : codexSkillMention(text);
    if(mention){
      const matches=(await codexSkills(this.server,this.cwd)).filter(skill=>skill.name===mention);
      if(matches.length===1)input.push({type:'skill',name:matches[0].name,path:matches[0].path});
    }
    return input;
  }

  private async refreshMishuContext():Promise<Obj> {
    if(!this.settings.mishuContext)return {};
    const context=await this.settings.mishuContext();
    if(!context){this.settings.mishuRoleApplied=false;return {};}
    const original=await originalCodexBase(this.server,this.threadId,this.cwd);
    const baseInstructions=original+'\n\n<pi_coffee_mishu_role>\n'+context.instructions+'\n</pi_coffee_mishu_role>';
    const background=await this.backgroundState();
    if(!background.known||background.active)throw Error('MISHU context refresh requires an idle native thread');
    const config:Obj={...nativeThreadConfig(this.preset),...this.settings.preparationConfig,
      ...(this.effort?{model_reasoning_effort:this.effort}:{}),
      mcp_servers:{coffee_mishu:context.endpoint&&context.token?{command:process.execPath,args:[fileURLToPath(new URL('../../../src/host/mishu-mcp.mjs',import.meta.url))],env:{PI_COFFEE_MISHU_URL:context.endpoint,PI_COFFEE_MISHU_TOKEN:context.token,PI_COFFEE_MISHU_CONTEXT:context.instructions},enabled:true,default_tools_approval_mode:'approve'}:{command:process.execPath,args:[fileURLToPath(new URL('../../../src/host/mishu-mcp.mjs',import.meta.url))],enabled:false}}};
    // Resume ignores overrides while a thread remains subscribed. Unload only
    // this idle thread, preserve its binding and native model, then refresh.
    this.settings.mishuRoleApplied=true;await this.updatePreferences({});
    await this.server.request('thread/unsubscribe',{threadId:this.threadId});
    const result=await this.server.request('thread/resume',{threadId:this.threadId,cwd:this.cwd,
      ...(this.settings.developerInstructions===undefined?{}:{developerInstructions:this.settings.developerInstructions}),
      baseInstructions,model:this.model??null,approvalPolicy:this.settings.approvalPolicy,config,...(this.settings.sandbox?{sandbox:this.settings.sandbox}:{})}) as Obj;
    if((result.thread as Obj)?.id!==this.threadId)throw Error('Native secretary binding changed; no replacement accepted');
    if(context.token){
      const inventory=await this.server.request('mcpServerStatus/list',{threadId:this.threadId,serverName:'coffee_mishu',detail:'toolsAndAuthOnly'},15000) as Obj;
      const row=(inventory.data as Obj[]|undefined)?.find(row=>row.name==='coffee_mishu');
      if(!row||(row.tools as Obj)?.mishu===undefined||row.toolsError)throw Error('Native MISHU tool connection unavailable');
    }
    this.settings.mishuRoleApplied=true;return {};
  }

  goalCapability() {
    return goalCapability(this.server,this.threadId);
  }

  async startGoal(goal:NativeGoal) {
    if (this.settings.foregroundContext || this.settings.preparation || this.asyncQuestion || this.threadId!==goal.binding)
      throw Error('Native goals are unavailable for this session');
    const receipt=await this.startTurn(goal.prompt,undefined,goal);
    if (!receipt) throw Error('Native goal turn unconfirmed');
    return receipt;
  }

  async prompt(text: string, images?: ImageInput[]): Promise<NativePromptAcceptance | undefined> {
    return this.startTurn(text,images);
  }

  administratorTestPid(){
    if(this.goal?.status==='active'||this.settings.preparation||this.asyncQuestion)return;
    if(this.settings.workMode&&!this.settings.assistOnly&&!this.settings.foregroundContext&&!this.stopped)
      return this.server.pid;
  }

  async promptWithContext(text:string,images:ImageInput[]|undefined,context:InputContext){
    if(text.trimStart().startsWith('/'))throw new DeliveryCancelledError('Remote input cannot run a native command');
    if(context.kind==='administrator-test'){
      if(!this.administratorTestPid()||!currentTestInput(context))throw new DeliveryCancelledError('Host test input unavailable');
      return this.startTurn(text,images,undefined,inputFacts(context,'work'),context.expiresAt);
    }
    const entry=this.settings.workTools?'work':this.settings.assistOnly?'chat':this.settings.workStatus?'status':undefined;
    if(!entry&&context.kind==='assistance')throw new DeliveryCancelledError('SSH assistance is unavailable');
    return this.startTurn(text,images,undefined,inputFacts(context,entry));
  }

  private async startTurn(text:string,images?:ImageInput[],goal?:NativeGoal,facts?:string,expiresAt?:number):Promise<NativePromptAcceptance|undefined> {
    if(this.starting||this.activeTurnId)throw new DeliveryCancelledError('A Codex turn is already starting or running; no new input sent');
    const launch:TurnLaunch={facts,expiresAt,threadId:this.threadId,revision:this.turnRevision,sent:false,cancelled:false};
    this.starting=launch;
    try{return await this.prepareTurn(launch,text,images,goal);}
    catch(error){
      if(launch.cancelled&&!launch.sent)throw new DeliveryCancelledError();
      throw error;
    }finally{
      if(this.starting===launch){
        this.starting=undefined;
        launch.stopWhenKnown?.(); // Native rejection, missing ID or ambiguous start.
      }
    }
  }

  private async prepareTurn(launch:TurnLaunch,text:string,images?:ImageInput[],goal?:NativeGoal):Promise<NativePromptAcceptance|undefined> {
    const assertCurrent=()=>{
      if(!launch.cancelled&&!this.stopped&&this.starting===launch&&this.threadId===launch.threadId&&this.turnRevision===launch.revision)return;
      if(launch.sent)throw Error('Codex launch changed after dispatch; outcome unconfirmed');
      throw new DeliveryCancelledError('Codex turn cancelled or changed before native delivery');
    };
    const effective=await checkedRuntimeConfig(this.server,this.cwd);
    assertCurrent();
    const blocked=this.settings.preparationConfig?.mcp_servers as Obj|undefined;
    if(blockedServers(effective,!!this.settings.foregroundContext,this.settings.workTools).some(key=>(blocked?.[key] as Obj)?.enabled!==false))throw Error('desktop_policy_unverified');
    if(this.settings.foregroundContext && text.trimStart().startsWith('/')) throw Error('Native commands unavailable in restricted Chat');
    if(this.settings.allowedModels&&!this.settings.allowedModels.includes(this.model??''))throw Error('Choose a model enrolled in the protected provider transport');
    const command=/^\/(review|init|plan|recap)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if(/^\/[a-z][a-z0-9-]*(?:\s|$)/i.test(text.trim())&&!command)throw Error("Native command requires the Web command dispatcher; no prompt was sent");
    if(command&&images?.length)throw Error('Native command does not accept attachments');
    if(command?.[1]==='plan'){if(!command[2])throw Error('Use the Plan mode command interface');await this.updatePreferences({planMode:true});text=command[2];}
    if(command?.[1]==='recap'){if(command[2])throw Error('/recap does not accept arguments');text='Summarize this conversation concisely: the current goal, confirmed decisions, completed work, open questions, and next steps. Do not perform project work or create additional agent sessions. This is a recap only; do not clear or compact the original history.';}
    if(command?.[1]==='init'){
      if(command[2])throw Error('/init does not accept arguments');
      text='Inspect this project and create or update AGENTS.md with concise, accurate repository instructions. Read existing guidance first; preserve existing rules and do not overwrite unrelated content. Include development, validation and repository conventions supported by the actual project.';
    }

    if(this.asyncQuestion&&!this.asyncQuestion.resuming)throw new Error('Answer or cancel the pending question before continuing');
    assertCurrent();
    const sourceOverrides=await this.refreshMishuContext();
    if(this.turnInstructions || this.settings.foregroundContext)await this.ensureNativeModeInstructions();
    assertCurrent();
    if(launch.expiresAt!==undefined){
      // Reject a restored active goal before marking a fresh thread nonempty.
      const state=await goalCapability(this.server,this.threadId,'idle');
      assertCurrent();
      if(Date.now()>=launch.expiresAt)throw new DeliveryCancelledError('Host test input expired during preparation');
      if(state==='conflict'||state==='unavailable'||!this.administratorTestPid())
        throw new DeliveryCancelledError('Cannot verify an idle Codex goal for Host testing');
    }
    this.nativeInputSeen=true;
    await this.updatePreferences({});
    assertCurrent();
    if(command?.[1]==='review'){
      await this.server.request('thread/resume',{threadId:this.threadId,excludeTurns:true,cwd:this.cwd,model:this.model??null,serviceTier:this.speed==='fast'?'fast':'default',approvalPolicy:this.settings.approvalPolicy,...(this.settings.sandbox?{sandbox:this.settings.sandbox}:{}),config:{...nativeThreadConfig(this.preset),...this.settings.preparationConfig,...(this.effort?{model_reasoning_effort:this.effort}:{})}});
      await this.checkCoffeeClient();
    }
    if(this.settings.foregroundContext) this.turnInstructions = await this.settings.foregroundContext(text);
    const input = command?.[1]==='review' ? [] : await this.input(text,images);
    assertCurrent();
    if (goal) {
      // Goal activation can start native work before the explicit turn RPC.
      launch.sent=true;
      let started:string|undefined;
      this.goalStarted=id=>{started??=id;};
      try {
        const automatic=await activateGoal(this.server,goal,()=>({thread:this.threadId,revision:this.turnRevision,
          idle:!launch.cancelled && !this.stopped && !this.streaming && !this.activeTurnId && !this.asyncQuestion,started}),value=>{
          // Preserve newer notifications such as a native block or completion.
          if (this.goal?.objective!==goal.objective) this.observeGoal(value);
        });
        if (automatic) return automatic;
      } finally {this.goalStarted=undefined;}
    }
    // A versioned fact describes this input only. No instructions, target or authority
    // enter the native mode slot. Never reuse the previous turn's application state.
    const context:Obj=launch.facts?{additionalContext:{pi_coffee_input:{kind:'application',value:launch.facts}}}:{};
    assertCurrent();
    if(launch.expiresAt!==undefined&&(Date.now()>=launch.expiresAt||!this.administratorTestPid()))
      throw new DeliveryCancelledError('Host test input cancelled or expired during preparation');
    launch.sent=true;
    const result = command?.[1]==='review'
      ? await this.server.request('review/start',{threadId:this.threadId,delivery:'inline',target:command[2]?{type:'custom',instructions:command[2]}:{type:'uncommittedChanges'}},30000) as Obj
      : await this.server.request("turn/start", {
      threadId: this.threadId,
      input,
      ...this.turnOverrides(),
      ...context,
      ...sourceOverrides,
      ...(this.settings.preparation?{sandboxPolicy:{type:'readOnly',networkAccess:false},approvalPolicy:'never'}:{}),
    },30000) as Obj;
    const turn = result?.turn as Obj | undefined;
    if (typeof turn?.id !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(turn.id)) {
      // A matching start event may already have supplied the ID. Otherwise
      // do not retain the Host reservation on an empty RPC response.
      if(launch.observedId)return {nativeRunId:launch.observedId};
      throw Error('Codex start unconfirmed: missing native turn ID. Check history before retrying.');
    }
    if(this.starting===launch&&launch.revision===this.turnRevision&&launch.threadId===this.threadId&&!this.stopped)this.bindTurn(turn.id);
    return {nativeRunId:turn.id};
  }

  private bindTurn(turnId:string) {
    const launch=this.starting;
    // The RPC receipt and notification can arrive in either order. Classify
    // the run once, before consuming the launch that proves Web delivery.
    const source=launch?.sent?(this.asyncQuestion?.resuming?'resume':'delivery'):
      !launch&&!this.compactionPending&&this.goalIdentity?'goal':'external';
    this.nativeRun??={id:turnId,source,goal:this.goalIdentity};
    this.tracking.start(turnId);
    if(launch?.sent&&launch.threadId===this.threadId&&launch.revision===this.turnRevision){
      launch.observedId=turnId;
      this.starting=undefined;
      launch.stopWhenKnown?.(turnId);
    }
  }

  async steer(text: string, images?: ImageInput[]): Promise<void> {
    if(this.asyncQuestion)throw new Error('Answer or cancel the pending question before inserting another instruction');
    const threadId=this.threadId,turnId=this.activeTurnId;
    if(!turnId||this.stopped||this.interrupting||this.starting)throw new DeliveryCancelledError('No confirmed active Codex turn; instruction not sent');
    const input=await this.input(text,images);
    if(this.threadId!==threadId||this.activeTurnId!==turnId||this.stopped||this.interrupting||this.asyncQuestion)
      throw new DeliveryCancelledError('Codex turn changed before steering; instruction not sent');
    const receipt=await this.server.request("turn/steer",{threadId,input,expectedTurnId:turnId},15000) as Obj;
    if(receipt?.turnId!==turnId)throw Error('Codex steering receipt unconfirmed; inspect the original turn');
    if(this.threadId!==threadId||this.activeTurnId!==turnId||this.stopped)return;
    this.emit({ type: "queue_update", steering: [text], followUp: this.followUps.map((item) => item.text) });
  }

  validateFollowUp(text:string){if(/^\/[a-z][a-z0-9-]*(?:\s|$)/i.test(text.trim()))throw Error("Native command cannot be queued as conversational input");return Promise.resolve();}
  async followUp(text: string, images?: ImageInput[]): Promise<void> {
    await this.validateFollowUp(text);
    if (!this.streaming) { await this.prompt(text, images); return; }
    this.followUps.push({ text, ...(images === undefined ? {} : { images }) });
    this.emit({ type: "queue_update", steering: [], followUp: this.followUps.map((item) => item.text) });
  }

  async abort(): Promise<void> {
    this.followUps.length = 0;
    const launch=this.starting;
    if(launch)launch.cancelled=true;
    // A notification predating our dispatch cannot belong to this request.
    if(launch&&this.activeTurnId)throw Error('Codex Stop unconfirmed: a different turn started during preparation');
    const question=this.asyncQuestion;this.asyncQuestion=undefined;
    if(question){question.reject(new Error('Question cancelled'));this.questions.clear();}
    if(this.activeTurnId)return this.interruptTurn(this.threadId,this.activeTurnId);
    if(launch?.sent){
      // Either the matching turn/start receipt or the parent turn/started
      // notification can supply the ID. Neither an RPC write nor a child
      // notification confirms Stop. A missing ID must stay unconfirmed.
      return launch.stop??=new Promise<void>((resolve,reject)=>{
        launch.stopWhenKnown=id=>id?resolve(this.interruptTurn(launch.threadId,id)):
          reject(Error('Codex Stop unconfirmed: no matching native turn ID'));
      });
    }
    if(question){this.streaming=false;this.emit({type:'agent_settled',aborted:true});return;}
    if(this.streaming)throw Error('Codex Stop unconfirmed: no active native turn ID');
  }

  private interruptTurn(threadId:string,turnId:string):Promise<void>{
    if(this.stopped||this.threadId!==threadId||this.activeTurnId!==turnId)
      return Promise.reject(Error('Codex Stop unconfirmed: target changed'));
    const previous=this.interrupting;
    if(previous?.threadId===threadId&&previous.turnId===turnId)return previous.done;
    const done=this.server.request('turn/interrupt',{threadId,turnId},10000).then(receipt=>{
      if(!receipt||typeof receipt!=='object'||Array.isArray(receipt)||
          ((receipt as Obj).turnId!==undefined&&(receipt as Obj).turnId!==turnId))throw Error('Codex Stop receipt unconfirmed');
    });
    this.interrupting={threadId,turnId,done};
    return done;
  }

  probeBackgroundState() {
    // An idle thread header does not rule out earlier detached commands.
    return {known:false,active:this.children.count};
  }

  async backgroundState():Promise<{known:boolean;active:number}> {
    if(this.settings.preparation){
      // A temporary Handoff thread can inherit the entire source. Recheck
      // activity page by page without loading a second copy of that history.
      const id=this.threadId, revision=this.turnRevision;
      let sawTurn=false;
      try {
        await scanForkTurns(this.server,id,this.cwd,'preparation',()=>{sawTurn=true;});
      } catch (error) {
        // Only an unused, restricted secretary can switch back before Codex
        // materializes its first page. Fork scans and partial reads must fail.
        if(!this.settings.foregroundContext||sawTurn||!this.knownEmptyHistory(error))throw error;
        const response=await this.server.request('thread/read',{threadId:id,includeTurns:true}) as Obj;
        const thread=response.thread as Obj|undefined;
        if(!thread||thread.id!==id||typeof thread.cwd!=='string'||resolve(thread.cwd)!==resolve(this.cwd)||
           (thread.status as Obj)?.type!=='idle'||!Array.isArray(thread.turns)||thread.turns.length||
           this.threadId!==id||this.turnRevision!==revision||this.nativeInputSeen||this.streaming||
           this.activeTurnId||this.children.count||!this.server.alive)throw error;
      }
      return {known:true,active:this.streaming?1:0};
    }
    const result=await this.server.request("thread/read",{threadId:this.threadId,includeTurns:true}) as Obj;
    const thread=result.thread as Obj;
    let active=this.streaming?1:0,known=(thread.status as Obj)?.type==="idle";
    for(const turn of (Array.isArray(thread.turns)?thread.turns:[]) as Obj[]){
      if(turn.status==="inProgress"){known=false;active++;}
      for(const item of (Array.isArray(turn.items)?turn.items:[]) as Obj[]){
        if(item.type==="commandExecution" && (item.status==="inProgress" || item.processId && item.exitCode==null)){known=false;active++;}
        if(item.type==="collabAgentToolCall")for(const child of Object.values((item.agentsStates??{}) as Obj))if(!["completed","shutdown"].includes(String((child as Obj)?.status))){known=false;active++;}
      }
    }
    return {known,active};
  }

  async getState(): Promise<SessionState> {
    // A turn we did not start (the VM admin's terminal on the same thread)
    // sends us no turn/completed; ask the thread itself whether it is still busy.
    if (this.activeTurnId === undefined && !this.asyncQuestion) {
      const revision = this.turnRevision;
      const result = await this.server.request("thread/read", { threadId: this.threadId, includeTurns: false },3000).catch(() => undefined) as Obj | undefined;
      const status = (result?.thread as Obj | undefined)?.status as Obj | undefined;
      if (revision === this.turnRevision && this.activeTurnId === undefined && typeof status?.type === "string") this.streaming = status.type === "active";
    }
    // A failed metadata read can be transient. A confirmed process exit cannot.
    if(!this.server.alive)throw Error('Codex exited while reading conversation state');
    return {
      isStreaming: this.streaming,
      runningSubagents: this.children.count,
      subagents: this.children.details,
      messageCount: this.messageCount,
      ...(this.sessionName === undefined ? {} : { sessionName: this.sessionName }),
    };
  }

  /**
   * Full history via the paginated `thread/turns/list` (oldest first, items
   * loaded); `thread/read {includeTurns}` still works but is deprecated.
   */
  executionIdentity() {
    return {engine: 'codex', nativeId: this.threadId, state: this.server.alive && !this.stopped ? 'connected' : 'exited'} as const;
  }
  getHistoryBinding(){return this.threadId;}
  private knownEmptyHistory(error:unknown):boolean{
    if(!this.settings.freshEmpty||this.nativeInputSeen||!(error instanceof Error))return false;
    return error.message===`thread ${this.threadId} is not materialized yet; thread/turns/list is unavailable before first user message`
      ||error.message===`invalid paginated history lineage for ${this.threadId}: missing source rollout`;
  }

  async getHistoryPage(cursor?:string,signal?:AbortSignal):Promise<import('../../../src/host/agent-adapter.js').HistoryDisplayPage>{
    const result=await this.server.request('thread/turns/list',{threadId:this.threadId,limit:5,sortDirection:'desc',itemsView:'full',...(cursor?{cursor}:{})},30_000,undefined,signal).catch((error:unknown)=>{
      if(!cursor&&this.knownEmptyHistory(error))return {data:[],nextCursor:null};
      throw error;
    }) as Obj;
    if(!Array.isArray(result.data)||(result.nextCursor!==null&&(typeof result.nextCursor!=='string'||!result.nextCursor))||cursor&&result.nextCursor===cursor)throw Error('Invalid native history page');
    const entries=projectTurns([...(result.data as Obj[])].reverse());
    return {entries,leafId:entries.at(-1)?.id??null,olderCursor:typeof result.nextCursor==='string'?result.nextCursor:null,coverage:'recent'};
  }

  async getHistory(requireComplete=false): Promise<PiHistory> {
    const turns: Obj[] = [];
    const cursors=new Set<string>(),ids=new Set<string>();
    let cursor: Json | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const result = await this.server.request("thread/turns/list", {
        threadId: this.threadId,
        limit: LIST_PAGE_SIZE,
        sortDirection: "asc",
        itemsView: "full",
        ...(cursor === undefined ? {} : { cursor }),
      }).catch((error: unknown) => {
        // A freshly started native thread has no persisted history until its
        // first user turn. Only this explicit native response means empty;
        // transport/store errors and later-page failures must still surface.
        if (page === 0 && this.knownEmptyHistory(error)) {
          return { data: [], nextCursor: null };
        }
        throw error;
      }) as Obj;
      const data = Array.isArray(result.data) ? (result.data as Obj[]) : [];
      const next = result.nextCursor;
      if(requireComplete){
        if(!Array.isArray(result.data)||next!==null&&(
          typeof next!=='string'||!next||!data.length||cursors.has(next)||page+1===MAX_LIST_PAGES))
          throw Error('Incomplete Codex handoff history');
        if(typeof next==='string')cursors.add(next);
        for(const turn of data){
          if(typeof turn.id!=='string'||!turn.id||ids.has(turn.id)||!Array.isArray(turn.items))
            throw Error('Invalid Codex handoff turn');
          ids.add(turn.id);
        }
      }
      turns.push(...data);
      if (data.length === 0 || next === null || next === undefined || next === cursor) break;
      cursor = next;
    }
    this.messageCount = countMessages(turns);
    const entries = projectTurns(turns);
    return { entries, leafId: entries.at(-1)?.id ?? null };
  }

  async rename(name: string): Promise<void> {
    await this.server.request("thread/name/set", { threadId: this.threadId, name });
    this.sessionName = name;
  }

  async getModels(): Promise<PiModels> {
    const result = await this.server.request("model/list", {},10000) as Obj;
    const models=filterProtectedCodexModels(codexModelChoices(result,this.model,this.effort),this.settings.allowedModels);
    return {...models,speed:{mode:this.speed,fastAvailable:models.models.some(m=>m.id===models.current?.id&&m.fastMode===true)},context:{preset:this.preset,limit:this.preset==='272k'?272000:500000}};
  }

  async setModel(_provider: string, id: string): Promise<void> {
    if(this.settings.foregroundContext && (_provider !== 'codex' || this.streaming ||
        !(await this.getModels()).models.some(model=>model.id === id && model.provider === _provider)))
      throw Error('Restricted Chat model unavailable');
    if(this.settings.allowedModels&&!this.settings.allowedModels.includes(id))throw Error('This model is not enrolled in the protected provider transport');
    // Applied as an override on the next turn; Codex has no per-thread setter.
    await this.updatePreferences({model:id});
    if(this.settings.updateClient){
      const revision=++this.coffeeRevision;
      this.settings.updateClient({ready:this.coffeeReady,images:false});
      const images=await coffeeModelImages(this.server,this.model);
      if(revision===this.coffeeRevision&&!this.stopped&&this.server.alive)this.settings.updateClient({ready:this.coffeeReady,images:this.coffeeReady&&images});
    }
  }

  async setSpeed(mode:CodexSpeed):Promise<void>{
    if(mode!=='standard'&&mode!=='fast')throw new Error('Invalid Codex speed');
    await this.updatePreferences({speed:mode});
  }

  private updatePreferences(change:{model?:string;reasoningEffort?:string;speed?:CodexSpeed;planMode?:boolean}):Promise<void>{
    const write=this.preferenceWrites.then(async()=>{
      const next={planMode:this.planMode,mishuRole:this.settings.mishuRoleApplied===true,preset:this.preset,speed:this.speed,model:this.model,reasoningEffort:this.effort,emptyContext:Boolean(this.settings.freshEmpty&&!this.nativeInputSeen),...change};
      if(next.speed==='fast'&&(change.speed!==undefined||change.model!==undefined)){
        const models=codexModelChoices(await this.server.request('model/list',{},10000) as Obj,next.model,next.reasoningEffort);
        if(!models.models.some(m=>m.id===models.current?.id&&m.fastMode===true))throw new Error('This model does not advertise Fast mode; choose 1x first');
      }
      await this.settings.savePreferences(this.threadId,next);
      this.model=next.model;this.effort=next.reasoningEffort;this.speed=next.speed;this.planMode=next.planMode;
    });
    this.preferenceWrites=write.catch(()=>undefined);return write;
  }

  async setContextPreset(preset:ContextPreset):Promise<void>{
    if(preset===this.preset)return;
    if((await this.getState()).isStreaming)throw new Error('Wait for the current turn before changing context');
    await this.preferenceWrites;
    const oldId=this.threadId;
    // Presence alone decides resume vs start. A full replay here used to
    // re-read hundreds of MiB just after a successful Fork snapshot.
    const page=await this.server.request('thread/turns/list',{threadId:oldId,limit:1,sortDirection:'desc',itemsView:'summary'}).catch((error:unknown)=>{
      if(this.knownEmptyHistory(error))return {data:[]};
      throw error;
    }) as Obj;
    if(!Array.isArray(page?.data)||(!page.data.length&&page.nextCursor!=null))throw Error('Invalid native history page');
    const hasTurns=page.data.length>0;
    const config={...nativeThreadConfig(preset),...this.settings.preparationConfig,...(this.effort?{model_reasoning_effort:this.effort}:{})};
    const common={...(this.settings.developerInstructions===undefined?{}:{developerInstructions:this.settings.developerInstructions}),cwd:this.cwd,model:this.model??null,serviceTier:this.speed==='fast'?'fast':'default',approvalPolicy:this.settings.approvalPolicy,config,...(this.settings.sandbox?{sandbox:this.settings.sandbox}:{})};
    // Native resume ignores changed config on a subscribed thread. Release only
    // this idle thread; no model turn is replayed and other threads keep running.
    let response:Obj;
    if(hasTurns){
      await this.server.request('thread/unsubscribe',{threadId:oldId});
      try{response=await this.server.request('thread/resume',{...common,excludeTurns:true,threadId:oldId}) as Obj;}
      catch(error){await this.server.request('thread/resume',{...common,excludeTurns:true,threadId:oldId,config:{...config,...nativeThreadConfig(this.preset)}}).catch(()=>undefined);throw error;}
    }else{response=await this.server.request('thread/start',{...common,}) as Obj;}
    const thread=response.thread as Obj;
    const id=String(thread.id);
    if(id!==oldId){await this.settings.rebind(id);await this.server.request('thread/unsubscribe',{threadId:oldId});this.unsubscribe();this.children.reset();this.threadId=id;this.observeGoal(null);
      this.settings.freshEmpty=!hasTurns;
      this.unsubscribe=this.server.subscribe(id,{children:this.children,notification:(method,params)=>this.onNotification(method,params),request:request=>this.onServerRequest(request),exit:()=>this.onServerExit()});}
    await this.settings.savePreferences(id,{planMode:this.planMode,mishuRole:this.settings.mishuRoleApplied===true,preset,speed:this.speed,model:this.model,reasoningEffort:this.effort,emptyContext:Boolean(this.settings.freshEmpty&&!this.nativeInputSeen)});this.preset=preset;this.tokenUsage=undefined;
    this.absorbThread(thread);
    if(id!==oldId&&!hasTurns&&!this.nativeInputSeen&&UUID_LIKE.test(id))await this.settings.codexBound?.(id,oldId);
    await this.checkCoffeeClient();
  }

  async setThinkingLevel(level: string): Promise<void> {
    await this.updatePreferences({reasoningEffort:level});
  }

  async runCommand(name:string,args:string){
    if(name==='plan'){
      if(args!=='status'&&(this.streaming||this.asyncQuestion))throw Error('Wait for the current turn before changing Plan mode');
      if(args&&!['on','off','status'].includes(args))throw Error('Use /plan, /plan on, /plan off, or /plan status');
      if(args!=='status')await this.updatePreferences({planMode:args!=='off'});
      return {mode:this.planMode?'plan':'default',appliesTo:'next turn',persisted:true};
    }
    const revision=this.goalRevision;
    const result=await codexNativeCommand(this.server,this.threadId,this.cwd,name,args);
    if(name!=='goal')return result;
    // A notification received during this request is newer than its snapshot.
    if(revision===this.goalRevision)this.observeGoal((result as Obj).goal);
    if(this.goal===undefined)throw Error('Native goal state is unavailable');
    return {goal:this.goal};
  }

  private observeGoal(value:unknown){
    const goal=codexGoal(value);
    if(goal?.status!=='active')this.goalIdentity=undefined;
    else if(!this.goalIdentity||goal.objective!==this.goal?.objective)this.goalIdentity=Symbol();
    this.goalRevision++;this.goal=goal;
    this.emit({type:'goal_updated',goal:goal as unknown as Json});
  }

  async getCommands(): Promise<CommandInfo[]> {
    return codexCommands(this.server,this.cwd);
  }

  async getExtensions(): Promise<ExtensionInfo[]> {
    return [{ name: "codex app-server", kind: "extension", origin: "package", commands: [] }];
  }

  async getStats(): Promise<SessionStats> {
    const total = (this.tokenUsage?.total ?? {}) as Obj;
    const num = (value: Json | undefined) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    const contextWindow = this.tokenUsage?.modelContextWindow;
    const last = (this.tokenUsage?.last ?? {}) as Obj;
    const used = num(last.totalTokens);
    const rateLimits = await this.readRateLimits?.();
    return {
      userMessages: Math.ceil(this.messageCount / 2),
      assistantMessages: Math.floor(this.messageCount / 2),
      toolCalls: 0,
      tokens: {
        input: num(total.inputTokens),
        output: num(total.outputTokens),
        cacheRead: num(total.cachedInputTokens),
        cacheWrite: num(total.cacheWriteInputTokens),
        total: num(total.totalTokens),
      },
      cost: 0,
      ...(typeof contextWindow === "number" && contextWindow > 0
        ? { contextUsage: { tokens: used, contextWindow, percent: Math.round((used / contextWindow) * 1000) / 10 } }
        : {}),
      ...(rateLimits === undefined ? {} : { rateLimits }),
    };
  }

  async compact(): Promise<void> {
    if(this.compactionPending)throw new Error('Codex compaction already running');
    const completion=new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>this.finishCompaction(new Error('Codex compaction outcome is still unknown; inspect the native task before retrying')),300000);
      this.compactionPending={resolve,reject,timer,observed:false};
    });
    void completion.catch(()=>undefined);
    try{await this.server.request("thread/compact/start", { threadId: this.threadId });}
    catch(error){this.finishCompaction(error instanceof Error?error:new Error('Compaction request failed'));}
    await completion;
  }

  private finishCompaction(error?:Error):void{
    const pending=this.compactionPending;if(!pending)return;this.compactionPending=undefined;clearTimeout(pending.timer);
    if(error)pending.reject(error);else pending.resolve();
  }

  async respondUi(response: UiResponse): Promise<void> {
    if(await this.questions.answer(response))return;
    const pending = this.pendingApprovals.get(response.id);
    if (!pending) return;
    this.pendingApprovals.delete(response.id);
    const approved = response.confirmed === true && response.cancelled !== true;
    this.server.respond(pending.id, { decision: decisionFor(pending.method, approved) });
  }

  async stop(): Promise<void> {
    this.finishCompaction(new Error('Codex stopped before compaction completed'));
    this.asyncQuestion?.reject(new Error('Codex stopped while awaiting an answer'));this.asyncQuestion=undefined;
    this.questions.clear();
    if (this.stopped) return;
    this.stopped = true;
    this.starting?.stopWhenKnown?.();
    this.starting=undefined;
    this.unsubscribe();
    // Decline whatever Codex is still waiting on so its turn can end.
    for (const pending of this.pendingApprovals.values()) {
      this.server.respond(pending.id, { decision: decisionFor(pending.method, false) });
    }
    this.pendingApprovals.clear();
    if (this.server.alive) {
      await this.server.request("thread/unsubscribe", { threadId: this.threadId },3000).catch(() => undefined);
    }
    this.onStop?.();
  }

  // ---- Codex → Pi event translation -----------------------------------

  private onNotification(method: string, params: Obj): void {
    this.children.parent(method, params, this.threadId);
    switch (method) {
      case 'thread/goal/updated':
      case 'thread/goal/cleared': {
        if(params.threadId!==this.threadId)return;
        try{this.observeGoal(method==='thread/goal/cleared'?null:params.goal);}
        catch{this.goalRevision++;this.goal=undefined;this.goalIdentity=undefined;this.emit({type:'goal_unavailable'});}
        return;
      }
      case "turn/started": {
        const turn = params.turn as Obj | undefined;
        if(typeof turn?.id!=='string'||!/^[a-zA-Z0-9._:-]{1,128}$/.test(turn.id))return;
        if(this.observedTurns.has(turn.id)||this.activeTurnId&&this.activeTurnId!==turn.id)return;
        this.observedTurns.add(turn.id);
        this.bindTurn(turn.id);
        this.turnRevision++;
        this.goalStarted?.(turn.id);
        this.streaming = true;
        this.emit({ type: "agent_start" },this.nativeRun);
        return;
      }
      case "item/agentMessage/delta":
        if (typeof params.itemId === "string") this.streamedItems.add(params.itemId);
        this.emit({ type: "message_update", id: params.itemId, assistantMessageEvent: { type: "text_delta", delta: String(params.delta ?? "") } });
        return;
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta":
        this.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: String(params.delta ?? "") } });
        return;
      case "item/commandExecution/outputDelta": {
        const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
        if (itemId === undefined) return;
        const text = (this.toolOutput.get(itemId) ?? "") + String(params.delta ?? "");
        this.toolOutput.set(itemId, text);
        this.emit({
          type: "tool_execution_update",
          toolCallId: itemId,
          toolName: this.toolNames.get(itemId) ?? "bash",
          partialResult: { content: [{ type: "text", text }] },
        });
        return;
      }
      case "turn/diff/updated":
        // The turn's cumulative unified diff: what this run has changed so far.
        this.emit({ type: "turn_diff", diff: typeof params.diff === "string" ? params.diff : "" });
        return;
      case "item/started":
        this.onItemStarted(params.item as Obj);
        return;
      case "item/completed":
        const completed=params.item as Obj|undefined;
        // Explicit terminal answers wait for turn outcome in tracking only.
        // Unknown phases and asynchronous user questions retain live compatibility.
        if(completed?.type==='agentMessage'&&typeof params.turnId==='string'&&typeof completed.id==='string'&&typeof completed.text==='string')this.tracking.message(params.turnId,completed.id,completed.text,completed.phase==='final_answer'&&completed.delivery!=='async');
        this.onItemCompleted(params.item as Obj);
        return;
      case "thread/tokenUsage/updated":
        this.tokenUsage = params.tokenUsage as Obj;
        return;
      case "thread/name/updated":
        if (typeof params.threadName === "string") this.sessionName = params.threadName;
        return;
      case "error": {
        const error = params.error as Obj | undefined;
        const message = typeof error?.message === "string" ? error.message : "Codex error";
        if (params.willRetry === true) {
          const match = /(\d+)\s*\/\s*(\d+)/.exec(message);
          this.emit({ type: "auto_retry_start", attempt: match ? Number(match[1]) : 1, maxAttempts: match ? Number(match[2]) : 1 });
        }
        return;
      }
      case "turn/completed": {
        const turn = params.turn as Obj | undefined;
        if (this.activeTurnId && turn?.id !== this.activeTurnId) return;
        if(!this.activeTurnId&&!this.compactionPending)return;
        const run=this.nativeRun;
        if(run)this.observedTurns.add(run.id);
        this.interrupting=undefined;
        this.turnRevision++;
        if(this.asyncQuestion&&!this.asyncQuestion.resuming&&turn?.status!=='failed'){
          this.nativeRun=undefined;this.asyncQuestion.paused=true;this.asyncQuestion.resolve();
          this.streamedItems.clear();this.toolNames.clear();this.toolOutput.clear();
          return; // A native pause is still an unanswered Host run, not completion.
        }
        if(this.asyncQuestion&&!this.asyncQuestion.resuming){
          this.asyncQuestion.reject(new Error('Codex failed before the question could be paused'));
          this.asyncQuestion=undefined;this.questions.clear();
        }
        this.tracking.finish(typeof turn?.id==='string'?turn.id:undefined,String(turn?.status??'unknown'));
        if(this.compactionPending)this.finishCompaction(turn?.status==='completed'&&this.compactionPending.observed?undefined:new Error('Codex compaction did not complete successfully'));
        if (turn?.status === "failed") {
          const error = turn.error as Obj | null | undefined;
          const message = typeof error?.message === "string" ? error.message : "Codex turn failed";
          const details = typeof error?.additionalDetails === "string" && error.additionalDetails.length > 0 ? ` (${error.additionalDetails})` : "";
          this.emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: `${message}${details}` } });
        }
        this.nativeRun = undefined;
        this.streaming = false;
        this.streamedItems.clear();
        this.toolNames.clear();
        this.toolOutput.clear();
        this.emit({ type: "agent_settled", aborted:turn?.status==="interrupted" },run);
        const next = this.followUps.shift();
        if (next) {
          this.emit({ type: "queue_update", steering: [], followUp: this.followUps.map((item) => item.text) });
          void this.prompt(next.text, next.images).catch((error) => {
            this.emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: error instanceof Error ? error.message : String(error) } });
          });
        }
        return;
      }
      default:
        return;
    }
  }

  private onItemStarted(item: Obj | undefined): void {
    if (!item || typeof item.type !== "string" || typeof item.id !== "string") return;
    this.pauseForAsyncQuestion(item);
    const tool = toolCallOf(item);
    if (!tool) return;
    this.toolNames.set(item.id, tool.name);
    this.emit({ type: "tool_execution_start", toolCallId: item.id, toolName: tool.name, args: tool.args });
  }

  private onItemCompleted(item: Obj | undefined): void {
    if(item)this.pauseForAsyncQuestion(item);
    if (!item || typeof item.type !== "string" || typeof item.id !== "string") return;
    switch (item.type) {
      case "userMessage":
        this.messageCount += 1;
        for (const entry of projectTurns([{ items: [item] }])) this.emit({ type: "sync_entity", entry });
        return;
      case "agentMessage": {
        const text = typeof item.text === "string" ? item.text : "";
        // Older servers (or opted-out deltas) deliver the message only here.
        if (!this.streamedItems.has(item.id) && text.length > 0) {
          this.emit({ type: "message_update", id: item.id, assistantMessageEvent: { type: "text_delta", delta: text } });
        }
        this.streamedItems.delete(item.id);
        this.messageCount += 1;
        this.emit({ type: "message_end", id: item.id, text, message: { role: "assistant" } });
        return;
      }
      case 'imageGeneration':
      case 'extension': {
        for(const entry of projectTurns([{items:[item]}])){
          if(entry.kind!=='assistant')continue;
          this.messageCount++;
          this.emit({type:'message_update',id:entry.id,assistantMessageEvent:{type:'text_delta',delta:entry.text}});
          this.emit({type:'message_end',id:entry.id,text:entry.text,message:{role:'assistant'}});
        }
        return;
      }
      case "plan": {
        const text = typeof item.text === "string" ? item.text : "";
        for (const entry of projectTurns([{ items: [item] }])) this.emit({ type: "sync_entity", entry });
        if (text.trim().length > 0) this.emit({ type: "message_end", message: { role: "custom", display: true, content: [{ type: "text", text }] } });
        return;
      }
      case "contextCompaction":
        for (const entry of projectTurns([{ items: [item] }])) this.emit({ type: "sync_entity", entry });
        if(this.compactionPending)this.compactionPending.observed=true;
        // Native item completion is the result; Codex does not expose a Pi summary.
        this.emit({ type: "compaction_end", result: { native: true } });
        return;
      default: {
        const tool = toolCallOf(item);
        if (!tool) return;
        if (!this.toolNames.has(item.id)) {
          this.emit({ type: "tool_execution_start", toolCallId: item.id, toolName: tool.name, args: tool.args });
        }
        this.toolNames.delete(item.id);
        this.toolOutput.delete(item.id);
        const outcome = toolResultOf(item);
        this.emit({ type: "tool_execution_end", toolCallId: item.id, toolName: tool.name, result: outcome.result, isError: outcome.isError });
      }
    }
  }

  private onServerRequest(request: PendingServerRequest): boolean {
    const params = request.params;
    let title: string;
    let message: string;
    switch (request.method) {
      case "item/tool/requestUserInput":
        this.questions.ask(Array.isArray(params.questions)?params.questions:[],(answers)=>this.server.respond(request.id,{answers:Object.fromEntries(Object.entries(answers).map(([id,answer])=>[id,{answers:[answer]}]))}));
        return true;
      case "item/commandExecution/requestApproval":
      case "execCommandApproval": {
        const command = typeof params.command === "string" ? params.command : Array.isArray(params.command) ? (params.command as Json[]).map(String).join(" ") : "";
        title = "Codex 请求执行命令";
        message = [command.length > 0 ? `$ ${command}` : "", typeof params.reason === "string" ? params.reason : ""].filter((part) => part.length > 0).join("\n");
        break;
      }
      case "item/fileChange/requestApproval":
      case "applyPatchApproval": {
        title = "Codex 请求修改文件";
        const reason = typeof params.reason === "string" ? params.reason : "";
        const grant = typeof params.grantRoot === "string" ? `写入目录：${params.grantRoot}` : "";
        message = [reason, grant].filter((part) => part.length > 0).join("\n") || "允许 Codex 应用这次修改？";
        break;
      }
      case "item/permissions/requestApproval":
        title = "Codex 请求额外权限";
        message = typeof params.reason === "string" ? params.reason : JSON.stringify(params.permissions ?? params).slice(0, 2000);
        break;
      default:
        return false;
    }
    const id = `codex-${String(request.id)}`;
    this.pendingApprovals.set(id, request);
    this.emit({ type: "extension_ui_request", id, method: "confirm", title, message });
    return true;
  }

  private onServerExit(): void {
    this.starting?.stopWhenKnown?.();
    this.starting=undefined;
    this.interrupting=undefined;
    this.children.reset();
    this.tracking.lost();
    this.asyncQuestion?.reject(new Error('Codex exited while awaiting an answer'));this.asyncQuestion=undefined;
    this.finishCompaction(new Error("Codex app-server exited during compaction"));
    this.questions.clear();
    if (this.stopped) return;
    this.pendingApprovals.clear();
    this.followUps.length=0;
    const running=this.streaming;
    this.streaming=false;
    this.nativeRun=undefined;
    // An idle process exit invalidates the transport, not the previous receipt.
    // A busy exit cannot prove successful completion or authorize a replay.
    this.emit({type:running?'run_interrupted':'agent_process_exit'});
  }

  /** Older model histories can still call the native fire-and-forget question
   * tool. Keep its structured question visible and pause its turn before waiting
   * for an explicit reply; never interpret the native accepted result as input. */
  private pauseForAsyncQuestion(item:Obj):void {
    if(item.type!=='agentMessage'||item.delivery!=='async'||!Array.isArray(item.questions)||!item.questions.length||typeof item.id!=='string'||this.asyncQuestionItems.has(item.id))return;
    const questions=(item.questions as Obj[]).map((q,index)=>({id:item.id+':'+index,question:String(q.title??''),callId:item.id,index,
      options:Array.isArray(q.options)?q.options.map(label=>({label:String(label),description:''})):[]}));
    this.asyncQuestionItems.add(item.id);
    while(this.asyncQuestionItems.size>64)this.asyncQuestionItems.delete(this.asyncQuestionItems.values().next().value!);
    if(this.asyncQuestion){this.asyncQuestion.questions.push(...questions);return;}
    let resolve!:()=>void,reject!:(error:Error)=>void;
    const ready=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});void ready.catch(()=>undefined);
    const gate={questions,ready,resolve,reject,paused:false,resuming:false};this.asyncQuestion=gate;this.streaming=true;
    // Collect all items already in flight before showing a dialog. An early
    // answer cannot race another question arriving before native settlement.
    void ready.then(()=>{if(this.asyncQuestion!==gate)return;this.questions.ask(questions,async(answers,cancelled)=>{
      if(cancelled){await this.abort();return;}
      await ready;
      const replies=questions.map(q=>({questionItemId:JSON.stringify(['request_user_input_async',q.callId,q.index]),question:q.question,answer:answers[q.id]}));
      gate.resuming=true;
      try{await this.prompt('<send_user_message_question_reply>\n'+JSON.stringify(replies)+'\n</send_user_message_question_reply>');this.asyncQuestion=undefined;}
      catch(error){gate.resuming=false;throw error;}
    });},()=>undefined);
    if(this.activeTurnId===undefined){gate.paused=true;resolve();return;}
    void this.interruptTurn(this.threadId,this.activeTurnId).catch(error=>{
      if(gate.paused)return;
      reject(error);this.emit({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'Could not pause Codex for the question; stop the task before answering.'}});
    });
  }
}

/**
 * Approval answers differ between the current requestApproval requests
 * and the legacy execCommandApproval / applyPatchApproval ones.
 */
function decisionFor(method: string, approved: boolean): string {
  const legacy = method === "execCommandApproval" || method === "applyPatchApproval";
  if (legacy) return approved ? "approved" : "denied";
  return approved ? "accept" : "decline";
}

/**
 * `account/rateLimits/read` shape → protocol shape. Windows are classified by
 * length (300 min ≈ 5h, 10080 = weekly), not by the primary/secondary slot
 * names, which Codex does not guarantee.
 */
export function parseRateLimits(raw: Json | undefined): RateLimits | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Obj;
  const windows = [obj.primary, obj.secondary]
    .map(parseWindow)
    .filter((window): window is RateLimitWindow => window !== undefined);
  if (windows.length === 0) return undefined;
  const fiveHour = windows.find((window) => window.windowMinutes <= 24 * 60);
  const weekly = windows.find((window) => window.windowMinutes > 24 * 60);
  return {
    ...(fiveHour === undefined ? {} : { fiveHour }),
    ...(weekly === undefined ? {} : { weekly }),
    ...(typeof obj.planType === "string" ? { plan: obj.planType } : {}),
  };
}

function parseWindow(raw: Json | undefined): RateLimitWindow | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Obj;
  if (typeof obj.usedPercent !== "number" || typeof obj.windowDurationMins !== "number") return undefined;
  return {
    usedPercent: obj.usedPercent,
    windowMinutes: obj.windowDurationMins,
    resetsAt: typeof obj.resetsAt === "number" ? new Date(obj.resetsAt * 1000).toISOString() : null,
  };
}

function codexModelChoices(result:Obj,configuredModel?:string,configuredEffort?:string):PiModels {
    const data = Array.isArray(result.data) ? (result.data as Obj[]) : [];
    // The configured model wins even when the catalog does not list it (custom provider);
    // only an unconfigured session falls back to Codex's default.
    const current = configuredModel === undefined
      ? data.find((model) => model.isDefault === true)
      : data.find((model) => model.model === configuredModel || model.id === configuredModel);
    const efforts = (model: Obj | undefined) => Array.isArray(model?.supportedReasoningEfforts)
      ? (model!.supportedReasoningEfforts as Obj[]).map((option) => String(option.reasoningEffort))
      : [];
    const currentId = typeof current?.model === "string" ? current.model : configuredModel;
    const levels = efforts(current);
    const level = configuredEffort ?? (typeof current?.defaultReasoningEffort === "string" ? current.defaultReasoningEffort : levels[0] ?? "medium");
    const retired = (id: unknown) => typeof id === 'string' && /^gpt-5\.6(?:-|$)/.test(id);
    const choices: PiModels["models"] = data.filter((model) => model.hidden !== true && !retired(model.model ?? model.id)).map((model) => ({
      provider: "codex",
      id: String(model.model ?? model.id),
      thinkingLevels: efforts(model),
      fastMode:Array.isArray(model.serviceTiers)
        ? (model.serviceTiers as Obj[]).some(t=>t?.id==='fast'||t?.id==='priority')
        : Array.isArray(model.additionalSpeedTiers)&&(model.additionalSpeedTiers as unknown[]).some(t=>t==='fast'||t==='priority'),
      ...(typeof model.defaultReasoningEffort === "string" ? {defaultThinkingLevel:model.defaultReasoningEffort} : {}),
      ...(efforts(model).length > 0 ? { reasoning: true } : {}),
    }));
    // A custom model_provider (config.toml) can name models the built-in
    // catalog does not know; the configured one must still be selectable.
    if (currentId !== undefined && !retired(currentId) && !choices.some((choice) => choice.id === currentId)) choices.unshift({ provider: "codex", id: currentId });
    return {
      models: choices,
      current: currentId === undefined ? null : { provider: "codex", id: currentId },
      thinkingLevel: level,
      thinkingLevels: levels,
    };
}

function filterProtectedCodexModels(models:PiModels,allowed?:readonly string[]):PiModels{if(!allowed)return models;return {...models,models:models.models.filter(model=>allowed.includes(model.id)),current:models.current&&allowed.includes(models.current.id)?models.current:null};}
