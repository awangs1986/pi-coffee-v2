import {createHash, randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Member, Secretary, Selection} from './mishu-roster-store.js';
import {field, ownerText, type WechatAccount} from './mishu-ilink.js';

interface Window {id:string; lastUserAt:number}
export interface WechatPolicy {
  wechatWindow(previous:Window|undefined, user:{kind:'user';id:string;at:number;text:string}, receivedAt:number):Window|undefined;
  wechatActive(window:Window|undefined, id:string, now:number):boolean;
}
export interface Pair {
  id:string;
  source:Secretary;
  since:number;
  account:WechatAccount;
  cursor:string;
  window?:Window;
  reauthenticate?:boolean;
}
export interface Input {
  id:string; pairId:string; text:string; context:string; originalAt:number; windowId:string|null; revision:number;
  progress:string|null; actionScope:string|null;
}
export interface QueuedAction {actionScope:string|null; member?:Member; refusal?:string}
export interface Output extends Input {
  clientId:string; eventId:string; answer:string; target:string|null;
}
export const isWechatRequest = (id:string) => id.startsWith('wechat-r1-');
const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const memberIdentity = ({id,binding,epoch}:Member) => JSON.stringify({id,binding,epoch});
export const progressScope = (member?:Member) =>
  member?.id && member.binding && member.epoch && Number.isSafeInteger(member.epoch) && member.epoch > 0
    ? memberIdentity(member) : null;
const hasProgress = (db:DatabaseSync) =>
  db.prepare("SELECT 1 FROM pragma_table_info('wechat_inbox') WHERE name='progress'").get();
const hasActionScope = (db:DatabaseSync) =>
  db.prepare("SELECT 1 FROM pragma_table_info('wechat_inbox') WHERE name='actionScope'").get();
// These are Host-issued operation kinds. The original target and command
// must still match the complete proof at delivery on either channel.
const afterWatchEdit = ['stop','revoke','review'];
export const continuesAfterWatchEdit = (scope:string|null) =>
  afterWatchEdit.some(kind=>scope?.startsWith(kind+':'));

function prepareRoutes(db:DatabaseSync) {
  // Older messages have no proof of which member the user meant.
  if (!hasProgress(db)) db.exec('ALTER TABLE wechat_inbox ADD COLUMN progress TEXT');
  if (!hasActionScope(db)) db.exec('ALTER TABLE wechat_inbox ADD COLUMN actionScope TEXT');
  // Keep the index free of the reply tokens. Restrict expiry scans to
  // live routes even after years of message IDs and receipts.
  db.exec(`PRAGMA secure_delete=ON;
    CREATE INDEX IF NOT EXISTS wechat_routes ON wechat_inbox(pairId,windowId,originalAt) WHERE context<>'';`);
}

// Only a watch change on a different member may advance a queued
// query or its verified, unsent answer. Compare consecutive revisions. A
// missed transition, removal, new epoch or engine switch breaks the chain.
export function unchangedAfterWatchEdit(before:Selection, after:Selection) {
  if (!before.source || after.revision !== before.revision + 1 ||
      JSON.stringify(before.source) !== JSON.stringify(after.source) ||
      before.targets.length !== after.targets.length) return;
  const unchanged:string[] = [];
  for (const [i,member] of before.targets.entries()) {
    const next = after.targets[i], identity = progressScope(member);
    if (!identity || identity !== progressScope(next)) return;
    if (JSON.stringify(member.watch) === JSON.stringify(next.watch)) unchanged.push(identity);
  }
  if (unchanged.length !== before.targets.length) return unchanged;
}

export function updateWechatScope(db:DatabaseSync, before:Selection, after:Selection, read?:Input) {
  if (!before.source || !hasProgress(db)) return;
  const unchanged = unchangedAfterWatchEdit(before,after);
  if (!unchanged) return;
  if (hasActionScope(db)) db.prepare(`UPDATE wechat_inbox SET revision=?
    WHERE revision=? AND state='pending' AND context<>'' AND progress IS NULL
      AND pairId=(SELECT json_extract(data,'$.id') FROM wechat_pair WHERE singleton=1
        AND json_extract(data,'$.source.id')=? AND json_extract(data,'$.source.binding')=?)
      AND substr(actionScope,1,instr(actionScope,':')-1) IN (SELECT value FROM json_each(?))`)
    .run(after.revision,before.revision,before.source.id,before.source.binding,JSON.stringify(afterWatchEdit));
  if (!unchanged.length) return;
  db.prepare(`UPDATE wechat_inbox SET revision=? WHERE revision=? AND context<>''
    AND pairId=(SELECT json_extract(data,'$.id') FROM wechat_pair WHERE singleton=1
      AND json_extract(data,'$.source.id')=? AND json_extract(data,'$.source.binding')=?)
    AND progress IN (SELECT value FROM json_each(?))
    AND (state='pending' OR
      (state='started' AND id=? AND pairId=? AND windowId=? AND text=? AND progress=?) OR
      (state='answered' AND EXISTS (
      SELECT 1 FROM wechat_replies WHERE requestId=wechat_inbox.id AND eventId IN ('direct','brief')
        AND state='pending' AND target=wechat_inbox.progress)))`)
    .run(after.revision,before.revision,before.source.id,before.source.binding,JSON.stringify(unchanged),
      read?.id??null,read?.pairId??null,read?.windowId??null,read?.text??null,read?.progress??null);
}

