import type {
  AgentEngine,
  CommandInfo,
  ExtensionInfo,
  HistoryEntry,
  ImageInput,
  JsonValue,
  ModelChoice,
  SessionState,
  SessionStats,
  SessionSummary,
  UiResponse,
} from "../shared/protocol.js";

export interface EngineAvailability {
  id: AgentEngine;
  name: string;
  available: boolean;
  reason?: string;
  reasonCode?: 'source_group_lock_changed' | 'native_prepare_failed' | 'native_executable_missing'
    | 'native_executable_denied' | 'native_probe_timeout' | 'native_probe_failed' | 'native_version_unsupported';
  version?: string;
  modelCatalog?: boolean;
  authentication?: "configured" | "required" | "unknown";
  status?: "ready" | "not_configured" | "login_required" | "unsupported" | "unverified" | "unavailable";
  checkedAt?: string;
}

import {builtinIds,builtinNames} from '../../plugin/agents/builtins.js';

export const PI_ONLY_ENGINES:EngineAvailability[]=builtinIds.map(id=>({
  id,name:builtinNames[id],available:id==='pi',...(id==='pi'?{}:{reason:'Not configured on this Host'})
}));

export interface AgentHistory {
  entries: HistoryEntry[];
  leafId: string | null;
}

export interface HistoryDisplayPage extends AgentHistory { olderCursor:string|null; coverage:"recent"; }

/** A read-only native-source audit. Unknown history must never replace a good index. */
export interface AgentUsageRecord {callId:string;model:string;at:string;purpose:"foreground"|"report"|"memory"|"context";source:"native-log"|"native-event";input?:number;output?:number;cacheRead?:number;cacheWrite?:number;status?:string;inputIncludesCache?:boolean}

export interface AgentHistoryRead {
  /** Last model selection on this branch, observed without opening a runtime. */
  currentModel?: { provider: string; id: string };
  /** Native call/message identities, never projected positional display IDs. */
  usage?: AgentUsageRecord[];
  history: AgentHistory;
  binding: string;
  sourceGeneration: string;
  sourceFreshness: "current" | "unknown";
  checkedAt: string;
}

/** A conversation known to the durable session store; `running` is added by the Host. */
export type AgentSessionListing = Omit<SessionSummary, "running">;

/**
 * The engine-neutral seam consumed by the Host. Engine protocols and native
 * history stay inside the selected Adapter.
 */
export interface AgentModels {
  context?: import("../shared/protocol.js").ContextSettings;
  speed?: import("../shared/protocol.js").SpeedSettings;
  models: ModelChoice[];
  current: { provider: string; id: string; source?: "native" | "relay" } | null;
  thinkingLevel: string;
  thinkingLevels: string[];
}

/** Evidence returned by a native prompt RPC. A successful void return carries no native ID. */
export interface NativePromptAcceptance { nativeRunId: string }

/** Private lifecycle evidence. Only the installed adapter can attest to a
 * continuation of the same goal. Never project it into Web events or history. */
export interface NativeRun {
  id:string;
  source:'delivery'|'goal'|'resume'|'external';
  goal?:symbol;
}

export type GoalCapability = 'single'|'goal'|'conflict'|'unavailable';
/** Issued only by Host queue admission. Recheck immediately before each mutation. */
export interface NativeGoal {
  operationId:string;
  binding:string;
  objective:string;
  prompt:string;
  authorize():Promise<void>;
}

