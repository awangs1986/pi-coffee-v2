// Cua 0.84.1 tools/drag.rs accepts window screenshot pixels but, unlike
// click, has no atomic capture_id parameter. Require a second observation
// on this driver immediately before dispatch. Never issue input here.
const sameRect=(a,b)=>['x','y','width','height'].every(k=>Number.isFinite(a?.[k])&&a[k]===b?.[k]);
const fields=new Set(['op','frame','x','y','toX','toY','durationMs']);

function frameSize(state,w){
  if(!state?.capture_id||state.screenshot_frame_valid!==true||state.screenshot_error||
     state.pid!==w.pid||state.window_id!==w.window_id||state.on_current_space===false||
     !sameRect(w.bounds,state.window_bounds)||state.image?.mimeType!=='image/png'||
     typeof state.image.data!=='string'||!Number.isFinite(state.screenshot_scale)||state.screenshot_scale<=0)
    throw Error('fresh_frame_required');
  // imageOf uses the PNG decoder to validate the payload. Read the
  // original dimensions too: the same crop may survive a resolution change.
  const head=Buffer.from(state.image.data.slice(0,32),'base64');
  if(head.length<24)throw Error('invalid_image');
  const width=head.readUInt32BE(16),height=head.readUInt32BE(20);
  if((state.screenshot_width!==undefined&&state.screenshot_width!==width)||
     (state.screenshot_height!==undefined&&state.screenshot_height!==height))
    throw Error('invalid_image');
  return {width,height,scale:state.screenshot_scale};
}

export async function prepareMacDrag({active,window:w,step,mode,input,current,check,focused,read,imageOf}){
  if(mode!=='control'||!input)throw Error('background_only');
  if(step?.op!=='drag'||Object.keys(step).some(k=>!fields.has(k)))throw Error('invalid_drag');
  if(!active?.frame||step.frame!==active.frame||!active.region||!active.picture)throw Error('fresh_frame_required');
  const {x,y,toX,toY,durationMs=350}=step;
  const r=active.region;
  if(![x,y,toX,toY].every(Number.isSafeInteger)||x<0||toX<0||y<0||toY<0||
     x>=r.width||toX>=r.width||y>=r.height||toY>=r.height)throw Error('outside_region');
  if((x===toX&&y===toY)||!Number.isSafeInteger(durationMs)||durationMs<100||durationMs>2000)
    throw Error('invalid_drag');
  const matches=live=>live?.pid===active.w.pid&&live.window_id===active.w.window_id&&
    live.birth===active.w.birth&&sameRect(live.bounds,active.w.bounds)&&live.is_on_screen===true&&
    live.on_current_space!==false&&live.layer===0;
  if(!matches(w))throw Error('window_changed');
  const before=frameSize(active.state,w);
  const state=await read(w,true);
  const after=frameSize(state,w);
  if(before.width!==after.width||before.height!==after.height||before.scale!==after.scale||
     (await imageOf(state,r)).data!==active.picture.data)throw Error('frame_changed');
  const live=await check(w);
  if(!matches(live))throw Error('window_changed');
  if(!await focused(live))throw Error('focus_required');
  if(!await current())throw Error('binding_changed');
  // Cua translates both endpoints from the same captured frame. Never
  // multiply by backing scale, add the screen origin or use zoom offsets.
  return {pid:w.pid,window_id:w.window_id,scope:'window',
    from_x:r.x+x,from_y:r.y+y,to_x:r.x+toX,to_y:r.y+toY,
    duration_ms:durationMs,delivery_mode:'foreground'};
}
