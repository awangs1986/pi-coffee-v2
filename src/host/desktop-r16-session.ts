import type {Mode} from './desktop-authority.js';
import type {DesktopBinding,DesktopInvocation,DesktopReply} from './desktop-provider.js';
import type {Reply,Session} from './desktop-r16-contract.js';

const refused=(reason:string):DesktopReply=>({status:'refused',reason,
 result:{status:'refused',reason,dispatch:'not_sent',canReplay:false}});
const unknown=(operationId:string):DesktopReply=>({status:'effect_unknown',reason:'receipt_unavailable',
 result:{operationId,status:'effect_unknown',dispatch:'unknown',effect:'unknown',canReplay:false}});

// A driver ID may be absent on the standalone protocol. The V2 ledger
// requires an ID even then. Only a matching operation can supply it.
function project(reply:Reply,id?:string):DesktopReply{
 const {image,...rest}=reply;
 const r=reply.result;
 if(id&&r.operationId!==id&&(r.operationId!==undefined||
    reply.status==='ok'&&(r.status==='delivered'||r.status==='verified')))return unknown(id);
 if(id&&r.operationId===id&&r.id===undefined&&reply.status==='ok'&&
    (r.status==='delivered'||r.status==='verified'))rest.result={...r,id};
 if(image?.data&&(image.mimeType==='image/png'||image.mimeType==='image/jpeg'))
  return {...rest,image:{mimeType:image.mimeType,data:image.data}};
 // An unusable image must not expose a clickable reference on the text path.
 if(r.frame!==undefined){
  const {frame:_,...withoutFrame}=rest.result;
  rest.result={...withoutFrame,visual:{clickable:false,canWatch:false}};
 }
 return rest;
}

export function adaptR16Session(session:Session,binding:DesktopBinding,mode:Mode,close:()=>Promise<void>,
 allowLaunch=binding.target.purpose==='testing'){
 const testing=binding.target.purpose==='testing';
 const observed=new Set<string>();
 let control:{view:string;frame?:string}|undefined;
 let closing:Promise<void>|undefined;
 const stop=()=>closing??=Promise.resolve().then(close);
 const current=async(signal?:AbortSignal)=>{
  const live=()=>!closing&&!signal?.aborted&&!binding.signal.aborted;
  return live()&&await binding.current().catch(()=>false)&&live();
 };
 // R16 accepts a lifetime signal on the provider rather than a signal
 // on individual invocations. Stop that session if a live request expires.
 const cancel=()=>{void stop().catch(()=>{});};
 async function invoke({name,arguments:args,operationId,signal}:DesktopInvocation):Promise<DesktopReply>{
  if(!await current(signal))return refused('binding_changed');
  const write=name==='desktop.run';
  const previous=control;
  if(name!=='desktop.status')control=undefined;
  signal.addEventListener('abort',cancel,{once:true});
  try{
   let raw:Reply;
   if(name==='desktop.status')raw=await session.status();
   else if(name==='desktop.inspect'){
    if(typeof args.window!=='string'||!args.window.trim())return refused('window_required');
    if(args.requestControl&&mode==='view')return refused('view_only');
    if(args.requestControl&&!observed.has(args.window))return refused('inspect_first');
    raw=await session.inspect({...args,window:args.window});
   }else if(write){
    if(mode==='view')return refused('view_only');
    if(!previous||args.base!==previous.view)return refused('inspect_first');
    const {base,steps}=args;
    if(!operationId||typeof base!=='string'||Object.keys(args).some(k=>k!=='base'&&k!=='steps')||
       !Array.isArray(steps)||!steps.length||steps.some(s=>!s||typeof s!=='object'||Array.isArray(s)))return refused('invalid_arguments');
    if(!allowLaunch&&steps.some(s=>s.op==='launch'))return refused('launch_not_authorized');
    if(mode==='background'&&steps.some(s=>!['set','invoke','select','wait','check'].includes(s.op)))return refused('background_only');
    if(steps.some(s=>['click','doubleClick','drag','scroll'].includes(s.op)&&(!previous.frame||s.frame!==previous.frame)))
     return refused('fresh_frame_required');
    raw=await session.run({base,steps},operationId);
   }else return refused('unsupported_tool');
   if(!await current(signal))return write?unknown(operationId):refused('binding_changed');
   const reply=project(raw,write?operationId:undefined),r=reply.result;
   if(name==='desktop.inspect'){
    if(r.reconnected)observed.clear();
    if(reply.status==='ok'&&r.status==='observed'&&typeof r.windowId==='string'&&r.windowId){
     if(r.access==='view')observed.add(r.windowId);
     if(r.access==='control'){
      if(args.requestControl!==true||args.window!==r.windowId||!observed.has(r.windowId))return refused('window_changed');
      const visual=r.visual as {clickable?:boolean}|undefined;
      if(typeof r.view==='string'&&r.view)control={view:r.view,
       frame:reply.image&&visual?.clickable===true&&typeof r.frame==='string'?r.frame:undefined};
     }
    }
   }
   if(reply.status==='effect_unknown'||r.status==='effect_unknown'||r.dispatch==='unknown')observed.clear();
   return reply;
  }catch{
   observed.clear();
   return write?unknown(operationId):refused('desktop_unavailable');
  }finally{signal.removeEventListener('abort',cancel);}
 }
 return {
  invoke,close:stop,
  async receipt(id:string){
   if(!await current())return refused('binding_changed');
   const value=await session.receipt(id);
   return await current()?project(value,id):refused('binding_changed');
  },
  async reconcile(id:string){
   if(!await current())return {settled:false};
   const result=await session.reconcile(id);
   return await current()?result:{settled:false};
  },
  async resumeReceipt(id:string){
   control=undefined;observed.clear();
   if(await current()){
    const result=await session.resumeReceipt(id);
    if(await current())return result;
   }
   return {last:refused('binding_changed'),next:'verify_only'};
  },
  ...(testing?{
   async checkResources(stage:Parameters<Session['checkResources']>[0]='finish'){
    if(!await current())return refused('binding_changed');
    const result=await session.checkResources(stage);
    if(!await current())return refused('binding_changed');
    return 'result' in result?project(result):result;
   }
  }:{}),
  ...(testing&&mode==='control'?{
   async reopen(id:string){
    if(!await current())return refused('binding_changed');
    control=undefined;
    try{
     const result=await session.reopen(id);
     return await current()?project(result,id):unknown(id);
    }catch{return unknown(id);}
   },
   async verifyReopenedText(id:string,proof:{openedPath:string;ref:string}){
    return await current()&&await session.verifyReopenedText(id,proof)===true&&await current();
   }
  }:{})
 };
}
