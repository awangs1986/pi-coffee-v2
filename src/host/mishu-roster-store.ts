import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {closeSync, lstatSync, mkdirSync, openSync, realpathSync, type Stats} from 'node:fs';
import {dirname, join, relative} from 'node:path';
import type {HistoryEntry} from '../shared/protocol.js';
import {updateAssignmentScope} from './mishu-assignment.js';
import {isWechatRequest, progressScope, retire as retireWechat, unchangedAfterWatchEdit, updateWechatScope,
  type Input} from './mishu-wechat-inbox.js';
import {updateInquiryScope} from './mishu-inquiry.js';
import type {InterventionCommand, Permit} from './mishu-intervention.js';
import {updateTaskMemoryScope} from './mishu-task-memory.js';

export type ReportEntry = Extract<HistoryEntry, {kind:'assistant'}>;
export interface RosterReport {
  secretaryId: string; targetId: string; epoch?: number; factKey: string;
  text: string; at: string; requestId?: string; afterMessageKey?: string;
}

export interface WatchGoal {id: string; objective: string; since: number}
export interface Watch {
  id: string;
  title: string;
  indefinite?: boolean;
  until?: number;
  timeZone?: string;
  goals?: WatchGoal[];
  intervention?: Permit;
}
export interface Member {id: string; binding: string; epoch?: number; watch?: Watch}
export interface WatchCommand {id:string; action:'watch'|'stop'; until?:number; timeZone?:string; completion?:true; objective?:string}
interface Addition {action:'add'; id:string; binding:string; requestId:string; text:string; original?:{requestId:string;text:string}}
export type WatchChange = (WatchCommand | InterventionCommand) & {requestId:string; text:string; watchId?:string};
export interface Secretary extends Member {
  roleId?: string; engine?: 'pi'|'codex'; nativeId?: string;
  initialModel?: {provider:string;id:string};
}
export interface Selection {revision: number; source?: Secretary; targets: Member[]}
interface Receipt {operationId: string; digest: string; source: string; revision: number | null}

function safeAccess(info:Stats, kind:'parent'|'private'|'file') {
  if (process.platform === 'win32') return true; // POSIX ids and modes are unavailable.
  if (info.uid !== process.geteuid?.()) return false;
  const mode = info.mode & 0o777;
  if (kind === 'parent') return (mode & 0o722) === 0o700; // Disallow replacing the private root.
  if (kind === 'private') return mode === 0o700;
  // SQLite's historical 0644 files are reachable only through the owned
  // 0700 directories. Allow those read bits on a single-link file only.
  return (mode & ~0o044) === 0o600;
}

function checkDatabase(path:string) {
  let present = false;
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const info = lstatSync(path+suffix,{throwIfNoEntry:false});
    if (!info) continue;
    if (!info.isFile() || info.nlink !== 1 || !safeAccess(info,'file')) throw Error('Invalid MISHU file');
    if (!suffix) present = true;
  }
  return present;
}

function openDatabase(path:string, present:boolean) {
  if (!present) closeSync(openSync(path,'wx',0o600));
  return new DatabaseSync(path);
}

// One Host owns both generations' coordination lock. Never deserialize old
// state.json, credentials, queued instructions, or summaries into this ledger.
export class RosterStore {
  onReport?: (secretaryId: string, entry: ReportEntry) => void;
  activePhoneRead?: () => Input | undefined;
  private writer?: DatabaseSync;
  private database?: DatabaseSync;
  // Web queue permissions exist only in this process. Retain the bounds
  // of consecutive committed watch edits and one revision per changed
  // member, never the messages, grants or a replayable queue.
  private watchEdits?: {from:number;to:number;changed:Map<string,number>};

  spansWatchEdits(from:number,to:number,progress:string|null) {
    const chain = this.watchEdits;
    return !!chain && chain.to === to && chain.from <= from &&
      (!progress || (chain.changed.get(progress) ?? 0) <= from);
  }
  constructor(private readonly root: string, private readonly account: string, private readonly readOnly = false) {}