export function register(db:DatabaseSync, pair:Pair) {
  db.exec(`CREATE TABLE IF NOT EXISTS wechat_pair(singleton INTEGER PRIMARY KEY CHECK(singleton=1), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS wechat_inbox (
      id TEXT PRIMARY KEY, pairId TEXT NOT NULL, fingerprint TEXT NOT NULL, originalAt INTEGER NOT NULL,
      receivedAt INTEGER NOT NULL, timeBasis TEXT NOT NULL, windowId TEXT, revision INTEGER NOT NULL,
      state TEXT NOT NULL, text TEXT NOT NULL, context TEXT NOT NULL, conflict INTEGER DEFAULT 0, progress TEXT, actionScope TEXT
    );
    CREATE INDEX IF NOT EXISTS wechat_pending ON wechat_inbox(pairId,state);
    CREATE TABLE IF NOT EXISTS wechat_replies (
      clientId TEXT PRIMARY KEY, requestId TEXT NOT NULL, eventId TEXT NOT NULL, answer TEXT NOT NULL,
      target TEXT, state TEXT NOT NULL, attemptedAt INTEGER, finishedAt INTEGER, UNIQUE(requestId,eventId)
    );
    CREATE INDEX IF NOT EXISTS wechat_outbound ON wechat_replies(state);`);
  prepareRoutes(db);
  db.prepare('INSERT INTO wechat_pair VALUES (1,?)').run(JSON.stringify(pair));
}

// A reply token is transport data. Keep the message identity, evidence and
// delivery receipt after it expires. A direct message without an active
// report window has its own original one-hour deadline.
export function expireRoutes(db:DatabaseSync, policy:WechatPolicy, pair:Pair, now:number) {
  const window = pair.window;
  const keep = window && (now < window.lastUserAt || policy.wechatActive(window,window.id,now)) ? window.id : null;
  db.prepare(`UPDATE wechat_inbox SET context='' WHERE pairId=? AND context<>'' AND (
    (windowId IS NOT NULL AND windowId IS NOT ?) OR (windowId IS NULL AND originalAt<?))`)
    .run(pair.id,keep,now-3_600_000);
  const direct = db.prepare(`SELECT min(originalAt) AS oldest FROM wechat_inbox
    WHERE pairId=? AND context<>'' AND windowId IS NULL`).get(pair.id)?.oldest;
  // Exactly one hour remains eligible. An idle or disconnected receiver
  // still needs a deadline, independent of the next successful poll.
  return Math.min(keep ? window!.lastUserAt : Infinity,typeof direct === 'number' ? direct : Infinity) + 3_600_001;
}

export function recover(db:DatabaseSync, policy:WechatPolicy, pair:Pair, now:number) {
  prepareRoutes(db);
  // A lost receipt never authorizes another native run or external send.
  db.exec(`UPDATE wechat_inbox SET state='unknown',text='' WHERE state='started';
    UPDATE wechat_replies SET state='unknown',answer='' WHERE state='sending';`);
  return expireRoutes(db,policy,pair,now);
}

export function retire(db:DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='wechat_pair'").get()) return;
  // Invalidate only not-yet-delivered authority derived from this binding.
  // A pending native approval belongs to its current run, never to the phone.
  const inputs = `(SELECT id FROM wechat_inbox WHERE
    pairId=(SELECT json_extract(data,'$.id') FROM wechat_pair WHERE singleton=1))`;
  const fromPhone = 'requestId IN ' + inputs;
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='assignments'").get()) {
    db.prepare(`UPDATE assignments SET state='cancelled',liveRevision=NULL,revokedAt=?,revokedBy='wechat-unbound'
      WHERE state IN ('reserved','queued','held') AND ${fromPhone}`).run(new Date().toISOString());
  }
  const batches = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='survey_batches'").get();
  if (batches) db.exec(`UPDATE survey_batches SET state='stopped',stoppedBy='wechat-unbound'
    WHERE state IN ('pending','running') AND (${fromPhone} OR approvedBy IN ${inputs})`);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='inquiries'").get()) {
    const granted = batches ? ` OR requestId IN (SELECT requestId FROM survey_batches WHERE approvedBy IN ${inputs})` : '';
    db.exec(`UPDATE inquiries SET state='cancelled' WHERE state IN ('reserved','queued') AND (${fromPhone}${granted})`);
  }
  db.exec(`DELETE FROM wechat_pair;
    UPDATE wechat_inbox SET state=CASE WHEN state='pending' THEN 'cancelled' WHEN state='started' THEN 'unknown' ELSE state END,
      context='', text='' WHERE context<>'' OR text<>'';
    UPDATE wechat_replies SET state=CASE WHEN state='sending' THEN 'unknown' ELSE 'cancelled' END,answer=''
      WHERE state IN ('pending','sending');`);
}

