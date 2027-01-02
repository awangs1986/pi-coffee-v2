import {coffeeSummary} from '../../../src/host/history-redaction.js';
import type { HistoryEntry, ImageInput } from "../../../src/shared/protocol.js";
import type { Json, Obj } from "./rpc.js";

/**
 * Pure projections from Codex app-server shapes (threads, turns, items) to
 * what the seam and the browser already understand. No I/O lives here.
 */


export function toUserInput(text: string, images?: ImageInput[]): Json[] {
  const input: Json[] = [{ type: "text", text, text_elements: [] }];
  for (const image of images ?? []) {
    input.push({ type: "image", url: `data:${image.mimeType};base64,${image.data}` });
  }
  return input;
}

export function toIso(value: Json | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? new Date(value * 1000).toISOString() : new Date(0).toISOString();
}

export function countMessages(turns: Obj[]): number {
  let count = 0;
  for (const turn of turns) {
    for (const item of Array.isArray(turn.items) ? (turn.items as Obj[]) : []) {
      if (item.type === "userMessage" || item.type === "agentMessage") count += 1;
    }
  }
  return count;
}

/** Native generated output is deliverable content, never a base64 tool log. */
function generatedImageText(item:Obj):string|undefined {
  const path=item.savedPath;
  if((item.type!=='imageGeneration'&&item.kind!=='image_gen.generation')||item.status!=='completed'||item.failure!=null||typeof path!=='string'||path.length>4096||!path.startsWith('/')||/[<>\u0000-\u001f\u007f]/.test(path)||!/\.(png|jpe?g|webp)$/i.test(path))return;
  return `![生成的图片](<${path}>)`;
}

/** Map a Codex item to the tool name/args the shell knows how to summarise. */
export function toolCallOf(item: Obj): { name: string; args: Obj } | undefined {
  switch (item.type) {
    case "commandExecution":
      return { name: "bash", args: { command: String(item.command ?? ""), ...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}) } };
    case "fileChange": {
      const changes = Array.isArray(item.changes) ? (item.changes as Obj[]) : [];
      const paths = changes.map((change) => String(change.path ?? "")).filter((path) => path.length > 0);
      return { name: "edit", args: { path: paths.join(", ") } };
    }
    case "mcpToolCall":
      if(item.server==='coffee_tools')return {name:'coffee_tools.'+(['search','exec','target','transfer','status','inspect','run','report','select'].includes(String(item.tool))?item.tool:'call'),args:{}};
      if (item.server === 'coffee_desktop') {
        if(item.tool==='status')return {name:'coffee_desktop.status',args:{}};
        const {steps,image} = asObj(item.arguments);
        return item.tool === 'run'
          ? {name:'coffee_desktop.run',args:{steps:Array.isArray(steps)?steps.length:0}}
          : {name:'coffee_desktop.inspect',args:{image:image===true}};
      }
      return { name: `${String(item.server ?? "mcp")}.${String(item.tool ?? "tool")}`, args: asObj(item.arguments) };
    case "dynamicToolCall":
      return { name: String(item.tool ?? "tool"), args: asObj(item.arguments) };
    case "webSearch":
      return { name: "web_search", args: { query: String(item.query ?? "") } };
    case "imageView":
      return { name: "read", args: { path: String(item.path ?? "") } };
    case "collabAgentToolCall":
      return { name: "subagent", args: { tool: String(item.tool ?? ""), ...(typeof item.prompt === "string" ? { prompt: item.prompt } : {}) } };
    default:
      return undefined;
  }
}

