/**
 * The deliberately small PI Coffee wire protocol.
 *
 * The browser and Host never exchange Pi implementation objects directly.  Pi
 * events are carried as JSON values so the Host adapter can be replaced later
 * (for example by the native Pi server package) without changing the Web
 * Server seam.
 */

export const PROTOCOL_VERSION = 1 as const;
export const MAX_FRAME_BYTES = 1024 * 1024;
// Encoded frames remain capped at 1 MiB, including UTF-8, JSON and images.
// A separate 64 Ki-character ceiling rejected valid long context/code pastes.
export const MAX_PROMPT_CHARS = MAX_FRAME_BYTES;
export const MAX_REQUEST_ID_CHARS = 256;

import {builtinIds,chatIds,resetIds} from '../../plugin/agents/builtins.js';
export {capabilitiesFor} from '../../plugin/agents/builtins.js';
export type AgentEngine = typeof builtinIds[number] | `x-${string}`;
export const AGENT_ENGINES: AgentEngine[] = [...builtinIds];
export function isExtensionId(value:unknown):value is `x-${string}` {
  return typeof value==='string' && /^x-[a-z][a-z0-9-]{0,47}$/.test(value);
}
/** A removed plugin remains a valid historical identity, never an executable fallback. */
export function storedEngine(value:unknown):AgentEngine {
  return isExtensionId(value)?value:parseAgentEngine(value);
}
export const CONTEXT_RESET_ENGINES = resetIds;
/** Repository-free Chat engines. Availability/authentication is checked separately. */
export const CHAT_ENGINES: AgentEngine[] = [...chatIds];
export function parseAgentEngine(value: unknown): AgentEngine {
  if (value === undefined) return "pi";
  if (isAgentEngine(value)) return value;
  throw new Error("Unknown Agent; choose an installed Agent");
}

export function isAgentEngine(value: unknown): value is AgentEngine {
  return AGENT_ENGINES.some(engine => engine === value);
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface ImageInput {
  type: "image";
  data: string;
  mimeType: string;
}

/** Public activity for this live parent only. Times use the Host's epoch in ms.
 * IDs are local display handles, never native child thread identifiers. */
export type SubagentDetail = {
  id: string;
  name?: string;
  model?: string;
  thinkingLevel?: string;
  tokens?: number;
  startedAt?: number;
  endedAt?: number;
  status: 'running' | 'completed' | 'failed' | 'stopped';
};

/** Only child-reported, known levels are display metadata. Never forward
 * arbitrary config values, an inheritance directive or a reasoning trace. */
const childLevels = new Set(['off','none','minimal','low','medium','high','xhigh','max','ultra','persistent']);
export function subagentThinkingLevel(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 10) return;
  const level = value.toLowerCase();
  return childLevels.has(level) ? level : undefined;
}

export interface SessionState {
  runningSubagents?: number;
  subagents?: SubagentDetail[];
  subagentsAt?: number;
  pendingMessageCount?: number;
  isCompacting?: boolean;
  isStreaming: boolean;
  messageCount: number;
  sessionName?: string;
}

/** Native persistent objective, independent of a single turn's streaming state. */
export interface GoalState {
  objective:string;
  status:'active'|'paused'|'blocked'|'usageLimited'|'budgetLimited'|'complete';
  tokensUsed?:number;
  tokenBudget?:number|null;
  timeUsedSeconds?:number;
}

/**
 * One row of the conversation list. Derived on the Host from Pi's native
 * session store in the User VM; the browser never persists it.
 */
export interface SessionSummary {
  id: string;
  engine?: AgentEngine;
  name?: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  preview: string;
  running: boolean;
  queued?:number;
  /** Last observed native run boundary, independent of unread attention. */
  runStatus?: "running" | "settled" | "interrupted";
  /** Stable identity of the most recent settled run; independent of read state. */
  completionId?: string;
  /** Most recent completion viewed by this authenticated account, across browsers. */
  readCompletionId?: string;
  completedAt?: string;
  /**
   * Why this conversation wants the user's eyes: an agent dialog is waiting
   * for an answer, or a run finished while no browser was attached. Absent
   * when nothing is pending; the sidebar sorts these to the top.
   */
  attention?: "waiting" | "finished";
  /**
   * Where the conversation was started, as the agent's own store records it
   * (Codex: `appServer` for ours, `cli` for the VM admin's terminal, …).
   * Absent when the agent does not distinguish.
   */
  source?: string;
}