  private open(create = false) {
    if (create && this.readOnly) throw Error('Read-only MISHU storage');
    if (this.database) return this.database;
    const parent = dirname(this.root), dir = join(this.root, 'r1'), path = join(dir, 'roster.sqlite');
    for (const directory of [parent, this.root, dir]) {
      let info = lstatSync(directory,{throwIfNoEntry:false});
      if (!info) {
        if (!create) return;
        // Workspaces owns the parent. Only create a child of a verified directory.
        if (directory === parent) throw Error('Missing Coffee storage');
        mkdirSync(directory,{mode:0o700});
        info = lstatSync(directory);
      }
      if (!info.isDirectory() || !safeAccess(info,directory === parent ? 'parent' : 'private') ||
          relative(realpathSync(directory),directory))
        throw Error('Invalid MISHU storage');
    }
    const lock = join(this.root, 'writer.sqlite');
    const present = checkDatabase(path);
    if (!present && !create) return;
    const writer = this.readOnly ? undefined : openDatabase(lock,checkDatabase(lock));
    let db: DatabaseSync | undefined;
    try {
      writer?.exec('BEGIN EXCLUSIVE');
      db = this.readOnly ? new DatabaseSync(path,{readOnly:true}) : openDatabase(path,present);
      if (create) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS roster (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), account TEXT NOT NULL, data TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS receipts (
            operationId TEXT PRIMARY KEY, digest TEXT NOT NULL, source TEXT NOT NULL,
            expectedRevision INTEGER NOT NULL, revision INTEGER
          );
        `);
        db.prepare('INSERT OR IGNORE INTO roster VALUES (1, ?, ?)').run(this.account, JSON.stringify({revision: 0, targets: []}));
      }
      if (db.prepare('SELECT account FROM roster WHERE singleton=1').get()?.account !== this.account)
        throw Error('MISHU account mismatch');
      this.writer = writer;
      return this.database = db;
    } catch (error) {
      db?.close(); writer?.close(); throw error;
    }
  }

  read(): Selection {
    const db = this.open();
    if (!db) return {revision: 0, targets: []};
    const row = db.prepare('SELECT data FROM roster WHERE singleton=1').get();
    const state = JSON.parse(String(row?.data));
    if (!Number.isSafeInteger(state.revision) || !Array.isArray(state.targets) || state.targets.length > 10)
      throw Error('Invalid MISHU roster');
    return state;
  }

  receipt(operationId: string) {
    return this.open()?.prepare('SELECT * FROM receipts WHERE operationId=?').get(operationId) as unknown as Receipt | undefined;
  }

  assignmentStorage() {
    const db = this.open();
    if (!db) throw Error('No configured secretary');
    return db;
  }

  // The secretary history itself is the durable delivery destination. A WS
  // notice only mirrors a committed row and never invokes a native session.
  publishReport(report: RosterReport, checkpoint?: (db: DatabaseSync, inserted:boolean) => void, next?: Selection) {
    const state = this.read(), source = state.source;
    const {secretaryId,targetId,epoch,factKey,at,text,requestId} = report;
    if (!source || source.id !== secretaryId || !epoch || !factKey || !text || text.length > 8000 ||
        !state.targets.some(t => t.id === targetId && t.epoch === epoch)) return;
    const db = this.open()!;
    const entry: ReportEntry = {kind:'assistant', id:'mishu-report:' + randomUUID(), text, at};
    db.exec('BEGIN IMMEDIATE');
    let inserted;
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS reports (
        secretary TEXT, target TEXT, epoch INTEGER, fact TEXT, request TEXT, entry TEXT,
        PRIMARY KEY(secretary,target,epoch,fact)
      )`);
      // Keep the native ordering hint private to this ledger. A live
      // notice and its replay expose exactly the same display entry.
      const stored = JSON.stringify({...entry,afterMessageKey:report.afterMessageKey});
      inserted = db.prepare('INSERT OR IGNORE INTO reports VALUES (?, ?, ?, ?, ?, ?)')
        .run(secretaryId, targetId, epoch, factKey, requestId ?? null, stored).changes;
      checkpoint?.(db, !!inserted);
      const chain = next ? this.saveSelection(db,next) : this.watchEdits;
      db.exec('COMMIT');
      this.watchEdits = chain;
    } catch (error) {db.exec('ROLLBACK'); throw error;}
    if (inserted) this.onReport?.(secretaryId, entry);
    return true;
  }

  reports(secretaryId: string): {entry:ReportEntry; afterMessageKey?:string}[] {
    const db = this.open();
    if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reports'").get()) return [];
    return db.prepare('SELECT entry FROM reports WHERE secretary=? ORDER BY rowid DESC LIMIT 100')
      .all(secretaryId).reverse().map(row => {
        const {afterMessageKey,...entry} = JSON.parse(String(row.entry));
        return {entry,afterMessageKey};
      });
  }

  // The account check and exclusive writer lock in open() cover this table.
  // Existing r1 installations have no expression table until the first edit.
  expression(secretaryId: string): {version: number; value?: unknown} {
    const db = this.open();
    if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='expressions'").get()) return {version: 0};
    const row = db.prepare('SELECT version, data FROM expressions WHERE secretary=?').get(secretaryId);
    return row ? {version: Number(row.version), value: JSON.parse(String(row.data))} : {version: 0};
  }

  saveExpression(secretaryId: string, version: number, value: unknown) {
    const db = this.open(true)!;
    db.exec(`CREATE TABLE IF NOT EXISTS expressions (
      secretary TEXT PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL
    )`);
    const data = JSON.stringify(value);
    const result = version === 0
      ? db.prepare('INSERT OR IGNORE INTO expressions VALUES (?, 1, ?)').run(secretaryId, data)
      : db.prepare('UPDATE expressions SET version=version+1, data=? WHERE secretary=? AND version=?')
        .run(data, secretaryId, version);
    if (result.changes !== 1) throw Error('MISHU expression changed');
  }

  pendingSource(revision: number) {
    const pending = this.open()?.prepare(
      'SELECT source FROM receipts WHERE revision IS NULL AND expectedRevision=? ORDER BY rowid DESC LIMIT 1'
    ).get(revision);
    return pending ? String(pending.source) : undefined;
  }

  // Reserve a first Chat before workspace allocation. Interrupted operations
  // can only share that reservation while the same roster revision is active.
  reserve(operationId: string, digest: string, state: Selection, existing?: string) {
    const source = existing ?? (!state.source ? this.pendingSource(state.revision) : undefined) ?? randomUUID();
    this.open(true)!.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?, NULL)')
      .run(operationId, digest, source, state.revision);
    return source;
  }

  // A Pi role can exist before Pi flushes its first native transcript.
  // Keep the witness separate from the roster revision and brain token.
  hasPiTranscript(roleId:string):boolean {
    const db = this.open();
    return !!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pi_transcripts'").get() &&
      !!db.prepare('SELECT 1 FROM pi_transcripts WHERE role=?').get(roleId);
  }

  recordPiTranscript(roleId:string) {
    const db = this.open()!;
    db.exec('CREATE TABLE IF NOT EXISTS pi_transcripts(role TEXT PRIMARY KEY)');
    db.prepare('INSERT OR IGNORE INTO pi_transcripts VALUES (?)').run(roleId);
  }

  // Browser display only. Never replay this history as an engine prompt.
  priorDisplay(roleId:string):HistoryEntry[] | undefined {
    const db = this.open();
    if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='brain_display'").get()) return;
    const row = db.prepare('SELECT entries FROM brain_display WHERE role=?').get(roleId);
    return row ? JSON.parse(String(row.entries)) : undefined;
  }

  // Arm only the latest, still-authorized grant for each target at the switch.
  // A later dispatch in the same conversation can never replace that grant.
  private armHandoffs(db:DatabaseSync,state:Selection) {
    const source=state.source;
    if(!source?.roleId || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='assignments'").get())return;
    db.exec(`CREATE TABLE IF NOT EXISTS brain_handoffs(
      role TEXT NOT NULL, target TEXT NOT NULL, revision INTEGER NOT NULL, assignment TEXT NOT NULL,
      request TEXT, fingerprint TEXT, packet TEXT, status TEXT NOT NULL,
      PRIMARY KEY(role,target), UNIQUE(role,request))`);
    for(const target of state.targets){
      db.prepare(`INSERT INTO brain_handoffs(role,target,revision,assignment,status)
        SELECT ?,targetId,liveRevision,id,
          CASE WHEN EXISTS(SELECT 1 FROM brain_handoffs h WHERE h.assignment=assignments.id
            AND h.status IN ('pending','unknown')) THEN 'unknown' ELSE 'ready' END
        FROM assignments WHERE sourceId=? AND sourceBinding=?
        AND liveRevision=? AND targetId=? AND targetBinding=? AND membershipEpoch=?
        ORDER BY rowid DESC LIMIT 1`).run(source.roleId,source.id,source.binding,state.revision,
          target.id,target.binding,target.epoch??0);
    }
  }

  handoff(source:Secretary,target:Member,revision:number) {
    const db=this.open();
    if(!source.roleId||!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='brain_handoffs'").get())return;
    return db.prepare(`SELECT h.status,h.request,h.fingerprint,h.assignment,a.original,a.work,a.nativeRunId,a.requestId,a.state
      FROM brain_handoffs h JOIN assignments a ON a.id=h.assignment
      WHERE h.role=? AND h.target=? AND h.revision=? AND a.targetId=h.target AND a.liveRevision=h.revision
      AND a.sourceId=? AND a.sourceBinding=? AND a.targetBinding=? AND a.membershipEpoch=?
      AND NOT EXISTS (SELECT 1 FROM assignments n WHERE n.sourceId=a.sourceId AND n.targetId=a.targetId AND n.rowid>a.rowid)`)
      .get(source.roleId,target.id,revision,source.id,source.binding,target.binding,target.epoch??0);
  }

  handoffStatus(source:Secretary,target:Member,revision:number,assignment?:string) {
    if(!assignment)return;
    const row=this.handoff(source,target,revision);
    if(row?.assignment===assignment)return {mode:'lightweight',state:row.status,requestId:row.request};
  }

  bindHandoff(role:string,target:string,revision:number,assignment:string,request:string,fingerprint:string,packet:string){
    const result=this.assignmentStorage().prepare(`UPDATE brain_handoffs SET request=?,fingerprint=?,packet=?,status='pending'
      WHERE role=? AND target=? AND revision=? AND assignment=? AND status='ready'`)
      .run(request,fingerprint,packet,role,target,revision,assignment);
    if(!result.changes)throw Error('Handoff already bound');
  }

  endHandoff(role:string,request:string,settled:boolean){
    this.assignmentStorage().prepare(`UPDATE brain_handoffs SET status=? WHERE role=? AND request=? AND status='pending'`)
      .run(settled?'consumed':'unknown',role,request);
  }

  private saveSelection(db:DatabaseSync, state:Selection, operationId?:string) {
    const before = this.read();
    updateTaskMemoryScope(db, before, state);
    updateWechatScope(db, before, state, this.activePhoneRead?.());
    db.prepare('UPDATE roster SET data=? WHERE singleton=1').run(JSON.stringify(state));
    updateAssignmentScope(db, state, operationId);
    if (!state.source) retireWechat(db);
    updateInquiryScope(db, state);
    const unchanged = unchangedAfterWatchEdit(before,state);
    if (!unchanged) return;
    const previous = this.watchEdits?.to === before.revision ? this.watchEdits : undefined;
    const changed = new Map(previous?.changed);
    for (const member of state.targets) {
      const identity = progressScope(member);
      if (identity && !unchanged.includes(identity)) changed.set(identity,state.revision);
    }
    return {from:previous?.from ?? before.revision,to:state.revision,changed};
  }

  save(state: Selection, operationId?: string, fingerprint?: string, display?:HistoryEntry[], change?: WatchChange|Addition) {
    const db = this.open(true)!;
    db.exec('BEGIN IMMEDIATE');
    try {
      const before=this.read().source;
      const chain = this.saveSelection(db,state,operationId);
      if(before && state.source && before.id===state.source.id && before.binding===state.source.binding &&
         before.roleId!==state.source.roleId && display) this.armHandoffs(db,state);
      if (change && state.source) {
        const history = change.action === 'add' ? 'roster_additions' : 'watch_changes';
        db.exec(`CREATE TABLE IF NOT EXISTS ${history} (
          secretary TEXT, request TEXT, revision INTEGER, instruction TEXT, PRIMARY KEY(secretary, request)
        )`);
        db.prepare(`INSERT INTO ${history} VALUES (?, ?, ?, ?)`).run(
          state.source.id, change.requestId, state.revision, JSON.stringify(change));
        if (isWechatRequest(change.requestId)) {
          // Only the originating input can carry this exact confirmed edit
          // forward. A concurrent Web change still invalidates the answer.
          const result = db.prepare("UPDATE wechat_inbox SET revision=? WHERE id=? AND state='started' AND revision=?")
            .run(state.revision,change.requestId,state.revision - 1);
          if (!result.changes) throw Error('Expired roster request');
        }
      }
      if (display && state.source?.roleId) {
        db.exec('CREATE TABLE IF NOT EXISTS brain_display(secretary TEXT PRIMARY KEY, role TEXT UNIQUE, entries TEXT NOT NULL)');
        db.prepare('INSERT OR REPLACE INTO brain_display VALUES (?,?,?)')
          .run(state.source.id, state.source.roleId, JSON.stringify(display));
      }
      if (operationId && fingerprint && state.source) {
        // No allocation for an existing window. Record the operation only as
        // part of the commit so a failed /setup-mishu cannot reserve its ID.
        db.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?, ?)')
          .run(operationId, fingerprint, state.source.id, state.revision - 1, state.revision);
      } else if (operationId) db.prepare('UPDATE receipts SET revision=? WHERE operationId=?').run(state.revision, operationId);
      db.exec('COMMIT');
      this.watchEdits = chain;
    } catch (error) {db.exec('ROLLBACK'); throw error;}
  }

  close() {
    this.database?.close(); this.writer?.close();
  }
}