export function toolResultOf(item: Obj): { result: Json; isError: boolean } {
  const text = (value: string) => ({ content: [{ type: "text", text: value }] });
  switch (item.type) {
    case "commandExecution": {
      const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
      const exitCode = typeof item.exitCode === "number" ? item.exitCode : undefined;
      const failed = item.status === "failed" || item.status === "declined" || (exitCode !== undefined && exitCode !== 0);
      const suffix = exitCode !== undefined && exitCode !== 0 ? `\n[exit ${exitCode}]` : item.status === "declined" ? "\n[declined]" : "";
      return { result: text(`${output}${suffix}`), isError: failed };
    }
    case "fileChange": {
      const changes = Array.isArray(item.changes) ? (item.changes as Obj[]) : [];
      const patch = changes.map((change) => {
        const path = String(change.path ?? "");
        const diff = typeof change.diff === "string" ? change.diff : "";
        return diff.startsWith("---") || diff.startsWith("diff ") ? diff : `--- a/${path}\n+++ b/${path}\n${diff}`;
      }).join("\n");
      const failed = item.status === "failed" || item.status === "declined";
      return {
        result: { content: [{ type: "text", text: failed ? `修改未应用（${String(item.status)}）` : `已修改 ${changes.length} 个文件` }], details: { patch } },
        isError: failed,
      };
    }
    case "mcpToolCall": {
      // Native Codex gets the full tool result. Project only the outcome into
      // live events and Coffee history, never the window, inputs or base64.
      if(item.server==='coffee_desktop'||item.server==='coffee_tools'){
        const result=asObj(item.result);
        if(item.server==='coffee_tools'){
          const summary=coffeeSummary(result.content);
          const failed=!!item.error||item.status==='failed'||result.isError===true||!summary||summary.failed;
          const message=asObj(item.error).message;
          const reason=message==='MCP tool call requires approval, but approval policy is never'?'approval_required':
            message==='user rejected MCP tool call'?'approval_not_granted':summary?.reason;
          return {result:text(JSON.stringify({status:summary?.status??'error',provider:summary?.provider,reason})),isError:failed};
        }
        const block=Array.isArray(result.content)?asObj(result.content[0]):{};
        let report:Obj={};
        if(block.type==='text'&&typeof block.text==='string'&&block.text.length<=16384){
          try{report=asObj(JSON.parse(block.text));}catch{ /* no raw fallback */ }
        }
        if(item.tool==='status'){
          const states=['view','control','preparing','expired','disabled','disconnected','unpaired','offline'];
          const state=typeof report.state==='string'&&states.includes(report.state)?report.state:'unavailable';
          return {result:text(JSON.stringify({state})),isError:!!item.error||item.status==='failed'||result.isError===true||state==='unavailable'};
        }
        const allowed=['observed','verified','delivered','effect_unknown','refused','stopped','needs_decision'];
        const status=typeof report.status==='string'&&allowed.includes(report.status)?report.status:'unavailable';
        const steps=typeof report.verifiedThrough==='number'?report.verifiedThrough:undefined;
        return {result:text(JSON.stringify({status,verifiedThrough:steps})),
          isError:!!item.error||item.status==='failed'||result.isError===true||!['observed','verified','delivered'].includes(status)};
      }
      const error = item.error as Obj | null | undefined;
      if (error && typeof error.message === "string") return { result: text(error.message), isError: true };
      return { result: text(stringify(item.result)), isError: item.status === "failed" };
    }
    case "dynamicToolCall": {
      const parts = Array.isArray(item.contentItems) ? (item.contentItems as Obj[]) : [];
      const joined = parts.map((part) => (typeof part.text === "string" ? part.text : stringify(part))).join("\n");
      return { result: text(joined), isError: item.success === false || item.status === "failed" };
    }
    case "webSearch":
      return { result: text(stringify(item.action ?? item)), isError: false };
    default:
      return { result: text(stringify(item)), isError: false };
  }
}

/** Completed Codex turns → the shell's history entries. */
export function projectTurns(turns: Obj[]): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  for (const turn of turns) {
    const at = typeof turn.startedAt === "number" ? toIso(turn.startedAt) : undefined;
    for (const item of Array.isArray(turn.items) ? (turn.items as Obj[]) : []) {
      if (typeof item.id !== "string" || !item.id) throw new Error("Native Codex history item is missing its durable ID");
      const id = item.id;
      const stamp = at === undefined ? {} : { at };
      switch (item.type) {
        case "userMessage": {
          const content = Array.isArray(item.content) ? (item.content as Obj[]) : [];
          const text = content.filter((part) => part.type === "text").map((part) => String(part.text ?? "")).join("\n");
          const imageCount = content.filter((part) => part.type === "image" || part.type === "localImage").length;
          entries.push({ kind: "user", id, ...stamp, text, ...(imageCount > 0 ? { imageCount } : {}) });
          break;
        }
        case "agentMessage":
          entries.push({ kind: "assistant", id, sourceMessageKey:`native-message:${id}`, ...stamp, text: String(item.text ?? "") });
          break;
        case "imageGeneration":
        case "extension": {
          const text=generatedImageText(item);
          if(text)entries.push({kind:'assistant',id,sourceMessageKey:`native-message:${id}`,...stamp,text});
          break;
        }
        case "plan": {
          const text = String(item.text ?? "");
          if (text.trim()) entries.push({ kind: "note", id, ...stamp, text: `计划：\n${text}` });
          break;
        }
        case "contextCompaction":
          entries.push({ kind: "note", id, ...stamp, text: "已压缩上下文。" });
          break;
        default: {
          const tool = toolCallOf(item);
          if (!tool) break;
          const outcome = toolResultOf(item);
          const result = outcome.result as Obj;
          const content = Array.isArray(result.content) ? (result.content as Obj[]) : [];
          const details = result.details as Obj | undefined;
          entries.push({
            kind: "tool",
            id,
            ...stamp,
            name: tool.name,
            args: tool.args,
            result: content.map((part) => String(part.text ?? "")).join("\n"),
            ...(outcome.isError ? { isError: true } : {}),
            ...(typeof details?.patch === "string" && details.patch.length > 0 ? { diff: details.patch } : {}),
          });
        }
      }
    }
    if (turn.status === "failed") {
      const error = turn.error as Obj | null | undefined;
      entries.push({ kind: "note", id: `${String(turn.id)}-error`, ...(at === undefined ? {} : { at }), text: `模型调用失败：${typeof error?.message === "string" ? error.message : "未知错误"}` });
    }
  }
  return entries;
}

export function asObj(value: Json | undefined): Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : { value: value ?? null };
}

export function stringify(value: Json | undefined): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}
