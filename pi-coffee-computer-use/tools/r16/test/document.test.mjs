import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createComputerUse} from '../provider/index.mjs';
import {fixture,binding} from '../examples/standalone.mjs';
import {createWork} from '../windows/work.mjs';

test('unbranded caller saves once, closes, reopens and independently verifies full text',async t=>{
 const root=await mkdtemp(join(tmpdir(),'cu-doc-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const path=join(root,'doc.txt'),text='First line\n第二行';
 await writeFile(path,'');
 let count=0,pid=1,spec,truncated=true,work;
 const desktop={
  inspect:async a=>({status:'observed',access:a.requestControl?'control':'view',windowId:'w',view:'v'+pid,
   controls:[{id:'body',value:text,valueTruncated:truncated}],
   _target:{pid,birth:'b'+pid,window_id:pid}}),
  run:async ({steps:[step]})=>{
   if(step.key==='Ctrl+S'){
    count++;await writeFile(path,text);
    return {status:'delivered',dispatch:'sent',effect:'save_requested'};
   }
   return {status:'verified',dispatch:'sent',effect:'window_closed'};
  }
 };
 const f=fixture(async({name,args})=>{
  spec=args.spec;
  if(name==='open'){
   work=await createWork({root,binding:args.binding,mode:args.mode,desktop,current:async()=>true,
    saveTarget:async()=>spec,openDocument:async p=>{
     assert.equal(p,path);pid++;
     return {pid,birth:'b'+pid};
    }});
  }
  if(name==='inspect'||name==='run')return work[name](args);
  if(name==='reopen'||name==='receipt')return work[name](args.id);
  if(name==='verifyReopenedText')return work.verifyReopenedText(args.id,args);
 });
 const p=createComputerUse({...f.options,root,extensions:{allowLaunch:true,saveTarget:()=>({path})}});
 const s=await p.open(binding('control'));
 t.after(()=>s.close());
 const inspect=(requestControl=false)=>s.inspect({window:'w',requestControl});
 await inspect();
 const send=async(key,id)=>s.run({base:(await inspect(true)).result.view,steps:[{op:'key',key}]},id);
 const result=await send('Ctrl+S','save');
 assert.equal(result.result.effect,'file_changed');
 assert.equal(await readFile(path,'utf8'),text);
 assert.equal((await send('Alt+F4','close')).status,'ok');
 assert.equal((await s.reopen('save')).result.effect,'launch_requested');
 await inspect();
 const verify=openedPath=>s.verifyReopenedText('save',{openedPath,ref:'body'});
 assert.equal(await verify(path),false);
 truncated=false;
 await inspect();
 assert.equal(await verify(path+'.other'),false);
 assert.equal(await verify(path),true);
 assert.equal((await s.receipt('save')).result.progress,'reopened');
 assert.equal(count,1);
});