export interface AgentSession {
  /** A status-only Work client can acquire its normal tools on a fresh native connection. */
  toolsRestored?():boolean;
  /** Pinned implementation chosen by the resident, never supplied by the browser. */
  executorVersion?:string;
  executorDigest?:string;
  /** Private launch evidence. Never accepted from an operator or a tool. */
  matchesExecutor?(release:import('./executor-handoff.js').ExecutorRelease):Promise<boolean>;
  /** Passive evidence from the already opened native transport. */
  executionIdentity?(): {engine: 'pi' | 'codex'; nativeId?: string; state: 'connected' | 'unknown' | 'exited'};
  /** Inspect an already connected session without sending a prompt. */
  goalCapability?():Promise<GoalCapability>;
  /** Return evidence for the first actual run, never just a command disposition. */
  startGoal?(goal:NativeGoal):Promise<NativePromptAcceptance>;
  /** Reads already observed live evidence without starting or querying a native runtime. */
  readRunEvidence?(runId?:string):AgentRunEvidence|Promise<AgentRunEvidence>;
  /** Passive, bounded evidence only. Omission or unknown blocks a read-only
   * handoff probe. Never use this in place of a real writer check. */
  probeBackgroundState?(): {known:boolean;active:number};
  backgroundState?(): Promise<{known:boolean;active:number}>;
  /** Stable opt-in instruction slot; never appends another historical message. */
  setTurnInstructions?(instructions:string|undefined):Promise<void>;
  /** Host-only ancestry check. Never expose the process ID to the browser. */
  administratorTestPid?():number|undefined;
  /** Input facts are out of band and are not a grant or a speech profile. */
  promptWithContext?(text:string,images:ImageInput[]|undefined,context:import('./input-context.js').InputContext):Promise<void|NativePromptAcceptance>;
  prompt(text: string, images?: ImageInput[], correlation?:{runId:string}): Promise<void | NativePromptAcceptance>;
  /** Interrupt a running turn after its current tool calls. */
  steer(text: string, images?: ImageInput[]): Promise<void>;
  /** Queue a message for after the current run finishes. */
  validateFollowUp?(text:string):Promise<void>;
  followUp(text: string, images?: ImageInput[]): Promise<void>;
  abort(): Promise<void>;
  getState(): Promise<SessionState>;
  /** Completed conversation entries from the durable session, display-ready. */
  getHistory(): Promise<AgentHistory>;
  /** One native display window; requires getHistoryBinding; never a complete export. */
  getHistoryPage?(cursor?:string,signal?:AbortSignal):Promise<HistoryDisplayPage>;
  getHistoryBinding?():string;
  rename(name: string): Promise<void>;
  getModels(): Promise<AgentModels>;
  setModel(provider: string, id: string): Promise<void>;
  setThinkingLevel(level: string): Promise<void>;
  setSpeed?(mode: import("../shared/protocol.js").CodexSpeed): Promise<void>;
  setContextPreset?(preset: import("../shared/protocol.js").ContextPreset): Promise<void>;
  getCommands(): Promise<CommandInfo[]>;
  runCommand?(name:string,args:string):Promise<unknown>;
  /** Extensions exposed by the selected engine (Pi only in this release). */
  getExtensions(): Promise<ExtensionInfo[]>;
  getStats(): Promise<SessionStats>;
  compact(): Promise<void>;
  /** Answer a blocking extension dialog (select / confirm / input / editor). */
  respondUi(response: UiResponse): Promise<void>;
  onEvent(listener: (event: unknown, run?:NativeRun) => void): () => void;
  stop(): Promise<void>;
}

export interface AgentRunEvidence {
 capabilities?:{online:'supported'|'unavailable';restartRecovery:'supported'|'unknown';passiveHistory:'supported'|'unknown';detachedWriters:'supported'|'unknown'};
 identity?:'native-run'|'host-invocation';referenceKind?:'native-message'|'host-live-receipt';
 supported:boolean;freshness:'current'|'unknown';runId?:string;binding?:string;watermark?:string;
 state:'running'|'reply-available'|'incomplete'|'uncertain';
 entries?:{id:string;revision:string;text:string;truncated?:boolean}[];reason?:string;
}

