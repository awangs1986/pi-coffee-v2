// Exercise the production entry point without any permanent state or external services.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {lstat,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {builtinIds} from '../dist/plugin/agents/builtins.js';
import {Workspaces} from '../dist/src/host/workspaces.js';
import {desktopRelease} from '../dist/src/host/desktop-artifacts.js';
import {open} from '../test/fixtures/v2-work.mjs';

const expected=['pi','codex'];
const deferred=builtinIds.filter(id=>!expected.includes(id));
const [profile,desktopAssets]=process.argv.slice(2);
assert.ok(!profile || profile==='--without-desktop' || profile==='--desktop-assets','Unknown desktop probe profile');
assert.equal(!!desktopAssets,profile==='--desktop-assets','Pass the Windows package directory with --desktop-assets');
if(profile==='--without-desktop'){
  await assert.rejects(lstat(join('node_modules',desktopRelease.provider.name)),{code:'ENOENT'});
  console.log('Desktop package absent from the candidate');
}
for(const disabled of [expected.join(','),'']){
  const home=await mkdtemp(join(tmpdir(),'coffee-boot-'));
  const marker=join(home,'excluded-cli-started');
  const oldCli=join(home,'old-cli');
  await writeFile(oldCli,`#!/usr/bin/env node
    require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'launched\\n');
    process.exitCode=1;
  `,{mode:0o700});
  const workspaces=new Workspaces(join(home,'fixture','projects'));
  await workspaces.createChatConversation('old-task','antigravity');
  await workspaces.setNativeBinding('old-task',{state:'bound',id:'original-native-id'});
  const hostToken=randomUUID();
  const child=spawn(process.execPath,['dist/src/main.js','all'],{
    stdio:['ignore','pipe','inherit'],
    env:{PATH:process.env.PATH,HOME:home,PI_OFFLINE:'1',
      // In a disposable profile, try an explicit Windows package directory
      // or a missing bundle. Neither path opens a remote desktop.
      ...(!disabled?{COFFEE_DESKTOP_ASSETS:desktopAssets??home}:{}),
      PI_COFFEE_WORKDIR:home,PI_COFFEE_DISABLED_AGENTS:disabled,
      ...(disabled?{PI_COFFEE_CODEX_COMMAND:oldCli}:{}),
      PI_COFFEE_TRANSFER_BIND:'off',PI_COFFEE_HOST_TOKEN:hostToken,
      PI_COFFEE_WEB_BIND:'127.0.0.1',PI_COFFEE_WEB_PORT:'0',PI_COFFEE_HOST_PORT:'0',
      PI_COFFEE_ALLOW_UNAUTHENTICATED:'1',PI_COFFEE_DEFAULT_USER:'fixture',
      PI_COFFEE_SKILL_OWNER:'fixture',
      PI_COFFEE_ANTIGRAVITY_SCOPE:'fixture',
      ...Object.fromEntries(deferred.map(id=>['PI_COFFEE_'+id.toUpperCase()+'_COMMAND',oldCli]))}
  });
  const ended=once(child,'exit');
  const timeout=setTimeout(()=>child.kill('SIGTERM'),35000);
  const sockets=[];
  try{
    let url,host;
    for await(const line of createInterface({input:child.stdout})){
      const hostAddress=/^Host ws:\/\/127\.0\.0\.1:(\d+)\//.exec(line);
      if(hostAddress)host='http://127.0.0.1:'+hostAddress[1]+'/';
      const match=/^Web (http:\/\/127\.0\.0\.1:\d+\/)/.exec(line);
      if(match){url=match[1];break;}
    }
    assert.ok(host&&url,'Host and Web must start');
    const hostHeaders={authorization:'Bearer '+hostToken,'x-pi-coffee-user':'fixture'};
    const api=async (base,path,status=200,headers={},payload)=>{
      const reply=await fetch(base+'api/'+path,{headers,signal:AbortSignal.timeout(6000),
        ...(payload?{method:'POST',body:JSON.stringify(payload)}:{})});
      assert.equal(reply.status,status,path);
      return reply.json();
    };
    for(const [base,headers] of [[url,{}],[host,hostHeaders]]){
      const directory=await api(base,'engines/directory',200,headers);
      assert.equal(directory.mishuEnabled,false);
      assert.deepEqual(directory.desktop,!disabled&&desktopAssets
        ? {policy:'runner-only',availability:'registered',version:desktopRelease.provider.version}
        : {policy:'runner-only',availability:'unavailable',reason:'desktop_provider_unavailable'});
      assert.deepEqual(directory.engines.map(row=>row.id),expected);
      assert.deepEqual(directory.chatEngines,disabled?[]:expected);
      assert.deepEqual(directory.engines.map(row=>row.enabled),[!disabled,!disabled]);
      assert.deepEqual((await api(base,'engines',200,headers)).engines.map(row=>row.id),expected);
    }
    const pi=await api(url,'engines/pi');
    assert.equal(pi.engine.available,!disabled);
    for(const id of deferred){
      await api(url,'engines/'+id+'/retry',404);
      const retry=await api(host,'engines/'+id+'/retry',200,hostHeaders);
      assert.equal(retry.engine.available,false);
      assert.equal(retry.engine.status,'unavailable');
    }
    const bodyHeaders={origin:new URL(url).origin,'content-type':'application/json'};
    await api(url,'workspace',409,bodyHeaders,{action:'conversation',id:'outside-release',workspaceKind:'chat',engine:'antigravity'});
    await api(url,'workspace',409,bodyHeaders,{action:'preparation_start',operationId:'outside-release',
      targetTaskId:'outside-release',kind:'create-chat',engine:'antigravity'});
    await api(url,'skills',409,bodyHeaders,{action:'list',engine:'claude',scope:'user'});
    await api(host,'skills',409,{...bodyHeaders,...hostHeaders},{action:'list',engine:'claude',scope:'user'});
    const task=(await api(url,'workspace')).conversations.find(row=>row.id==='old-task');
    assert.equal(task.engine,'antigravity');
    assert.equal(task.nativeBinding.id,'original-native-id');
    await assert.rejects(open({base:new URL(url).origin,sockets},task.id),/plugin disabled or unavailable/i);
    assert.ok(!(await api(url,'workspace')).conversations.some(row=>row.id==='outside-release'));
    await assert.rejects(readFile(marker),{code:'ENOENT'});
    console.log(disabled?'Pi and Codex disabled':'Pi and Codex listed','Host/Web scope OK, excluded launch attempts 0, old binding retained',
      !disabled&&desktopAssets?'registered '+desktopRelease.release:'desktop unavailable');
  }finally{
    clearTimeout(timeout);
    for(const socket of sockets)socket.terminate();
    child.kill('SIGTERM');
    await ended;
    await rm(home,{recursive:true,force:true});
  }
}