/**
 * Display-ready projection of completed conversation entries. Produced by the
 * Pi adapter from the durable session file, so a fresh browser sees the whole
 * conversation without ever having cached anything locally.
 */
export type HistoryEntry =
  | { kind: "user"; id: string; at?: string; text: string; imageCount?: number }
  | { kind: "assistant"; id: string; sourceMessageKey?: string; at?: string; text: string }
  | { kind: "tool"; id: string; at?: string; name: string; args: JsonValue; result?: string; isError?: boolean; diff?: string }
  | { kind: "note"; id: string; at?: string; text: string };

/** Model choices as exposed by the Host; never includes credentials. */
export interface ModelChoice {
  source?: "native" | "relay";
  provider: string;
  id: string;
  contextWindow?: number;
  reasoning?: boolean;
  /** Native model-specific choices, available without creating a task. */
  thinkingLevels?: string[];
  defaultThinkingLevel?: string;
  /** Native catalog advertises Fast mode; absence never implies support. */
  fastMode?: boolean;
}

export type CodexSpeed = "standard" | "fast";
export interface SpeedSettings { mode: CodexSpeed; fastAvailable: boolean; }

export type ContextPreset = "272k" | "maximum";
export interface ContextSettings { preset: ContextPreset; limit?: number; maximum?: number; }

export interface CommandInfo {
  name: string;
  /** Native invocation text; Pi defaults to /name. No filesystem paths. */
  invocation?: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
}

/**
 * What the User VM's Pi has loaded for this Session, grouped by source file:
 * extensions (may register slash commands), skills and prompt templates.
 */
export interface ExtensionInfo {
  name: string;
  kind: "extension" | "skill" | "prompt";
  path?: string;
  /** How Pi got it: `configured` (PI Coffee passed --extension), `cli`, `auto` (discovery dirs), `inline` (built into Pi), `package`, or Pi's raw source string. */
  origin: string;
  scope?: string;
  commands: Array<{ name: string; description?: string }>;
}

import type { ContextBreakdown as PiContextBreakdown, ContextCategoryId } from "pi-coffee-harness";
export type { ContextCategoryId } from "pi-coffee-harness";

export type ContextBreakdown = Omit<PiContextBreakdown,"method"> & {method:PiContextBreakdown["method"]|"native_summary"};

export interface SessionStats {
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  contextBreakdown?: ContextBreakdown;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
  /** Account-wide subscription meters (Codex ChatGPT login); absent for API-key or Pi sessions. */
  rateLimits?: RateLimits;
}

/** One rolling usage window of the model account: how much is used and when it resets. */
export interface RateLimitWindow {
  usedPercent: number;
  windowMinutes: number;
  /** ISO time; null when the window is idle and has no reset scheduled. */
  resetsAt: string | null;
}

export interface RateLimits {
  fiveHour?: RateLimitWindow;
  weekly?: RateLimitWindow;
  plan?: string;
}

/**
 * How a prompt joins a busy Session. `prompt` (default) needs an idle Session;
 * `steer` interrupts after the current tool calls; `follow_up` waits for the
 * whole run to finish.
 */
export type PromptMode = "prompt" | "steer" | "follow_up";

export interface QueueItem {held?:true;readOnly?:boolean;id:string;requestId?:string;revision:number;text:string;status:"pending"|"sending"|"failed";imageCount:number;error?:string;}
export interface QueueAction {controlEpoch?:string;insertionState?:'active'|'idle';id:string;revision:number;action:"cancel"|"edit"|"promote"|"move";text?:string;
  /** move only: new position among pending rows. */
  to?:"front"|"back";}

export type AckOperation =
  | "queue_action"
  | "prompt"
  | "steer"
  | "follow_up"
  | "abort"
  | "rename_session"
  | "delete_session"
  | "set_model"
  | "set_display_mode"
  | "set_speed"
  | "set_context"
  | "set_thinking"
  | "compact"
  | "ui_response";

