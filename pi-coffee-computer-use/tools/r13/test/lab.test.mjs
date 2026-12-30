import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openSession} from '../device/session.mjs';
const driver=process.env.CUA, helper=process.env.PC_KWIN_TEST_HELPER;
for(const desktop of (process.env.PC_LAB??'').split(',').filter(Boolean)){
 test('Linux isolated desktop '+desktop,async t=>{
  const root=await mkdtemp(join(tmpdir(),'pc-r13-'));
  const session=await openSession({mode:'control',platform:'linux',driver,root,
   policy:{display:'virtual',desktop,allowVirtual:true,allowKwinCapture:true,allowWinRects:true,
    ...(helper?{kwinHelper:{path:helper,sha256:process.env.PC_KWIN_TEST_SHA256}}:{}),
    startup:[{executable:'/usr/bin/python3',args:[process.env.SAMPLE,'Delta']}]}});
  const out={desktop,helper:session.status.wayland,driver:session.status.driverVersion};
  t.after(async()=>{
    out.close=await session.close();
    console.log('PROOF '+JSON.stringify(out));
    assert.deepEqual(out.close,{confirmed:true,displayReturned:true});
  });
  const initial=await session.inspect({window:'Coffee Lab'});
  assert.equal(initial.status,'observed',initial.reason);
  const window=initial.windowId;
  let v=await session.inspect({window,requestControl:true});
  assert.equal(v.access,'control',v.reason);
  const note=v.controls.find(c=>c.name==='Note');
  assert.ok(note);
  const val='Test '+desktop+' 共享';
  const r=await session.run({base:v.view,steps:[{op:'set',ref:note.id,value:val}]});
  out.set=r.status;
  assert.equal(r.status,'verified',r.reason);
  v=await session.inspect({window,requestControl:true,image:true});
  out.image=v.image?.mimeType??v.imageReason;
  assert.ok(v.controls.some(c=>c.value===val));
  if(!v.focused){
   const activated=await session.run({base:v.view,steps:[{op:'activate'}]});
   out.activation=activated.status;
   assert.equal(activated.status,'verified',activated.reason);
  }
  assert.ok(v.image,v.imageReason);
  const region=desktop==='gnome-wayland'?{x:12,y:201,width:425,height:126}:{x:12,y:162,width:425,height:130};
  v=await session.inspect({window,requestControl:true,image:true,region});
  out.crop=v.image?.mimeType??v.imageReason;
  assert.ok(v.image,v.imageReason);
  const bytes=Buffer.from(v.image.data,'base64');
  out.dim=[bytes.readUInt32BE(16),bytes.readUInt32BE(20)];
  assert.deepEqual(out.dim,[region.width,region.height]);
  if(!v.visual.canWatch){out.noInput=v.visual.clickReason;assert.fail(v.visual.clickReason)}
  // The GTK test target is an orange button. Derive the centre from the current crop on 154.
  const pixels=(await import('node:child_process')).execFileSync('/usr/bin/convert',['png:-','-depth','8','rgb:-'],{input:bytes});
  let x=0,y=0,n=0;
  for(let i=0;i<pixels.length;i+=3){
   if(pixels[i]>220&&pixels[i+1]>110&&pixels[i+1]<190&&pixels[i+2]<90){x+=(i/3)%region.width;y+=Math.floor(i/3/region.width);n++}
  }
  assert.ok(n>3000);
  const action=await session.run({base:v.view,steps:[{op:'click',x:Math.floor(x/n),y:Math.floor(y/n),frame:v.frame},{op:'waitChange'}]});
  out.pixel=action.effect??action.reason;
  out.delivery=action.dispatch;
  assert.equal(action.effect,'region_changed',action.reason);
  assert.ok(action.image);
  if(action.image){
   const fresh=(await import('node:child_process')).execFileSync('/usr/bin/convert',['png:-','-depth','8','rgb:-'],{input:Buffer.from(action.image.data,'base64')});
   let green=0,orange=0;
   for(let i=0;i<fresh.length;i+=3){
    if(fresh[i]<100&&fresh[i+1]>145&&fresh[i+2]<150)green++;
    if(fresh[i]>220&&fresh[i+1]>110&&fresh[i+1]<190&&fresh[i+2]<90)orange++;
   }
   out.pixels={orangeBefore:n,greenAfter:green,orangeAfter:orange};
   assert.ok(green>0.85*n&&orange<0.1*n);
   out.green=true;
  }
 });
}
