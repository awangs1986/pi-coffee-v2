import type { Stats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, opendir, unlink, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { JsonValue } from '../shared/protocol.js';
import { runLifecycle } from '../shared/run-lifecycle.js';
import {DELIVERY_MESSAGE_KEY, MAX_FILES, deliveryPath, excluded, privateName, readDeliveryRows, writeDeliveryRow} from './answer-file-index.js';
import type { Conversation, Workspaces } from './workspaces.js';
import { checkedTaskRoot } from './task-storage.js';

export {DELIVERY_MESSAGE_KEY} from './answer-file-index.js';
type Snapshot = Map<string, string>;
type CompletedAnswer = { key: string; text: string };
type Turn = { requestId: string; binding: string; before: Map<string, Snapshot>; started: boolean; answer?: CompletedAnswer };

const roots = ['../artifacts', '../images', ''];
const MAX_ACTIVE = 24;
const MAX_ANSWER_BYTES = 128 * 1024;
const fencedBlocks = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\r\n]*)\r?\n([\s\S]*?)^ {0,3}\1[ \t]*\r?$/gm;
const mentionedPath = /(?:^|[\s`"'“‘「『（(:：])((?:\.{1,2}\/)?(?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\/)*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.(?:md|html?|docx?|pdf|png|jpe?g|gif|webp|svg|zip))(?=$|[\s`"'”’」』）)\]，。！？、；：,.!?;])/giu;

function namedFiles(text: string) {
  const paths = new Set<string>();
  const prose = text.slice(0, MAX_ANSWER_BYTES).replace(fencedBlocks, '\n');
  for (const match of prose.matchAll(mentionedPath)) {
    const path = match[1].replace(/^\.\//, '');
    if (deliveryPath(path)) paths.add(path);
    if (paths.size >= MAX_FILES * 3) break;
  }
  return paths;
}

function standaloneHtml(text: string) {
  if (Buffer.byteLength(text) > MAX_ANSWER_BYTES) return;
  const blocks = [...text.matchAll(fencedBlocks)];
  if (blocks.length !== 1 || !/^html$/i.test(blocks[0][2].trim())) return;
  const html = blocks[0][3].trim();
  if (/^<!doctype\s+html\s*>\s*<html(?:\s|>)/i.test(html) && /<\/html\s*>$/i.test(html)) return html + '\n';
}
function taskBinding(task: Conversation | undefined) {
  if (!task?.taskRoot || task.archived || task.workspaceRemoved || task.cleanupStarted) return;
  return JSON.stringify([task.engine ?? 'pi', task.nativeBinding?.id ?? task.id, task.recoveryReceipt?.operationId ?? null]);
}
export function deliveryFingerprint(info: Stats) {
  if (info.isFile() && info.nlink === 1) return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
}
export function deliveryVersion(task: Conversation | undefined, path: string, fingerprint?: string) {
  const binding = taskBinding(task);
  if (!task || !binding || !fingerprint) return;
  const canonicalPath=relative(task.cwd,resolve(task.cwd,path));
  return createHash('sha256').update(JSON.stringify([task.id,binding,canonicalPath,fingerprint])).digest('hex');
}
export function completedAnswer(event: Record<string, JsonValue>): CompletedAnswer | undefined {
  const message = event.message;
  if (event.type === 'message_end' && message && typeof message === 'object' && !Array.isArray(message)) {
    if (message.role !== 'assistant' || message.stopReason === 'error') return;
    const text = typeof event.text === 'string' ? event.text
      : Array.isArray(message.content) ? message.content.map(block => block && typeof block === 'object'
        && !Array.isArray(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('\n') : '';
    if (!text.trim()) return;
    if (typeof message.timestamp === 'number' && Number.isSafeInteger(message.timestamp)) return {key:'pi-message:' + message.timestamp,text};
    if (typeof event.id === 'string') return {key:'native-message:' + event.id,text};
  }
  if (event.type === 'message_completed' && typeof event.id === 'string' && typeof event.text === 'string' && event.text.trim()) {
    return {key:'native-message:' + event.id,text:event.text};
  }
}

/** Metadata only. Native message identity and the two task-file observations travel together. */
export class AnswerDeliveries {
  private readonly active = new Map<string, Turn>();
  private readonly finishing = new Map<string, Promise<boolean>>();

  constructor(private readonly workspaces: Workspaces, private readonly changed: (id: string) => void) {}

  async begin(id: string, requestId: string) {
    await this.finishing.get(id);
    if (this.active.size + this.finishing.size >= MAX_ACTIVE) return;
    const task = await this.workspaces.lookup(id);
    // These three adapters have native message identities available in both
    // their live event stream and persisted history.
    if (!['pi','codex','claude'].includes(task?.engine ?? 'pi')) return;
    const binding = taskBinding(task);
    if (!binding) return;
    const before = await this.snapshot(id);
    if (this.active.size + this.finishing.size >= MAX_ACTIVE || !before.size) return;
    if (taskBinding(await this.workspaces.lookup(id)) !== binding) return;
    this.active.set(id, { requestId, binding, before, started: false });
  }

  cancel(id: string, requestId: string) {
    if (this.active.get(id)?.requestId === requestId) this.active.delete(id);
  }

  observe(id: string, value: JsonValue): Promise<boolean> | undefined {
    const turn = this.active.get(id);
    if (!turn || !value || typeof value !== 'object' || Array.isArray(value)) return;
    const phase = runLifecycle(value.type);
    if (phase === 'running') turn.started = true;
    if (turn.started) {
      const answer = completedAnswer(value);
      if (answer && DELIVERY_MESSAGE_KEY.test(answer.key)) turn.answer = answer;
    }
    if (phase !== 'settled' && phase !== 'interrupted') return;
    this.active.delete(id);
    if (phase !== 'settled' || value.aborted === true || (value.status && value.status !== 'completed') || !turn.answer) return;
    const work = this.finish(id, turn, turn.answer).catch(() => false).then(saved => {
      if (saved) this.changed(id);
      return saved;
    }).finally(() => this.finishing.delete(id));
    this.finishing.set(id, work);
    return work;
  }

  async list(id: string, keys: Set<string>) {
    const task = await this.workspaces.lookup(id);
    const binding = taskBinding(task);
    if (!binding || !task?.taskRoot) return;
    const rows = await readDeliveryRows(task.taskRoot,binding,keys);
    const result = [];
    // A bounded response and availability reads. A second access check occurs
    // at the existing file grant when the user clicks the link.
    for (const row of rows) {
      const files = [];
      for (const {path, fingerprint} of row.files) {
        const evidence = await this.fileEvidence(id, path);
        const available = evidence === fingerprint;
        files.push({ path, available, ...(available ? {version:deliveryVersion(task,path,fingerprint)} : {}) });
      }
      result.push({ key: row.key, files });
    }
    if (taskBinding(await this.workspaces.lookup(id)) === binding) return result;
  }

  private async finish(id: string, turn: Turn, {key,text}: CompletedAnswer) {
    const after = await this.snapshot(id);
    const produced = new Map<string,string>();
    for (const [root, files] of after) {
      const before = turn.before.get(root);
      if (!before) continue;
      for (const [path, fingerprint] of files) if (before.get(path) !== fingerprint) produced.set(path,fingerprint);
    }
    const named = new Map<string,string>();
    for (const path of namedFiles(text)) {
      const evidence = await this.fileEvidence(id, path);
      if (evidence) named.set(path,evidence);
      if (named.size === MAX_FILES) break;
    }
    const html = !named.size && !produced.size ? standaloneHtml(text) : undefined;
    if (!named.size && !produced.size && !html) return false;
    const publish = async () => {
      const task = await this.workspaces.lookup(id);
      if (!task?.taskRoot || taskBinding(task) !== turn.binding) return false;
      const additional = [...produced].filter(([path]) => !named.has(path)).sort(([left],[right]) => left.localeCompare(right));
      const files = [...named,...additional].slice(0, MAX_FILES).map(([path,fingerprint]) => ({path,fingerprint}));
      if (html) {
        const directory = await checkedTaskRoot(join(task.taskRoot,'artifacts'));
        const name = 'answer-' + createHash('sha256').update(JSON.stringify([turn.binding,key])).digest('hex').slice(0,24) + '.html';
        const temp = join(directory,'.'+randomUUID()+'.tmp');
        try {
          await writeFile(temp,html,{mode:0o600,flag:'wx'});
          await link(temp,join(directory,name));
        } finally { await unlink(temp).catch(() => undefined); }
        const path = '../artifacts/'+name;
        const fingerprint = await this.fileEvidence(id,path);
        if (fingerprint) files.push({path,fingerprint});
      }
      if (!files.length || taskBinding(await this.workspaces.lookup(id)) !== turn.binding) return false;
      await writeDeliveryRow(task.taskRoot,{binding:turn.binding,key,files});
      return true;
    };
    const fence = this.workspaces.backupWriterFence;
    return fence ? fence.runWriter('platform', publish) : publish();
  }

  private async snapshot(id: string) {
    const result = new Map<string, Snapshot>();
    for (const root of roots) {
      try {
        const files = await this.scan(id, root);
        if (files) result.set(root, files);
      } catch { /* An incomplete subtree cannot establish a new deliverable. */ }
    }
    return result;
  }

  private async scan(id: string, root: string) {
    const files: Snapshot = new Map();
    const directories = [root];
    const deadline = Date.now() + 300;
    let visited = 0;
    for (const path of directories) {
      const directory = await opendir(await this.workspaces.file(id, path));
      for await (const entry of directory) {
        if (++visited > 1800 || Date.now() >= deadline) return;
        if (entry.name.startsWith('.') || excluded.test(entry.name) || privateName.test(entry.name)) continue;
        const child = path ? path + '/' + entry.name : entry.name;
        if (entry.isDirectory() && child.length <= 280) directories.push(child);
        if (!entry.isFile() || !deliveryPath(child)) continue;
        const evidence = await this.fileEvidence(id, child);
        if (evidence) files.set(child, evidence);
      }
    }
    return files;
  }

  private async fileEvidence(id: string, path: string) {
    try {
      const task = await this.workspaces.lookup(id);
      if (!task?.taskRoot || !taskBinding(task)) return;
      const intended = join(task.cwd, path);
      const full = await this.workspaces.file(id, path);
      // Resolved aliases are intentionally omitted even within the same task.
      if (full !== intended) return;
      const info = await lstat(full);
      return deliveryFingerprint(info);
    } catch { return; }
  }
}