export function ownerBatch(db:DatabaseSync, pair:Pair, page:Record<string,unknown>, now:number) {
  const messages = page.msgs ?? [];
  if (!Array.isArray(messages) || messages.length > 128) throw Error('Invalid iLink batch');
  const items = [], fresh = new Set<string>();
  const known = db.prepare('SELECT 1 FROM wechat_inbox WHERE id=?');
  for (const message of messages) {
    const item = ownerText(pair.account,message);
    if (!item) continue;
    const id = 'wechat-r1-' + digest([pair.account.bot,pair.account.user,item.id]);
    items.push({...item,id});
    const at = item.at ?? now;
    if (at >= pair.since && at <= now && now-at <= 3_600_000 &&
        (!pair.window || at >= pair.window.lastUserAt) && !known.get(id)) fresh.add(item.text);
  }
  return {items,fresh,cursor:page.get_updates_buf,now};
}

// This runs in one Host transaction. Do not advance even the in-memory cursor
// if the batch cannot be admitted. An existing ID never acquires a new grant.
export function receive(db:DatabaseSync, policy:WechatPolicy, pair:Pair, batch:ReturnType<typeof ownerBatch>,
  revision:number, questions:Map<string,QueuedAction>) {
  const {now,items,cursor} = batch;
  let available = 128 - Number(db.prepare("SELECT count(*) AS n FROM wechat_inbox WHERE pairId=? AND state='pending'").get(pair.id)?.n);
  const next = {...pair};
  for (const item of items) {
    const id = item.id;
    const fingerprint = digest([item.text,item.at,item.context]);
    const old = db.prepare('SELECT fingerprint FROM wechat_inbox WHERE id=?').get(id);
    if (old) {
      if (old.fingerprint !== fingerprint) db.prepare('UPDATE wechat_inbox SET conflict=1 WHERE id=?').run(id);
      continue;
    }
    const at = item.at ?? now;
    if (at < pair.since || at > now || now - at > 3_600_000 || next.window && at < next.window.lastUserAt) continue;
    if (--available < 0) throw Error('WeChat inbox full');
    next.window = policy.wechatWindow(next.window,{kind:'user',id,at,text:item.text},now);
    const windowId = next.window && policy.wechatActive(next.window,next.window.id,now) ? next.window.id : null;
    const question = questions.get(item.text);
    db.prepare(`INSERT INTO wechat_inbox
      (id,pairId,fingerprint,originalAt,receivedAt,timeBasis,windowId,revision,state,text,context,progress,actionScope)
      VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?,?)`).run(id,pair.id,fingerprint,at,now,item.at ? 'sender' : 'received',
        windowId,revision,item.text,item.context,progressScope(question?.member),question?.actionScope ?? null);
  }
  if (field(cursor,65536)) next.cursor = cursor;
  if (next.cursor !== pair.cursor || next.window !== pair.window)
    db.prepare('UPDATE wechat_pair SET data=? WHERE singleton=1').run(JSON.stringify(next));
  return {next,expiresAt:items.length ? expireRoutes(db,policy,next,now) : undefined};
}

export function status(db:DatabaseSync, pair:Pair) {
  const latest = db.prepare(`SELECT r.state,r.attemptedAt,r.finishedAt FROM wechat_replies r JOIN wechat_inbox i ON i.id=r.requestId
    WHERE i.pairId=? ORDER BY r.rowid DESC LIMIT 1`).get(pair.id);
  const conflicts = db.prepare('SELECT count(*) AS n FROM wechat_inbox WHERE pairId=? AND conflict=1').get(pair.id)?.n;
  const input = db.prepare('SELECT state FROM wechat_inbox WHERE pairId=? ORDER BY rowid DESC LIMIT 1').get(pair.id);
  return {lastInput:input?.state,lastReply:latest?.state,attemptedAt:latest?.attemptedAt,finishedAt:latest?.finishedAt,conflicts};
}

export function pending(db:DatabaseSync, pair:Pair):Input|Output|undefined {
  const output = db.prepare(`SELECT i.*,r.clientId,r.eventId,r.answer,r.target FROM wechat_replies r JOIN wechat_inbox i ON i.id=r.requestId
    WHERE r.state='pending' AND i.pairId=? ORDER BY r.rowid LIMIT 1`).get(pair.id) as unknown as Output | undefined;
  return output ?? db.prepare("SELECT * FROM wechat_inbox WHERE pairId=? AND state='pending' ORDER BY rowid LIMIT 1")
    .get(pair.id) as unknown as Input | undefined;
}

export function recordAnswer(db:DatabaseSync, input:Input, answer?:string, target?:Member, eventId='direct') {
  const updated = db.prepare("UPDATE wechat_inbox SET state=?,text='' WHERE id=? AND state='started'")
    .run(answer ? 'answered' : 'unknown',input.id);
  if (answer && updated.changes) db.prepare(`INSERT INTO wechat_replies
    (clientId,requestId,eventId,answer,target,state) VALUES (?,?,?,?,?,'pending')`)
    .run(randomUUID(),input.id,eventId,answer,target ? memberIdentity(target) : null);
}