/**
 * The browser's answer to an extension dialog (`extension_ui_request` with
 * method select / confirm / input / editor). Mirrors Pi's RPC response shape:
 * exactly one of value, confirmed or cancelled.
 */
export interface AgentCapabilities {
  /** Absent on legacy Hosts. Explicit false wins over inferred model metadata. */
  modelSource?:boolean; contextPreset?:boolean; speed?:boolean;
  models:boolean; images:boolean; stop:boolean; questions:boolean; tools:boolean;
  thinking:boolean; steer:boolean; followUp:boolean; stats:boolean;
  commands:boolean; extensions:boolean; compact:boolean; rename:boolean; cleanup:boolean;
}

export interface UiResponse {
  id: string;
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

/** A retained in-page projection, valid only on one live native attachment. */
export interface EventResume { eventEpoch:string; after:number; }

export type ClientFrame = (
  | {v:typeof PROTOCOL_VERSION;type:"get_backup_status"}
  | {v:typeof PROTOCOL_VERSION;type:"set_display_mode";mode:"compact"|"detailed";requestId?:string}
  | ({v:typeof PROTOCOL_VERSION;type:"queue_action";requestId:string} & QueueAction)
  | {v:typeof PROTOCOL_VERSION;type:"get_queue"}
  | {
      v: typeof PROTOCOL_VERSION;
      type: "open";
      sessionId?: string;
      after?: number;
      resume?: EventResume;
      nativeProtocol?: 1;
      recentHistory?:boolean;
      syncProtocol?: 2;
      displayMode?: "compact" | "detailed";
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "list_sessions";
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "prompt";
      requestId: string;
      text: string;
      /** Optional upper bound on personal access, never a grant or a page ticket. */
      sshmeRelation?: string;
      timeZone?: string;
      images?: ImageInput[];
      mode?: PromptMode;
      controlEpoch?:string;
    }
  | {
      /** Rename a conversation. Without sessionId, the open one. */
      v: typeof PROTOCOL_VERSION;
      type: "rename_session";
      requestId?: string;
      sessionId?: string;
      name: string;
    }
  | {
      /** Delete a conversation from the User VM's session store. Allowed before open. */
      v: typeof PROTOCOL_VERSION;
      type: "delete_session";
      requestId?: string;
      sessionId: string;
    }
  | { v: typeof PROTOCOL_VERSION; type: "get_model_catalog"; engine: AgentEngine; requestId?: string }
  | { v: typeof PROTOCOL_VERSION; type: "get_models"; requestId?: string }
  | { v: typeof PROTOCOL_VERSION; type: "set_model"; requestId?: string; provider: string; id: string }
  | { v: typeof PROTOCOL_VERSION; type: "set_speed"; requestId?: string; mode: CodexSpeed }
  | { v: typeof PROTOCOL_VERSION; type: "set_context"; requestId?: string; preset: ContextPreset }
  | { v: typeof PROTOCOL_VERSION; type: "set_thinking"; requestId?: string; level: string }
  | { v: typeof PROTOCOL_VERSION; type: "get_command_catalog"; engine: AgentEngine; requestId?: string }
  | { v: typeof PROTOCOL_VERSION; type: "agent_command"; requestId?:string; name:string; args:string }
  | { v: typeof PROTOCOL_VERSION; type: "get_commands" }
  | { v: typeof PROTOCOL_VERSION; type: "get_extensions" }
  | { v: typeof PROTOCOL_VERSION; type: "get_stats" }
  | { v: typeof PROTOCOL_VERSION; type: "compact"; mode?:"handoff"; acceptDrift?:true; requestId?: string }
  | ({ v: typeof PROTOCOL_VERSION; type: "ui_response"; requestId?: string; controlEpoch?:string; dialogCursor?:number } & UiResponse)
  | {
      v: typeof PROTOCOL_VERSION;
      type: "abort";
      controlEpoch?:string;
      promptRequestId?:string;
      preserveQueue?: true;
      requestId?: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "ping";
      nonce: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "close";
    }) & {conversationId?:string;bindingEpoch?:string;recoveryGeneration?:string;ownerEpoch?:string};

export type ServerFrame = (
  | {v:typeof PROTOCOL_VERSION;type:"answer_deliveries_changed";sessionId:string}
  | {v:typeof PROTOCOL_VERSION;type:"backup_status";scope:string;schedule?:JsonValue;retention?:JsonValue;restores?:JsonValue;repository?:JsonValue;tasks:{taskId:string;engine:AgentEngine;state:string;coverage:string;checkpointId:string|null;captureAt:string|null;ageMs:number|null;stale:boolean;reason?:string}[]}
  | {v:typeof PROTOCOL_VERSION;type:"agent_command_result";sessionId:string;requestId?:string;name:string;text:string}
  | {v:typeof PROTOCOL_VERSION;type:"mishu_report";sessionId:string;entry:Extract<HistoryEntry,{kind:'assistant'}>}
  | {v:typeof PROTOCOL_VERSION;type:"mishu_watch";panel?:{counts:Record<string,number>;items:{key:string;kind:string;conv?:string;text:string;link?:string;priority:number}[]};notice?:{text:string;link?:string;conv?:string;kind:string}}
  | {v:typeof PROTOCOL_VERSION;type:"sync_changed";sessionId:string;conversationId:string;bindingEpoch:string;headRevision:string;sourceFreshness:"unknown"|"reconciling"|"current"}
  | {v:typeof PROTOCOL_VERSION;type:"queue_state";sessionId:string;items:QueueItem[]}
  | {
      v: typeof PROTOCOL_VERSION;
      type: "opened";
      controlEpoch?:string;
      eventEpoch?:string;
      resumedAfter?:number;
      ownerEpoch?:string;
      recoveryGeneration?:string;
      syncProtocol?: 2;
      displayMode?: "compact" | "detailed";
      bindingEpoch?: string;
      baseRevision?: string;
      engine?: AgentEngine;
      capabilities?: AgentCapabilities;
      sessionId: string;
      cursor: number;
      state: SessionState;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "event";
      controlEpoch?:string;
      sessionId: string;
      cursor: number;
      event: JsonValue;
      requestId?: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "native_prompt_accepted";
      sessionId: string;
      requestId: string;
      bindingEpoch: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "ack";
      operation: AckOperation;
      controlEpoch?:string;
      businessDigest?: string;
      requestId?: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "models" | "model_catalog";
      engine?: AgentEngine;
      requestId?: string;
      models: ModelChoice[];
      current: { provider: string; id: string; source?: "native" | "relay" } | null;
      context?: ContextSettings;
      speed?: SpeedSettings;
      thinkingLevel: string;
      thinkingLevels: string[];
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "commands" | "command_catalog";
      engine?: AgentEngine;
      requestId?: string;
      commands: CommandInfo[];
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "extensions";
      sessionId: string;
      extensions: ExtensionInfo[];
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "stats";
      sessionId: string;
      stats: SessionStats;
    }
  | {
      /**
       * Where this browser transfers files for the open Session: the Host's
       * LocalSend v2 endpoint on the User VM (ADR-0009). Sent after `opened`.
       * Absent when the Host runs without a transfer server.
       */
      v: typeof PROTOCOL_VERSION;
      type: "transfer";
      sessionId: string;
      url: string;
      scope: string;
      token: string;
      inbox: string;
      maxFileBytes: number;
      maxBatchBytes: number;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "pong";
      nonce: string;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "error";
      code: string;
      pressure?: "capacity" | "queue_timeout" | "slow_read";
      retryAfterMs?: number;
      engine?: AgentEngine;
      reasonCode?: string;
      operation?:ClientFrame["type"];
      message: string;
      requestId?: string;
      fatal?: boolean;
      runActive?: boolean;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "resync_required";
      sessionId: string;
      oldestCursor: number;
      newestCursor: number;
    }
  | {
      v: typeof PROTOCOL_VERSION;
      type: "sessions";
      sessions: SessionSummary[];
      mishuRoster?: {revision: number; secretaryId?: string; selectedIds: string[]; brainToken?:string; watchedIds?: string[]};
    }
  | {
      /**
       * Sent right after `opened`. Completed entries from the durable session;
       * live `event` frames that follow cover only the in-flight tail.
       */
      v: typeof PROTOCOL_VERSION;
      type: "history";
      recentPage?:{olderCursor:string|null;coverage:"recent"};
      displayRefresh?:boolean;
      syncProtocol?: 2;
      displayMode?: "compact" | "detailed";
      bindingEpoch?: string;
      baseRevision?: string;
      headRevision?: string;
      lastSourceCheckAt?: string|null;
      snapshotId?: string;
      olderCursor?: string | null;
      sourceFreshness?: string;
      sessionId: string;
      completionId?: string | null;
      entries: HistoryEntry[];
      leafId: string | null;
      truncated: boolean;
    }) & {conversationId?:string;bindingEpoch?:string;userScope?:string|null};

export function encodeFrame(frame: ServerFrame | ClientFrame): string {
  const encoded = JSON.stringify(frame);
  if (encoded === undefined) throw new Error("Frame is not JSON serializable");
  assertFrameSize(encoded);
  return encoded;
}

export function decodeClientFrame(input: string | Uint8Array): ClientFrame {
  const encoded = typeof input === "string" ? input : new TextDecoder().decode(input);
  assertFrameSize(encoded);

  let value: unknown;
  try {
    value = JSON.parse(encoded);
  } catch {
    throw new ProtocolError("invalid_json", "Frame is not valid JSON");
  }

  if (!isRecord(value)) throw new ProtocolError("invalid_frame", "Frame must be a JSON object");
  if (value.v !== PROTOCOL_VERSION) {
    throw new ProtocolError("unsupported_version", `Unsupported protocol version: ${String(value.v)}`);
  }

  const frame=parseClientFrame(value);
  const ownerEpoch=optionalString(value.ownerEpoch,'ownerEpoch',128);
  const conversationId=optionalString(value.conversationId,'conversationId',256),bindingEpoch=optionalString(value.bindingEpoch,'bindingEpoch',128),recoveryGeneration=optionalString(value.recoveryGeneration,'recoveryGeneration',128);
  return {...frame,...(ownerEpoch?{ownerEpoch}:{}),...(conversationId?{conversationId}:{}),...(bindingEpoch?{bindingEpoch}:{}),...(recoveryGeneration?{recoveryGeneration}:{})};
}
function parseClientFrame(value:Record<string,unknown>):ClientFrame {
  switch (value.type) {
    case "open":
      return parseOpen(value);
    case "get_backup_status":
      return {v:PROTOCOL_VERSION,type:"get_backup_status"};
    case "list_sessions":
      return { v: PROTOCOL_VERSION, type: "list_sessions" };
    case "get_model_catalog":
      if(!isAgentEngine(value.engine))throw new ProtocolError("invalid_frame","Unknown Agent model catalog");
      return {v:PROTOCOL_VERSION,type:"get_model_catalog",engine:value.engine,...withRequestId(value)};
    case "get_models":
      return { v: PROTOCOL_VERSION, type: "get_models", ...withRequestId(value) };
    case "get_command_catalog":
      if(!isAgentEngine(value.engine))throw new ProtocolError("invalid_frame","Unknown Agent command catalog");
      return {v:PROTOCOL_VERSION,type:"get_command_catalog",engine:value.engine,...withRequestId(value)};
    case "set_display_mode":
      if(value.mode!=="compact"&&value.mode!=="detailed")throw new ProtocolError("invalid_frame","Invalid display mode");
      return {v:PROTOCOL_VERSION,type:"set_display_mode",mode:value.mode,...withRequestId(value)};
    case "set_speed":
      if(value.mode!=="standard"&&value.mode!=="fast")throw new ProtocolError("invalid_frame","Speed must be standard or fast");
      return {v:PROTOCOL_VERSION,type:"set_speed",mode:value.mode,...withRequestId(value)};
    case "set_context":
      if(value.preset!=="272k" && value.preset!=="maximum")throw new ProtocolError("invalid_frame","Context preset must be 272k or maximum");
      return {v:PROTOCOL_VERSION,type:"set_context",preset:value.preset,...withRequestId(value)};
    case "agent_command":
      if(typeof value.name!=="string"||! /^[a-z][a-z0-9-]{0,63}$/.test(value.name)||typeof value.args!=="string"||value.args.length>8192)throw new ProtocolError("invalid_frame","Invalid native command");
      return {v:PROTOCOL_VERSION,type:"agent_command",name:value.name,args:value.args,...withRequestId(value)};
    case "get_commands":
      return { v: PROTOCOL_VERSION, type: "get_commands" };
    case "get_extensions":
      return { v: PROTOCOL_VERSION, type: "get_extensions" };
    case "get_stats":
      return { v: PROTOCOL_VERSION, type: "get_stats" };
    case "compact":
      if(value.mode!==undefined&&value.mode!=="handoff")throw new ProtocolError("invalid_frame","Invalid compaction mode");
      if(value.mode==="handoff"&&value.acceptDrift!==true)throw new ProtocolError("invalid_frame","Confirm possible handoff drift");
      return { v: PROTOCOL_VERSION, type: "compact", ...(value.mode==="handoff"?{mode:"handoff" as const,acceptDrift:true as const}:{}), ...withRequestId(value) };
    case "rename_session": {
      const sessionId = optionalString(value.sessionId, "sessionId", 256);
      return {
        v: PROTOCOL_VERSION,
        type: "rename_session",
        ...withRequestId(value),
        ...(sessionId === undefined ? {} : { sessionId }),
        name: requiredString(value.name, "name", 200),
      };
    }
    case "delete_session":
      return { v: PROTOCOL_VERSION, type: "delete_session", ...withRequestId(value), sessionId: requiredString(value.sessionId, "sessionId", 256) };
    case "set_model":
      return {
        v: PROTOCOL_VERSION,
        type: "set_model",
        ...withRequestId(value),
        provider: requiredString(value.provider, "provider", 128),
        id: requiredString(value.id, "id", 256),
      };
    case "set_thinking":
      return { v: PROTOCOL_VERSION, type: "set_thinking", ...withRequestId(value), level: requiredString(value.level, "level", 32) };
    case "ui_response": {
      const id = requiredString(value.id, "id", 256);
      const hasValue = value.value !== undefined;
      const hasConfirmed = value.confirmed !== undefined;
      const hasCancelled = value.cancelled !== undefined;
      if ([hasValue, hasConfirmed, hasCancelled].filter(Boolean).length !== 1) {
        throw new ProtocolError("invalid_field", "ui_response needs exactly one of value, confirmed, cancelled");
      }
      if (hasValue && typeof value.value !== "string") throw new ProtocolError("invalid_field", "value must be a string");
      if (hasValue && (value.value as string).length > MAX_PROMPT_CHARS) throw new ProtocolError("invalid_field", "value is too long");
      if (hasConfirmed && typeof value.confirmed !== "boolean") throw new ProtocolError("invalid_field", "confirmed must be a boolean");
      if (hasCancelled && value.cancelled !== true) throw new ProtocolError("invalid_field", "cancelled must be true");
      const controlEpoch=optionalString(value.controlEpoch,'controlEpoch',128);
      const dialogCursor=optionalNonNegativeInteger(value.dialogCursor,'dialogCursor');
      return {
        v: PROTOCOL_VERSION,
        type: "ui_response",
        ...(controlEpoch ? {controlEpoch} : {}),
        ...(dialogCursor !== undefined ? {dialogCursor} : {}),
        ...withRequestId(value),
        id,
        ...(hasValue ? { value: value.value as string } : {}),
        ...(hasConfirmed ? { confirmed: value.confirmed as boolean } : {}),
        ...(hasCancelled ? { cancelled: true } : {}),
      };
    }
    case "get_queue": return {v:PROTOCOL_VERSION,type:"get_queue"};
    case "queue_action": {
      if(!['cancel','edit','promote','move'].includes(String(value.action)))throw new ProtocolError('invalid_field','Invalid queue action');
      if(value.action==='move'&&!['front','back'].includes(String(value.to)))throw new ProtocolError('invalid_field','Invalid queue position');
      if(!Number.isSafeInteger(value.revision)||Number(value.revision)<1)throw new ProtocolError('invalid_field','Invalid queue revision');
      const text=value.action==='edit'?requiredString(value.text,'text',MAX_PROMPT_CHARS):undefined;
      if(text!==undefined&&!text.trim())throw new ProtocolError('invalid_field','Empty queue text');
      const controlEpoch=value.action==='promote'?optionalString(value.controlEpoch,'controlEpoch',128):undefined;
      const insertionState=value.action==='promote'?value.insertionState:undefined;
      if(insertionState!==undefined&&insertionState!=='active'&&insertionState!=='idle')throw new ProtocolError('invalid_field','Invalid insertion state');
      return {v:PROTOCOL_VERSION,type:'queue_action',...(controlEpoch?{controlEpoch}:{}),...(insertionState?{insertionState}:{}),requestId:requiredString(value.requestId,'requestId',256),id:requiredString(value.id,'id',256),revision:Number(value.revision),action:value.action as QueueAction['action'],...(text!==undefined?{text}:{}),...(value.action==='move'?{to:value.to as 'front'|'back'}:{})};
    }
    case "prompt":
      return parsePrompt(value);
    case "abort":
      return parseAbort(value);
    case "ping":
      return parsePing(value);
    case "close":
      return { v: PROTOCOL_VERSION, type: "close" };
    default:
      throw new ProtocolError("unknown_type", "Unknown client frame type");
  }
}

export function decodeServerFrame(input: string | Uint8Array): ServerFrame {
  const encoded = typeof input === "string" ? input : new TextDecoder().decode(input);
  assertFrameSize(encoded);
  let value: unknown;
  try {
    value = JSON.parse(encoded);
  } catch {
    throw new ProtocolError("invalid_json", "Frame is not valid JSON");
  }
  if (!isRecord(value) || value.v !== PROTOCOL_VERSION || typeof value.type !== "string") {
    throw new ProtocolError("invalid_frame", "Invalid server frame");
  }
  // The Web Server only needs to validate the common envelope.  Event payloads
  // are intentionally opaque to this module and are validated by Pi adapters.
  return value as unknown as ServerFrame;
}

export class ProtocolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
  }
}

