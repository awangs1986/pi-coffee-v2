import {prepareMacDrag} from './mac-drag.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
import {createHash,randomBytes} from 'node:crypto';
const id=(prefix='v')=>prefix+randomBytes(12).toString('hex');
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const no=(reason,extra={})=>({status:'refused',reason,dispatch:'not_sent',canReplay:false,...extra});
const key=w=>[w.pid,w.window_id,w.birth].join(':');
const caption=w=>({id:w.id,title:w.title,app:w.app_name});
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const norm=v=>String(v??'').normalize('NFKC').trim().toLowerCase();
const code=e=>/^[a-z][a-z0-9_]{0,65}$/.test(e?.message)?e.message:'desktop_unavailable';
export function createDesktop({call,mode='view',current,processIdentity,focus,crop,input=true,launch,canLaunch,fallbackCapture,exited,platform='linux',lifetime=30000}){
 const digest=s=>hash([s.window_title,...[...(s.elements??[]),...(s.observations??[])].map(e=>[e.role,e.label,e.value,e.checked,e.selected,e.enabled])]);
 const selectable=e=>e?.selected===false&&Array.isArray(e.actions)&&e.actions.some(a=>/^select$/i.test(a?.name??a));
 const focused=async w=>!!focus&&await focus({pid:w.pid,window_id:w.window_id})===true;
 const imageOf=async(state,region)=>{
  if(state.screenshot_error||!state.image||state.screenshot_frame_valid===false)
   throw Error(state.screenshot_error?.code??'capture_unavailable');
  if(region){
   const {x,y,width,height}=region;
   if(![x,y,width,height].every(Number.isSafeInteger)||x<0||y<0||width<8||height<8||width*height>320000)throw Error('invalid_region');
  }
  return region?crop(state.image,region):state.image;
 };
 const registry=new Map(),seen=new Set();
 let active,absent;
 const matching=(rows,window)=>rows.filter(row=>[row.app_name,row.title].map(norm).includes(norm(window)));
 async function windows(pid){
  const result=await call('list_windows',pid?{pid}:{});
  if(result.code||result.error||!Array.isArray(result.windows))throw Error(result.code??'window_list_unavailable');
  return (result.windows??[]).filter(w=>w.pid>0&&Number.isSafeInteger(w.window_id)&&(!pid||pid===w.pid));
 }
 async function bind(row){
  const birth=await processIdentity(row.pid).catch(()=>null);
  if(!birth)return;
  const w={...row,birth};
  for(const old of registry.values())if(key(old)===key(w))return {...w,id:old.id};
  if(registry.size>1024)throw Error('window_limit');
  w.id=id('w');registry.set(w.id,w);
  return w;
 }
 async function check(w){
  if(!await current())return;
  if(await processIdentity(w.pid).catch(()=>null)!==w.birth)return;
  const row=(await windows(w.pid)).find(r=>r.window_id===w.window_id);
  return row&&{...w,...row};
 }
 async function read(w,visual=false){
  const state=await call('get_window_state',{pid:w.pid,window_id:w.window_id,tree_format:'both',include_accessibility_tree:true,
    include_screenshot:visual,...(visual?{max_image_dimension:0}:{}),timeout_ms:6500});
  if(state.code||state.error)throw Error(state.code??'window_state_unavailable');
  if(state.pid!==w.pid||state.window_id!==w.window_id||!await current())throw Error('window_changed');
  if(visual&&fallbackCapture&&state.screenshot_error?.code==='surface_identity_unproven'){
   const image=await fallbackCapture({pid:w.pid,window_id:w.window_id});
   if(image&&await check(w))return {...state,image,capture_id:undefined,screenshot_error:undefined,screenshot_frame_valid:true};
  }
  return state;
 }
 async function inspect({window,requestControl=false,image=false,region,query='',offset=0}={}){
  const previous=absent;absent=undefined;active=undefined;
  if(!Number.isSafeInteger(offset)||offset<0)return no('invalid_offset');
  if(!norm(window)||typeof window!=='string')return no('window_required');
  if(!await current())return no('binding_changed');
  if(mode==='view'&&requestControl)return no('view_only');
  let w=registry.get(window);
  if(!w){
   const matches=matching(await windows(),window);
   if(!matches.length&&mode==='control'&&canLaunch?.(window)){
    if(!requestControl){
     absent={window,at:Date.now()};
     return {status:'observed',access:'view',reason:'app_not_running',observationReceived:true,canLaunch:true};
    }
    if(previous?.window!==window||Date.now()-previous.at>lifetime)return no('inspect_first');
    active={name:window,base:id(),ref:id('l'),at:Date.now()};
    return {status:'observed',access:'control',reason:'app_not_running',commands:['launch'],launchRef:active.ref,view:active.base};
   }
   const all=(await Promise.all(matches.map(bind))).filter(Boolean);
   if(!all.length)return no('window_not_found');
   if(all.length>1||matches.length!==1)return no('ambiguous_window',{resolution:{mode:'read_only',state:'multiple',by:'window_id',count:all.length},windows:all.slice(0,24).map(caption),windowCount:all.length,truncated:all.length>24,effect:'none',observationReceived:true});
   w=all[0];
  }
  if(requestControl&&(!seen.has(w.id)||window!==w.id))return no('inspect_first',{windowId:w.id});
  w=await check(w);
  if(!w)return no('window_changed');
  const state=await read(w,image||!!region);
  const refs=new Map(),controls=[];
  for(const element of [...(state.elements??[]),...(state.observations??[])]){
   const ref=id('r'), name=String(element.label??'');
   const value=element.value;
   if(query&&![name,value,element.role].some(x=>norm(x).includes(norm(query))))continue;
   const enabled=element.enabled!==false&&!!element.element_token;
   const actions=enabled?[...new Set([...(element.actions?.length?['invoke']:[]),...(selectable(element)?['select']:[]),...(/text|entry|edit|spin|slider/i.test(element.role)?['set']:[])])]:[];
   if(controls.length>=offset&&controls.length<offset+100)refs.set(ref,element);
   controls.push({id:ref,role:element.role,name:name.slice(0,512),enabled,actions,value:typeof value==='string'?value.slice(0,2048):value,
    valueTruncated:typeof value==='string'&&value.length>2048,selected:element.selected,checked:element.checked,frame:element.screenshot_frame});
  }
  seen.add(w.id);
  const reply={status:'observed',access:requestControl?'control':'view',view:id(),windowId:w.id,title:w.title,
    controls:controls.slice(offset,offset+100),truncated:!!state.truncated||controls.length>offset+100,
    ...(controls.length>offset+100?{nextOffset:offset+100}:{}),observationReceived:true};
  reply.focused=await focused(w).catch(()=>false);
  reply.commands=mode==='control'?(input?['activate','key','keys','type']:['activate']):[];
  reply.capabilities={controls:Array.isArray(state.elements),image:!!state.image,background:mode!=='view',foreground:mode==='control'};
  let picture;
  if(image||region){
   try{
    picture=await imageOf(state,region);
    reply.image={data:picture.data,mimeType:picture.mimeType};
   }catch(e){reply.imageReason=code(e)}
  }
  const watch=!!(picture&&region&&requestControl&&mode==='control'&&input&&reply.focused&&state.screenshot_frame_valid===true&&state.capture_id);
  reply.capabilities.background=mode!=='view'&&controls.some(c=>c.enabled&&c.actions.length>0);
  reply.capabilities.image=!!picture;
  reply.capabilities.imageRequested=!!(image||region);
  reply.capabilities.foreground=mode==='control'&&input&&reply.focused;
  reply.visual={canWatch:watch,clickable:watch,region,focused:reply.focused,
    ...(!watch&&picture?{clickReason:!input?'input_unavailable':!reply.focused?'focus_required':!region?'region_required':!requestControl?'control_required':'frame_unavailable'}:{})};
  if(picture?.source||state.image?.source)reply.visual.source=picture?.source??state.image.source;
  if(watch){reply.frame=id('f');reply.commands.push('click','doubleClick');if(platform==='macos')reply.commands.push('drag')}
  if(!await current())return no('binding_changed');
  reply._window=hash(key(w));
  if(requestControl)active={w,state,refs,base:reply.view,at:Date.now(),region,picture,frame:reply.frame};
  return reply;
 }
 const measured=(node,expected)=>typeof expected==='boolean'?
   (node.checked??node.selected??node.value):node.value;
 function locate(state,el){
  if(!el)return;
  const rows=state.elements??[];
  const sameField=r=>r.role===el.role&&r.element_index===el.element_index&&same(r.frame,el.frame);
  const match=rows.filter(sameField);
  return match.length===1?match[0]:undefined;
 }
 async function run({base,steps}={}){
  const a=active;active=undefined;
  if(!a||!base||base!==a.base||Date.now()-a.at>lifetime)return no('inspect_first');
  if(!Array.isArray(steps)||!steps.length||steps.length>32||steps.some(s=>!s||typeof s.op!=='string'))return no('invalid_steps');
  if(a.name){
   const s=steps[0];
   if(steps.length!==1||s.op!=='launch'||s.ref!==a.ref||Object.keys(s).length!==2||
      !canLaunch(a.name)||matching(await windows(),a.name).length||!await current())return no('invalid_launch');
   const sent={id:id('d'),canReplay:false,dispatch:'sent'};
   try{
    const started=await launch(a.name);
    for(let i=0;i<38&&await current();i++){
     const candidates=matching(await windows(),a.name).filter(x=>x.pid===started.pid);
     if(candidates.length){
      const bound=(await Promise.all(candidates.slice(0,24).map(bind))).filter(w=>w&&w.birth===started.birth);
      if(bound.length===1&&candidates.length===1&&await check(bound[0]))
       return {...sent,status:'verified',effect:'window_opened',windowId:bound[0].id};
      if(bound.length>1&&await check(bound[0])&&await check(bound[1]))
       return {...sent,status:'verified',effect:'windows_opened',windowCount:candidates.length,
        windows:bound.map(caption),truncated:candidates.length>bound.length,requiresSelection:true};
     }
     await sleep(140);
    }
   }catch{}
   return {...sent,status:'effect_unknown',reason:'launch_unconfirmed'};
  }
  const w=await check(a.w);
  if(!w||!same(w.bounds,a.w.bounds))return no('window_changed');
  const [step,...rest]=steps;
  if(step.when!==undefined||step.find!==undefined)return no('unsupported_condition');
  const el=a.refs.get(step.ref);
  const target={pid:w.pid,window_id:w.window_id};
  const pixel=['click','doubleClick'].includes(step.op)||platform==='macos'&&step.op==='drag';
  let name,args;
  if(['set','invoke','select'].includes(step.op)){
   if(step.op==='select'&&!selectable(el))return no('selection_unavailable');
   if(!el?.element_token||el.enabled===false)return no('stale_ref');
   if(step.op==='set'&&typeof step.value!=='string')return no('invalid_value');
   name=step.op==='set'?'set_value':'click';
   args={element_token:el.element_token,...(name==='set_value'?{value:step.value}:{}),delivery_mode:'background'};
  }else if(pixel){
   if(!a.frame||step.frame!==a.frame||!a.region||rest.length!==1||rest[0].op!=='waitChange')return no('fresh_frame_required');
   const {x,y}=step;
   if(![x,y].every(Number.isSafeInteger)||x<0||y<0||x>=a.region.width||y>=a.region.height)return no('outside_region');
   if(!input||!await focused(w))return no('focus_required');
   if(step.op==='drag'){
    name='drag';
    args=await prepareMacDrag({active:a,window:w,step,mode,input,current,check,focused,read,imageOf});
   }else{
    name='click';args={...target,capture_id:a.state.capture_id,x:a.region.x+x,y:a.region.y+y,count:step.op==='click'?1:2,delivery_mode:'foreground'};
   }
  }else if(step.op==='activate'){
   if(mode!=='control')return no('background_only');
   name='bring_to_front';args=target;
  }else if(['key','keys','type'].includes(step.op)){
   if(mode!=='control')return no('background_only');
   if(!input||!await focused(w))return no('focus_required');
   if(step.op==='type'){
    if(!el?.element_token||!el.enabled||typeof step.value!=='string')return no('stale_ref');
    name='type_text';args={element_token:el.element_token,text:step.value,delivery_mode:'foreground'};
   }else{
    const keys=step.op==='key'?[step.key]:step.keys;
    if(!Array.isArray(keys)||keys.length!==1||typeof keys[0]!=='string')return no('single_chord_required');
    const chord=keys[0].toLowerCase().split('+');
    if(!chord.every((s,i)=>i===chord.length-1?/^(?:[a-z0-9]|f[1-9]|f1[0-2]|tab|enter|space|escape|backspace|up|down|left|right|home|end|delete)$/.test(s):/^(ctrl|shift|alt|cmd|super)$/.test(s)))return no('invalid_key');
    name=chord.length===1?'press_key':'hotkey';
    args={...target,...(name==='hotkey'?{keys:chord}:{key:chord[0]}),delivery_mode:'foreground'};
   }
  }else return no('unsupported');
  if(!pixel&&rest.some(s=>!['check','wait'].includes(s.op)||!a.refs.has(s.ref)||!['string','boolean','number'].includes(typeof s.value)))return no('unsupported_batch');
  if(!await current())return no('binding_changed');
  const operation={canReplay:false,dispatch:'sent',id:id('d')};
  try{
   const response=await call(name,args);
   if(response.error&&['none','refused'].includes(response.effect))return no(code(Error(response.code)));
   if(response.error||!await current())return {...operation,status:'effect_unknown',reason:'unconfirmed'};
   const until=Date.now()+Math.min(4000,Math.max(pixel?2300:800,...rest.map(s=>Number(s.timeoutMs)||0)));
   let previous;
   do{
    if(!await current())break;
    if(pixel){
     const live=await check(w);
     if(!live||!same(w.bounds,live.bounds)||!await focused(live))break;
     const fresh=await read(live,true);
     const pic=await imageOf(fresh,a.region);
     if(pic.data!==a.picture.data&&previous===pic.data)return {...operation,status:'verified',effect:'region_changed',verifiedThrough:1,requiresVerification:true,image:{mimeType:pic.mimeType,data:pic.data}};
     previous=pic.data;
    }else if(step.op==='activate'){
     if(await focused(w))return {...operation,status:'verified',effect:'focused'};
    }else{
     const live=await check(w);
     if(!live){
      if(await current()&&['invoke','key','keys'].includes(step.op)&&exited&&
        await exited(w.pid,w.birth)&&!(await windows()).some(x=>x.pid===w.pid&&x.window_id===w.window_id))
       return {...operation,status:'verified',effect:'window_closed'};
      break;
     }
     const after=await read(w);
     const satisfied=rest.every(s=>{
      const node=locate(after,a.refs.get(s.ref));
      return node&&measured(node,s.value)===s.value;
     });
     if(step.op==='set'){
      if(satisfied&&locate(after,el)?.value===step.value)
       return {...operation,status:'verified',effect:'value_readback',verifiedThrough:rest.length};
     }else if(step.op==='select'){
      if(satisfied&&locate(after,el)?.selected===true)
       return {...operation,status:'verified',effect:'selection_readback',verifiedThrough:rest.length};
     }else if(rest.length&&satisfied&&rest.some(s=>{
      const before=a.refs.get(s.ref);return measured(before,s.value)!==s.value;
     })){
      return {...operation,status:'verified',effect:'postcondition',verifiedThrough:rest.length};
     }else if(!rest.length&&digest(after)!==digest(a.state)){
      return {...operation,status:'delivered',effect:'observed_change',requiresVerification:true};
     }
    }
    await sleep(75);
   }while(Date.now()<until);
   return {...operation,status:'effect_unknown',reason:'readback_missing'};
  }catch{
   if(['invoke','key','keys'].includes(step.op)&&await current().catch(()=>false)&&await exited?.(w.pid,w.birth).catch(()=>false)&&
      await windows().then(rows=>!rows.some(x=>x.pid===w.pid&&x.window_id===w.window_id),()=>false))
    return {...operation,status:'verified',effect:'window_closed'};
   return {...operation,status:'effect_unknown',dispatch:'unknown',reason:'unconfirmed'};
  }

 }
 return {inspect:async q=>{try{return await inspect(q)}catch(e){return no(code(e))}},run:async q=>{try{return await run(q)}catch(e){return no(code(e))}}};
}
