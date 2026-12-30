import test from 'node:test';
import assert from 'node:assert/strict';
import {openScheduler} from '../windows/scheduler.mjs';
import {createDesktop} from '../windows/desktop.mjs';
test('the packaged Rust chooser resolves title before app and reports every exact duplicate', async t=>{
 const scheduler=await openScheduler({command:process.env.CU_SCHEDULER});
 t.after(()=>scheduler.close());
 const windows=[{pid:1,window_id:2,title:'other',app_name:'ＤＯＣ.exe'},
  {pid:1,window_id:3,title:'doc',app_name:'app'}];
 const d=createDesktop({mode:'view',current:async()=>true,scheduler,
   supports:()=>true, guard:async()=>({owner:0,birth:'new',layout:'a',focused:false}),
   call:async(name,a)=>name==='list_windows'?{windows}:{...a,elements:[]}});
 const view=await d.inspect({window:'DOC'});
 assert.equal(view.title,'doc');
 assert.equal(view.selection.engine,'rust');
 assert.equal(view.selection.version,'0.16.0-rc.1');
 windows.push({...windows[1],window_id:4});
 const result=await d.inspect({window:'doc'});
 assert.equal(result.reason,'ambiguous_window');
 assert.equal(result.windows.length,2);
 assert.equal((await d.inspect({window:'missing'})).reason,'window_not_found');
});