function parseOpen(value: Record<string, unknown>): ClientFrame {
  const sessionId = optionalString(value.sessionId, "sessionId", 256);
  const after = optionalNonNegativeInteger(value.after, "after");
  let resume:EventResume|undefined;
  if (value.resume !== undefined) {
    if(!sessionId || after !== undefined || !isRecord(value.resume))throw new ProtocolError("invalid_frame","Invalid event resume");
    const eventEpoch=requiredString(value.resume.eventEpoch,"eventEpoch",128);
    const cursor=optionalNonNegativeInteger(value.resume.after,"resume.after");
    if(cursor===undefined || !Number.isSafeInteger(cursor))throw new ProtocolError("invalid_frame","Invalid event cursor");
    resume={eventEpoch,after:cursor};
  }
  if(value.nativeProtocol!==undefined && value.nativeProtocol!==1)throw new ProtocolError("unsupported_version","Unsupported native Agent presentation protocol");
  if(value.displayMode!==undefined && !["compact","detailed"].includes(value.displayMode as string))throw new ProtocolError("invalid_frame","Invalid display mode");
  if(value.recentHistory!==undefined&&typeof value.recentHistory!=="boolean")throw new ProtocolError("invalid_frame","Invalid recent history capability");
  if(value.syncProtocol!==undefined && value.syncProtocol!==2)throw new ProtocolError("unsupported_version","Unsupported conversation sync protocol");
  return {
    v: PROTOCOL_VERSION,
    type: "open",
    ...(value.recentHistory===true?{recentHistory:true}:{}),
    ...(value.displayMode ? {displayMode:value.displayMode as "compact"|"detailed"}:{}),
    ...(value.syncProtocol === 2 ? {syncProtocol:2 as const} : {}),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(after === undefined ? {} : { after }),
    ...(resume ? {resume}:{}),
    ...(value.nativeProtocol === 1 ? {nativeProtocol:1 as const} : {}),
  };
}

