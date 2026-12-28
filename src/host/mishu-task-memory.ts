import {createHash, randomUUID} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {constants} from 'node:fs';
import {lstat, open, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import type {Member, RosterStore, Selection} from './mishu-roster-store.js';
import type {Workspaces} from './workspaces.js';
import {durableJson, privateDir, syncDir} from './restore-files.js';

type Instruction = {action:'save'; id:string; key:string; value:string} | {action:'recall'; id:string; key:string};
export interface MemoryCore {
  isTaskMemoryTurn(text:string):boolean;
  taskMemoryInstruction(rows:readonly {id:string; title:string}[], text:string):Instruction|undefined;
}

const hash = (text:string) => createHash('sha256').update(text).digest('hex');
const reads = channel('pi-coffee.mishu.task-memory.lookup');
type Access = {source:Member; target:Member; revision:number; requestId:string};
const sourceKey = (source:Member) => hash(JSON.stringify([source.id,source.binding,source.epoch]));

function ensureMemory(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS task_notes (
    revision INTEGER PRIMARY KEY AUTOINCREMENT, file TEXT NOT NULL UNIQUE, source TEXT NOT NULL,
    target TEXT NOT NULL, targetId TEXT NOT NULL, epoch INTEGER NOT NULL, field TEXT NOT NULL,
    request TEXT NOT NULL, digest TEXT, state TEXT NOT NULL, removal TEXT,
    UNIQUE(source,request)
  );
  CREATE INDEX IF NOT EXISTS task_notes_lookup ON task_notes(source,target,field,revision);
  CREATE INDEX IF NOT EXISTS task_notes_removal ON task_notes(removal);
  CREATE TABLE IF NOT EXISTS memory_choices (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, targetId TEXT NOT NULL, binding TEXT NOT NULL,
    epoch INTEGER NOT NULL, removedAt TEXT NOT NULL, state TEXT NOT NULL
  );`);
}

// Freeze the exact file set in the same transaction which ends supervision
// and withdraws any outstanding investigation. No file is opened here.
export function updateTaskMemoryScope(db:DatabaseSync, previous:Selection, next:Selection) {
  if (!previous.source) return;
  const source = sourceKey(previous.source);
  for (const member of previous.targets) {
    if (!member.epoch || next.source && sourceKey(next.source) === source &&
        next.targets.some(t => t.id === member.id && t.binding === member.binding && t.epoch === member.epoch)) continue;
    ensureMemory(db);
    const handle = randomUUID();
    db.prepare("INSERT INTO memory_choices VALUES (?,?,?,?,?,?,'pending')")
      .run(handle,source,member.id,member.binding,member.epoch,new Date().toISOString());
    db.prepare(`UPDATE task_notes SET removal=?,state='pending' WHERE source=? AND target=?
      AND (state='retained' OR (state IN ('live','staging') AND epoch=?))`).run(handle,source,member.binding,member.epoch);
  }
}

async function readFact(file:string, digest:string) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 16384) throw Error('Unsafe task note');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const current = await handle.stat();
    if (current.dev !== info.dev || current.ino !== info.ino) throw Error('Task note changed');
    const text = await handle.readFile('utf8');
    if (hash(text) !== digest) throw Error('Task note changed');
    return JSON.parse(text);
  } finally {await handle.close();}
}

// The account-bound roster database owns selection and revision metadata.
// A field is looked up by hash. Its contents live only in its own immutable
// file, never in a secondary text index or an in-memory book of other tasks.
export class TaskMemory {
  constructor(private readonly store:RosterStore, private readonly workspaces:Workspaces) {}

  // Recovery consumes only durable cleanup intents. Uncommitted writes
  // never become readable on restart, even if the rename already succeeded.
  async recover() {
    if (!this.store.read().revision) return;
    const db = this.store.assignmentStorage();
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_choices'").get()) return;
    const release = this.workspaces.backupWriterFence?.beginWriter('platform');
    try {
      const pending = db.prepare("SELECT id FROM memory_choices WHERE state='deleting' ORDER BY rowid LIMIT 50").all();
      for (const row of pending) await this.erase(db,String(row.id)).catch(() => {});
      const staged = db.prepare("SELECT file,revision,targetId FROM task_notes WHERE state='staging' LIMIT 50").all();
      for (const row of staged) {
        await this.mark(String(row.targetId),String(row.file),Number(row.revision));
        await this.remove(String(row.targetId),String(row.file));
        db.prepare("DELETE FROM task_notes WHERE file=? AND state='staging'").run(row.file);
      }
    } finally {release?.();}
  }

  choices(source:Member, directory:readonly {id:string; binding:string; title:string}[]) {
    const db = this.store.assignmentStorage();
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_choices'").get()) return [];
    return db.prepare(`SELECT * FROM memory_choices WHERE source=? AND state IN ('pending','deleting')
      ORDER BY state='pending' DESC,rowid DESC LIMIT 50`).all(sourceKey(source)).map(row => ({
        choiceId:row.id, targetId:row.targetId, state:row.state, removedAt:row.removedAt,
        title:directory.find(t => t.id === row.targetId && t.binding === row.binding)?.title ?? row.targetId,
      }));
  }

  async decide(source:Member, revision:number, id:string, choice:'keep'|'delete', operationId:string, digest:string) {
    const db = this.store.assignmentStorage();
    const release = this.workspaces.backupWriterFence?.beginWriter('platform');
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        const changed = db.prepare(`UPDATE memory_choices SET state=? WHERE id=? AND source=? AND
          (state='pending' OR (state='deleting' AND ?='delete'))`)
          .run(choice === 'keep' ? 'kept' : 'deleting',id,sourceKey(source),choice);
        if (!changed.changes) throw Error('Expired memory choice');
        db.prepare(`UPDATE task_notes SET state=CASE WHEN ?='delete' THEN 'deleting'
          WHEN digest IS NULL THEN 'staging' ELSE 'retained' END WHERE removal=? AND state='pending'`)
          .run(choice,id);
        db.prepare('INSERT INTO receipts VALUES (?,?,?,?,?)').run(operationId,digest,source.id,revision,revision);
        db.exec('COMMIT');
      } catch (error) {db.exec('ROLLBACK'); throw error;}
      // The decision and its receipt are already durable. An unavailable
      // file stays visible as "deleting", never as a fresh keep/delete choice.
      if (choice === 'delete') await this.erase(db,id).catch(() => {});
    } finally {release?.();}
  }

  private async erase(db:DatabaseSync, id:string) {
    const job = db.prepare("SELECT targetId FROM memory_choices WHERE id=? AND state='deleting'").get(id);
    if (!job) return;
    const files = db.prepare("SELECT file,revision FROM task_notes WHERE removal=? AND state='deleting'").all(id);
    // A notes-only backup sees the tombstone even if unlink is interrupted.
    for (const row of files) await this.mark(String(job.targetId),String(row.file),Number(row.revision));
    for (const row of files) {
      const file = String(row.file);
      await this.remove(String(job.targetId),file);
      db.prepare("DELETE FROM task_notes WHERE file=? AND removal=? AND state='deleting'").run(file,id);
    }
    db.prepare("UPDATE memory_choices SET state='deleted' WHERE id=? AND state='deleting'").run(id);
  }

  private async mark(target:string, file:string, revision:number) {
    if (!/^[0-9a-f-]{36}$/.test(file)) throw Error('Invalid note identity');
    const dir = await this.directory(target);
    await durableJson(join(dir,file + '.deleted'),{version:1,file,target,revision,deleted:true});
  }

  private async remove(target:string, file:string) {
    const dir = await this.directory(target);
    const path = join(dir,file + '.json');
    const info = await lstat(path).catch((e:NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (!info) return;
    if (!info.isFile() || info.nlink !== 1) throw Error('Unsafe note path');
    await unlink(path);
    await syncDir(dir);
  }

  private async directory(target:string, create = false) {
    const root = join(this.workspaces.root, '.coffee', 'mishu', 'r1', 'notes');
    await privateDir(root, create);
    const dir = join(root, hash(target));
    await privateDir(dir, create);
    return dir;
  }

  async apply(access:Access, command:Instruction, check:()=>Promise<void>) {
    const {target,requestId,revision} = access;
    const {action,id,key} = command;
    const result = {action,id,key,revision};
    const source = sourceKey(access.source);
    const field = hash(key);
    if (!target.epoch || id !== target.id) throw Error('Missing membership');
    const release = this.workspaces.backupWriterFence?.beginWriter('platform');
    try {
      const db = this.store.assignmentStorage();
      ensureMemory(db);
      if (command.action === 'save') {
        const dir = await this.directory(id, true);
        await check();
        const file = randomUUID();
        const row = db.prepare(`INSERT INTO task_notes(file,source,target,targetId,epoch,field,request,state)
          VALUES (?,?,?,?,?,?,?,'staging')`).run(file,source,target.binding,id,target.epoch,field,requestId);
        const note = {version:1, file, target:id, key, value:command.value, revision:Number(row.lastInsertRowid),
          at:new Date().toISOString(), requestId};
        await durableJson(join(dir, file + '.json'), note);
        await check();
        const saved = db.prepare("UPDATE task_notes SET state='live',digest=? WHERE file=? AND state='staging'")
          .run(hash(JSON.stringify(note)),file);
        return {...result,saved:saved.changes === 1};
      }
      const row = db.prepare(`SELECT file,digest FROM task_notes
        WHERE source=? AND target=? AND field=? AND (state='retained' OR (state='live' AND epoch=?))
        ORDER BY revision DESC LIMIT 1`).get(source,target.binding,field,target.epoch);
      reads.publish({id,revision,found:!!row});
      if (!row) return result;
      const file = String(row.file);
      if (!/^[0-9a-f-]{36}$/.test(file)) throw Error('Invalid note identity');
      const note = await readFact(join(await this.directory(id), file + '.json'),String(row.digest));
      await check();
      if (note.file !== file || note.version !== 1 || note.target !== id || note.key !== key) throw Error('Invalid note');
      return {...result,at:note.at,value:note.value};
    } finally {release?.();}
  }
}
