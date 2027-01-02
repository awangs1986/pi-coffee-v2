import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {chmod,mkdir,mkdtemp,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it,onTestFinished,vi} from 'vitest';
import {configuredDesktopProvider} from '../src/host/desktop-r10.js';
import {publicDesktopPlugin} from '../src/shared/plugin-release.js';
import {desktopDirectory} from '../src/host/desktop-provider.js';

import {DesktopReleases} from '../src/host/tool-registry/desktop-releases.js';
import {RunnerManager} from '../src/host/runners.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {throughWorkTools} from './fixtures/work-tool-bridge.js';

const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
const sourceCommit='be9f99ac9b56749cbd5887c635aa678b28b7edb9';
// Declarative interface fixture. Cannot open a device, execute a command or start a worker.
const adapter=`
export function createComputerUse({release}){
 return {describe:()=>({release,tools:[
  {name:'status',effect:'local',fields:[],required:[]},
  {name:'inspect',effect:'observe',fields:['window','query','offset','image','region','requestControl'],required:['window']},
  {name:'run',effect:'write',fields:['base','steps'],required:['base','steps']}
 ]}),open:async binding=>({
  status:async()=>({status:'ok',result:{status:'observed',state:'unverified',access:binding.mode,
   buildId:release.buildId,assistantVersion:release.assistant,profile:release.profile}}),
  close:async()=>({confirmed:true}),events:async()=>[]
 }),retire:async()=>({ready:true})};
}
export function createReports(){return {};}
export function freeRdpConnector(){throw Error('no device');}
`;
async function pair(platform:'windows'|'linux'='windows',overrides:object={}){
 const directory=await mkdtemp(join(tmpdir(),'cu-pair-'));
 onTestFinished(()=>rm(directory,{recursive:true,force:true}));
 const windows=platform==='windows';
 const file=windows?'computer-use-windows.zip':'computer-use-linux.tar.gz';
 const release={assistant:'0.17.0',driver:'0.84.1',target:windows?'x86_64-pc-windows-gnu':'x86_64-unknown-linux-gnu',
  protocol:1,profile:'business',sourceCommit,dirtySource:false,buildId:sha('fixture-'+platform),...(!windows?{platform,driverArchiveSha256:'59ce8d6038857b7302a50a76ad61465b016dfe82d57122f0a139bbbe6b01f216'}:{}),...overrides};
 const pkg={file,sha256:sha('fixture'),manifestSha256:sha('files'),size:7};
 const bytes=JSON.stringify({release,package:pkg,adapterSha256:sha(adapter),providerSha256:sha('binary')});
 await writeFile(join(directory,'pair.json'),bytes);
 await writeFile(join(directory,'release.json'),JSON.stringify({release,package:pkg}));
 await writeFile(join(directory,'index.mjs'),adapter);
 await writeFile(join(directory,'cu-provider'),'binary',{mode:0o700});
 await writeFile(join(directory,file),'fixture');
 return {directory,sha256:sha(bytes)};
}
function configure(pins:object){
 for(const key of ['PI_COFFEE_R16_ASSETS','COFFEE_DESKTOP_ASSETS','PI_COFFEE_R16_MODE',
  'PI_COFFEE_R16_TASKS','PI_COFFEE_RUST_PAIR','PI_COFFEE_RUST_PAIR_SHA256','PI_COFFEE_RUST_PLATFORM'])
  vi.stubEnv(key,undefined);
 vi.stubEnv('PI_COFFEE_DESKTOP_SSH','on');
 vi.stubEnv('PI_COFFEE_DESKTOP_TASKS','scope/work');
 vi.stubEnv('PI_COFFEE_RUST_PAIRS',JSON.stringify(pins));
 onTestFinished(()=>vi.unstubAllEnvs());
}

it('exposes an installed Rust pair without R16 opt-in, while retaining the existing task ceiling',async()=>{
 const windows=await pair();
 configure({windows});
 const provider=await configuredDesktopProvider(join(windows.directory,'ledger'));
 try{
  expect(desktopDirectory(provider)).toMatchObject({version:'0.17.0',availability:'registered'});
  expect(provider?.delivery?.release).toBe('Rust');
  expect(provider?.accepts?.('scope','work')).toBe(true);
  expect(provider?.accepts?.('other','work')).toBe(false);
 }finally{await provider?.shutdown?.();}
});

