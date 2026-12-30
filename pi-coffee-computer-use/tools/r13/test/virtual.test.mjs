import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openSession} from '../device/session.mjs';
test('headless creation fails without a separate explicit opt-in, never switches a locked console silently',async()=>{
 await assert.rejects(openSession({platform:'linux',mode:'control',root:await mkdtemp(join(tmpdir(),'probe-')),policy:{display:'virtual'},driver:process.env.CUA}),/virtual_not_authorized/);
});
test('an isolated Xfce task can choose a GTK window, read back a change and release the desktop', {skip:!process.env.CUA},async t=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-xfce-'));
 const desktop=await openSession({platform:'linux',driver:process.env.CUA,mode:'control',root,
  policy:{display:'virtual',allowVirtual:true,desktop:'xfce',startup:[{executable:'/usr/bin/python3',args:[process.env.SAMPLE,'Delta']}]}});
 t.after(()=>desktop.close());
 assert.equal(desktop.status.display,'virtual');
 const first=await desktop.inspect({window:'Coffee Lab'});
 assert.equal(first.status,'observed',JSON.stringify(first).slice(0,380));
 const edit=await desktop.inspect({window:first.windowId,requestControl:true});
 assert.equal(edit.access,'control');
 const field=edit.controls.find(c=>c.name==='Note'&&c.enabled);
 assert.ok(field);
 const sent=await desktop.run({base:edit.view,steps:[{op:'set',ref:field.id,value:'Delta 3819'}]});
 assert.equal(sent.status,'verified',JSON.stringify(sent));
 const last=await desktop.inspect({window:first.windowId});
 assert.equal(last.controls.find(c=>c.name==='Note').value,'Delta 3819');
 assert.deepEqual(await desktop.close(),{confirmed:true,displayReturned:true});
});
