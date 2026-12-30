import test from 'node:test';
import assert from 'node:assert/strict';
import {createComputerUse} from '../provider/index.mjs';
import {fixture,binding} from '../examples/standalone.mjs';

const path='C:\\Work\\notes.txt',documentExecutable='C:\\Apps\\Viewer.exe';
test('a control grant alone cannot launch, impose a program policy, or reopen',async t=>{
 const f=fixture();
 const provider=createComputerUse({...f.options,extensions:{documentExecutable}});
 const s=await provider.open(binding('control'));
 t.after(()=>provider.shutdown());
 await s.inspect({window:'Doc'});
 assert.equal(f.sent[0].args.documentExecutable,undefined);
 assert.notEqual(f.sent[0].args.allowLaunch,true);
 assert.equal((await s.inspect({window:'Doc',allowLaunch:true})).reason,'invalid_arguments');
 assert.equal((await s.reopen('old')).reason,'launch_not_authorized');
 assert.equal((await s.run({base:'v1',steps:[{op:'launch',ref:'forged'}]},'try')).status,'refused');
 assert.deepEqual(f.sent.map(m=>m.name),['open','inspect']);
});

test('document handoff uses the trusted policy, never a tool-supplied path or launch arguments',async t=>{
 const f=fixture();
 const extensions={documentExecutable,allowLaunch:true,
  saveTarget:async context=>context.task==='one'?{path,ignored:'private'}:undefined};
 const provider=createComputerUse({...f.options,extensions});
 const s=await provider.open(binding('control'));
 t.after(()=>provider.shutdown());
 assert.equal((await s.inspect({window:'notes.txt',spec:{path}})).status,'refused');
 const found=await s.inspect({window:'notes.txt'});
 assert.equal(f.sent[0].args.allowLaunch,true);
 assert.equal(f.sent[0].args.documentExecutable,documentExecutable);
 assert.deepEqual(f.sent[1].args.spec,{path});
 assert.doesNotMatch(JSON.stringify(found),/Work|Apps/);
 const forged={base:'v1',steps:[{op:'launch',ref:'ticket',args:['ignored']}]};
 assert.equal((await s.run(forged,'fake')).status,'refused');
 // A launch-enabled session can also sample trusted process state. Every
 // other message, including an accidental forwarded launch, must match.
 const commands=()=>f.sent.filter(m=>m.name!=='resources');
 assert.deepEqual(commands().map(m=>m.name),['open','inspect']);
 await s.close();
 const view=await provider.open(binding('view'));
 await view.inspect({window:'Viewer'});
 const [open,read]=commands().slice(-2);
 assert.deepEqual([open.name,read.name],['open','inspect']);
 assert.equal(open.args.documentExecutable,undefined);
 assert.notEqual(open.args.allowLaunch,true);
 assert.equal(read.args.spec,undefined);
});
