// Translate the private Cua protocol here. Native additions are supplied by
// the trusted worker only. They never receive Cua tokens or model-chosen paths.
const target=({pid,window_id})=>({pid,window_id});
const same=(a,b)=>a?.pid===b.pid&&a.window_id===b.window_id;
const positive=x=>Number.isSafeInteger(x)&&x>0;
const unsupportedBackground=new Set(['background_unavailable','background_occluded','background_uipi_blocked']);
export const pixels=['click','doubleClick','drag','scroll'];
const empty=s=>!!s.screenshot_error||!s.image?.data||s.screenshot_frame_valid===false||
 s.screenshot_blank===true||s.image.blank===true;

function actions(el,supports,foreground){
 if(el.native)return el.enabled===false||!el.element_token?[]:
  ['set','invoke','select'].filter(op=>el.actions?.includes(op));
 if(!el.element_token||el.enabled===false)return [];
 const out=[];
 const offers=rx=>Array.isArray(el.actions)&&el.actions.some(a=>rx.test(a?.name??a));
 const text=/edit|^text$|text.?box|text.?field|text.?area|document|entry/i.test(el.role);
 if(!el.read_only&&!el.is_read_only){
  if(supports('set_value')&&(text||/spin|slider/i.test(el.role)||offers(/^(set.?value|set)$/i)))out.push('set');
  if(foreground&&text&&supports('type_text'))out.push('type');
 }
 if(supports('click')){
  if(offers(/^select$/i)&&el.selected===false)out.push('select');
  if(offers(/^(invoke|click|press|toggle)$/i)||/button|menu.?item|check.?box/i.test(el.role))out.push('invoke');
 }
 return out;
}

function chord(step){
 const keys=step.op==='key'?[step.key]:step.keys;
 if(!Array.isArray(keys)||keys.length!==1||typeof keys[0]!=='string')return;
 const parts=keys[0].toLowerCase().split('+');
 const modifiers=parts.slice(0,-1);
 if(!/^(?:[a-z0-9]|f[1-9]|f1[0-2]|tab|enter|space|escape|backspace|up|down|left|right|home|end|delete)$/.test(parts.at(-1))||
   !modifiers.every(s=>/^(ctrl|shift|alt)$/.test(s))||new Set(modifiers).size!==modifiers.length)return;
 return parts;
}

