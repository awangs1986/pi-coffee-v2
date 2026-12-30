import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm,readFile,writeFile,readdir,mkdir,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {prepareDeployment} from '../provider/deploy.mjs';

test('reject a different kernel, unsupported CPU or cancelled transport before sending files',async()=>{
  const calls=[];
  const execute=async(cmd,input)=>{calls.push(input);return {code:0,stdout:'Linux\nx86_64\n',stderr:''}};
  await assert.rejects(prepareDeployment({platform:'macos',execute}),/platform_mismatch/);
  assert.deepEqual(calls,[undefined]);
  await assert.rejects(prepareDeployment({platform:'linux',execute,signal:AbortSignal.abort()}),{name:'AbortError'});
  assert.deepEqual(calls,[undefined]);
  await assert.rejects(prepareDeployment({platform:'linux',execute:async()=>({code:0,stdout:'Linux\ns390x\n'})}),/architecture/);
});

test('a missing or corrupt pinned runtime cannot be sent to SSH',async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'deploy-packages-'));
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  const execute=async(cmd,input)=>{
    assert.equal(input,undefined);
    return {code:0,stdout:cmd.includes('uname -s')?'Linux\nx86_64\n':'{"need":"node"}'};
  };
  const opts={platform:'linux',assets:tmp,execute};
  await assert.rejects(prepareDeployment(opts),/deployment_asset_missing/);
  await writeFile(join(tmp,'node-v22.23.5-linux-x64.tar.xz'),'bad package');
  await assert.rejects(prepareDeployment(opts),/deployment_asset_mismatch/);
});

test('a path outside the prepared release cannot be selected by stray transport output',async()=>{
  const execute=async cmd=>({code:0,stdout:cmd.includes('uname -s')?'Linux\nx86_64\n':'{"driver":"/usr/bin/other"}'});
  await assert.rejects(prepareDeployment({platform:'linux',execute}),/deployment_failed/);
});

const assets=process.env.PC_DEPLOY_ASSETS;
test('private HOME: pinned runtime + driver + assistant, cached recheck, corruption and no policy on disk',
  {skip:!assets||process.platform!=='linux'},async t=>{
  const home=await mkdtemp(join(tmpdir(),"r13-deploy '"));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const uploads=[];
  const execute=(cmd,input)=>new Promise((resolve,reject)=>{
    assert.ok(!cmd.includes('marker-never-on-command'));
    const child=spawn('/bin/sh',['-c',cmd],{env:{HOME:home,PATH:'/usr/bin:/bin'}});
    let stdout='',stderr='';
    child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
    child.on('error',reject);
    child.on('close',code=>resolve({code,stdout,stderr}));
    child.stdin.on('error',()=>{});
    if(input)uploads.push(input.length);
    child.stdin.end(input);
  });
  const opts={assets,platform:'linux',execute,policy:{desktop:'marker-never-on-command',allowVirtual:true}};
  const first=await prepareDeployment(opts);
  assert.equal(first.policy.desktop,'marker-never-on-command');
  assert.ok(first.driver.startsWith(home+'/'));
  assert.match(first.command,/worker[.]mjs/);
  assert.ok(!first.command.includes('marker-never-on-command'));
  assert.ok(uploads.includes(31561207));
  const closed=await execute(first.command,Buffer.from('{"id":1,"name":"close"}\n'));
  assert.equal(closed.code,0);
  assert.deepEqual(JSON.parse(closed.stdout),{id:1,result:{confirmed:true,displayReturned:true}});
  const root=join(home,'.pi-coffee-desktop-r13');
  assert.equal((await stat(root)).mode&0o777,0o700);
  const release=join(root,(await readdir(root)).find(n=>n.startsWith('assistant-')));
  const old=join(root,'assistant-previous');
  await mkdir(old);
  await writeFile(join(old,'worker.mjs'),'old');
  uploads.length=0;
  assert.deepEqual(await prepareDeployment({...opts,assets:undefined}),first);
  assert.deepEqual(uploads,[]);
  assert.equal(await readFile(join(old,'worker.mjs'),'utf8'),'old');
  const worker=join(release,'worker.mjs'), original=await readFile(worker);
  await writeFile(worker,'process.exit(99)');
  await assert.rejects(prepareDeployment(opts),/assistant_mismatch/);
  assert.equal((await execute(first.command)).code,14,'recheck bytes before exec');
  await writeFile(worker,original);
  await writeFile(first.driver,'tamper',{mode:0o700});
  await assert.rejects(prepareDeployment(opts),/driver_mismatch/);
  assert.equal(await readFile(first.driver,'utf8'),'tamper');
  assert.deepEqual(uploads,[]);
});
