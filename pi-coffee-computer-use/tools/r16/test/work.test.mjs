import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createWork} from '../windows/work.mjs';

const save={operationId:'save',base:'view',steps:[{op:'keys',keys:['Ctrl+S']}]};
const close={operationId:'close',base:'view',steps:[{op:'keys',keys:['Alt+F4']}]};
async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'coffee-work-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const path=join(root,'document.txt'),expectedText='第一行\n第二行';
 await writeFile(path,'');
 const calls=[];
 const desktop={
  async inspect({window}){
   const pid=window==='original'?1:window==='other'?2:3;
   return {status:'observed',access:'control',executor:'cua',view:'view',windowId:window,
    _target:{pid,birth:'instance-'+pid,window_id:pid+4},
    controls:[{id:'body',value:expectedText,valueTruncated:false}]};
  },
  async run({steps}){
   const chord=steps[0].keys[0];
   calls.push(chord);
   if(chord==='Ctrl+S'){
    await writeFile(path,'\ufeff第一行\r\n第二行','utf16le');
    return {status:'effect_unknown',dispatch:'sent',effect:'save_requested'};
   }
   return {status:'verified',dispatch:'sent',effect:'window_closed'};
  }
 };
 const options={root,mode:'control',desktop,current:async()=>true,
  binding:{scope:'account',task:'task',generation:1,target:{purpose:'testing',revision:'device'}},
  saveTarget:async()=>({path,expectedText}),
  openDocument:async file=>{
   assert.equal(file,path);
   calls.push('open');
   return {pid:3,birth:'instance-3'};
  }};
 const work=await createWork(options);
 const first=await work.inspect({window:'original'});
 assert.equal(first._target,undefined);
 return {work,options,calls,path};
}

test('verified disk change permits same-turn close, then only the trusted new instance proves reopen',async t=>{
 const {work,calls}=await fixture(t);
 const result=await work.run(save);
 assert.equal(result.status,'verified');
 assert.equal(result.progress,'waiting_reopen');
 assert.equal(result.fileEvidence.encoding,'utf16le-bom');
 assert.equal((await work.reopen('save')).dispatch,'not_sent');
 await work.inspect({window:'original'});
 assert.equal((await work.run(close)).effect,'window_closed');
 assert.equal((await work.reopen('save')).effect,'launch_requested');
 await work.reopen('save');
 await work.inspect({window:'other'});
 assert.equal(await work.verifyReopenedText('save',{ref:'body'}),false);
 await work.inspect({window:'opened'});
 assert.equal(await work.verifyReopenedText('save',{ref:'body'}),true);
 assert.equal((await work.receipt('save')).progress,'reopened');
 assert.deepEqual(calls,['Ctrl+S','Alt+F4','open']);
});

test('lost delivery receipt freezes writes across reconnect even if the file later matches',async t=>{
 const {work,options,calls}=await fixture(t);
 const action=options.desktop.run;
 options.desktop.run=async args=>{
  await action(args);
  throw Error('reply lost');
 };
 assert.equal((await work.run(save)).status,'effect_unknown');
 const next=await createWork(options);
 await next.inspect({window:'original'});
 assert.equal((await next.run(save)).status,'effect_unknown');
 assert.equal((await next.run(close)).dispatch,'not_sent');
 assert.equal((await next.reopen('save')).dispatch,'not_sent');
 assert.deepEqual(calls,['Ctrl+S']);
});

test('Closing another tab cannot attest the saved document, the matching tab can',async t=>{
 const {work,options}=await fixture(t);
 const base=options.desktop.inspect;
 let label='test';
 options.desktop.inspect=async q=>{
  const v=await base(q);
  v._target.document=label;
  return v;
 };
 await work.inspect({window:'original'});
 assert.equal((await work.run(save)).progress,'waiting_reopen');
 options.desktop.run=async()=>({status:'verified',dispatch:'sent',effect:'document_closed'});
 const tab={...close,steps:[{op:'key',key:'Ctrl+W'}]};
 label='unrelated';
 await work.inspect({window:'original'});
 await work.run(tab);
 assert.equal((await work.reopen('save')).dispatch,'not_sent');
 label='test';
 await work.inspect({window:'original'});
 await work.run({...tab,operationId:'selected-tab'});
 assert.equal((await work.reopen('save')).effect,'launch_requested');
});

