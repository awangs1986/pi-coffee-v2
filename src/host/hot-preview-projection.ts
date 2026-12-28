import {createHash} from 'node:crypto';
import type {ConversationMeta} from './conversation-index.js';

export type Mode='compact'|'detailed';
export type Source='index'|'recent'|'legacy';
interface Row {
  key:string;
  version?:string;
  kind:'user'|'assistant';
  text:Buffer;
  weight:number;
  wire:number;
}
export interface HotPage{
  entries:readonly unknown[];
  bindingEpoch?:string;
  headRevision?:string;
  truncated?:boolean;
  olderCursor?:unknown;
}
export interface Preview {
  source:Source;
  entries:Row[];
  truncated:boolean;
  indexHint?:{bindingEpoch:string;headRevision:string};
  created:number;
  weight:number;
}

// Never use raw event objects, original attachments or tool payloads. Holding a
// short slice of a JS string can otherwise keep a multi-MiB native body alive.
const MAX_WIRE=60*1024,MAX_ENTRY=8192,MAX_ROWS=40;
const credential=/\b(?:authorization|bearer|set-cookie|cookie|password|passphrase|access_token|refresh_token|token|api[_-]?key|client[_-]?secret|private[_-]?key)\b["']?(?:\s*[:=]\s*|\s+)\S|\b(?:sk-|xai-|oc_sk_|gh[pousr]_|github_pat_|AKIA)[A-Za-z0-9_-]{8,}|-----BEGIN [^-]*PRIVATE KEY|(?:密码|密钥|口令)\s*(?:[:：=]|是)\s*\S/i;
const grant=/https?:\/\/[^\s/]+@|[?&](?:sig(?:nature)?|key|grant|token|auth|x-amz-credential|x-amz-signature)=|(?:\/api\/files?|\/transfer|\/download)\/[^\s]+|\bdata:(?:image|application)\//i;
const guidance=/\[(?:SSHME remote assistance|PI Coffee automatic takeover)|<\/?(?:system|developer|pi_coffee_sshme|instructions?)\b|runners\.json/i;
export function safeHotText(text:string){
  return typeof text==='string'&&!credential.test(text)&&!grant.test(text)&&!guidance.test(text);
}
const keyOf=(id:string)=>createHash('sha256').update(id).digest('hex');
const revision=(value:unknown):value is string=>typeof value==='string'&&/^(0|[1-9][0-9]{0,19})$/.test(value);
const size=(kind:string,text:string)=>Buffer.byteLength(JSON.stringify({kind,text}))+1;

function project(item:unknown):Row|undefined{
  if(!item||typeof item!=='object')return;
  const entry=item as Record<string,unknown>;
  if((entry.kind!=='assistant'&&entry.kind!=='user')||typeof entry.id!=='string'||!entry.id||entry.id.length>1024||
     typeof entry.text!=='string'||!entry.text||entry.cacheOmit||entry.pendingRequestId||entry.private||entry.hidden)return;
  // Inspect only a bounded part of very large entries. When cutting the tail,
  // reject a split credential fragment at its first whitespace boundary.
  const raw=entry.text;
  let text=raw.slice(-MAX_ENTRY);
  if(!safeHotText(raw.slice(-MAX_ENTRY-256))||!safeHotText(raw.slice(0,256)))return;
  while(size(entry.kind,text)>MAX_ENTRY)text=text.slice(Math.max(1,Math.floor(text.length/4)));
  if(/^[\uDC00-\uDFFF]/.test(text))text=text.slice(1);
  if(text.length<raw.length&&/^[\w=+./-]{64,}/.test(text)){
    const head=/^[\w=+./-]+/.exec(text)?.[0];
    if(head&&/[A-Za-z]/.test(head)&&/[0-9=+/_-]/.test(head))text=text.slice(head.length);
  }
  if(!text.trim()||!safeHotText(text))return;
  const bytes=Buffer.alloc(Buffer.byteLength(text));
  bytes.write(text);
  return {key:keyOf(entry.id),kind:entry.kind,text:bytes,version:revision(entry.entityRevision)?entry.entityRevision:undefined,
    wire:size(entry.kind,text),weight:bytes.length+448};
}

function finish(preview:Preview){
  let wire=0,weight=512;
  for(let n=preview.entries.length-1;n>=0;n--){
    const row=preview.entries[n];
    if(wire+row.wire>MAX_WIRE||preview.entries.length-n>MAX_ROWS){
      preview.entries.splice(0,n+1);preview.truncated=true;break;
    }
    wire+=row.wire;weight+=row.weight;
  }
  preview.weight=weight;
  return preview.entries.length?preview:undefined;
}

export function projectPreview(page:HotPage,source:Source,now:number):Preview|undefined{
  const entries:Row[]=[];
  let truncated=Boolean(page.olderCursor||page.truncated||page.entries.length>MAX_ROWS);
  let used=0;
  for(let n=page.entries.length-1;n>=Math.max(0,page.entries.length-MAX_ROWS);n--){
    const item=page.entries[n];
    const row=project(item);
    if(!row){truncated=true;continue;}
    if(used+row.wire>MAX_WIRE){truncated=true;break;}
    used+=row.wire;
    entries.unshift(row);
    const value=item as {contentToken?:unknown;contentTruncated?:unknown;text?:string};
    if(value.contentToken||value.contentTruncated||row.text.toString()!==value.text)truncated=true;
  }
  const epoch=page.bindingEpoch;
  const indexHint=source==='index'&&typeof epoch==='string'&&epoch.length>0&&epoch.length<=128&&revision(page.headRevision)
    ? {bindingEpoch:epoch,headRevision:page.headRevision}:undefined;
  if(source==='index'&&!indexHint)return;
  return finish({entries,source,truncated,indexHint,created:now,weight:0});
}

/** A change is applied only to the exact index window that precedes it.
 * Non-indexed snapshots have no common revision with this stream. */
export function advancePreview(before:Preview,meta:ConversationMeta,ops:unknown[]):Preview|undefined{
  if(!ops.length)return before;
  const hint=before.indexHint;
  if(!hint){
    // New native output can be read on the next normal open. Corrections to
    // an old message cannot be matched safely without an entity revision.
    for(const op of ops as any[])if(op.type!=='setMetadata'&&op.payload?.isNew!==true)return;
    return before;
  }
  if(meta.bindingEpoch!==hint.bindingEpoch||!revision(meta.headRevision))return;
  if(BigInt(meta.headRevision)<=BigInt(hint.headRevision))return before;
  let after=BigInt(hint.headRevision);
  const next={...before,entries:before.entries.slice(),indexHint:{...hint,headRevision:meta.headRevision}};
  for(const operation of ops){
    const op=operation as any;
    after+=1n;
    if(!revision(op?.revision)||BigInt(op.revision)!==after)return;
    if(op.type==='setMetadata')continue;
    const item=op.payload?.entry;
    if(op.type!=='replaceText'||!item||op.entityId!==item.id||op.entityRevision!==item.entityRevision||
        !revision(item.entityRevision))return;
    const row=project(item);
    if(!row)return;
    const at=next.entries.findIndex(e=>e.key===row.key);
    if(op.payload.isNew===true){
      if(at!==-1)return;
      next.entries.push(row);
    }else{
      const prior=next.entries[at]?.version;
      if(!prior||BigInt(prior)+1n!==BigInt(item.entityRevision))return;
      next.entries[at]=row;
    }
    if(item.contentTruncated||row.text.toString()!==item.text)next.truncated=true;
  }
  if(after!==BigInt(meta.headRevision))return;
  return finish(next);
}