it.each([
 {sourceCommit:'58651b8'.padEnd(40,'0')},{dirtySource:true},{assistant:'0.16.0'},{protocol:0},
])('rejects an inconsistent release even with an accurate outer digest (%o)',async overrides=>{
 const windows=await pair('windows',overrides);
 configure({windows});
 const provider=await configuredDesktopProvider(join(windows.directory,'ledger'));
 try{expect(provider?.version).toBeUndefined();}finally{await provider?.shutdown?.();}
});

it.each(['pair.json','release.json','index.mjs','cu-provider','computer-use-windows.zip'])(
 'isolates a mismatched %s from a matching Linux installation',async name=>{
 const windows=await pair(),linux=await pair('linux');
 await writeFile(join(windows.directory,name),'changed');
 configure({windows,linux});
 const provider=await configuredDesktopProvider(join(windows.directory,'ledger'));
 try{
  expect([...provider?.targetPlatforms??[]]).toEqual(['linux']);
  expect(publicDesktopPlugin({...provider?.delivery,...desktopDirectory(provider)}))
   .toEqual({availability:'registered',version:'0.17.0',release:'Rust'});
 }finally{await provider?.shutdown?.();}
});

it.each([['pi','windows'],['codex','windows'],['pi','linux'],['codex','linux']] as const)(
 '%s Work routes a local status query to the pinned %s adapter without connecting to a device',async(engine,platform)=>{
 const pin=await pair(platform);
 configure({[platform]:pin});
 const root=pin.directory;
 const provider=await configuredDesktopProvider(join(root,'ledger'));
 const tools=new CoffeeTools(provider);
 const server=createServer((req,res)=>{void tools.handle(req,res);});
 onTestFinished(async()=>{
  server.closeAllConnections();server.close();
  await tools.close();
 });
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 const url='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/coffee-tools';
 const manager=new RunnerManager(join(root,'testing'));
 const run=vi.fn<RunnerManager['run']>(async(_id,op)=>{
  if(op.kind!=='exec'||op.command!=='hostname'||op.workdir!=='login')throw Error('unexpected SSH operation');
  return {code:0,stdout:'fixture',stderr:''};
 });
 manager.run=run;
 await manager.handleWeb({action:'save',runner:{name:'test',username:'fixture',host:'test.invalid',port:22,platform,workdir:''}},provider?.targetPlatforms);
 const open=(task:string,generation:string)=>tools.open(url,{scope:'scope',task,engine,projectIdentity:'a'.repeat(64),
  generation,workspace:root,current:async()=>true,manager});
 let prior:string|undefined;
 for(const [task,generation] of [['work','1'],['work','2'],['other','3']]){
  const endpoint=open(task,generation);
  endpoint.updateClient({ready:true,images:false});
  await tools.begin('scope',task,'查看桌面状态','web-'+generation);
  await throughWorkTools(engine,endpoint,async({invoke})=>{
   const find=async(query:string)=>(await invoke('search',{query,origin:'testing',intent:'test'})).report.matches;
   if(prior)expect((await invoke('status',{handle:prior,arguments:{}})).report)
    .toMatchObject({reason:'stale_handle',dispatch:'not_sent'});
   for(const name of ['runner.inspect','runner.exec','runner.transfer'])expect((await find(name))[0]?.name).toBe(name);
   const matches=await find('desktop.status');
   if(task!=='work'){
    expect(matches).toEqual([]);
    const handle=(await find('runner.exec'))[0].handle;
    expect(await invoke('exec',{handle,arguments:{environment:platform==='windows'?'windows':'posix',
     command:'hostname',workdir:'login'}})).toMatchObject({isError:false,report:{status:'verified',stdout:'fixture'}});
    return;
   }
   const handle=matches[0]?.handle;
   expect(handle).toBeTypeOf('string');
   expect(await invoke('status',{handle,arguments:{}})).toMatchObject({isError:false,report:{
    status:'observed',state:'unverified',assistantVersion:'0.17.0',buildId:sha('fixture-'+platform)}});
   prior=handle;
  });
 }
 expect(run).toHaveBeenCalledTimes(1);
});