test('Lost save reply reconciles against the original disk target and only its own persistent ack',async t=>{
 const {work,options,calls,path}=await fixture(t);
 const action=options.desktop.run;
 options.desktop.run=async args=>{await action(args);throw Error('reply lost')};
 assert.equal((await work.run(save)).status,'effect_unknown');
 const next=await createWork(options);
 assert.equal((await next.reconcile('wrong')).token,undefined);
 const other=await createWork({...options,saveTarget:async()=>({path,expectedText:'different'})});
 assert.equal((await other.reconcile('save')).token,undefined);
 const probe=await next.reconcile('save');
 assert.equal(probe.status,'verified');
 assert.equal(probe.settled,false);
 assert.ok(probe.token);
 assert.notEqual((await next.reconcile('save',{ack:'wrong'})).settled,true);
 await next.inspect({window:'original'});
 assert.equal((await next.run(close)).reason,'pending_receipt');
 const ack={ack:probe.token};
 assert.equal((await next.reconcile('save',ack)).settled,true);
 const again=await createWork(options);
 assert.equal((await again.reconcile('save',ack)).settled,true);
 assert.equal((await again.receipt('save')).effect,'disk_verified');
 options.desktop.run=action;
 await again.inspect({window:'original'});
 assert.equal((await again.run(close)).effect,'window_closed');
 assert.deepEqual(calls,['Ctrl+S','Alt+F4']);
});

test('An opened path is enough to show change, and same-window reopen requires a trusted tab transition and real text',async t=>{
 const {options,path}=await fixture(t);
 const observe=options.desktop.inspect;
 options.saveTarget=undefined;
 let title='task',text='第一行\n第二行';
 options.desktop.inspect=async q=>{
  const r=await observe(q);
  r._target={...r._target,path,document:title,index:2};
  r.controls[0].value=text;
  return r;
 };
 const write=options.desktop.run;
 options.desktop.run=async args=>args.steps[0].op==='key'?
  {status:'verified',dispatch:'sent',effect:'document_closed'}:write(args);
 options.openDocument=async p=>({pid:1,birth:'instance-1',window_id:5,path:p,document:'task',index:2,transition:true});
 const work=await createWork(options);
 const inspect=()=>work.inspect({window:'original'});
 await inspect();
 const r=await work.run(save);
 assert.equal(r.fileEvidence.state,'file_changed');
 assert.equal(r.effect,'file_changed');
 await inspect();
 await work.run({...close,steps:[{op:'key',key:'Ctrl+W'}]});
 assert.equal((await work.reopen('save')).effect,'document_opened');
 const verify=async()=>{await inspect();return work.verifyReopenedText('save',{ref:'body'})};
 title='different';
 assert.equal(await verify(),false);
 title='task';text='wrong';
 assert.equal(await verify(),false);
 text='第一行\n第二行';
 assert.equal(await verify(),true);
});

test('Save As is attributed only to the owned dialog and never confirms an overwrite by itself',async t=>{
 const {options,path}=await fixture(t);
 options.saveTarget=async()=>({path});
 const observe=options.desktop.inspect;
 const parent={pid:1,birth:'instance-1',window_id:5};
 options.desktop.inspect=async q=>{
  const v=await observe(q);
  if(q.window!=='original')v._target={...v._target,owner:5,parent};
  return v;
 };
 const sends=[];
 options.desktop.run=async args=>{
  sends.push(args.steps[0].op);
  if(sends.length<=2)return {status:'verified',dispatch:'sent',effect:'dialog_requested',
   dialogWindowId:sends.length===1?'other':'opened'};
  await writeFile(path,'document');
  return {status:'verified',dispatch:'sent',effect:'dialog_closed'};
 };
 const work=await createWork(options);
 await work.inspect({window:'original'});
 assert.equal((await work.run({...save,steps:[{op:'key',key:'Ctrl+Shift+S'}]})).progress,'save_dialog');
 const confirm={operationId:'confirm',base:'view',steps:[{op:'key',key:'Enter'}]};
 await work.inspect({window:'wrong'});
 assert.equal((await work.run(confirm)).dispatch,'not_sent');
 await work.inspect({window:'other'});
 assert.equal((await work.run(confirm)).progress,'save_dialog');
 assert.equal(sends.length,2);
 options.desktop.inspect=async q=>({...await observe(q),_target:{pid:3,birth:'instance-3',window_id:7,
  owner:6,parent:{pid:2,birth:'instance-2',window_id:6}}});
 await work.inspect({window:'opened'});
 assert.equal((await work.run({...confirm,operationId:'approve'})).effect,'file_changed');
 assert.equal(sends.length,3);
});
