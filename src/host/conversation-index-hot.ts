import {createHash} from 'node:crypto';
import type {ConversationMeta} from './conversation-index.js';

type Mode = 'compact'|'detailed';
type SafeText = (text:string)=>boolean;

/** The Host owns bytes, admission, expiry and account isolation. This module
 * holds no page references or keys between calls. */
export interface HotIndexCache {
  readonly enabled:boolean;
  generation(id:string):symbol|undefined;
  get(id:string,mode:Mode):Buffer|undefined;
  set(id:string,mode:Mode,value:Buffer):void;
  invalidate(id:string,hard:boolean):void;
  commit(id:string,meta:ConversationMeta,operations:unknown[]):void;
  reused():void;
  built():void;
}

const PAGE_BYTES = 65536;
const MAX_RECORD_BYTES = 80 * 1024;
const HEADER = 128;

export function latestMode(args:any):Mode|undefined {
  if (Object.keys(args).some(key => key!=='displayMode' && key!=='limitBytes')) return;
  if (args.limitBytes!==undefined && args.limitBytes!==PAGE_BYTES && args.limitBytes!==String(PAGE_BYTES)) return;
  if (args.displayMode===undefined || args.displayMode==='detailed') return 'detailed';
  if (args.displayMode==='compact') return 'compact';
}

/** Shared by the SQLite worker and the Host so hits and misses have identical
 * cursor encoding. No cursor or mutable envelope is retained by the cache. */
export function indexPageCursor(s:{bindingEpoch:string;snapshotId:string}, displayMode:Mode, beforeId:string) {
  return Buffer.from(JSON.stringify({epoch:s.bindingEpoch,snapshotId:s.snapshotId,displayMode,beforeId})).toString('base64url');
}

const entryKeys = new Set(['kind','id','entityRevision','contentOffset','contentLengths','contentLength',
  'text','at','status','sourceMessageKey','contentDigest']);

export function reusableText(entry:any,safe:SafeText):boolean {
  if (!entry || (entry.kind!=='assistant' && entry.kind!=='user') ||
      Object.keys(entry).some(k=>!entryKeys.has(k)) || typeof entry.text!=='string' ||
      entry.contentOffset!==0 || entry.contentLength!==entry.text.length ||
      entry.contentLengths?.text!==entry.text.length || Object.keys(entry.contentLengths).length!==1 ||
      typeof entry.id!=='string' || !entry.id || entry.id.length>1024 ||
      typeof entry.entityRevision!=='string' || !/^[1-9]\d{0,18}$/.test(entry.entityRevision)) return false;
  if (entry.kind==='assistant' && (entry.status!=='completed' && entry.status!=='inProgress' ||
      typeof entry.contentDigest!=='string' || !/^[a-f0-9]{64}$/.test(entry.contentDigest))) return false;
  if (entry.kind==='user' && ('status' in entry || 'contentDigest' in entry || 'sourceMessageKey' in entry)) return false;
  for (const key of ['id','text','sourceMessageKey','at']) {
    if (key in entry && (typeof entry[key]!=='string' || !safe(entry[key]))) return false;
  }
  return true;
}

function checksum(proof:string,body:Buffer) {
  return createHash('sha256').update(proof).update(body).digest('hex');
}

/** Keep only a small string during the worker hop. A removed Buffer must
 * become collectible even if the queue is blocked. */
export function candidateProof(record:Buffer|undefined) {
  if (!record || record.length<=HEADER || record.length>MAX_RECORD_BYTES) return;
  const proof=record.toString('latin1',0,64);
  return /^[0-9a-f]{64}$/.test(proof) ? proof : undefined;
}

export function serializeIndexPage(proof:string,page:any,safe:SafeText) {
  if (!page.entries.length || page.entries.length>40 || !page.entries.every((e:any)=>reusableText(e,safe))) return;
  const body=Buffer.from(JSON.stringify({entries:page.entries,hasOlder:page.olderCursor!==null}));
  if (body.length>PAGE_BYTES) return;
  return Buffer.concat([Buffer.from(proof+checksum(proof,body)),body]);
}

export function restoreIndexPage(proof:string,record:Buffer|undefined,mode:Mode,envelope:any,safe:SafeText) {
  if (!record || candidateProof(record)!==proof) return;
  const body=record.subarray(HEADER);
  if (checksum(proof,body)!==record.toString('latin1',64,HEADER)) return;
  const {entries,hasOlder}=JSON.parse(body.toString('utf8'));
  if (!Array.isArray(entries) || entries.length<1 || entries.length>40 ||
      !entries.every(e=>reusableText(e,safe)) || typeof hasOlder!=='boolean') return;
  const olderCursor=hasOlder ? indexPageCursor(envelope,mode,entries[0].id) : null;
  const page={...envelope,entries,olderCursor};
  if (Buffer.byteLength(JSON.stringify(page))<=PAGE_BYTES) return page;
}