it('loads only a complete sealed selection through DesktopReleases, then independently rolls back the pair',async()=>{
 const {desktopMemberSource}=await import('../scripts/lib/desktop-activation.mjs');
 const root=await mkdtemp(join(tmpdir(),'cu-roles-'));
 onTestFinished(()=>rm(root,{recursive:true,force:true}));
 configure({});
 const store=join(root,'assets');
 await mkdir(store);
 vi.stubEnv('PI_COFFEE_RUST_ASSETS',store);
 const windows=await pair(),linux=await pair('linux');
 for(const pin of [windows,linux])await rename(pin.directory,join(store,pin.sha256));
 const source=async(pins:object,name:string)=>{
  const role=join(root,name),file='dist/src/host/desktop-rust.pin.json';
  const bytes=JSON.stringify(pins),assets=sha(bytes),digest=sha(JSON.stringify([[file,assets]]));
  await mkdir(join(role,'dist/src/host'),{recursive:true});
  await writeFile(join(role,file),bytes);
  return desktopMemberSource(role,{version:'0.17.0',digest,assets,coexist:false},[file],{root:join(root,'journal')});
 };
 const releases=new DesktopReleases();
 const one=await source({windows:windows.sha256},'one');
 const two=await source({windows:windows.sha256,linux:linux.sha256},'two');
 const invalid=await source({windows:windows.sha256,linux:sha('unknown')},'bad');
 try{
  const a=await releases.prepare(one);
  releases.activate(a,undefined);
  expect([...releases.targetPlatforms??[]]).toEqual(['windows']);
  await expect(releases.prepare(invalid)).rejects.toThrow();
  expect(releases.current()).toBe(a);
  const b=await releases.prepare(two);
  releases.activate(b,a.digest);
  expect(releases.targetPlatforms?.has('linux')).toBe(true);
  await expect.poll(()=>releases.observe(a)?.state).toBe('retired');
  const lease=releases.acquire('scope','work')!;
  try{
   await expect(releases.rollback(b)).rejects.toThrow('busy');
   expect(releases.current()).toBe(b);
  }finally{lease.release();}
  expect((await releases.rollback(b)).digest).toBe(one.digest);
  expect(releases.targetPlatforms?.has('linux')).toBe(false);
  await expect.poll(()=>releases.observe(b)?.state).toBe('retired');
  const chosen=releases.acquire('scope','work')!;
  const db=chosen.provider.journal!;
  const binding={scope:'scope',task:'work',generation:'g',engine:'pi' as const,runtimeId:'r',turn:'t',
   target:{purpose:'testing' as const,revision:'version',alias:'testing'},current:async()=>true,signal:new AbortController().signal};
  db.opened(binding,true);
  db.stopped(binding,{confirmed:true,displayReturned:false});
  chosen.release();
  await expect(releases.prepare(two)).rejects.toThrow('desktop_stop_unconfirmed');
  await writeFile(join(root,'two/dist/src/host/desktop-rust.pin.json'),'{}');
  await expect(two.load()).rejects.toThrow('desktop_rust_release_mismatch');
 }finally{await releases.shutdown();}
});


it('does not register a Rust host binary without execute permission',async()=>{
 const windows=await pair();
 await chmod(join(windows.directory,'cu-provider'),0o600);
 configure({windows});
 const provider=await configuredDesktopProvider(join(windows.directory,'ledger'));
 try{expect(provider?.version).toBeUndefined();}finally{await provider?.shutdown?.();}
});