export interface AgentSessionFactory {
  administratorTestCodex?():ReturnType<typeof import('./administrator-test.js').testCodexRuntime>;
  /** An isolated Chat store, never a project runtime. Only Host-owned paths and capabilities. */
  isolatedChat?(root:string, runtime?:{extensions:string[];env:Record<string,string>}): {
    open(id:string, options:{requireExisting:boolean}):Promise<AgentSession>;
    read(id:string):Promise<AgentHistoryRead>;
  };
  /** Restricted native thread, no project context or model-callable Host tools. */
  restrictedChat?(root:string): {
    open(id:string, options: {model?:string; nativeId?:string; context(text:string):Promise<string>})
      :Promise<{session:AgentSession; nativeId:string}>;
    read(nativeId:string):Promise<AgentHistoryRead>;
  };
  /** Materialize a task-owned native output; returns a path inside task data, never an arbitrary native file. */
  resolveArtifact?(sessionId:string,path:string):Promise<string|undefined>;
  /** Isolated native candidate extraction; never writes the source thread or enables tools. */
  extractMemory?(id:string,input:{sessionFile:string;prompt:string;provider:string;model:string;signal:AbortSignal}):Promise<import('./pi-memory-runner.js').MemoryExtractionOutput>;
  mishuSourceCapabilities?(id:string):Promise<import("./mishu-source.js").MishuSourceCapabilities>;
  contextResetEngines?():AgentEngine[];
  /** True only when prompt correlation is persisted and passively recoverable. */
  supportsDispatchCorrelation?(sessionId:string):Promise<boolean>;
  /** A correlated prompt with a Host-enforced, tool-free target turn. */
  supportsReadOnlyInquiry?(sessionId:string):Promise<boolean>;
 /** Passive exact native run audit; never starts a runtime or replays work. */
 readRunEvidence?(sessionId:string,runId?:string):Promise<AgentRunEvidence>;
  inspectForkSource?(id:string):Promise<{history:AgentHistory;settings:import('./fork.js').ForkSettings;title?:string;binding:string}>;
  forkModes?(engine:AgentEngine):import('./fork.js').ForkMode[];
  forkConversation?(sourceId:string,targetId:string,mode:import('./fork.js').ForkMode,history:AgentHistory,control?:import('./fork.js').ForkPreparationControl):Promise<void>;
  resetNative?(sourceNativeId:string,options:{sessionId:string;cwd:string;workspaceSessionId:string}):Promise<AgentSession>;
  prepareContextReset?(id:string,operation:{id:string;expectedNativeId:string;title:string},settings:AgentModels):Promise<{session:AgentSession;commit():Promise<void>;rollback():Promise<void>}>;
  forkNative?(sourceNativeId:string,options:{sessionId:string;cwd:string;sourceCwd:string}):Promise<AgentSession>;
  /** Called after verified-idle sessions are released, before re-opening with changed credentials. */
  resetTaskRuntime?(id:string):Promise<void>;
  prepareExecutorAdmission?(release:import('./executor-handoff.js').ExecutorRelease):Promise<()=>void>;
  executorAdmission?(engine:'pi'|'codex'):string|undefined;
  restoreExecutor?(binding:import('./executor-handoff.js').HandoffBinding,release:import('./executor-handoff.js').ExecutorRelease,
    sourceDigest:string):Promise<()=>void>;
  prepareExecutor?(target:import('./executor-handoff.js').HandoffTarget, release:import('./executor-handoff.js').ExecutorRelease,
    fallback?:import('./executor-handoff.js').ExecutorRelease):
    Promise<import('./executor-handoff.js').ExecutorReplacement>;
  /** Read durable native history without starting/resuming a runtime or changing native state. */
  readHistory?(sessionId: string): Promise<AgentHistoryRead>;
  prepareTakeover?(id:string, operation:import("./takeover.js").TakeoverState, history:AgentHistory):Promise<{session:AgentSession;commit():Promise<void>;rollback():Promise<void>}>;
  prepareHandoff?(id:string,source:AgentSession,signal:AbortSignal):Promise<{session:AgentSession;commit():Promise<void>;rollback():Promise<void>}>;
  /** Begin shutdown by cancelling takeover preparation; source sessions remain recoverable until closed. */
  cancelTakeovers?(): Promise<void>;
  close?(): Promise<void>;
  capabilities?(id:string):Promise<import("../shared/protocol.js").AgentCapabilities>;
  engineObservations?():EngineAvailability[];
  engineDirectory?():Array<{id:AgentEngine;name:string;chat:boolean;enabled:boolean;commandCatalog:boolean;capabilities?:import('../shared/protocol.js').AgentCapabilities}>;
  engines?(): Promise<EngineAvailability[]>;
  engineAvailability?(engine: AgentEngine, refresh?: boolean): Promise<EngineAvailability>;
  /** Read native choices without creating a conversation or running a turn. */
  commandCatalog?(engine: import("../shared/protocol.js").AgentEngine): Promise<CommandInfo[]>;
  modelCatalog?(engine: import("../shared/protocol.js").AgentEngine): Promise<AgentModels>;
  /** Start (or resume, when the store already has it) the session with this id. */
  create(options: { sessionId: string; workspaceSessionId?: string; requireExisting?: boolean }): Promise<AgentSession>;
  /** Conversations in the durable store, newest first. */
  list(): Promise<AgentSessionListing[]>;
  /** Remove a conversation from the durable store. Resolves false when unknown. */
  delete(sessionId: string): Promise<boolean>;
}

/** Only when no native request crossed the delivery boundary. */
export class DeliveryCancelledError extends Error {
  constructor(message='Instruction cancelled by Stop before native delivery'){super(message);this.name='DeliveryCancelledError';}
}
