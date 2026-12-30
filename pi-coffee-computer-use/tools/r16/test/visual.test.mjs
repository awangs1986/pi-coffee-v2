import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createComputerUse} from '../provider/index.mjs';
import {fixture,binding} from '../examples/standalone.mjs';

// A small known PNG from the R13.2 regional capture tests.
const image={mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAF0lEQVR4nGP4z8DAAMENDQ2MTMyOTs4AOo0FSof13cEAAAAASUVORK5CYII='};
const region={x:30,y:27,width:3,height:2};
async function consumer(t,images=true){
 const root=await mkdtemp(join(tmpdir(),'cu-visual-'));
 const app={image,region,events:[],source:'cua',focused:true,frame:0};
 const io=fixture(({name,args})=>{
  if(name==='inspect'&&args.requestControl){
   ++app.frame;
   return {status:'observed',windowId:'w1',access:'control',view:'v'+app.frame,
    commands:['click','doubleClick','scroll','drag','key'],frame:'f'+app.frame,
    visual:{source:app.source,region:app.region,focused:app.focused,clickable:true,canWatch:true},
    capabilities:{image:true},controls:[{role:'Text',name:'Canvas'}],image:app.image};
  }
  if(name==='run'){
   app.events.push(args);
   return {operationId:args.operationId,dispatch:'sent',status:'verified',effect:'region_changed'};
  }
 });
 const p=createComputerUse({...io.options,root,extensions:{images}});
 t.after(async()=>{await p.shutdown();await rm(root,{recursive:true,force:true})});
 const s=await p.open(binding('control'));
 await s.inspect({window:'Canvas'});
 const control=()=>s.inspect({window:'w1',requestControl:true,region,image:true});
 const click=({view,frame},id)=>s.run({base:view,steps:[{op:'click',frame,x:1,y:0},{op:'waitChange'}]},id);
 return {app,control,click,p,io};
}
test('a text-only caller can still inspect controls but can never receive or act on image data',async t=>{
 const {app,control,click,p,io}=await consumer(t,false);
 assert.ok(!p.describe().tools.find(t=>t.name==='inspect').fields.includes('image'));
 const reply=await control();
 const result=reply.result;
 assert.ok(!reply.image&&!result.frame&&!result.visual.clickable&&!result.capabilities.image);
 assert.equal(result.controls[0].name,'Canvas');
 assert.deepEqual(result.commands,['key']);
 assert.equal(result.imageReason,'images_disabled');
 const query=io.sent.filter(m=>m.name==='inspect').at(-1).args;
 assert.ok(!query.image&&!query.region);
 assert.equal((await click({...result,frame:'f1'},'try')).result.dispatch,'not_sent');
 assert.deepEqual(app.events,[]);
});

test('the caller receives pixel actions only for a delivered, focused, matching crop, and can consume it once',async t=>{
 const {app,control,click}=await consumer(t);
 for(const invalid of [{image:undefined},{image:{...image,data:'broken'}},
  {region:{...region,x:0}},{source:'wgc'},{focused:false}]){
  Object.assign(app,{image,region,source:'cua',focused:true},invalid);
  const {result}=await control();
  assert.ok(!result.frame&&!result.visual.clickable&&!result.commands.includes('click'));
  const denied=await click({...result,frame:'f'+app.frame},'blocked-'+app.frame);
  assert.equal(denied.result.dispatch,'not_sent');
 }
 assert.deepEqual(app.events,[]);
 app.focused=true;
 const old=await control();
 const newest=await control();
 assert.equal((await click(old.result,'old')).result.dispatch,'not_sent');
 const fresh=await control();
 assert.notEqual(fresh.result.frame,newest.result.frame);
 assert.equal(fresh.image.data,image.data);
 assert.equal((await click(fresh.result,'once')).result.effect,'region_changed');
 assert.equal((await click(fresh.result,'again')).result.dispatch,'not_sent');
 assert.equal(app.events.length,1);
});
