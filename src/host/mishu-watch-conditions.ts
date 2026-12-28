import {randomUUID} from 'node:crypto';
import type {AgentSessionFactory} from './agent-adapter.js';
import type {Member, Watch, WatchCommand} from './mishu-roster-store.js';
import type {Conversation} from './workspaces.js';
import type {JsonValue} from '../shared/protocol.js';

export interface Outcome {kind:'write'|'command'|'audited'; value:string}
type NativeEvent = Record<string, JsonValue>;
const record = (v:JsonValue|undefined): v is NativeEvent => !!v && typeof v === 'object' && !Array.isArray(v);

function parseOutput(text:string | undefined) {
  if (!text || text.length > 131072) return;
  try {
    const value = JSON.parse(text);
    if (record(value)) return value;
  } catch { /* Unsupported tool output is not evidence. */ }
}

function snapshot(output?:NativeEvent) {
  if (output?.status !== 'active' || !Array.isArray(output.constraints) || !Array.isArray(output.criteria) ||
      !output.criteria.length || output.criteria.length > 24 || typeof output.objective !== 'string' ||
      !output.objective || output.objective.length>4000 || typeof output.runId !== 'string' || !output.runId ||
      typeof output.goalId !== 'string' || !output.goalId || !Number.isSafeInteger(output.revision)) return;
  const criterion = output.criteria.length===1 && record(output.criteria[0]) ? output.criteria[0].id : undefined;
  return {objective:output.objective, count:output.criteria.length, goalId:output.goalId,criterion,
    revision:output.revision,runId:output.runId,proposed:false};
}

// Read only original adapter events. A tool call is not a receipt. Neither
// a model message nor a widget by itself can prove that a Goal was met.
export class WatchRunEvidence {
  private readonly calls = new Map<string, {name:string; value?:string}>();
  private readonly receipts: Outcome[] = [];
  private goal?: ReturnType<typeof snapshot>;

  // An automatic GoalPlus run has no new Host prompt. The native read
  // must still name the operation's original criterion and revision.
  assignedGoal(operation:string,objective:string) {
    if (this.goal?.criterion===operation && this.goal.revision===1 && this.goal.objective===objective)
      return this.goal.goalId;
  }

  start(id:string, event:NativeEvent) {
    const {toolName:name,args} = event;
    if (!record(args) || typeof name !== 'string') return;
    if (name === 'write' && typeof args.path === 'string' && args.path.length<=1024 &&
        typeof args.content === 'string' && args.content.trim()) this.calls.set(id,{name,value:args.path});
    if ((name === 'bash' || name === 'powershell') && typeof args.command === 'string' && args.command.length<=1024)
      this.calls.set(id,{name,value:args.command});
    if (name === 'goalplus_read') this.calls.set(id,{name});
    if (name === 'goalplus_complete' && this.goal && args.goalId === this.goal.goalId &&
        args.revision === this.goal.revision && args.runId === this.goal.runId)
      this.calls.set(id,{name,value:this.goal.runId});
  }

  end(id:string, event:NativeEvent) {
    const call = this.calls.get(id);
    this.calls.delete(id);
    if (!call || call.name !== event.toolName || event.isError !== false || !record(event.result)) return;
    const {name,value} = call;
    if (value && (name === 'write' || name === 'bash' || name === 'powershell')) {
      this.receipts.push({kind:name === 'write' ? 'write' : 'command',value});
      return;
    }
    const content = event.result.content;
    const block = Array.isArray(content) && content.length===1 ? content[0] : undefined;
    const output = record(block) && block.type==='text' && typeof block.text==='string' ? parseOutput(block.text) : undefined;
    if (name === 'goalplus_read') this.goal = snapshot(output);
    // GoalPlus checks every criterion and constraint against successful
    // native receipts. Completion is only proposed until Pi settles the run.
    if (name === 'goalplus_complete' && this.goal && this.goal.runId === value &&
        output?.status === 'completionProposed' && output.runId === value) this.goal.proposed = true;
  }

  widget(lines:JsonValue | undefined) {
    const line = Array.isArray(lines) && typeof lines[0] === 'string' ? lines[0] : '';
    const goal = this.goal;
    if (goal?.proposed) {
      const text = Array.from(goal.objective.replace(/\s+/gu,' ').trim());
      const title = text.length > 150 ? text.slice(0,149).join('')+'…' : text.join('');
      if (line === 'Goal [Complete] · '+goal.count+'/'+goal.count+' verified · '+title)
        this.receipts.push({kind:'audited',value:goal.objective});
    }
    return line.startsWith('Goal [Active]');
  }

  results() {
    // A partial file or shell result cannot stand in for a Goal's full audit.
    return this.goal ? this.receipts.filter(r=>r.kind==='audited') : this.receipts.slice();
  }
}

// Older persisted subscriptions only had an ID and title. Preserve their
// original "until stopped" scope when adding another agreement.
function indefinite(watch: Watch) {
  return watch.indefinite ?? (watch.until === undefined && watch.goals === undefined);
}

export function activeWatch(watch?: Watch): watch is Watch {
  return !!watch && (indefinite(watch) || !!watch.goals?.length ||
    watch.until !== undefined && Date.now() < watch.until);
}

export function setWatch(member: Member, title: string, command: WatchCommand) {
  if (command.action === 'stop') {
    if (!member.watch) return false;
    delete member.watch;
    return true;
  }
  const old = activeWatch(member.watch) ? member.watch : undefined;
  const watch: Watch = old ? {...old,indefinite:indefinite(old)} : {id:randomUUID(),title,indefinite:false};
  if (command.completion) {
    const objective = command.objective ?? '';
    watch.goals ??= [];
    if (watch.goals.some(goal => goal.objective === objective)) return false;
    watch.goals.push({id:randomUUID(),objective,since:Date.now()});
  } else if (command.until !== undefined) {
    if (watch.until === command.until && watch.timeZone === command.timeZone) return false;
    watch.until = command.until;
    watch.timeZone = command.timeZone;
  } else {
    if (watch.indefinite) return false;
    watch.indefinite = true;
  }
  member.watch = watch;
  return true;
}

// This is only a reference for deciding whether the requested outcome
// happened. A history item never grants an action or another subscription.
export async function existingObjective(task: Conversation, factory: AgentSessionFactory) {
  const engine = task.engine ?? 'pi';
  const native = task.nativeBinding?.id ?? (engine === 'pi' ? task.id : undefined);
  if (!native || !factory.readHistory) return;
  const read = await factory.readHistory(task.id).catch(() => undefined);
  if (read?.sourceFreshness !== 'current' || !read.binding.startsWith(engine + ':' + native + ':')) return;
  const entries = read.history.entries;
  for (let i=entries.length-1; i>=0; i--) {
    const row = entries[i];
    if (row.kind === 'tool' && row.name === 'goalplus_read' && row.isError === false)
      return snapshot(parseOutput(row.result))?.objective;
    if (row.kind !== 'user') continue;
    const objective = row.text.trim();
    return objective.length <= 4000 ? objective : undefined;
  }
}