// Interpret the Web protocol once. These labels describe an input, never a
// permission. The Host must still consume its exact, account-scoped proof.
export function remoteInput(id=''){
  const associated=id.startsWith('web-sshme-continue-');
  const personal=!associated&&id.startsWith('web-sshme-');
  const temporary=id.startsWith('web-temporary-');
  const borrowed=id.startsWith('web-sshme-work-test-');
  return {sshme:personal||associated,associated,personal,temporary,borrowed,
    personalOnly:personal&&!id.startsWith('web-sshme-work-'),singleUse:borrowed||temporary};
}

function parsePrompt(value: Record<string, unknown>): ClientFrame {
  const requestId = requiredString(value.requestId, "requestId", MAX_REQUEST_ID_CHARS);
  const text = requiredString(value.text, "text", MAX_PROMPT_CHARS);
  const timeZone = optionalString(value.timeZone, "timeZone", 80);
  const images = parseImages(value.images);
  const relation = optionalString(value.sshmeRelation, "sshmeRelation", 36);
  const remote = remoteInput(requestId);
  if (relation !== undefined && (!/^[a-f0-9-]{36}$/.test(relation) ||
    !requestId.startsWith("web-") || remote.sshme || remote.temporary ||
    images?.length || text.trimStart().startsWith("/") || /(?:^|\n)\[已上传到工作目录的文件\](?:\r?\n|$)/u.test(text))) {
    throw new ProtocolError("invalid_field", "A personal relationship hint requires an ordinary text prompt");
  }
  const mode = value.mode;
  if (mode !== undefined && mode !== "prompt" && mode !== "steer" && mode !== "follow_up") {
    throw new ProtocolError("invalid_field", "mode must be prompt, steer or follow_up");
  }
  return {
    v: PROTOCOL_VERSION,
    type: "prompt",
    requestId,
    text,
    ...(relation === undefined ? {} : {sshmeRelation:relation}),
    ...(timeZone === undefined ? {} : {timeZone}),
    ...(images === undefined ? {} : { images }),
    ...(mode === undefined || mode === "prompt" ? {} : { mode }),
    ...(mode==='steer'&&value.controlEpoch!==undefined?{controlEpoch:requiredString(value.controlEpoch,'controlEpoch',128)}:{}),
  };
}

