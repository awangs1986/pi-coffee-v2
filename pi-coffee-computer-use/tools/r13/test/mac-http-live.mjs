// Optional Mac-only smoke test. First start CoffeeLab via the desktop provider.
// PC_LAB_ROOT owns the already authenticated, host-key-checked SSH master to
// this same Mac (PC_SSH_CONTROL). PC_V2 points at the installed V2 build.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {lstat,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {userInfo} from 'node:os';
import {isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

const {PC_LAB_ROOT:lab,PC_SSH_CONTROL:socket,PC_V2:v2}=process.env;
assert.ok(process.platform==='darwin'&&lab&&socket&&v2&&isAbsolute(v2));
const {username,uid}=userInfo();
const locked=process.env.PC_EXPECT_LOCKED==='1';
const dir=await lstat(lab),master=await lstat(socket);
assert.ok(/^\/private\/tmp\/[a-zA-Z0-9._-]+$/.test(lab)&&await realpath(lab)===lab);
assert.ok(dir.isDirectory()&&dir.uid===uid&&(dir.mode&0o077)===0);
assert.ok(master.isSocket()&&master.uid===uid&&socket.startsWith(lab+'/')&&await realpath(socket)===socket);
assert.match(username,/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/);
const load=name=>import(pathToFileURL(join(v2,'dist/src/host',name+'.js')));
const {CoffeeTools}=await load('tool-registry/service');
const {requestTool}=await load('tool-registry/client');
const {RunnerManager}=await load('runners');
const {createV2DesktopProvider}=await load('desktop-r10');

// Bind only to an existing mux socket. ProxyCommand=false prevents OpenSSH
// silently falling back to a fresh connection if that master ever disappears.
async function pin(root){
 const token=randomUUID();
 await writeFile(join(root,'nonce'),token,{mode:0o600,flag:'wx'});
 const {stdout}=await promisify(execFile)('/usr/bin/ssh',[
  '-F','/dev/null','-S',socket,'-o','ProxyCommand=/usr/bin/false','-o','BatchMode=yes',
  '-T','-l',username,'--','127.0.0.1',
  'test "$(/usr/bin/id -u)" = '+uid+' && /bin/cat '+join(root,'nonce')
 ],{timeout:7000});
 assert.ok(stdout===token,'Expected the authenticated Mac and UID');
 await writeFile(join(root,'ssh'),`#!/bin/sh
set -eu
check_target(){
 while [ "$#" -gt 7 ]; do
  case "$1" in -T) shift;; -F|-o) shift 2;; *) exit 78;; esac
 done
 [ "$#" = 7 ] && [ "$1" = -p ] && [ "$2" = 22 ] && [ "$3" = -l ] &&
 [ "$4" = "${username}" ] && [ "$5" = -- ] && [ "$6" = 127.0.0.1 ]
}
check_target "$@" || exit 78
exec /usr/bin/ssh -S "$PC_SSH_CONTROL" -o ProxyCommand=/usr/bin/false -o BatchMode=yes "$@"
`,{mode:0o700,flag:'wx'});
 process.env.PATH=root+':/usr/bin:/bin:/usr/sbin:/sbin';
}

async function observe(root,engine){
 const scope='mac-http-fixture',task=randomUUID();
 const manager=new RunnerManager(join(root,'runner'));
 const {runner}=await manager.handleWeb({action:'save',desktopAllowed:true,runner:{
  name:'CoffeeLab',platform:'macos',host:'127.0.0.1',port:22,username,workdir:''
 }});
 assert.equal(runner.hasPassword,false);
 const {setupMac}=await import(pathToFileURL(join(v2,'node_modules/@pi-coffee/desktop-provider/provider/index.mjs')));
 const {macSetup}=await manager.handleWeb({action:'macSetup',operation:'status',id:runner.id,
  desktopVersion:runner.desktopVersion},setupMac);
 assert.equal(macSetup.state,'ready');
 const provider=await createV2DesktopProvider({root,tasks:[scope+'/'+task],windowsEnabled:false});
 const tools=new CoffeeTools(provider);
 const server=createServer((req,res)=>void tools.handle(req,res));
 try{
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const endpoint=tools.open('http://127.0.0.1:'+server.address().port+'/coffee-tools',
   {scope,task,engine,generation:'one',manager,workspace:root,current:async()=>true});
  async function request(name,args){
   const r=await requestTool(endpoint,name,args,AbortSignal.timeout(65000));
   const report=JSON.parse(r.content[0].text);
   if(r.isError&&!(locked&&report.reason==='desktop_locked'))throw Error(name+' '+(report.reason??report.status));
   return {...report,image:r.content.find(c=>c.type==='image')};
  }
  async function call(name,args={}){
   assert.ok(['status','inspect'].includes(name));
   const query='desktop.'+name;
   const handle=(await request('search',{query})).matches?.find(m=>m.name===query)?.handle;
   assert.ok(handle,'Desktop capability not discovered');
   return request(engine==='codex'?name:'call',{handle,arguments:args});
  }
  const begin=()=>tools.begin(scope,task,'Read-only. Inspect only the CoffeeLab test windows.',randomUUID());
  await begin();
  assert.equal((await call('status')).access,'view');
  const candidates=await call('inspect',{window:'Coffee Twin'});
  if(locked){
   assert.equal(candidates.reason,'desktop_locked');
   assert.equal(candidates.dispatch,'not_sent');
   assert.equal(candidates.image,undefined);
   await tools.settle(scope,task);
   await begin();
   const {previousStop}=await call('status');
   assert.ok(previousStop?.confirmed&&previousStop.displayReturned);
   console.log('MAC-HTTP '+JSON.stringify({engine,setup:macSetup.state,access:'view',reason:candidates.reason,dispatch:candidates.dispatch,
    stopped:true,displayReturned:true}));
   return;
  }
  assert.equal(candidates.reason,'ambiguous_window');
  assert.equal(candidates.windowCount,2);
  const stations=[];
  for(const {id,app,title} of candidates.windows){
   assert.ok(app==='CoffeeLab'&&title==='Coffee Twin','Unexpected application');
   const view=await call('inspect',{window:id});
   assert.ok(view.access==='view'&&view.windowId===id&&view.status==='observed');
   const station=view.controls.find(c=>/^Station [AB]$/.test(c.name));
   assert.ok(station&&view.controls.some(c=>c.name==='Note')&&view.controls.some(c=>c.name==='Finish'));
   stations.push(station.name);
  }
  assert.deepEqual(stations.sort(),['Station A','Station B']);
  const region={x:52,y:82,width:128,height:80};
  const crop=await call('inspect',{window:candidates.windows[0].id,image:true,region});
  assert.ok(crop.access==='view'&&!crop.visual?.clickable&&crop.image?.mimeType==='image/png',crop.imageReason);
  const png=Buffer.from(crop.image.data,'base64');
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16),region.width);
  assert.equal(png.readUInt32BE(20),region.height);
  const status=await call('status');
  assert.ok(status.access==='view'&&status.platform==='macos'&&status.assistantVersion===provider.version);
  await tools.settle(scope,task);
  await begin();
  const {previousStop}=await call('status');
  assert.ok(previousStop?.confirmed&&previousStop.displayReturned);
  console.log('MAC-HTTP '+JSON.stringify({engine,setup:macSetup.state,version:status.assistantVersion,driver:status.driverVersion,
   access:status.access,stations:stations.length,region:[region.width,region.height],stopped:true,displayReturned:true}));
 }finally{
  server.closeAllConnections();
  server.close();
  await tools.close();
 }
}

const root=await mkdtemp(join(lab,'http-'));
const keys=['PATH','COFFEE_DESKTOP_ASSETS','PI_COFFEE_DESKTOP_POSIX_FILE'];
const prior=keys.map(k=>process.env[k]);
try{
 delete process.env.COFFEE_DESKTOP_ASSETS;
 delete process.env.PI_COFFEE_DESKTOP_POSIX_FILE;
 await pin(root);
 for(const engine of ['codex','pi'])await observe(await mkdtemp(join(root,engine+'-')),engine);
}finally{
 keys.forEach((k,i)=>{if(prior[i]===undefined)delete process.env[k];else process.env[k]=prior[i]});
 await rm(root,{recursive:true,force:true});
}
