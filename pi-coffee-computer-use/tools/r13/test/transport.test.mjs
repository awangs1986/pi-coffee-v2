import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createChannel,connect} from '../provider/transport.mjs';

const child=()=>spawn(process.execPath,[fileURLToPath(new URL('../device/worker.mjs',import.meta.url))],{stdio:['pipe','pipe','ignore']});
test('a real worker rejects dispatch before opening and rejects a cross-platform request',async t=>{
 const c=createChannel(child(),{valid:async()=>true});
 t.after(()=>c.destroy());
 await assert.rejects(c.request('inspect',{window:'Lab'}),/inspect_first/);
 await assert.rejects(c.request('open',{platform:process.platform==='darwin'?'linux':'macos',owner:'a'.repeat(64),mode:'view'}),/platform_mismatch/);
 assert.equal((await c.request('close')).confirmed,true);
});
test('transport refuses wrong bound machine before launching SSH',async()=>{
 await assert.rejects(connect({platform:'linux',valid:async()=>true,grant:{
  withConnection:fn=>fn({host:'localhost',username:'demo',port:22,platform:'macos'},'/no')
 }}),/target_changed/);
});
test('real worker owns and returns an unattended display', {skip:process.platform!=='linux'||!process.env.CUA||!process.env.SAMPLE},async t=>{
 const c=createChannel(child(),{valid:async()=>true});
 t.after(()=>c.destroy());
 const info=await c.request('open',{platform:'linux',owner:'a'.repeat(64),driver:process.env.CUA,mode:'control',
  policy:{display:'virtual',desktop:'xfce',allowVirtual:true,startup:[{executable:'/usr/bin/python3',args:[process.env.SAMPLE,'Delta']}]}});
 assert.equal(info.display,'virtual');
 const selection=await c.request('inspect',{window:'Coffee Lab'});
 assert.equal(selection.status,'observed',selection.reason);
 const view=await c.request('inspect',{window:selection.windowId,requestControl:true});
 const ref=view.controls.find(el=>el.name==='Note').id;
 const result=await c.request('run',{base:view.view,steps:[{op:'set',ref,value:'RPC · 154'}]});
 assert.equal(result.status,'verified',result.reason);
 assert.deepEqual(await c.request('close'),{confirmed:true,displayReturned:true});
});