function withRequestId(value: Record<string, unknown>): { requestId?: string } {
  const requestId = optionalString(value.requestId, "requestId", MAX_REQUEST_ID_CHARS);
  return requestId === undefined ? {} : { requestId };
}

function parseAbort(value: Record<string, unknown>): ClientFrame {
  const requestId = optionalString(value.requestId, "requestId", MAX_REQUEST_ID_CHARS);
  return {
    v: PROTOCOL_VERSION,
    type: "abort",
    ...(value.promptRequestId!==undefined?{promptRequestId:requiredString(value.promptRequestId,'promptRequestId',MAX_REQUEST_ID_CHARS)}:{}),
    ...(value.controlEpoch!==undefined?{controlEpoch:requiredString(value.controlEpoch,'controlEpoch',128)}:{}),
    ...(value.preserveQueue===true?{preserveQueue:true as const}:{}),
    ...(requestId === undefined ? {} : { requestId }),
  };
}

function parsePing(value: Record<string, unknown>): ClientFrame {
  return { v: PROTOCOL_VERSION, type: "ping", nonce: requiredString(value.nonce, "nonce", 256) };
}

function parseImages(value: unknown): ImageInput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 8) {
    throw new ProtocolError("invalid_images", "images must be an array with at most 8 items");
  }
  return value.map((item, index) => {
    if (!isRecord(item) || item.type !== "image") {
      throw new ProtocolError("invalid_images", `images[${index}] must be an image object`);
    }
    const data = requiredString(item.data, `images[${index}].data`, MAX_FRAME_BYTES);
    const mimeType = requiredString(item.mimeType, `images[${index}].mimeType`, 128);
    return { type: "image", data, mimeType };
  });
}

function requiredString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ProtocolError("invalid_field", `${field} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw new ProtocolError("invalid_field", `${field} is too long`);
  }
  return value;
}

function optionalString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, field, maxLength);
}

function optionalNonNegativeInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new ProtocolError("invalid_field", `${field} must be a non-negative integer`);
  }
  return value as number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertFrameSize(encoded: string): void {
  const bytes = new TextEncoder().encode(encoded).byteLength;
  if (bytes > MAX_FRAME_BYTES) throw new ProtocolError("frame_too_large", "Frame is too large");
}