export function createExecutor({mode,call,supports,extensions={},quiesce,stop}){
 const {wgc,uia}=extensions;
 const nativeAvailable=typeof quiesce==='function'&&['inspect','dispatch','stop'].every(f=>typeof uia?.[f]==='function');
 let native=false,retired=false,unsafe=false,closing;
 const writer=()=>native?'uia':'cua';
 const capabilities=()=>({
  windows:supports('list_windows'),controls:supports('get_window_state'),
  capture:{cua:supports('get_window_state'),wgc:typeof wgc?.capture==='function'},
  input:{background:mode!=='view',foreground:mode==='control',uia:nativeAvailable&&mode!=='view'},
  stop:typeof stop==='function',writer:writer()
 });
 const available=()=>!retired&&!unsafe;
 async function release(){
  if(!native)return true;
  unsafe=true;
  if(await uia.stop()!==true)return false;
  unsafe=false;native=false;
  return true;
 }
 async function select(next,validate){
  if(!available())throw Error('stop_unknown');
  if(!await release())throw Error('stop_unknown');
  if(next!=='uia')return;
  if(!nativeAvailable||mode==='view')throw Error('unsupported');
  // Quiesce disables Cua input but leaves the read-only window enumerator
  // available. The next view must come entirely from the new writer.
  unsafe=true;
  if(await quiesce()!==true)throw Error('stop_unknown');
  unsafe=false;
  await validate();
  native=true;
 }
 async function windows(pid){
  const result=await call('list_windows',pid?{pid}:{});
  if(result.error||result.code||!Array.isArray(result.windows)||result.truncated)throw Error('window_list_unavailable');
  return result.windows.filter(w=>positive(w.pid)&&positive(w.window_id)&&(!pid||w.pid===pid));
 }
 async function read(w,image=false){
  if(native){
   const snap=await uia.inspect(target(w));
   if(!same(snap,w)||!Array.isArray(snap.controls))throw Error('window_changed');
   const elements=snap.controls.map((el,index)=>({...el,label:el.name,element_index:index,element_token:el.id,native:true}));
   return {...target(w),elements,truncated:!!snap.truncated};
  }
  const query={...target(w),tree_format:'both',include_accessibility_tree:true,timeout_ms:6500};
  let state=await call('get_window_state',{...query,include_screenshot:image,...(image?{max_image_dimension:0}:{})});
  if(image&&(state.error||state.code)&&['capture_unavailable','screenshot_failed','blank_frame'].includes(state.code)){
   state={...await call('get_window_state',{...query,include_screenshot:false}),screenshot_error:true};
  }
  if(state.error||state.code)throw Error(state.code||'window_state_unavailable');
  if(!same(state,w))throw Error('window_changed');
  return state;
 }
 async function capture(w,s,validate){
  if(!empty(s))return {image:s.image,source:'cua'};
  if(native||!capabilities().capture.wgc)throw Error('capture_unavailable');
  await validate();
  const frame=await wgc.capture(target(w));
  if(!same(frame,w)||empty(frame))throw Error('capture_unavailable');
  await validate();
  // WGC is read-only. In particular no Cua capture_id survives this branch.
  return {image:frame.image,source:'wgc',fallbackReason:'capture_unavailable'};
 }
 async function dispatch(w,step,{name,args}){
  if(!available())throw Error('stop_unknown');
  if(native){
   if(args.delivery_mode!=='background')throw Error('background_only');
   const result=await uia.dispatch(target(w),{op:step.op,ref:args.element_token,
    ...(step.op==='set'?{value:args.value}:{})});
   if(result?.dispatch==='not_sent'&&result.status!=='effect_unknown'){
    const reason=result.reason??'background_unavailable';
    return {reason,fallback:unsupportedBackground.has(reason)};
   }
   if(result?.dispatch!=='sent'||result.error||result.status==='effect_unknown')throw Error('unconfirmed');
   return {sent:true};
  }
  const r=await call(name,args);
  if(r.status==='effect_unknown'||r.dispatch==='unknown'||
    args.delivery_mode==='background'&&r.delivery_mode==='foreground')throw Error('unconfirmed');
  const refused=r.committed===false&&['none','refused'].includes(r.effect);
  // The 0.84.1 background refusal omits committed. An interruption may
  // carry the same error code but its effect is "unverifiable".
  const fallback=args.delivery_mode==='background'&&unsupportedBackground.has(r.code);
  const blocked=fallback&&r.effect==='refused'&&r.committed===undefined;
  if(refused||blocked){
   if(r.dispatch==='sent')throw Error('unconfirmed');
   // A stale token, invalid target or permission denial is not evidence
   // that background controls are unsupported on the selected window.
   return {reason:r.code||'not_actionable',fallback};
  }
  if(r.error||r.effect==='refused'||r.committed===false)throw Error('unconfirmed');
  return {sent:true};
 }
 function prepare(a,step,rest){
  const ref=a.refs.get(step.ref),to=target(a.w);
  if(pixels.includes(step.op)){
   if(!a.frame||step.frame!==a.frame||rest.length!==1||rest[0].op!=='waitChange')throw Error('fresh_frame_required');
   const inside=(x,y)=>[x,y].every(Number.isSafeInteger)&&x>=0&&y>=0&&x<a.region.width&&y<a.region.height;
   if(!inside(step.x,step.y))throw Error('outside_region');
   const x=step.x+a.region.x,y=step.y+a.region.y;
   if(step.op==='drag'){
    const {toX,toY,durationMs=350}=step;
    if(!inside(toX,toY)||toX===step.x&&toY===step.y||
       !Number.isSafeInteger(durationMs)||durationMs<100||durationMs>2000)throw Error('invalid_drag');
    return {name:'drag',args:{...to,from_x:x,from_y:y,to_x:toX+a.region.x,to_y:toY+a.region.y,
     duration_ms:durationMs,delivery_mode:'foreground'}};
   }
   if(step.op==='scroll'){
    const {value:direction,amount=3}=step;
    if(!['up','down','left','right'].includes(direction)||!positive(amount)||amount>50)throw Error('invalid_scroll');
    return {name:'scroll',args:{...to,x,y,direction,amount,delivery_mode:'foreground'}};
   }
   return {name:'click',args:{...to,capture_id:a.capture,x,y,count:step.op==='click'?1:2,delivery_mode:'foreground'}};
  }
  if(rest.some(s=>!['check','wait'].includes(s.op)||!a.refs.has(s.ref)||!['string','boolean','number'].includes(typeof s.value)))
   throw Error('unsupported_batch');
  if(['set','select','invoke'].includes(step.op)){
   if(!ref?.ops.includes(step.op))throw Error('not_actionable');
   if(step.op==='set'&&typeof step.value!=='string')throw Error('invalid_value');
   const args={element_token:ref.el.element_token,delivery_mode:'background'};
   if(step.op==='set')args.value=step.value;
   return {name:step.op==='set'?'set_value':'click',args};
  }
  if(native||mode!=='control')throw Error('background_only');
  if(step.op==='type'){
   if(!ref?.ops.includes('type')||typeof step.value!=='string'||!step.value.length||step.value.includes('\0'))
    throw Error('invalid_type');
   return {name:'type_text',args:{element_token:ref.el.element_token,text:step.value,literal:true,delivery_mode:'foreground'}};
  }
  if(step.op==='activate'&&!rest.length)return {name:'bring_to_front',args:to};
  if(step.op==='keys'||step.op==='key'){
   const keys=chord(step);
   if(!keys)throw Error('single_chord_required');
   return {name:keys.length===1?'press_key':'hotkey',save:keys.join('+')==='ctrl+s',
    args:{...to,...(keys.length===1?{key:keys[0]}:{keys}),delivery_mode:'foreground'}};
  }
  throw Error('unsupported');
 }
 function close(){
  if(closing)return closing;
  retired=true;
  return closing=(async()=>{
   const results=await Promise.allSettled([release(),Promise.resolve().then(()=>stop?stop():true)]);
   return !unsafe&&results.every(r=>r.status==='fulfilled'&&r.value===true);
  })();
 }
 return {windows,read,capture,select,capabilities,available,writer,prepare,dispatch,stop:close,
  supports:name=>native?['set_value','click'].includes(name):supports(name),
  actions:(el,foreground)=>actions(el,supports,foreground)};
}
