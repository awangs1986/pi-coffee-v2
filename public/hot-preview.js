import {readBoundedJSON} from './sync-worker.js';
import {compareRevision} from './conversation-repository.js';

// The server preview is display-only. Never pass a response object (which
// might contain actions, cursors or receipts) to either history store.
function parsePreview(data, target) {
  if(data?.hit !== true || data.userScope !== target.scope || data.conversationId !== target.id ||
     data.viewKey !== target.viewKey || data.displayMode !== target.mode ||
     data.coverage !== 'preview' || data.projection !== 1 || typeof data.truncated !== 'boolean' ||
     !['index','recent','legacy'].includes(data.source) ||
     !Array.isArray(data.entries) || !data.entries.length || data.entries.length>40) return;
  const entries=[];
  for (const item of data.entries) {
    if (!['assistant','user'].includes(item?.kind) || typeof item.text!=='string') return;
    entries.push({kind:item.kind,text:item.text});
  }
  if(!entries.some(entry=>entry.text.trim()))return;
  let indexHint;
  if(data.source==='index' && data.indexHint) {
    const {bindingEpoch,headRevision}=data.indexHint;
    if(typeof bindingEpoch!=='string'||!bindingEpoch||bindingEpoch.length>1024)return;
    compareRevision(headRevision,'0'); // rejects invalid or out-of-range decimal strings
    indexHint={bindingEpoch,headRevision};
  }
  return {entries,truncated:data.truncated,indexHint,source:data.source};
}

// Permit one optional request per selection. Peer reads, ordinary sync and
// execution have their own cancellation owners and never await this reader.
export class HotPreviewReader {
  constructor({target,show,unauthorized}) {
    Object.assign(this,{target,show,unauthorized});
  }
  reset() {this.cancel();this.attempted=false;}
  cancel() {
    this.pending?.abort();
    this.pending=null;
    this.attempted=true;
  }
  current() {
    const item=this.target();
    return item?.id && item.scope && typeof item.viewKey==='string' &&
      /^[a-f0-9]{64}$/.test(item.viewKey) ? item : undefined;
  }
  async request() {
    if(this.attempted)return;
    const item=this.current();
    if(!item)return;
    this.attempted=true;
    const controller=this.pending=new AbortController();
    const timer=setTimeout(()=>controller.abort(),2000);
    const valid=()=>{
      const next=this.current();
      return this.pending===controller && !controller.signal.aborted && next &&
        item.scope===next.scope && item.id===next.id && item.epoch===next.epoch &&
        item.mode===next.mode && item.viewKey===next.viewKey && item.fingerprint===next.fingerprint;
    };
    try {
      const url='/api/conversations/'+encodeURIComponent(item.id)+'/hot-preview?'+
        new URLSearchParams({displayMode:item.mode,projection:'1'});
      const response=await readBoundedJSON((path,options)=>fetch(path,{
        ...options,headers:{...options.headers,'x-coffee-expected-scope':encodeURIComponent(item.scope)},
        priority:'low',cache:'no-store',redirect:'error',
      }),url,{signal:controller.signal,maxBytes:64*1024});
      if(!valid())return;
      const preview=parsePreview(response,item);
      if(preview)this.show(item,preview);
    } catch (error) {
      // A legacy gateway may return 404, which says nothing about task access.
      if(valid() && error?.status===401)this.unauthorized();
      controller.abort();
    } finally {
      clearTimeout(timer);
      if(this.pending===controller)this.pending=null;
    }
  }
}
