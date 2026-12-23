// Use only with the directories from release.mjs stage. Runs on loopback with
// a disposable home, no account credentials and no production listener.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {createInterface} from 'node:readline';
const [root,sha,desktopAssets]=process.argv.slice(2);
assert.match(sha,/^[a-f0-9]{40}$/);
const roleDir=role=>resolve(root,sha+'-'+role);
const home=await mkdtemp(join(tmpdir(),'v2-cutover-smoke-'));
const token=randomUUID(),running=[];
async function start(role,hostUrl){
 const cwd=roleDir(role);
 const child=spawn(process.execPath,['dist/src/main.js',role],{cwd,stdio:['ignore','pipe','pipe'],
  env:{PATH:process.env.PATH,HOME:home,PI_OFFLINE:'1',PI_COFFEE_WORKDIR:home,
   PI_COFFEE_HOST_BIND:'127.0.0.1',PI_COFFEE_WEB_BIND:'127.0.0.1',PI_COFFEE_HOST_PORT:'0',PI_COFFEE_WEB_PORT:'0',
   PI_COFFEE_TRANSFER_BIND:'off',PI_COFFEE_MISHU:'off',PI_COFFEE_HOST_TOKEN:token,
   PI_COFFEE_ALLOW_UNAUTHENTICATED:'1',PI_COFFEE_DEFAULT_USER:'fixture',PI_COFFEE_SKILL_OWNER:'fixture',
   ...(hostUrl?{PI_COFFEE_HOST_URL:hostUrl}:{}),
   ...(role==='host'&&desktopAssets?{COFFEE_DESKTOP_ASSETS:resolve(desktopAssets),PI_COFFEE_DESKTOP_SSH:'on',PI_COFFEE_DESKTOP_TASKS:'fixture/authorized',PI_COFFEE_SESSION_DIR:join(home,'sessions')}:{})}});
 child.stderr.resume();
 const exit=once(child,'exit');
 const timeout=setTimeout(()=>child.kill('SIGTERM'),45000);
 running.push(async()=>{clearTimeout(timeout);if(child.exitCode===null)child.kill('SIGTERM');await exit;});
 for await(const line of createInterface({input:child.stdout})){
   const match=(role==='host'?/^Host (ws:\/\/127\.0\.0\.1:\d+\/host)/:/^Web (http:\/\/127\.0\.0\.1:\d+\/)/).exec(line);
   if(match)return match[1];
 }
 throw Error(role+' failed startup');
}
try{
 const host=await start('host'),web=await start('web',host);
 const get=async path=>{const r=await fetch(new URL(path,web),{signal:AbortSignal.timeout(5000)});assert.equal(r.status,200,path);return r;};
 await get('healthz');
 const identity=await (await get('api/release')).json();
 for(const key of ['hostBackendCommit','webBackendCommit','frontendCommit'])assert.equal(identity[key],sha,key);
 const roster=await (await get('api/engines/directory')).json();
 assert.deepEqual(roster.engines.map(e=>e.id),['pi','codex']);
 assert.equal(roster.mishuEnabled,false);
 assert.equal(roster.runtime?.mode,'normal');
 const version=(await readFile(join(roleDir('host'),'VERSION'),'utf8')).trim();
 assert.match(version,/^(?:[2-9]|[1-9]\d+)(?:\.(?:0|[1-9]\d*)){2}$/);
 for(const key of ['webVersion','hostVersion','frontendVersion'])assert.equal(identity[key],version,key);
 for(const role of ['host','web','browser']){
   const release=JSON.parse(await readFile(join(roleDir(role),'release.json'),'utf8'));
   assert.equal(release.version,version,role);
   assert.equal(release.sourceCommit,sha,role);
 }
 assert.deepEqual(roster.desktop,desktopAssets?{policy:'runner-only',availability:'registered',version:'0.13.1'}:{policy:'runner-only',availability:'unavailable',reason:'desktop_provider_unavailable'});
 assert.deepEqual(identity.desktopPlugin,desktopAssets
  ? {availability:'registered',version:roster.desktop.version,release:'R14.1',windowsPackageVersion:'0.9.3'}
  : {availability:'unavailable'});
 const inventory=JSON.parse(execFileSync(process.execPath,[join(roleDir('host'),'dist/src/backup-cli.js'),'inventory-check','--engines','pi,codex,antigravity,claude,cursor,grok'],{encoding:'utf8'}));
 assert.deepEqual(inventory,{schemaVersion:1,eligible:['pi','codex'],excluded:['antigravity','claude','cursor','grok']});
 const browser=JSON.parse(await readFile(join(roleDir('browser'),'release.json'),'utf8'));
 const assets={};
 for(const file of ['app.js','render.js','uploaded-files.js','sshme.js','render-scheduler.js','conversation-repository.js','engine-directory.js']){
   const body=await (await get(file)).arrayBuffer();
   const hash=createHash('sha256').update(Buffer.from(body)).digest('hex');
   assert.equal(hash,browser.assets[file]);
   assets[file]=hash;
 }
 console.log(JSON.stringify({roles:['host','web','browser'],commit:sha,version:identity.webVersion,health:200,assets,inventory,desktop:roster.desktop,roster:roster.engines.map(e=>e.id)}));
}finally{
 for(const stop of running.reverse())await stop();
 await rm(home,{recursive:true,force:true,maxRetries:3});
}
