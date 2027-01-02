import type {LaunchRecord,ProcessIdentity,ProcessSnapshot,ProviderSession} from '@pi-coffee/desktop-provider';
import type {DesktopBinding,DesktopCapability,DesktopSession} from '../desktop-provider.js';
import {object,refused,type Params} from './registry.js';
import type {Capability} from './runner.js';
import type {ReleaseRefs} from './release-refs.js';
import {isTestingBinding,resolveAuthorizedWindowsTurn,retireTurn,type ManagedProvider as DesktopProvider,type Mode as Level} from '../desktop-authority.js';
// Interpret common user restrictions only. A phrase cannot authorize a
// device or override an existing restriction. Keep the original text out
// of leases and journals. Explicit stop always takes the normal stop path.
export function desktopLimit(text:string):Level{
 // “改用” can prohibit switching methods without prohibiting an edit.
 // Match a method complement, not every word beginning with “用” (用户,
 // 用量, 用途). Preserve the negative so “不要改用鼠标” still narrows input.
 // A read-only command is scoped to the command. Keep every independent
 // desktop restriction in the same message, including an earlier turn's cap.
 const s=text.normalize('NFKC').toLowerCase().replace(/\s+/g,'')
   .replace(/(?:使用|用|通过|执行)(?:一条|一次|独立|单独|的)*只读命令/g,'执行命令')
   .replace(/(不要|不许|别|禁止|不准|勿)改用(?=其它|其他|别的|另(?:外|一)|不同|替代|备用|脚本|命令行|终端|快捷键|鼠标|键盘|前台|手动|外部|第三方|别种)/g,'$1使用');
 if(/只(?:能|需|要|许)?(?:看|读|查阅|查看|观察|截图|检查)|仅(?:限)?(?:查看|观察|只读|截图)|(?:不要|不许|别|禁止|不准|勿)(?:进行)?(?:改|编辑|操作|输入|点击|写入|动电脑)|read[-_]?only|(?:observe|view|inspect)only|(?:do(?:not|n't)|never)(?:change|edit|modify|click)/.test(s))return 'view';
 if(/(?:不(?:要|能|许|准|可以)?|禁止|别|勿|无需|避免)(?:再|去|来|直接)?(?:抢|动|干扰|打断|打扰|影响|碰|占用|接管|切换?到?前台|激活|移动鼠标|控制鼠标|使用(?:鼠标|键盘|前台))|(?:只能|只在|只用|仅限?|必须在)后台|后台操作就好|background[-_]?only|donotdisturb|(?:never|do(?:not|n't))(?:(?:touch|use|move|take|steal|grab|switch)(?:my|the)?(?:mouse|cursor|keyboard|focus|foreground)|interrupt)/.test(s))return 'background';
 return 'control';
}
const vocabulary={
 status:['desktop status','desktop availability','桌面状态'],
 inspect:['window','窗口','远端窗口','远程窗口','remote window','remote computer','computer use','remote gui','screenshot','remote screen','远端屏幕','远程屏幕',
  '查看窗口','读屏','桌面','截图','检查界面','打开计算器','打开记事本','open notepad','查看记事本','保存记事本'],
 run:['操作窗口','操作桌面','保存记事本','输入文字','单击','点击','click','type','scroll','save','paste','launch','启动应用']
};

// R12 advertises a generic menu even on Windows backends that cannot
// dispatch Save reliably. Do not translate a failed menu into another input.
const r12=(p:DesktopProvider)=>p.id==='desktop-runner'&&p.version==='0.10.0';
// Even a build without the optional provider can explain an exact
// desktop query. Match only tool vocabulary, never the user's prompt.
export function desktopQuery(query:string){
 const term=query.normalize('NFKC').trim().toLowerCase();
 return term==='desktop'||Object.entries(vocabulary).some(([name,words])=>term==='desktop.'+name||words.includes(term));
}
const focusHint='If unfocused and activate is advertised, run activate alone and inspect again.';
const saveHint='Save only after a fresh control inspect of the intended focused window with canSwitch=true and commands including keys. '+focusHint+' Send steps:[{op:"keys",keys:["Ctrl+S"]}] alone. Never retry uncertain input.';
const saveChord=(v:unknown)=>v==='Ctrl+S'||v==='Ctrl+Shift+S';
function savePolicy(steps:unknown[],keyboard:boolean,documentMenu?:string){
 for(const s of steps){
  if(!object(s))continue;
  if(s.op==='menu'){
   if(documentMenu&&s.value===documentMenu)continue;
   return {...refused('menu_unavailable'),next:'No input sent. '+saveHint+' Save As requires a separate Ctrl+Shift+S.'};
  }
  if(!(s.op==='key'&&saveChord(s.key)||s.op==='keys'&&Array.isArray(s.keys)&&s.keys.some(saveChord)))continue;
  if(!keyboard)return {...refused('keyboard_unavailable'),next:'No input sent. '+focusHint+' Stop if keyboard access is unavailable.'};
  if(steps.length!==1||s.op!=='keys'||!Array.isArray(s.keys)||s.keys.length!==1||Object.keys(s).some(k=>k!=='op'&&k!=='keys'))
   return {...refused('save_shortcut_required'),next:'No input sent. '+saveHint};
 }
}

// Windows often exposes both a title-bar button and the assistant's close
// control. Only the latter verifies that this particular window disappeared.
function titleBar(controls:unknown[]){
 const buttons=controls.filter(c=>object(c)&&c.role==='button') as Params[];
 const native=buttons.find(c=>c.id==='w:systemClose'||c.id==='systemClose');
 if(!native)return;
 const duplicate=buttons.find((c,i)=>i>=2&&typeof c.id==='string'&&/^o[a-f0-9]+$/i.test(c.id)&&
   /^(关闭|關閉|close)$/i.test(String(c.name))&&
   /^(最大化|还原|還原|maximize|restore)$/i.test(String(buttons[i-1].name))&&
   /^(最小化|minimize)$/i.test(String(buttons[i-2].name)));
 return {windowCloseRef:native.id,duplicate};
}

export class DesktopTurn {
 private session?:Promise<DesktopSession>;
 private device?:()=>void;
 private unresolved?:()=>void;
 private view?:string;
 private busy=false;
 private calls=0;
 private pending=false;
 private watchable=false;
 private keyboard=false;
 private documentMenu?:string;
 private duplicateClose?:string;
 private saved?:string;
 private hasCommandResources=false;
 private commandProbe?:(query:string)=>Promise<ProcessSnapshot|undefined>;
 setCommandProbe(probe:(query:string)=>Promise<ProcessSnapshot|undefined>){this.commandProbe=probe;}
 constructor(private provider:DesktopProvider,private binding:DesktopBinding,private mode:Level,private requestId='',
  private renew?:()=>Promise<DesktopBinding|undefined>,private refs?:ReleaseRefs,
  private reconciliation?:{
   hold(id:string,release:()=>void):void;
   notSent(id:string):Promise<void>;
   confirm(receipt:{operationId:string;status:string;dispatch:string}):Promise<void>;
  }){}
 async invoke(name:DesktopCapability['name'],args:Params,signal:AbortSignal,operationId:string,callId?:string):Promise<Params>{
  const done=this.refs?.pin('call');
  this.calls++;
  try{return await this.issue(name,args,signal,operationId,callId);}
  finally{
   this.calls--;
   if(this.pending){
    if(!this.unresolved&&this.refs){
     this.unresolved=this.refs.pin('unconfirmed');
     const operation=this.provider.journal?.latest(this.binding)?.operation;
     if(operation?.status==='effect_unknown')this.reconciliation?.hold(operation.operationId,this.unresolved);
    }
   }
   else{this.unresolved?.();this.unresolved=undefined;}
   done?.();
  }
 }
 // A provider switch cannot inherit any device state. The original
 // instance must finish its work before another lease can be issued.
 replacementBarrier(){
  if(this.calls||this.busy)return 'desktop_busy';
  if(this.pending||this.saved||this.hasCommandResources)return 'reconcile_required';
  try{
   const last=this.provider.journal?.latest(this.binding);
   if(last?.operation?.status==='effect_unknown'||last?.outcome==='effect_unknown'||
      last?.document?.progress==='waiting_reopen')return 'reconcile_required';
  }catch{return 'reconcile_required';}
 }
 retire(){retireTurn(this.binding);}
 private async issue(name:DesktopCapability['name'],args:Params,signal:AbortSignal,operationId:string,callId?:string):Promise<Params>{
  const b=this.binding,journal=this.provider.journal;
  if(signal.aborted||!await b.current())return refused('desktop_permission_changed');
  if(this.busy)return refused('desktop_busy');
  if(this.mode==='view'&&(name==='desktop.run'||args.requestControl===true))return refused('view_only');
  if(name==='desktop.status'&&!this.session&&!['R16','Rust'].includes(this.provider.delivery?.release??'')){
   const previousStop=await this.provider.lastStop?.(b);
   if(!journal||previousStop?.operation?.status!=='effect_unknown')
    return {previousStop,status:'observed',state:'unverified',access:this.mode,purpose:b.target.purpose,alias:b.target.alias};
  }
  if(name==='desktop.run'){
   const fresh=!!this.view&&this.view===args.base;
   const steps=Array.isArray(args.steps)?args.steps:[];
   const blocked=fresh&&r12(this.provider)?
    this.duplicateClose&&steps.some(s=>s?.op==='invoke'&&s.ref===this.duplicateClose)?
     {...refused('duplicate_window_close'),next:'No input sent. Use the observed windowCloseRef alone to close this window.'}:
     savePolicy(steps,this.keyboard,this.documentMenu):undefined;
   const visual=steps.some(s=>['click','doubleClick','drag'].includes(s?.op))&&
     (!this.watchable||steps.length!==2||steps[1]?.op!=='waitChange');
   if(fresh&&visual)
    return {...refused('visual_postcondition_required'),next:'No input sent. Inspect a tight image region with visual.canWatch and use steps [{op:"click",frame,x,y},{op:"waitChange"}]. Omit region on run. Check the new image.'};
   if(journal){
    try{
     // Query prior receipts before offering guidance. A rejected plan must
     // neither reserve an input nor hide a previous unresolved operation.
     const prior=journal.reserve(b,this.requestId,callId,args,operationId,fresh&&!blocked);
     if(prior){
      // Only the local journal knows we never dispatched the new reservation.
      // Return the earlier operation unchanged without pinning another one.
      if(prior.replay===true&&prior.operationId!==operationId)await this.reconciliation?.notSent(operationId);
      return blocked&&prior.reason==='inspect_first'?blocked:prior;
     }
    }catch{return refused('receipt_unavailable');}
   }else if(this.pending)return refused('effect_unknown');
   if(!fresh)return refused('inspect_first');
   if(blocked)return blocked;
   this.pending=true;
   if(journal){
    // The pre-dispatch transaction has already made the unknown state durable.
    // Errors or lost cancellation replies can never authorize another write.
    try{
     const reply=await this.dispatch(name,args,signal,operationId);
     const receipt=journal.settle(b,operationId,reply);
     this.pending=receipt.status==='effect_unknown';
     if(this.renew&&r12(this.provider)&&receipt.status==='delivered'&&receipt.dispatch==='sent'&&
       receipt.fileEvidence?.state==='disk_verified'&&receipt.progress==='waiting_reopen'){
      this.saved=operationId;
      reply.next='Saved once. Inspect the intended window again by name to renew observation. Request control only after observing. Do not save again.';
     }
     return {...reply,operationId,status:receipt.status,dispatch:receipt.dispatch,canReplay:false};
    }catch{
     return {operationId,status:'effect_unknown',reason:'receipt_unavailable',dispatch:'unknown',canReplay:false};
    }
   }
  }
  return this.dispatch(name,args,signal,operationId);
 }
 private async dispatch(name:DesktopCapability['name'],args:Params,signal:AbortSignal,operationId:string):Promise<Params>{
  if(name!=='desktop.status'){this.view=undefined;this.watchable=false;this.keyboard=false;this.documentMenu=undefined;this.duplicateClose=undefined;}
  this.busy=true;
  try{
   // R12 keeps keyboard input fenced after delivery, even after the Host
   // proves persistence. Start a new observation only after the original
   // lease has positively stopped. Keep the same user request/turn fence.
   if(this.saved&&this.renew&&name==='desktop.inspect'){
    if(typeof args.window!=='string'||!args.window.trim())return refused('window_required');
    const old=this.binding;
    await this.close();
    const stop=this.provider.journal?.latest(old);
    if(!stop?.confirmed||!['returned','not_requested'].includes(stop.display)||stop.displayReturned===false||
      stop.outcome==='effect_unknown'||stop.operation?.operationId!==this.saved||
      stop.document?.operationId!==this.saved||stop.document.progress!=='waiting_reopen'||
      signal.aborted||old.signal.aborted)return refused('desktop_stop_unconfirmed');
    const next=await this.renew();
    if(!next||signal.aborted||!await next.current())return refused('desktop_permission_changed');
    this.binding=next;this.session=undefined;this.closing=undefined;this.saved=undefined;
    args={window:args.window,requestControl:false,image:false};
   }
   const b=this.binding;
   let session:DesktopSession & Partial<Pick<ProviderSession,'receipt'|'reconcile'>>;
   try{
    if(!this.session){
     // Only a first open can discard preparation after a refused login.
     // An existing session must stay available for its closing receipt.
     if(b.target.purpose==='saved'&&name==='desktop.inspect'){
      const grant=await resolveAuthorizedWindowsTurn(b);
      if(grant?.nativeDesktop)await grant.withConnection?.(()=>undefined,signal);
     }
     if(signal.aborted||!await b.current())return refused('desktop_permission_changed');
     this.device??=this.refs?.pin('device');
     this.session=this.provider.open(b);
    }
    session=await this.session;
   }catch(error){
    this.device?.();this.device=undefined;
    this.session=undefined;
    const detail=error as {eventId?:unknown;message?:unknown;reportUnavailable?:unknown};
    const reason=typeof detail?.message==='string'&&['target_changed','target_unavailable','desktop_not_authorized','binding_changed','ssh_host_key_unverified',
      'ssh_authentication_failed','desktop_login_probe_failed'].includes(detail.message)
     ?detail.message:'desktop_unavailable';
    return {...refused(reason),...(typeof detail?.eventId==='string'&&/^[0-9a-f-]{36}$/.test(detail.eventId)?{eventId:detail.eventId}:{}),
     ...(detail?.reportUnavailable===true?{reportUnavailable:true}:{})};
   }
   if(signal.aborted||!await b.current())return refused('desktop_permission_changed');
   const journal=this.provider.journal;
   if(journal?.requiresObservation(b)&&(name==='desktop.run'||args.requestControl===true))return refused('inspect_first');
   if(journal&&!session.receipt&&name==='desktop.run')return refused('receipt_unavailable');
   if(journal&&session.receipt&&name!=='desktop.run'){
    const receipt=await journal.reconcile(b,id=>session.receipt!(id));
    if(receipt&&receipt.status!=='effect_unknown')await this.reconciliation?.confirm(receipt);
    this.pending=receipt?.status==='effect_unknown';
    if(signal.aborted||!await b.current())return refused('desktop_permission_changed');
    if(name==='desktop.status'&&receipt)
     return {status:'observed',state:'unverified',access:this.mode,purpose:b.target.purpose,alias:b.target.alias,
       previousStop:await this.provider.lastStop?.(b),operation:receipt};
   }
   const reply=await session.invoke({name,arguments:args,operationId,signal});
   const r=reply.result;
   if(name==='desktop.inspect'&&!args.requestControl&&reply.status==='ok'&&this.pending&&journal&&session.receipt){
    // Only an observation can advance R14.1 recovery. RC2 reservations lack
    // the original operation ID on the provider side, so supply our own ID.
    const prior=journal.latest(b)?.operation;
    if(prior?.status==='effect_unknown'){
     if(signal.aborted||b.signal.aborted||!await b.current())return refused('desktop_permission_changed');
     let ack=r.reconciliation;
     if(object(ack)&&ack.blocked===true&&session.reconcile)
      ack=await session.reconcile(prior.operationId);
     if(object(ack)&&ack.settled===true&&ack.id===prior.operationId){
      const receipt=await journal.reconcile(b,id=>session.receipt!(id),ack);
      if(receipt&&receipt.status!=='effect_unknown')await this.reconciliation?.confirm(receipt);
      this.pending=!receipt||receipt.status==='effect_unknown';
     }
     if(signal.aborted||b.signal.aborted||!await b.current())return refused('desktop_permission_changed');
    }
   }
   // The device cannot attest a disk write. Only the provider's positive,
   // same-operation verification can settle a pending save-dialog receipt.
   const proof=r.fileEvidence;
   if(name==='desktop.run'&&!['R16','Rust'].includes(this.provider.delivery?.release??'')&&reply.status==='ok'&&r.status==='effect_unknown'&&
      r.reason==='pending_receipt'&&r.dispatch==='sent'&&typeof r.id==='string'&&r.id&&
      r.progress==='waiting_reopen'&&proof&&typeof proof==='object'&&
      'state' in proof&&proof.state==='disk_verified'){
    this.pending=false;
    const {status:deviceStatus,reason:deviceReason,effect:deviceEffect,...rest}=r;
    return {...rest,deviceStatus,deviceReason,deviceEffect,status:'verified',canReplay:false,
     ...(reply.image?{image:reply.image}:{}),...(reply.phase?{phase:reply.phase}:{})};
   }
   const status=reply.status==='ok'?r.status??'observed':reply.status;
   if(name==='desktop.run')this.pending=status==='effect_unknown'||r.effect==='unknown'||r.dispatch==='unknown';
   if(name==='desktop.inspect'&&status==='observed'&&!args.requestControl&&r.access==='view'&&
      typeof r.view==='string'&&r.view&&journal?.requiresObservation(b)&&!signal.aborted&&await b.current())journal.observed(b);
   if(name==='desktop.inspect'&&status==='observed'&&r.access==='control'&&typeof r.view==='string'){
    this.view=r.view;
    this.watchable=!!r.visual&&typeof r.visual==='object'&&'canWatch' in r.visual&&r.visual.canWatch===true;
    if(r12(this.provider)&&this.mode==='control'&&typeof r.windowId==='string'&&r.windowId&&Array.isArray(r.commands)){
     this.keyboard=r.focused===true&&r.canSwitch===true&&r.commands.includes('keys')&&
      object(r.capabilities)&&r.capabilities.display==='verified';
     if(r.commands.includes('menu')&&(r.documentMenu==='openTestDocument'||r.documentMenu==='closeTestDocument'))
      this.documentMenu=r.documentMenu;
    }
   }
   const menuFilter=name==='desktop.inspect'&&r12(this.provider)&&!this.documentMenu&&Array.isArray(r.commands)&&r.commands.includes('menu')?
    {commands:r.commands.filter(c=>c!=='menu'),...(object(r.capabilities)?{capabilities:{...r.capabilities,menu:'unavailable'}}:{})}:{};
   const controls=r.controls;
   const bar=name==='desktop.inspect'&&this.view&&this.mode==='control'&&r12(this.provider)&&Array.isArray(controls)?
    titleBar(controls):undefined;
   if(bar?.duplicate)this.duplicateClose=String(bar.duplicate.id);
   return {...r,...menuFilter,...(bar&&Array.isArray(controls)?
    {windowCloseRef:bar.windowCloseRef,controls:controls.filter(c=>c!==bar.duplicate)}:{}),
    status,...(reply.image?{image:reply.image}:{}),...(reply.reason?{reason:reply.reason}:{}),...(reply.phase?{phase:reply.phase}:{})};
  }finally{this.busy=false;}
 }
 current(){return this.binding.current();}
 // Only the authenticated task controller has this interface. It cannot
 // create a new desktop session just to claim a successful verification.
 work(){
  const work=this.provider.work?.(this.binding);
  if(!work)return;
  const currentWork=()=>{const active=this.provider.work?.(this.binding);if(!active)throw Error('binding_changed');return active;};
  const register=async(record:LaunchRecord)=>{
   if(this.binding.signal.aborted||!await this.current())throw Error('binding_changed');
   const receipt=await currentWork().register(record);
   if(record.source!=='desktop')this.hasCommandResources=true;
   return receipt;
  };
  return {
   register,
   commandLaunched:async(eventId:string,identity?:ProcessIdentity)=>{
    if(!this.commandProbe||!eventId?.trim())throw Error('binding_changed');
    const launchId='runner/'+eventId;
    if(!identity)return register({source:'runner',launchId,retention:'unknown'});
    const {pid,sessionId,createdAt}=identity;
    return register({source:'runner',launchId,pid,sessionId,createdAt});
   },
   retain:(...args:Parameters<typeof work.retain>)=>currentWork().retain(...args),
   reopen:async(id:string)=>{
    if(!this.session||this.mode!=='control'||this.busy||this.pending||this.binding.signal.aborted)return;
    this.busy=true;
    try{
     const session:DesktopSession & Pick<ProviderSession,'reopen'>=await this.session;
     if(!session.reopen||!await this.current()||this.binding.signal.aborted)return;
     this.view=undefined;this.watchable=false;this.pending=true;
     const reply=await session.reopen(id);
     this.pending=reply.status==='effect_unknown'||reply.result.dispatch==='unknown';
     return reply;
    }finally{this.busy=false;}
   },
   verifyReopenedText:async(id:string,proof:{openedPath:string;ref:string})=>{
    if(!this.session||this.busy||this.binding.signal.aborted||!await this.current())return false;
    const session:DesktopSession & Partial<Pick<ProviderSession,'verifyReopenedText'>>=await this.session;
    if(await session.verifyReopenedText?.(id,proof)!==true)return false;
    this.provider.journal?.reopened(this.binding,id);
    return true;
   }
  };
 }
 async finish(){
  const b=this.binding;
  const valid=async()=>!this.busy&&!b.signal.aborted&&await b.current()&&!b.signal.aborted&&b===this.binding;
  if(!await valid())return;
  if(this.session){
   const session:DesktopSession & Partial<Pick<ProviderSession,'checkResources'>>=await this.session;
   if(!await valid())return;
   const result=await session.checkResources?.('finish');
   if(result&&(!('reason' in result)||result.reason!=='inspect_first'))return result;
  }
  if(!isTestingBinding(b)||!this.hasCommandResources||!this.commandProbe||!this.provider.resources||!await valid())return;
  const work=this.provider.work?.(b);
  if(!work)return;
  const query=await this.provider.resources.probe(b);
  if(!await valid())return;
  const snapshot=query?await this.commandProbe(query).catch(()=>undefined):undefined;
  if(await valid())return work.check({stage:'finish',snapshot});
 }
 stopConfirmed(){
  if(!this.session||!this.provider.journal)return true;
  const receipt=this.provider.journal.withdrawal(this.binding);
  return receipt?.confirmed===true&&receipt.displayReturned!==false&&
   (receipt.display==='not_requested'||receipt.display==='returned');
 }
 private closing?:Promise<void>;
 async close(){
  if(this.session)await (this.closing??=this.closeSession(this.session));
 }
 private async closeSession(session:NonNullable<DesktopTurn['session']>){
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   await Promise.race([session.then(s=>s.close()),new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>reject(Error('desktop_stop_timeout')),15000);
   })]);
   if(this.stopConfirmed()){this.device?.();this.device=undefined;}
  }catch(error){this.provider.closeFailed?.(this.binding);throw error;}
  finally{clearTimeout(timer);}
 }
}
export function desktopEntries(provider:DesktopProvider|undefined,current:(id:string)=>Pick<DesktopTurn,'invoke'>|undefined):Capability[]{
 return (provider?.capabilities??[]).map(cap=>{
  const name=cap.name.split('.')[1] as keyof typeof vocabulary;
  const description=name==='inspect'&&(provider?.version==='0.13.1'||provider?.version==='0.13.2')?
   'First inspect a named window without control. Inspect its returned ID with requestControl for edits. Follow guidance. If launchRef is offered, launch once and inspect again. After interruption inspect read-only and never replay uncertain input. '+cap.description:
   name==='inspect'&&provider?.version==='0.13.0'?
   'First inspect a named window without control. Then inspect its returned ID with requestControl for edits. '+cap.description:
   name==='run'&&provider&&r12(provider)?
   saveHint+' To close a window use invoke alone on its observed systemClose or w:systemClose control, then verify window_closed. '+
   cap.description.replace('menu takes save or saveAs.','Use menu only for the observed documentMenu.'):cap.description;
  return {definition:{name:cap.name,description:(name==='run'?'Image click requires {base,steps:[{op:"click",frame,x,y},{op:"waitChange"}]} after a fresh watchable region. Do not put region or frame at top level. ':'' )+description,version:1,scopes:['work'],effect:cap.effect,
   priority:100,providerId:'desktop-runner',entrypointId:cap.name,timeoutMs:name==='inspect'?340000:20000,
   aliases:vocabulary[name],tags:['desktop',name],inputSchema:cap.inputSchema},
   load:async()=>({invoke:async(args,signal,operationId,active)=>current(active.turn)?.invoke(cap.name,args,signal,operationId,active.callId)??refused('desktop_permission_required')})};
 });
}
