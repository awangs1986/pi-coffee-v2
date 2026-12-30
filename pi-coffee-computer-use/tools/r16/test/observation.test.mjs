import test from 'node:test';
import assert from 'node:assert/strict';
import {createDesktop} from '../windows/desktop.mjs';
import {openScheduler} from '../windows/scheduler.mjs';
import {cropPng} from '../windows/png.mjs';

async function fixture(t){
 const scheduler=await openScheduler({command:process.env.CU_SCHEDULER});
 t.after(()=>scheduler.close());
 const rows=[1,2].map(window_id=>({pid:10,window_id,title:'同名',app_name:'Edit'}));
 const app={rows,reads:[],layout:'0/0/2/2/1/96',birth:'1100',active:true};
 const desktop=createDesktop({
  mode:'view',scheduler,current:async()=>app.active,supports:()=>true,
  guard:async({window_id})=>({owner:0,birth:app.birth,layout:app.layout,focused:window_id===1}),
  crop(...args){
   const image=cropPng(...args);
   if(app.moved)app.layout='100/10/103/12/2/144';
   return image;
  },
  async call(name,args){
   if(name==='list_windows')return {windows:app.rows};
   assert.equal(name,'get_window_state');
   app.reads.push(args);
   const elements=[{role:'Text',name:'other'},...Array.from({length:102},(_,i)=>({
    role:'Text',name:'match '+i,value:'window '+args.window_id
   }))];
   return {pid:10,window_id:args.window_id,elements,...(args.include_screenshot?app.capture:{})};
  }
 });
 return {app,inspect:desktop.inspect};
}

test('inspect returns IDs only for ambiguity, filters before paging and retires a vanished HWND',async t=>{
 const {app,inspect}=await fixture(t);
 assert.equal((await inspect({})).reason,'window_required');
 const choices=await inspect({window:'同名',image:true});
 assert.equal(choices.reason,'ambiguous_window');
 assert.equal(new Set(choices.windows.map(w=>w.id)).size,2);
 assert.ok(!choices.controls&&!choices.image);
 assert.equal(app.reads.length,0);
 const window=choices.windows[1].id;
 const page=await inspect({window,query:'MATCH'});
 assert.equal(page.controls[0].value,'window 2');
 assert.equal(page.nextOffset,100);
 assert.equal(page.access,'view');
 const end=await inspect({window,query:'MATCH',offset:page.nextOffset});
 assert.deepEqual(end.controls.map(c=>c.name),['match 100','match 101']);
 assert.ok(!end.nextOffset&&!end.truncated);
 assert.ok(app.reads.every(a=>a.window_id===2&&a.include_screenshot===false));
 const closed=app.rows.pop();
 assert.equal((await inspect({window})).reason,'window_changed');
 // A newly created window may reuse BOTH the HWND and the process.
 app.rows.push(closed);
 assert.equal((await inspect({window})).reason,'stale_window');
 const again=await inspect({window:'同名'});
 assert.notEqual(again.windows[1].id,window);
 app.active=false;
 assert.equal((await inspect({window:again.windows[1].id})).reason,'binding_changed');
 assert.equal(app.reads.length,2);
});

test('only the selected native pixel rectangle leaves a stable window',async t=>{
 const {app,inspect}=await fixture(t);
 const {inflateSync}=await import('node:zlib');
 // Known RGB pattern reused from the R13 crop regression, 3 x 2 physical pixels.
 const image={mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAF0lEQVR4nGP4z8DAAMENDQ2MTMyOTs4AOo0FSof13cEAAAAASUVORK5CYII='};
 app.capture={image,capture_id:'test',screenshot_frame_valid:true,screenshot_width:3,screenshot_height:2,screenshot_scale:1};
 app.layout='-30/0/-27/2/1/96';
 const window=(await inspect({window:'同名'})).windows[1].id;
 const region={x:1,y:0,width:2,height:2};
 for(const bad of [null,false,{}, {...region,x:-1},{...region,x:0.5},{...region,width:0}]){
  const r=await inspect({window,image:true,region:bad});
  assert.equal(r.reason,'invalid_region');
  assert.ok(!r.image);
 }
 assert.equal((await inspect({window,image:'false'})).reason,'invalid_inspect');
 assert.equal(app.reads.length,0);
 const shot=await inspect({window,region});
 assert.equal(shot.visual.clickable,false);
 assert.ok(!shot.frame);
 const png=Buffer.from(shot.image.data,'base64');
 assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[2,2]);
 const i=png.indexOf('IDAT');
 assert.deepEqual([...inflateSync(png.subarray(i+4,i+4+png.readUInt32BE(i-4)))],
  [0,0,255,0,0,0,255,0,1,2,3,65,66,67]);
 const outside=await inspect({window,region:{...region,x:2}});
 assert.equal(outside.imageReason,'invalid_region');
 assert.ok(!outside.image);
 app.capture.screenshot_width=6;
 const inconsistent=await inspect({window,region});
 assert.equal(inconsistent.imageReason,'invalid_image');
 assert.ok(!inconsistent.image);
 app.capture.screenshot_width=3;
 app.moved=true;
 const moved=await inspect({window,region});
 assert.equal(moved.reason,'window_changed');
 assert.ok(!moved.image);
});
