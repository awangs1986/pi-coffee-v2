// The Cua channel and the guard are bound to one interactive Windows login.
// Only Cua observes application content or sends input. Native window identity
// is checked independently of Cua's UIA element and screenshot tokens.
import {createExecutor,pixels} from './executor.mjs';
import {requireRegion} from './png.mjs';
import {createHash,randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';

const id=prefix=>prefix+randomBytes(12).toString('hex');
const refuse=(reason,extra)=>({status:'refused',dispatch:'not_sent',reason,...extra});
const code=e=>/^[a-z][a-z0-9_]{0,60}$/.test(e?.message)?e.message:'desktop_unavailable';
const norm=x=>String(x??'').normalize('NFKC').trim().toLowerCase();
const target=({pid,window_id})=>({pid,window_id});
const same=(a,b)=>a.pid===b.pid&&a.window_id===b.window_id;
const label=e=>String(e.label||e.name||'');
const elements=s=>[...(s.elements??[]),...(s.observations??[])].filter(e=>
 typeof e?.role==='string'&&!e.is_password&&!e.is_protected&&!/password|protected/i.test(e.role));
// Windows 0.84.1 only emits is_password:false for Edit. A Document or
// display-only Text observation can still contain an independently read value.
const value=e=>!e.value_truncated&&(e.is_password===false||!/edit/i.test(e.role))?e.value:undefined;
const measure=(e,v)=>typeof v==='boolean'?(e.checked??e.selected??value(e)):
 value(e)??(/^(?:text|static|label)$/i.test(e.role)?label(e):undefined);
const tabItem=e=>/^tab[ _-]?item$/i.test(e.role);

// Inspect the full UIA snapshot, before query filtering or pagination. Only
// counts leave the driver. Labels of other tabs are private comparison data.
function tabs(state){
 const items=[...(state.elements??[]),...(state.observations??[])].filter(e=>e&&tabItem(e));
 const names=items.map(e=>e.is_password||e.is_protected||e.label_truncated?'':label(e).trim());
 const selected=items.filter(e=>e.selected===true).length;
 const index=items.findIndex(e=>e.selected===true);
 const complete=Array.isArray(state.elements)&&!state.truncated&&state.elements_complete!==false&&
  state.observations_complete!==false&&!state.elements_truncated&&!state.observations_truncated;
 const canCloseSelected=complete&&selected===1&&(items.length===1||
  names.every(Boolean)&&names.filter(n=>norm(n)===norm(names[index])).length===1);
 return {names,index,summary:{tabs:items.length,selected,complete,canCloseSelected}};
}
const unsafeWindow=t=>t.summary.tabs>1||t.summary.tabs===1&&!t.summary.complete;
const sameNames=(a,b)=>a.length===b.length&&a.every((name,i)=>name===b[i]);
const groupKey=t=>createHash('sha256').update(JSON.stringify(t.names.filter((_,i)=>i!==t.index))).digest('hex');

function locate(state,el){
 const candidates=elements(state).filter(e=>e.role===el.role&&e.element_index===el.element_index&&
  e.automation_id===el.automation_id&&JSON.stringify(e.frame)===JSON.stringify(el.frame));
 return candidates.length===1?candidates[0]:undefined;
}

export function createDesktop(options){
 const {mode,current,guard,crop}=options;
 if(!['view','background','control'].includes(mode))throw Error('mode_required');
 const registry=new Map(),seen=new Set();
 const driver=createExecutor(options);
 const {supports,prepare}=driver;
 let active,busy=false,fallback,epoch=0;
 const invalidate=()=>{active=fallback=undefined;registry.clear();seen.clear();epoch++};
 function retire(w){
  registry.delete(w.id);
  seen.delete(w.id);
  if(fallback?.windowId===w.id)fallback=undefined;
 }

 async function valid(){
  if(!driver.available())throw Error('stop_unknown');
  if(!await current())throw Error('binding_changed');
 }
 async function windows(pid){
  await valid();
  return driver.windows(pid);
 }
 function ownerOf(w){
  return w.owner&&[...registry.values()].find(row=>seen.has(row.id)&&row.pid===w.pid&&
   row.window_id===w.owner&&row.birth===w.birth);
 }
 async function probe(row){
  const p=await guard(target(row));
  if(!p?.birth||!Number.isSafeInteger(p.owner)||!p.layout)throw Error('window_changed');
  if(p.owner){
   const parent=ownerOf({...row,owner:p.owner,birth:p.birth});
   if(!parent||(await guard(target(parent)))?.birth!==parent.birth)throw Error('modal_owner_unverified');
  }
  return p;
 }
 async function bind(row){
  const p=await probe(row);
  for(const w of registry.values()){
   if(!same(row,w))continue;
   if(w.birth===p.birth&&w.owner===p.owner)return w;
   retire(w);
  }
  if(registry.size>=1024)throw Error('window_limit');
  const w={...target(row),birth:p.birth,owner:p.owner,id:id('w')};
  registry.set(w.id,w);
  return w;
 }
 async function check(w){
  const p=await probe(w);
  if(p.birth!==w.birth||p.owner!==w.owner){
   retire(w);
   throw Error('window_changed');
  }
  await valid();
  return p;
 }
 async function read(w,image=false){
  await valid();
  return driver.read(w,image);
 }
 async function owned(w,rows){
  const dialogs=[];
  for(const row of rows){
   if(same(row,w)||row.pid!==w.pid)continue;
   const p=await guard(target(row));
   if(!p||p.owner!==w.window_id||p.birth!==w.birth)continue;
   const child=await bind(row);
   if(child.owner!==w.window_id||child.birth!==w.birth)throw Error('modal_owner_unverified');
   dialogs.push({id:child.id,title:row.title});
  }
  await valid();
  return dialogs;
 }
 async function closure(w){
  if(!await closed(w))return;
  if(!w.owner)return {effect:'window_closed'};
  const parent=ownerOf(w);
  if(!parent)throw Error('modal_owner_unverified');
  await check(parent);
  return {effect:'dialog_closed',parentWindowId:parent.id};
 }
 async function inspect({window,requestControl=false,image=false,region,query='',offset=0}={}){
  active=undefined;
  if(typeof window!=='string'||!norm(window)||window.length>512)return refuse('window_required');
  if(typeof requestControl!=='boolean'||typeof image!=='boolean'||typeof query!=='string'||
     !Number.isSafeInteger(offset)||offset<0)
   return refuse('invalid_inspect');
  // A malformed crop paired with image:true cannot become a full-window request.
  if(region!==undefined)requireRegion(region);
  if(mode==='view'&&requestControl)return refuse('view_only');
  let w=registry.get(window);
  if(requestControl&&(!w||!seen.has(w.id)))return refuse('inspect_first');
  const rows=await windows(w?.pid);
  // The executor rejects truncated enumerations. Revoke vanished IDs only
  // in the enumerated scope, even if the same process later reuses the HWND.
  const listed=new Set(rows.map(r=>r.pid+'/'+r.window_id));
  if(listed.size!==rows.length)return refuse('window_list_unavailable');
  for(const prior of registry.values()){
   if((!w||prior.pid===w.pid)&&!listed.has(prior.pid+'/'+prior.window_id))retire(prior);
  }
  if(!w){
   if(/^w[a-f0-9]{24}$/.test(window))return refuse('stale_window');
   const matches=await options.scheduler.select(rows,window);
   if(!matches.length)return refuse('window_not_found');
   if(matches.length>1){
    const choices=[];
    for(const row of matches.slice(0,24)){
     const choice=await bind(row);
     choices.push({id:choice.id,title:row.title,app:row.app_name});
    }
    await valid();
    return refuse('ambiguous_window',{windows:choices,windowCount:matches.length,truncated:choices.length<matches.length,
     resolution:{mode:'read_only',by:'window_id',state:'multiple',count:matches.length}});
   }
   w=await bind(matches[0]);
  }
  const found=rows.filter(r=>same(w,r));
  if(found.length!==1)return refuse('window_changed');
  const before=await check(w);
  const recovery=fallback?.windowId===w.id?fallback:undefined;
  if(!recovery)fallback=undefined;
  const dialogs=seen.has(w.id)?await owned(w,rows):[];
  if(dialogs.length&&requestControl)return refuse('dialog_active',{dialogs});
  const writer=requestControl&&recovery?.route==='uia'?'uia':'cua';
  await driver.select(writer,()=>check(w));
  await check(w);
  const state=await read(w,!!(image||region));
  const documents=tabs(state);
  const p=await check(w);
  if(p.layout!==before.layout)return refuse('window_changed');
  const refs=new Map(),controls=[];
  let count=0;
  for(const el of elements(state)){
   if(tabItem(el)&&el.selected!==true)continue;
   const v=value(el);
   if(query&&![label(el),v,el.role].some(x=>norm(x).includes(norm(query))))continue;
   if(count++<offset||controls.length===100)continue;
   const ref=id('r'),ops=requestControl?driver.actions(el,mode==='control'&&p.focused):[];
   refs.set(ref,{el,ops:[...ops]});
   controls.push({id:ref,name:label(el).slice(0,512),role:el.role.slice(0,64),enabled:el.enabled!==false,actions:ops,
    selected:el.selected,checked:el.checked,value:typeof v==='string'?v.slice(0,2048):v,
    valueTruncated:!!el.value_truncated||typeof v==='string'&&v.length>2048});
  }
  const parent=ownerOf(w);
  const reply={status:'observed',view:id('v'),windowId:w.id,access:requestControl?'control':'view',
   executor:writer,source:writer,dispatch:'not_sent',
   ...(recovery?{route:recovery.route,fallbackReason:recovery.fallbackReason}:{}),
   ...(parent?{parentWindowId:parent.id}:{}),...(dialogs.length?{dialogs}:{}),
   title:found[0].title,controls,focused:p.focused,observationReceived:true,commands:[],documents:documents.summary,
   truncated:!!state.truncated||state.elements_complete===false||count>offset+100,
   ...(count>offset+100?{nextOffset:offset+100}:{}),_target:{...target(w),birth:w.birth,owner:w.owner,title:found[0].title,
    ...(parent?{parent:parent.subject}:{}),
    ...(documents.summary.canCloseSelected?{document:documents.names[documents.index],index:documents.index,
     siblings:groupKey(documents)}:{})}};
  reply.capabilities={controls:controls.length>0,background:controls.some(c=>c.actions.some(op=>op!=='type')),
   foreground:requestControl&&mode==='control'&&writer==='cua',imageRequested:!!(image||region),image:false};
  if(reply.capabilities.foreground){
   if(!p.focused&&supports('bring_to_front'))reply.commands.push('activate');
   if(p.focused&&(supports('hotkey')||supports('press_key')))reply.commands.push('key','keys');
   if(controls.some(c=>c.actions.includes('type')))reply.commands.push('type');
  }
  let imageSource='cua';
  if(image||region){
   try{
    const frame=await driver.capture(w,state,async()=>{
     if((await check(w)).layout!==p.layout)throw Error('window_changed');
    });
    imageSource=frame.source;
    if(frame.fallbackReason)reply.fallbackReason=frame.fallbackReason;
    const picture=region?await crop(frame.image,region,imageSource==='cua'?state:undefined):frame.image;
    reply.image={data:picture.data,mimeType:picture.mimeType};
    reply.capabilities.image=true;
   }catch(e){
    if(['window_changed','binding_changed','stop_unknown','modal_owner_unverified'].includes(e.message))throw e;
    reply.imageReason=code(e);
   }
   // The window may have changed monitor, position or DPI during a slow capture.
   // An identity failure must not be downgraded to an optional picture error.
   const after=await check(w);
   if(after.layout!==p.layout||after.focused!==p.focused&&requestControl&&mode==='control')
    return refuse('window_changed');
   reply.focused=after.focused;
  }
  const watch=!!(imageSource==='cua'&&reply.capabilities.foreground&&p.focused&&supports('click')&&reply.image&&region&&
    state.screenshot_frame_valid===true&&state.capture_id);
  reply.visual={canWatch:watch,clickable:watch,focused:reply.focused,region,source:imageSource};
  if(watch){
   reply.frame=id('f');
   reply.commands.push('click','doubleClick');
   for(const op of ['drag','scroll'])if(supports(op))reply.commands.push(op);
  }
  await valid();
  seen.add(w.id);
  w.subject=structuredClone(reply._target);
  if(requestControl)active={w,view:reply.view,refs,p,documents,title:reply.title,at:performance.now(),
   source:writer,recovery,
   frame:reply.frame,region:region&&{...region},picture:reply.image?.data,capture:state.capture_id,
   width:state.screenshot_width,height:state.screenshot_height,scale:state.screenshot_scale};
  return reply;
 }
 // Disappearance from the driver's list alone can mean a filter, minimized
 // window, or a failed scan. Require the guard's explicit missing HWND too.
 async function closed(w){
  if(await guard(target(w))!==null)return false;
  if((await windows()).some(row=>row.window_id===w.window_id))return false;
  await valid();
  return true;
 }
 function decline(a,reason){
  const route=a.source==='cua'&&driver.capabilities().input.uia?'uia':
   mode==='control'?'foreground':'blocked';
  fallback={windowId:a.w.id,route,fallbackReason:reason};
  const next=route==='blocked'?'Background unavailable. No foreground input allowed.':
   route==='uia'?'Inspect again for a new background control reference.':
   'Inspect the same ID for control. Activate only if needed, then inspect a fresh focused crop or keyboard target.';
  return refuse(reason,{...fallback,next});
 }
 async function run({base,steps}={}){
  const a=active,issued=epoch;active=undefined;
  if(!a||base!==a.view||performance.now()-a.at>15000)return refuse('inspect_first');
  // A fallback offer is evidence for a single attempt, never for an
  // unknown result or a later attempt on a different control.
  fallback=undefined;
  if(!Array.isArray(steps)||!steps.length||steps.length>16||steps.some(s=>typeof s?.op!=='string'||s.when!==undefined||s.find!==undefined))
   return refuse('invalid_steps');
  const [step,...rest]=steps;
  const {w,refs}=a;
  const ref=refs.get(step.ref);
  const semantic=['set','invoke','select'].includes(step.op);
  if(semantic&&ref?.el.enabled!==false&&ref&&!ref.ops.includes(step.op))return decline(a,'not_actionable');
  const command=prepare(a,step,rest);
  const {name,args,save}=command;
  if(!supports(name))return semantic?decline(a,'unsupported'):refuse('unsupported');
  const shortcut=args.keys?.join('+');
  const documentClose=shortcut==='ctrl+w';
  const windowClose=shortcut==='alt+f4';
  const multi=a.documents.summary.tabs>1;
  const blockWindow=()=>refuse('multiple_tabs',{next:'Inspect the selected document and close only that tab if supported.'});
  if(windowClose&&unsafeWindow(a.documents))return blockWindow();
  if(documentClose&&(!a.documents.summary.canCloseSelected||rest.length))return refuse('document_target_unknown');
  const rows=await windows(w.pid);
  const matches=rows.filter(r=>same(r,w));
  if(matches.length!==1||matches[0].title!==a.title)return refuse('window_changed');
  const dialogs=await owned(w,rows);
  if(dialogs.length)return refuse('dialog_active',{dialogs});
  if(documentClose||windowClose||a.documents.summary.tabs){
   const now=tabs(await read(w));
   if(windowClose&&unsafeWindow(now))return blockWindow();
   if(documentClose&&!now.summary.canCloseSelected||now.index!==a.documents.index||
      !sameNames(now.names,a.documents.names))return refuse('document_changed');
  }
  // Drag and scroll on Windows have no capture_id. Compare the exact crop
  // immediately before the final focus, geometry and authorization checks.
  if(name==='drag'||name==='scroll'){
   const next=await read(w,true);
   if(next.screenshot_frame_valid!==true||!next.capture_id||next.screenshot_error||
      next.screenshot_width!==a.width||next.screenshot_height!==a.height||next.screenshot_scale!==a.scale||
      (await crop(next.image,a.region,next)).data!==a.picture)return refuse('frame_changed');
  }
  // Rust consumes the operation and selects the concrete Cua method. Recheck
  // the window and foreground *after* IPC so stale views never gain authority.
  if(options.schedule)command.name=await options.schedule(step,command);
  const p=await check(w);
  // Explicit invalidation during async validation cancels an unsent action.
  // Ordinary changes of foreground between other windows don't change epoch.
  if(issued!==epoch)return refuse('binding_changed');
  if(p.layout!==a.p.layout)return refuse('window_changed');
  if(args.delivery_mode==='foreground'&&(!p.focused||!a.p.focused))return refuse('focus_required');
  if(performance.now()-a.at>15000)return refuse('stale_view');
  const sent={id:id('d'),dispatch:'sent',route:step.op==='activate'?'foreground':args.delivery_mode};
  const canClose=['invoke','keys','key'].includes(step.op)&&!rest.length&&!(documentClose&&multi);
  try{
   const delivered=await driver.dispatch(w,step,command);
   if(!delivered.sent){
    const reason=code(Error(delivered.reason));
    return semantic&&delivered.fallback?decline(a,reason):refuse(reason);
   }
   await valid();
   const pixel=pixels.includes(step.op);
   const until=performance.now()+Math.min(4000,Math.max(pixel||canClose||documentClose?2200:900,...rest.map(s=>Number(s.timeoutMs)||0)));
   let last;
   do{
    if(canClose){
     const done=await closure(w);
     if(done)return {...sent,status:'verified',...done};
    }
    if(canClose||pixel){
     const dialogs=await owned(w,await windows(w.pid));
     if(dialogs.length===1){
      await check(w);
      return {...sent,status:'verified',effect:'dialog_requested',dialogWindowId:dialogs[0].id};
     }
     if(dialogs.length>1)throw Error('ambiguous_dialog');
    }
    if(save)return {...sent,status:'delivered',effect:'save_requested'};
    if(step.op==='activate'){
     if((await check(w)).focused){
      // Activation only changes focus, the requested edit is still pending.
      if(epoch===issued)fallback=a.recovery;
      return {...sent,status:'verified',effect:'focused'};
     }
     await sleep(80);
     continue;
    }
    if(pixel){
     const state=await read(w,true);
     const after=await check(w);
     if(!after.focused||p.layout!==after.layout||state.screenshot_frame_valid!==true||state.screenshot_error)
      throw Error('frame_changed');
     const picture=await crop(state.image,a.region,state);
     if(picture.data!==a.picture&&picture.data===last)return {...sent,status:'verified',effect:'region_changed',
      requiresVerification:true,image:{data:picture.data,mimeType:picture.mimeType}};
     last=picture.data;
     await sleep(80);
     continue;
    }
    const state=await read(w);
    const after=await check(w);
    if(documentClose){
     const now=tabs(state);
     const siblings=a.documents.names.filter((_,i)=>i!==a.documents.index);
     if(!after.focused||!now.summary.complete||now.summary.selected>1)throw Error('document_unconfirmed');
     // An unchanged view while the app processes Ctrl+W is not success.
     // No newly focused document contents are included in this receipt.
     if(sameNames(now.names,siblings)){
      if(last===now.index)return {...sent,status:'verified',effect:'document_closed'};
      last=now.index;
     }else if(sameNames(now.names,a.documents.names))last=undefined;
     else throw Error('document_unconfirmed');
     await sleep(80);
     continue;
    }
    if(args.delivery_mode==='background'&&!p.focused&&after.focused)throw Error('focus_changed');
    const satisfied=rest.every(s=>{
     const node=locate(state,refs.get(s.ref).el);
     return node&&measure(node,s.value)===s.value;
    });
    if(satisfied){
     const el=ref&&locate(state,ref.el);
     if(step.op==='set'&&el&&value(el)===step.value)return {...sent,status:'verified',effect:'value_readback'};
     if(step.op==='type'&&el&&typeof value(el)==='string'){
      const before=value(ref.el)??'',now=value(el);
      const start=now.indexOf(step.value);
      if(start>=0&&now!==before&&now.slice(0,start)+now.slice(start+step.value.length)===before)
       return {...sent,status:'verified',effect:'value_readback'};
     }
     if(step.op==='select'&&el?.selected===true)return {...sent,status:'verified',effect:'selection_readback'};
     if(rest.some(s=>measure(refs.get(s.ref).el,s.value)!==s.value)&&['invoke','keys','key','type'].includes(step.op))
      return {...sent,status:'verified',effect:'postcondition'};
    }
    await sleep(80);
   }while(performance.now()<until);
   return {...sent,status:'effect_unknown',reason:'readback_missing'};
  }catch(e){
   if(!save&&canClose){
    const done=await closure(w).catch(()=>undefined);
    if(done)return {...sent,status:'verified',...done};
   }
   return {...sent,status:'effect_unknown',dispatch:'unknown',reason:code(e)};
  }
 }
 async function invoke(fn,args){
  if(busy)return {executor:driver.writer(),canReplay:false,...refuse('desktop_busy')};
  busy=true;
  const issued=epoch;
  const a=fn===run?active:undefined;
  const source=a?.source??'cua';
  const facts={executor:source,source,canReplay:false,...(a?{windowId:a.w.id}:{}),
   ...(a?.recovery?{fallbackReason:a.recovery.fallbackReason}:{})};
  try{
   const result=await fn(structuredClone(args));
   if(epoch!==issued){
    active=undefined;
    if(result.dispatch==='sent'||result.dispatch==='unknown')
     return {...facts,status:'effect_unknown',dispatch:'unknown',reason:'binding_changed'};
    return {...facts,...refuse('binding_changed')};
   }
   return {...facts,...result,...(fn===inspect?{selection:options.scheduler.identity}:{})};
  }catch(e){return {...facts,...refuse(code(e))}}
  finally{busy=false}
 }
 async function savedSelection(t){
  const w=[...registry.values()].find(row=>same(row,t)&&row.birth===t.birth);
  if(!w||busy)return;
  await check(w);
  const now=tabs(await read(w));
  await check(w);
  if(now.summary.canCloseSelected&&now.index===t.index&&groupKey(now)===t.siblings)
   return {index:now.index,document:now.names[now.index]};
 }
 return {inspect:q=>invoke(inspect,q),run:q=>invoke(run,q),savedSelection,
  capabilities:driver.capabilities,invalidate,stop:()=>{invalidate();return driver.stop()}};
}
