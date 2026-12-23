import type {StoredInput} from './queue-store.js';
import {randomUUID} from 'node:crypto';
import type {ImageInput, QueueAction, QueueItem} from '../shared/protocol.js';
/** Generic queue fairness policy; notification consumers advertise this same bound. */
export const INPUT_QUEUE_POLICY={foregroundBurst:3} as const;
type Input=QueueItem&{target?:string;images?:ImageInput[];requestId?:string;internal?:()=>Promise<void>;cancel?:()=>Promise<void>};

/** Pending Web inputs stay here until one native delivery owns them. */
export class InputQueue {
 private rows:Input[]=[];
 private sending=false;
 private foregroundBurst=0;
 private scheduled=false;
 private stopped=false;
 private generation=0;
 private inFlight?:Promise<void>;
 private persistence:Promise<void>=Promise.resolve();
 private checkpoint(){
  const rows=this.rows.filter(row=>!row.internal).map(({internal,cancel,...row})=>structuredClone(row));
  const next=this.persistence.catch(()=>{}).then(()=>this.options.persist?.(rows));this.persistence=next;return next;
 }
 async flush(){await this.persistence;}
 restore(rows:StoredInput[]){
  if(this.rows.length||this.sending)throw Error("Queue already initialized");
  this.rows=rows.map(row=>({id:row.id,target:row.target,requestId:row.requestId,revision:row.revision+1,text:row.text,images:row.images,imageCount:row.images?.length??0,status:"failed",error:"Host 已重启；请检查历史后手动重试，系统不会自动重发。"}));
 }
 constructor(private readonly options:{target?:(requestId?:string)=>Promise<string|undefined>;busy:()=>boolean;validate:(text:string)=>Promise<void>;deliver:(text:string,images:ImageInput[]|undefined,promote:boolean,requestId?:string,target?:string)=>Promise<void>;changed:()=>void;persist?:(rows:StoredInput[])=>Promise<void>}){}
 get items():QueueItem[]{return this.rows.map(({images,internal,cancel,target,...item})=>({...item}));}
 get active(){return this.sending;}
 async add(text:string,images?:ImageInput[],requestId?:string,accepted?:()=>void){
  const generation=this.generation;const target=this.options.target?await this.options.target(requestId):undefined;await this.options.validate(text);
  if(this.stopped||generation!==this.generation)throw Error('Session has stopped');
  if(this.rows.length>=100)throw Error('队列最多保留 100 条指令');
  this.checkSize(text,images);
  const added:Input={id:randomUUID(),...(target?{target}:{}),requestId,revision:1,text,status:'pending',imageCount:images?.length??0,...(images?{images:structuredClone(images)}:{})};this.rows.push(added);
  if(this.options.persist){try{await this.checkpoint();}catch(error){this.rows=this.rows.filter(row=>row!==added);throw error;}if(this.stopped||generation!==this.generation)throw Error("Session has stopped");}
  accepted?.();this.options.changed();this.wake();
 }
 addInternal(text:string,deliver:()=>Promise<void>,cancel:()=>Promise<void>){
  if(this.stopped||this.rows.length>=100)throw Error('Queue unavailable');this.checkSize(text);
  const row:Input={id:randomUUID(),revision:1,text,status:'pending',imageCount:0,readOnly:true,internal:deliver,cancel};
  this.rows.push(row);this.options.changed();this.wake();return row.id;
 }
 cancelInternal(id:string){const row=this.rows.find(r=>r.id===id&&r.internal);if(row&&row.status!=='sending'){this.rows=this.rows.filter(r=>r!==row);this.options.changed();this.wake();return true;}return false;}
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
 async change(action:QueueAction){
  let row=this.find(action.id,action.revision);
  if(row.internal){if(action.action!=='cancel')throw Error('通知不能编辑或插话；请停止跟进');await row.cancel?.();this.cancelInternal(row.id);return;}
  if(action.action==='edit'){
   if(!action.text?.trim())throw Error('指令不能为空');
   await this.options.validate(action.text);row=this.find(action.id,action.revision);
   this.checkSize(action.text,row.images,row);row.text=action.text;row.revision++;if(this.options.persist)await this.checkpoint();this.options.changed();return;
  }
  if(action.action==='cancel'){
   this.rows=this.rows.filter(item=>item!==row);if(this.options.persist)await this.checkpoint();this.options.changed();this.wake();return;
  }
  if(action.action==='move'){
   // Reorders pending user rows only; Host notification rows keep their fairness slot.
   // Never let a move overtake (or hide) a delivery whose outcome is uncertain.
   if(row.status!=='pending'||this.rows.some(item=>!item.internal&&item!==row&&item.status==='failed'))throw Error('有一条指令发送结果不确定，请先处理它再调整顺序');
   const others=this.rows.filter(item=>item!==row);
   const pending=others.filter(item=>item.status!=='sending');
   if(action.to==='front'){const first=pending.find(item=>!item.internal);const at=first?others.indexOf(first):others.length;others.splice(at,0,row);}
   else others.push(row);
   this.rows=others;if(this.options.persist)await this.checkpoint();this.options.changed();this.wake();return;
  }
  if(this.sending)throw Error('另一条指令正在发送，请稍后重试');
  await this.deliver(row,true);
 }
 wake(){
  if(this.scheduled||this.stopped)return;this.scheduled=true;
  setImmediate(()=>{this.scheduled=false;
   if(this.stopped||this.sending||this.options.busy())return;
   const foreground=this.rows.find(row=>!row.internal),notification=this.rows.find(row=>row.internal&&row.status==='pending');
   const row=notification&&(this.foregroundBurst>=INPUT_QUEUE_POLICY.foregroundBurst||!foreground||foreground.status==='failed')?notification:foreground;
   if(!row||row.status!=='pending')return;
   void this.deliver(row,false).catch(()=>undefined);
  });
 }
 private async deliver(row:Input,promote:boolean){
  const generation=this.generation;
  this.foregroundBurst=row.internal?0:this.foregroundBurst+1;
  delete row.held;this.sending=true;row.status='sending';row.revision++;this.options.changed();
  try{
   if(this.options.persist)await this.checkpoint();
   if(this.stopped||generation!==this.generation)throw Error("Session has stopped");
   this.inFlight=row.internal?row.internal():row.requestId===undefined&&!this.options.target?this.options.deliver(row.text,row.images,promote):this.options.deliver(row.text,row.images,promote,row.requestId,...(this.options.target?[row.target]:[]));
   await this.inFlight;
   this.rows=this.rows.filter(item=>item!==row);
  }catch(error){
   // A transport error can mean "accepted but response lost". Never auto-retry.
   if(generation===this.generation){row.status='failed';row.revision++;row.error=error instanceof Error&&error.message==='target_changed'
    ?'测试机已变更，指令未发送。请取消旧指令后重新提交。'
    :'发送未确认，请先检查对话记录，再决定是否重试。';}
   throw error;
  }finally{try{if(this.options.persist)await this.checkpoint();}finally{this.inFlight=undefined;this.sending=false;this.options.changed();this.wake();}}
 }
 async waitForDelivery(){await this.inFlight?.catch(()=>undefined);}
 // A Web stop fences outstanding admission and leaves only user-controlled
 // rows. A send already in flight has an unknown outcome, never a safe retry.
 holdAfterStop(){
  this.generation++;
  if(!this.rows.length)return;
  this.rows=this.rows.filter(row=>!row.internal);
  for(const row of this.rows){
   if(row.status==='failed')continue;
   if(row.status==='pending'){
    row.held=true;
    row.error='当前轮次已停止，未发送。';
   }else row.error='停止时正在投递，请先核对历史记录。';
   row.status='failed';row.revision++;
  }
  if(this.options.persist)void this.checkpoint().catch(()=>{});
  this.options.changed();
 }
 clear(){this.generation++;const old=this.rows.length;this.rows=[];if(this.options.persist)void this.checkpoint().catch(()=>{});if(old)this.options.changed();}
 pause(){this.generation++;this.stopped=true;for(const row of this.rows){if(row.status!=='sending'){row.status='failed';row.revision++;row.error='Agent 已中断；请检查历史后手动重试。';}}if(this.rows.length)this.options.changed();}
 resume(){this.stopped=false;}
 stop(){this.generation++;this.stopped=true;}
}
