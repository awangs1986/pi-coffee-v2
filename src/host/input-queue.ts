import {remoteInput} from '../shared/runner-input.js';
import {DeliveryCancelledError} from './agent-adapter.js';
import type {StoredInput} from './queue-store.js';
import {randomUUID} from 'node:crypto';
import type {ImageInput, QueueAction, QueueItem} from '../shared/protocol.js';
/** Generic queue fairness policy; notification consumers advertise this same bound. */
export const INPUT_QUEUE_POLICY={foregroundBurst:3} as const;
type Input=StoredInput&{internal?:()=>Promise<void>;cancel?:()=>Promise<void>};

function parked(row:Input) {
 // Only proof that no native input was attempted can move a draft out
 // of the execution lane. An uncertain send always remains a barrier.
 return !row.internal && row.status==='failed' && row.delivery==='unsent';
}
/** Pending Web inputs stay here until one native delivery owns them. */
export class InputQueue {
 private rows:Input[]=[];
 // Optional authority belongs to one accepted, unedited row object. It
 // cannot appear in queue_state, checkpoints or restored/retried drafts.
 private readonly promptStarts = new WeakMap<Input,()=>void>();
 private sending=false;
 private revision=0;
 private admissions=0;
 private admissionTail:Promise<void>=Promise.resolve();
 private checkpointWrites=0;
 private checkpointUnknown=false;
 async admitting<T>(operation:()=>Promise<T>):Promise<T>{
  this.admissions++;this.revision++;
  try{return await operation();}
  finally{this.admissions--;this.revision++;}
 }
 handoff(){
  const blockers:string[]=[];
  if(this.admissions)blockers.push('admission');
  if(this.sending)blockers.push('delivery');
  if(this.checkpointWrites)blockers.push('checkpoint');
  if(this.checkpointUnknown)blockers.push('checkpoint_unknown');
  if(this.rows.some(row=>row.internal))blockers.push('callback');
  // An uncertain head still protects pending followers. All rows stay in this
  // exact queue with the same IDs and targets when the adapter changes.
  const rows=this.rows.filter(row=>!row.internal);
  if(rows.find(row=>!parked(row))?.status==='pending')blockers.push('pending');
  const pending=rows.filter(row=>row.status==='pending').length;
  const held=rows.filter(row=>row.held).length;
  const failed=rows.filter(row=>row.status==='failed'&&!row.held&&row.delivery==='unsent').length;
  const unknown=rows.filter(row=>row.status==='failed'&&!row.held&&row.delivery!=='unsent').length;
  return {ready:blockers.length===0,revision:this.revision,blockers,pending,held,failed,unknown};
 }
 private changed(){this.revision++;this.options.changed();}
 private foregroundBurst=0;
 private scheduled=false;
 private maintenanceTimer?:ReturnType<typeof setTimeout>;
 private assertWritable(){
  if(this.options.writesBlocked?.())throw Error('Host maintenance');
 }
 private stopped=false;
 private generation=0;
 private inFlight?:Promise<void>;
 private persistence:Promise<void>=Promise.resolve();
 private checkpoint(){
  const rows=this.rows.filter(row=>!row.internal).map(({internal,cancel,...row})=>structuredClone(row));
  this.checkpointWrites++;this.revision++;
  const next=this.persistence.catch(()=>{}).then(async()=>{
   try {await this.options.persist?.(rows);this.checkpointUnknown=false;}
   catch(error){this.checkpointUnknown=true;throw error;}
  }).finally(()=>{
   this.checkpointWrites--;this.revision++;
   if(!this.checkpointWrites&&!this.checkpointUnknown)this.wake();
  });
  this.persistence=next;return next;
 }
 async flush(){await this.persistence;}
 restore(rows:StoredInput[]){
  if(this.rows.length||this.sending)throw Error("Queue already initialized");
  this.revision++;
  this.rows=rows.map(row=>({
   id:row.id,target:row.target,requestId:row.requestId,revision:row.revision+1,text:row.text,
   images:row.images,imageCount:row.images?.length??0,status:'failed',
   ...(row.held?{held:true as const}:{}),
   delivery:row.held||row.status==='pending'||row.status==='failed'&&row.delivery==='unsent'?'unsent':'unknown',
   error:row.status==='failed'&&row.error?row.error:'Host 已重启；请检查历史后手动重试，系统不会自动重发。',
  }));
 }
 // A cancelled, paused or failed row cannot be replayed. Drop its one-use
 // ticket synchronously, even if the next checkpoint fails or never settles.
 private releaseTemporary(row:Input){
  if(row.requestId&&remoteInput(row.requestId).temporary)this.options.releaseTemporary?.(row.requestId);
 }
 constructor(private readonly options:{releaseTemporary?:(requestId:string)=>void;pinPromotion?:()=>()=>void;writesBlocked?:()=>boolean;target?:(requestId?:string)=>Promise<string|undefined>;busy:()=>boolean;validate:(text:string)=>Promise<void>;deliver:(text:string,images:ImageInput[]|undefined,promote:boolean,requestId?:string,target?:string,beginPrompt?:()=>void)=>Promise<void>;changed:()=>void;persist?:(rows:StoredInput[])=>Promise<void>}){}
 get items():QueueItem[]{return this.rows.map(({images,internal,cancel,target,delivery,...item})=>({...item}));}
 get blocksWebPrompt(){return this.active||this.rows.some(row=>!parked(row));}
 get needsReconciliation(){return this.rows.some(row=>!row.internal&&row.status==='failed'&&!parked(row));}
 unconfirmed(id:string){return this.rows.some(row=>row.id===id&&row.status==='failed'&&!parked(row));}
 get active(){return this.sending||this.admissions>0||this.checkpointWrites>0||this.checkpointUnknown;}
 add(text:string,images?:ImageInput[],requestId?:string,accepted?:()=>void,beginPrompt?:()=>void){
  // Capture target and validate without serializing external reads. Publish
  // only in admission order, even when a rejected read finishes early.
  const prior=this.admissionTail;
  let release!:()=>void;
  const slot=new Promise<void>(resolve=>{release=resolve;});
  this.admissionTail=prior.then(()=>slot);
  return this.admitting(()=>this.append(prior,text,images,requestId,accepted,beginPrompt)).finally(release);
 }
 private async append(prior:Promise<void>,text:string,images?:ImageInput[],requestId?:string,accepted?:()=>void,beginPrompt?:()=>void){
  const generation=this.generation;
  const target=this.options.target?await this.options.target(requestId):undefined;
  await this.options.validate(text);
  await prior;
  this.assertWritable();
  if(this.stopped||generation!==this.generation)throw Error('Session has stopped');
  if(requestId!==undefined&&this.rows.some(row=>row.requestId===requestId))throw Error('Request already queued');
  if(this.rows.length>=100)throw Error('队列最多保留 100 条指令');
  this.checkSize(text,images);
  const added:Input={id:randomUUID(),...(target?{target}:{}),requestId,revision:1,text,status:'pending',imageCount:images?.length??0,...(images?{images:structuredClone(images)}:{})};this.rows.push(added);
  if(this.options.persist){try{await this.checkpoint();}catch(error){this.releaseTemporary(added);this.rows=this.rows.filter(row=>row!==added);throw error;}if(this.stopped||generation!==this.generation)throw Error("Session has stopped");}
  if(beginPrompt)this.promptStarts.set(added,beginPrompt);
  accepted?.();this.changed();this.wake();
 }
 addInternal(text:string,deliver:()=>Promise<void>,cancel:()=>Promise<void>){
  this.assertWritable();
  if(this.stopped||this.rows.length>=100)throw Error('Queue unavailable');this.checkSize(text);
  const row:Input={id:randomUUID(),revision:1,text,status:'pending',imageCount:0,readOnly:true,internal:deliver,cancel};
  this.rows.push(row);this.changed();this.wake();return row.id;
 }
 cancelInternal(id:string){const row=this.rows.find(r=>r.id===id&&r.internal);if(row&&row.status!=='sending'){this.rows=this.rows.filter(r=>r!==row);this.changed();this.wake();return true;}return false;}
 private checkSize(text:string,images?:ImageInput[],except?:Input){
  const rows=this.rows.filter(row=>row!==except);
  if(Buffer.byteLength(text)+rows.reduce((n,row)=>n+Buffer.byteLength(row.text),0)>512*1024)throw Error('队列文字过多，请先处理已有指令');
  if((images??[]).reduce((n,image)=>n+image.data.length,0)+rows.reduce((n,row)=>n+(row.images??[]).reduce((m,image)=>m+image.data.length,0),0)>16*1024*1024)throw Error('队列图片过多，请先处理已有指令');
 }
 private find(id:string,revision:number){
  const row=this.rows.find(item=>item.id===id);
  if(!row||row.revision!==revision||row.status==='sending')throw Error('这条指令已开始执行或已被修改，请查看最新队列');
  return row;
 }
 change(action:QueueAction){return this.admitting(()=>this.applyChange(action));}
 private async applyChange(action:QueueAction){
  this.assertWritable();
  let row=this.find(action.id,action.revision);
  if(row.internal){if(action.action!=='cancel')throw Error('通知不能编辑或插话；请停止跟进');await row.cancel?.();this.cancelInternal(row.id);return;}
  if(remoteInput(row.requestId).temporary&&action.action!=='cancel'&&action.action!=='move')
   throw Error('临时 SSH 请求绑定原始输入，不能编辑、插话或重发。');
  if(action.action==='edit'){
   if(remoteInput(row.requestId).sshme)throw Error('SSHME 已确认消息不能修改，请取消后重新发送。');
   if(!action.text?.trim())throw Error('指令不能为空');
   await this.options.validate(action.text);row=this.find(action.id,action.revision);
   this.checkSize(action.text,row.images,row);row.text=action.text;row.revision++;if(this.options.persist)await this.checkpoint();this.changed();return;
  }
  if(action.action==='cancel'){
   this.releaseTemporary(row);
   this.rows=this.rows.filter(item=>item!==row);if(this.options.persist)await this.checkpoint();this.changed();this.wake();return;
  }
  if(action.action==='move'){
   // Reorders pending user rows only; Host notification rows keep their fairness slot.
   // Never let a move overtake (or hide) a delivery whose outcome is uncertain.
   if(row.status!=='pending'||this.rows.some(item=>!item.internal&&item!==row&&item.status==='failed'&&!parked(item)))throw Error('有一条指令发送结果不确定，请先处理它再调整顺序');
   const others=this.rows.filter(item=>item!==row);
   const pending=others.filter(item=>item.status!=='sending');
   if(action.to==='front'){const first=pending.find(item=>!item.internal);const at=first?others.indexOf(first):others.length;others.splice(at,0,row);}
   else others.push(row);
   this.rows=others;if(this.options.persist)await this.checkpoint();this.changed();this.wake();return;
  }
  if(remoteInput(row.requestId).sshme&&row.status==='failed'&&!row.held)
   throw Error('请核对原请求回执。已失效或发送结果不明的协助请求不能重发。');
  if(this.sending)throw Error('另一条指令正在发送，请稍后重试');
  await this.deliver(row,true);
 }
 wake(){
  if(this.scheduled||this.stopped)return;this.scheduled=true;
  setImmediate(()=>{this.scheduled=false;
   if(this.stopped||this.sending||this.checkpointUnknown||this.checkpointWrites||this.options.busy())return;
   const foreground=this.rows.find(row=>!row.internal&&!parked(row)),notification=this.rows.find(row=>row.internal&&row.status==='pending');
   const row=notification&&(this.foregroundBurst>=INPUT_QUEUE_POLICY.foregroundBurst||!foreground||foreground.status==='failed')?notification:foreground;
   if(!row||row.status!=='pending')return;
   if(this.options.writesBlocked?.()){
    // These rows have never been dispatched. Failed/uncertain heads cannot
    // reach this branch, and a restarted Host uses the normal paused restore.
    this.maintenanceTimer??=setTimeout(()=>{this.maintenanceTimer=undefined;this.wake();},2000);
    this.maintenanceTimer.unref();
    return;
   }
   void this.deliver(row,false).catch(()=>undefined);
  });
 }
 private async deliver(row:Input,promote:boolean){
  const generation=this.generation;
  const checkPromotion=promote?this.options.pinPromotion?.():undefined;
  const previouslyUncertain=row.status==='failed'&&row.delivery!=='unsent';
  const original=!promote && row.status==='pending' && row.revision===1;
  this.foregroundBurst=row.internal?0:this.foregroundBurst+1;
  delete row.held;delete row.delivery;this.sending=true;row.status='sending';row.revision++;this.changed();
  try{
   if(this.options.persist)await this.checkpoint();
   if(this.stopped||generation!==this.generation)throw Error("Session has stopped");
   checkPromotion?.();
   const beginPrompt=original?this.promptStarts.get(row):undefined;
   this.promptStarts.delete(row);
   this.inFlight=row.internal?row.internal()
    :beginPrompt?this.options.deliver(row.text,row.images,promote,row.requestId,row.target,beginPrompt)
    :row.requestId===undefined&&!this.options.target?this.options.deliver(row.text,row.images,promote)
    :this.options.deliver(row.text,row.images,promote,row.requestId,...(this.options.target?[row.target]:[]));
   await this.inFlight;
   this.rows=this.rows.filter(item=>item!==row);
  }catch(error){
   this.releaseTemporary(row);
   // A transport error can mean "accepted but response lost". Never auto-retry.
   if(generation===this.generation){row.status='failed';row.revision++;
    const changed=error instanceof Error&&error.message==='target_changed';
   const remote=remoteInput(row.requestId);
    row.delivery=!previouslyUncertain&&(changed||error instanceof DeliveryCancelledError)?'unsent':'unknown';
    row.error=row.delivery!=='unsent'?'发送未确认，请先检查对话记录，再决定是否重试。'
      :changed?'测试机已变更，指令未发送。请取消旧指令后重新提交。'
      :remote.temporary?'临时 SSH 请求未发送，请核对目标并作为新请求发送。'
      :remote.associated?'关联消息未发出，请核对原文、附件和目标后重新发送。'
      :remote.sshme?'SSHME 请求未发送，请取消旧指令后重新确认协助。'
      :'指令已取消，未发送。';}
   throw error;
  }finally{try{if(this.options.persist)await this.checkpoint();}finally{this.inFlight=undefined;this.sending=false;this.changed();this.wake();}}
 }
 async waitForDelivery(){await this.inFlight?.catch(()=>undefined);}
 // A Web stop fences outstanding admission and leaves only user-controlled
 // rows. A send already in flight has an unknown outcome, never a safe retry.
 holdAfterStop(){
  this.generation++;
  if(!this.checkpointUnknown&&this.rows.every(row=>!row.internal&&row.held&&parked(row)))return;
  this.rows=this.rows.filter(row=>!row.internal);
  for(const row of this.rows){
   if(row.status==='failed')continue;
   this.releaseTemporary(row);
   if(row.status==='pending'){
    row.held=true;row.delivery='unsent';
    row.error='当前轮次已停止，未发送。';
   }else {row.delivery='unknown';row.error='停止时正在投递，请先核对历史记录。';}
   row.status='failed';row.revision++;
  }
  if(this.options.persist)void this.checkpoint().catch(()=>{});
  this.changed();
 }
 clear(){this.generation++;const old=this.rows.length;for(const row of this.rows)this.releaseTemporary(row);this.rows=[];if(this.options.persist)void this.checkpoint().catch(()=>{});if(old)this.changed();}
 pause(){
  this.generation++;this.stopped=true;
  for(const row of this.rows){
   if(row.status==='failed')continue;
   this.releaseTemporary(row);
   row.delivery=row.status==='pending'?'unsent':'unknown';
   row.status='failed';row.revision++;row.error='Agent 已中断；请检查历史后手动重试。';
  }
  if(this.rows.length)this.changed();
 }
 resume(){this.stopped=false;}
 stop(){for(const row of this.rows)this.releaseTemporary(row);clearTimeout(this.maintenanceTimer);this.maintenanceTimer=undefined;this.generation++;this.stopped=true;}
}