it.runIf(process.platform==='linux').each(['missing','damaged','disabled'])(
 'restores an accepted Host with an unavailable Rust selection (%s) but never admits a broken candidate',async failure=>{
 const {rollingOwner}=await import('../scripts/lib/rolling-owner.mjs');
 const {rollingFixture}=await import('./rolling-fixture.js');
 const {prepareMember}=await import('../scripts/lib/release-members.mjs');
 const {readFile}=await import('node:fs/promises');
 const f=await rollingFixture();
 onTestFinished(()=>f.close());
 const windows=await pair(),linux=await pair('linux');
 configure({});
 const store=join(f.root,'assets'),desktop={root:join(f.root,'journal')};
 await mkdir(store);
 vi.stubEnv('PI_COFFEE_RUST_ASSETS',store);
 for(const pin of [windows,linux])await rename(pin.directory,join(store,pin.sha256));
 const id='desktop-runner',file='dist/src/host/desktop-rust.pin.json';
 const bytes=JSON.stringify({windows:windows.sha256,linux:linux.sha256}),assets=sha(bytes);
 const digest=sha(JSON.stringify([[file,assets]])),version='0.17.0';
 for(const side of ['active','target'] as const){
  const {parts,commit}=f.scope[side],selection=f.scope.selection[side];
  for(const key of ['client','handler']){delete parts[key];delete selection[key];}
  const dir=side==='active'?join(f.options.archive,commit,'packages'):f.options.packages;
  const role=commit+'-host',manifest=join(dir,role,'release.json');
  const data=JSON.parse(await readFile(manifest,'utf8'));
  data.runtime[file.slice(5)]=assets;
  await writeFile(join(dir,role,file),bytes);
  await writeFile(manifest,JSON.stringify(data));
  f.scope.releases[commit].manifests[role+'/release.json']=sha(JSON.stringify(data));
  parts[id]={kind:'plugin',version,digest,assets,coexist:false};
  selection[id]={role:'host',commit,files:[file]};
 }
 const receipt={...f.receipt,combinationSha256:sha(JSON.stringify(f.scope)),recordSha256:sha('confirmed')};
 const plan=async()=>({receipt,options:f.options});
 const config={root:join(f.root,'host'),plans:f.root,role:'host',minimumBytes:1,initial:'accepted',desktop};
 const ready={data:{assertHeld(){},observe:()=>({writer:'held',recovery:'idle',ownerEpoch:'one',mount:'same',format:1})},
  host:{retiringExecutors:()=>[],managedPluginPolicy:()=>({desktop:true})}};
 const bootstrap={approval:join(f.root,'accepted.json'),uid:process.getuid!()};
 const owner=await rollingOwner(config,plan);
 try{
  await owner.services.ready(ready);
  const status=await owner.command({action:'status'});
  expect(status.plugins.values[id]).toEqual({id,version,digest,ready:true});
  if(failure==='damaged'){
   const db=owner.services.desktop.journal;
   const binding={scope:'scope',task:'work',generation:'g',engine:'pi',runtimeId:'r',turn:'t',
    target:{purpose:'testing',revision:'version',alias:'testing'},current:async()=>true,signal:new AbortController().signal};
   db.opened(binding,true);
   db.stopped(binding,{confirmed:true,displayReturned:false});
  }
  await writeFile(bootstrap.approval,JSON.stringify({schema:1,registration:sha('owner'),acceptedAt:Date.now(),
   pins:{host:status.startup,web:status.startup}}),{mode:0o600});
 }finally{await owner.services.close();}
 if(failure==='disabled')vi.stubEnv('PI_COFFEE_DESKTOP_SSH','off');
 else if(failure==='missing')await rename(join(store,linux.sha256),join(store,'absent'));
 else await writeFile(join(store,linux.sha256,'pair.json'),'damaged');
 const restored=await rollingOwner({...config,bootstrap},async()=>{throw Error('offline');});
 try{
  await restored.services.ready(ready);
  const status=await restored.command({action:'status'});
  expect(status.host).toMatchObject({ready:true,commit:f.active.commit});
  const work=restored.services.host.acquire();
  try{for(const engine of ['pi','codex'])await work.admit({kind:'create',workspace:'project',engine,imageCount:0});}
  finally{work.release();}
  expect(status.plugins.values['runner.inspect'].ready).toBe(true);
  expect(status.plugins.values[id]).toEqual({id,version,digest,ready:false});
  const selected=restored.services.desktop;
  expect(desktopDirectory(selected).availability).toBe('unavailable');
  expect(selected.acquire('scope','work')).toBeUndefined();
  await expect(restored.command({action:'probe-plugin',plugin:id})).rejects.toThrow('Unavailable plugin');
  const {CoffeeTools:ResidentTools}=await import('../dist/src/host/tool-registry/service.js');
  const tools=new ResidentTools(selected);
  expect(tools.maintenanceBlocked()).toBe(failure==='damaged');
  expect(tools.desktopReturned()).toBe(failure!=='damaged');
  const candidate=()=>prepareMember(restored.services,receipt,{...f.options,desktop},id);
  await expect(candidate()).rejects.toThrow(failure==='damaged'?'desktop_stop_unconfirmed':
   failure==='disabled'?'Desktop upgrade is not enabled':'desktop_rust_release_mismatch');
  expect(selected.current()).toEqual({id,version,digest});
  if(failure==='missing'){
   await rename(join(store,'absent'),join(store,linux.sha256));
   (await candidate()).activate();
   expect(desktopDirectory(selected).availability).toBe('registered');
   await rename(join(store,linux.sha256),join(store,'absent'));
  }
  await tools.close();
 }finally{await restored.services.close();}
 await expect(rollingOwner(config,plan)).rejects.toThrow();
 if(failure==='missing'){
  await writeFile(join(f.options.archive,f.active.commit,'packages',f.active.commit+'-host',file),'{}');
  await expect(rollingOwner({...config,bootstrap},plan)).rejects.toThrow('desktop_rust_release_mismatch');
 }
});
