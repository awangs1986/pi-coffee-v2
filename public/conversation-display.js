import {compareRevision} from './conversation-repository.js';

// One owner chooses the visible projection. Indexed and compatibility-native
// histories are different sources; neither may repaint a later selection.
export class ConversationDisplay {
  constructor({repository,view,status,renderNative,onIndex=()=>{},onState=()=>{},onUnavailable=()=>{}}) {
    Object.assign(this,{repository,view,status,renderNative,onIndex,onState,onUnavailable});this.generation=0;this.recent=[];this.id=null;this.scope=null;this.mode='preview';this.hasIndex=false;this.nativeRecent=new Set();
  }
  select(id) {
    this.hot=null;
    this.generation++;this.unsubscribe?.();this.unsubscribe=null;
    this.id=id;this.indexed=false;this.mode='preview';this.hasIndex=false;this.view.select(id);this.status.select(id);
    if(this.scope!==this.repository.scope){this.scope=this.repository.scope;this.recent=[];this.nativeRecent.clear();}
    if(!id||!this.scope)return;
    const generation=this.generation,scope=this.scope;
    const current=()=>generation===this.generation&&scope===this.repository.scope;
    const update=(state,details={})=>{if(current()&&!this.nativeRecent.has(id))this.update(state,details);};
    this.unsubscribe=this.repository.subscribe(id,update);
    this.status.update({conversationId:id,state:'syncing'});
    const cached=this.nativeRecent.has(id)?undefined:this.repository.peek(id);if(cached)update(cached,{reason:'local'});
    if(!this.nativeRecent.has(id))void this.repository.getLocal(id).then(state=>{if(state&&current()&&!this.hasIndex)this.update(state,{reason:'local'});}).catch(()=>{});
    this.recent=[id,...this.recent.filter(key=>key!==id)].slice(0,5);
    this.nativeRecent=new Set([...this.nativeRecent].filter(key=>this.recent.includes(key)));
    this.repository.watch(this.recent.filter(key=>!this.nativeRecent.has(key)));if(!this.nativeRecent.has(id))void this.repository.sync(id,{priority:0});
  }
  update(state,details) {
    if(state.conversationId!==this.id||this.mode==='native')return;
    if (state.status==='not_found') this.onUnavailable();
    if(this.hot && details.reason==='status' && ['current','cached','syncing'].includes(state.status))return;
    // A disk completion may arrive after the server preview. Do not promote
    // incomparable previews based on timing or replace text with an unknown
    // index. The hint is not a repository watermark.
    if(this.hot && details.reason!=='status'){
      const hint=this.hot.indexHint;
      const comparable=hint && hint.bindingEpoch===state.bindingEpoch;
      const order=comparable?compareRevision(state.appliedRevision,hint.headRevision):undefined;
      if(comparable&&order<0)return;
      if((details.reason==='local'||state.sourceFreshness!=='current')&&
         (!comparable || !state.entries?.length || order===0))return;
    }
    this.onState(state);
    const failed=!['cached','current','syncing'].includes(state.status);
    const status=details.reason==='local'?'syncing':failed?(state.status==='timeout'?'timeout':'error'):state.status==='syncing'?'syncing':state.sourceFreshness==='current'?'idle':'synced';
    const message=state.status==='not_found'?'对话不存在或当前账号无权访问':failed?'同步暂时失败，仍可阅读本地内容':state.sourceFreshness==='reconciling'?'对话副本已同步，原生历史核对中':state.sourceFreshness!=='current'?'对话副本已同步，原生历史尚未核对':undefined;
    this.status.update({conversationId:this.id,state:status,message});
    if(details.reason!=='status'&&state.bindingEpoch&&(state.entries?.length||state.sourceFreshness==='current')){
      this.hot=null;this.hasIndex=true;this.view.show(state,{details});this.onIndex(state);
    }
  }
  protocol(frame) {if(frame.sessionId===this.id)this.indexed=frame.syncProtocol===2;}
  history(frame,{retainNative=false}={}) {
    if(frame.sessionId!==this.id)return false;
    if(this.hot && !frame.entries?.length && ['unknown','reconciling'].includes(frame.sourceFreshness))return false;
    const id=this.id,generation=this.generation;
    this.indexed=frame.syncProtocol===2;
    if(frame.recentPage){this.nativeRecent.add(id);this.repository.unwatch?.(id);}else if(this.nativeRecent.delete(id))this.repository.watch(this.recent.filter(key=>!this.nativeRecent.has(key)));
    if(this.indexed){
      this.mode='index';
      void this.repository.ingestSnapshot(id,{...frame,conversationId:id,appliedRevision:frame.baseRevision}).then(state=>{
        if(generation!==this.generation)return;
        // The repository silently keeps a newer page if the WS reply raced
        // it. It may have been hidden as incomparable during preview.
        if(this.hot && state?.bindingEpoch===frame.bindingEpoch && state?.sourceFreshness==='current'){
          this.update(state,{reason:'snapshot'});
        }
        void this.repository.sync(id,{priority:0});
      }).catch(()=>{if(generation===this.generation)void this.repository.sync(id,{priority:0});});
    }else{
      this.hot=null;
      this.mode='native';this.hasIndex=false;
      // Cancel queued indexed renders before the compatibility renderer takes over.
      this.status.update({conversationId:id,state:'idle'});
      if(!retainNative){this.view.select(id);this.renderNative(frame);}
    }
    return true;
  }
  invalidate(id){if(id!==this.id)return;this.hot=null;this.hasIndex=false;this.mode='preview';this.view.select(id);}
  discardHot(){this.hot=null;}
  preview(render,hot) {
    if(this.mode!=='preview'||this.hasIndex||this.hot||!render())return false;
    if(hot)this.hot={indexHint:hot.indexHint};
    return true;
  }
  dispose(){this.select(null);this.recent=[];this.nativeRecent.clear();}
}
