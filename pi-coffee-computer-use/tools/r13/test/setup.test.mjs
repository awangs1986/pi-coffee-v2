import test from 'node:test';
import assert from 'node:assert/strict';
import {setupMac} from '../provider/setup.mjs';

const row={platform:'macos',host:'mac.invalid',port:22,username:'test'};
const knownHosts='/private/test/known_hosts';
const grant=async open=>open(row,knownHosts);
const current=async()=>true;

test('setup uses only the currently bound Mac and refuses cancelled or revoked requests',async()=>{
  for(const action of ['start','status']){
    let connections=0;
    const withConnection=async open=>{connections++;return grant(open)};
    const denied=await setupMac({action,withConnection,current:async()=>false});
    assert.deepEqual(denied,{state:'unavailable',reason:'binding_changed'});
    const stop=await setupMac({action,withConnection,current,signal:AbortSignal.abort()});
    assert.equal(stop.state,'unavailable');
    assert.equal(connections,0);
    const mismatch=await setupMac({action,current,withConnection:async open=>open({...row,platform:'linux'},knownHosts)});
    assert.deepEqual(mismatch,{state:'unavailable',reason:'target_changed'});
  }
});

import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {macRelease} from '../device/mac.mjs';

// Substitute only the SSH process, never the binding or setup logic.
function ssh(t,respond){
  const calls=[];
  const mock=t.mock.method(cp,'spawn',(exe,args)=>{
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
    const call={exe,command:args.at(-1),args,bytes:0};
    calls.push(call);
    child.stdin.on('data',b=>call.bytes+=b.length);
    child.stdin.on('end',()=>{
      const {code=0,stdout=''}=respond(call,calls.length);
      child.stdout.end(stdout);
      child.emit('close',code);
    });
    child.kill=()=>child.emit('close',null);
    return child;
  });
  syncBuiltinESMExports();
  t.after(()=>{mock.mock.restore();syncBuiltinESMExports()});
  return calls;
}
const run=opts=>setupMac({withConnection:grant,current,...opts});
test('status is a single read that filters private fields and expires abandoned pending guides',async t=>{
  let reply={code:20};
  const calls=ssh(t,()=>reply);
  const status=()=>run({action:'status'});
  assert.deepEqual(await status(),{state:'not_started'});
  assert.equal(calls.length,1);
  const [first]=calls;
  assert.equal(first.exe,'ssh');
  assert.ok(first.args.includes('StrictHostKeyChecking=yes')&&first.args.includes(row.host));
  assert.match(first.command,/guide-status[.]json/);
  assert.doesNotMatch(first.command,/codesign|node|shasum|worker[.]mjs|\/open\b|cua-driver/);
  const now=1750000000000;
  const record={state:'pending',step:'screen',at:now,pid:712,visible:true,raw:'private',reason:'untrusted payload'};
  const read=(values={},pid=712)=>{reply={stdout:now+' '+pid+'\n'+JSON.stringify({...record,...values})};return status()};
  assert.deepEqual(await read(),{state:'pending',step:'screen'});
  assert.equal((await read({at:now-91000})).state,'deferred');
  assert.equal((await read({},0)).state,'deferred');
  assert.equal((await read({pid:123})).state,'deferred');
  assert.equal((await read({state:'ready'})).state,'unavailable');
  assert.deepEqual(await read({state:'ready',step:'verify'},0),{state:'ready',step:'verify'});
  assert.equal((await read({step:'bogus'})).state,'unavailable');
  reply={code:21};
  assert.equal((await status()).reason,'guide_status_invalid');
  assert.ok(calls.every(c=>c.command===first.command&&!c.bytes));
});

test('a changed host or a revoked grant cannot continue deployment or publish ready',async t=>{
  let allowed=true;
  const calls=ssh(t,(_,n)=>{
    if(n===1)return {stdout:'Darwin\narm64\n'};
    allowed=false;
    return {stdout:'1750000000000 0\n{"state":"ready","step":"verify","at":1750000000000,"pid":712}'};
  });
  let attempt=0;
  const changed=await run({action:'start',withConnection:fn=>fn({...row,host:attempt++?'other.invalid':row.host},knownHosts)});
  assert.deepEqual(changed,{state:'unavailable',reason:'target_changed'});
  assert.equal(calls.length,1);
  assert.deepEqual(await run({action:'status',current:async()=>allowed}),{state:'unavailable',reason:'binding_changed'});
});

const base='/Users/test/.pi-coffee-desktop-r13/';
const driver=base+'driver-'+macRelease.sha256+'/cua-macos/'+macRelease.version+'/cua-driver';
const guide=base+'guide-0.11.2/PI Coffee Setup.app';
test('explicit start launches only the setup entry and suppresses private fields',async t=>{
  const calls=ssh(t,(_,n)=>[{stdout:'Darwin\nx86_64\n'},{stdout:JSON.stringify({driver,guide})},
    {stdout:'{"state":"pending","step":"accessibility","reason":"desktop_locked","guideOpened":true,"pid":704}'}][n-1]??{code:22});
  assert.deepEqual(await run({action:'start'}),{state:'pending',step:'accessibility',reason:'desktop_locked'});
  assert.equal(calls.length,3);
  assert.ok(calls.every(c=>!c.bytes));
  const cmd=calls.at(-1).command;
  assert.match(cmd,/mac-setup[.]mjs/);
  assert.match(cmd,/setupDevice/);
  assert.match(cmd,/PI Coffee Setup[.]app/);
  assert.match(cmd,/codesign.+--verify.+--deep.+--strict/);
  assert.ok(cmd.includes(macRelease.cli));
});
test('missing and corrupt archives stay local, and a foreign guide path cannot be launched',async t=>{
  const assets=await mkdtemp(join(tmpdir(),'coffee-guide-'));
  t.after(()=>rm(assets,{recursive:true,force:true}));
  let reply={need:'guide'};
  const calls=ssh(t,c=>({stdout:c.command.includes('uname -s')?'Darwin\narm64\n':JSON.stringify(reply)}));
  const start=()=>run({action:'start',assets});
  assert.equal((await start()).reason,'deployment_asset_missing');
  await writeFile(join(assets,'PI-Coffee-Mac-Setup-0.11.2.tar.gz'),'unverified bytes');
  assert.equal((await start()).reason,'deployment_asset_mismatch');
  reply={driver,guide:'/Applications/PI Coffee Setup.app'};
  assert.equal((await start()).reason,'deployment_failed');
  assert.equal(calls.length,6);
  assert.ok(calls.every(c=>!c.bytes));
});


test('a pinned guide can be uploaded to a Mac with a cached driver and is not resent on reuse',
 {skip:!process.env.PC_SETUP_ASSETS},async t=>{
  let installed=false,launches=0;
  const calls=ssh(t,c=>{
    if(c.command.includes('uname -s'))return {stdout:'Darwin\narm64\n'};
    if(c.command.includes('setupDevice')){
      launches++;
      return {stdout:'{"state":"pending","step":"accessibility"}'};
    }
    if(c.bytes)installed=true;
    return {stdout:JSON.stringify(installed?{driver,guide}:{need:'guide'})};
  });
  const start=()=>run({action:'start',assets:process.env.PC_SETUP_ASSETS});
  assert.equal((await start()).state,'pending');
  assert.equal((await start()).state,'pending');
  assert.equal(launches,2);
  assert.deepEqual(calls.map(c=>c.bytes).filter(Boolean),[46342]);
});
