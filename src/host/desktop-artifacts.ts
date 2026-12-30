import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,readFile,realpath,readdir} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {WindowsProvider} from '@pi-coffee/desktop-provider';

// Pin the external delivery independently of the copy inside node_modules.
export const desktopRelease={
  "release": "R14.2",
  "provider": {
    "name": "@pi-coffee/desktop-provider",
    "version": "0.13.2",
    "id": "desktop-runner",
    "node": ">=22.19",
    "format": "ESM",
    "bytes": 395611,
    "sha256": "1526d7b04c66ccbeb746a7d312c027d167607f7a15c2711e7a08be80e816bb25",
    "npmIntegrity": "sha512-WfwFWhNHBVhiEhUQ7n4fTUKf4TWVemSwfImoPLH8Dq64Dap46GFZxTfKfJfOGAiRVRUlr0X/xroQSXRNY6hnpQ==",
    "inventorySha256": "747414535f809d1f7ae968b415cee6ced792ecda3c27c38308237f88e7beeff7",
    "inventoryEntries": 110,
    "entry": "./provider/index.mjs",
    "declarations": "./provider/index.d.mts",
    "bundledDependencies": {
      "ws": "8.21.3"
    }
  },
  "assets": [
    {
      "file": "coffee-094.zip",
      "version": "0.9.4",
      "bytes": 62711283,
      "sha256": "9d999d8c72c02d8a35262553ac15664e9fcb36b4bdfee5dabe914c41a86e1d16"
    }
  ]
} as const;
// The earlier full bundle used the same public version. Pin the fixed build
// independently of its release.json and of any npm installation.
export const R16={
 name:'@computer-use/provider',version:'0.16.0-rc.1',profile:'full',driver:'0.84.1',protocol:1,
 source:'288282a31e8b622db23200941151314abef07694',
 buildId:'b0760d5d33877562877e82f420a484fb35ebbb72e988150bbcd04f972841f538',
 zip:'computer-use-0.16.0-rc.1.zip',zipBytes:62929579,
 zipSha256:'46775e43229a529abdfc99f5bcfc7e5452e7059cbe6e038df4c81ea4bf1813b7',
 tgz:'computer-use-provider-0.16.0-rc.1.tgz',tgzBytes:50905,
 tgzSha256:'39eeb65872e957be7061733eb2357174cc701137f2930aac4ffa0ce9b8eaf711',
 npmIntegrity:'sha512-NwOIKQm6OVQunL9F9j4cER8rOC+vTRw9PUS7TR4pLRmX87i3nUUzgXZfvlMPwKFd+Tw9kVpCy3sRrkIZ/ER6aA==',
 entry:'./provider/index.mjs',inventoryEntries:34,
 inventorySha256:'c9d47723f238eba6035ebfae6c13acdb8da5f2b5fd664534f661fe9cc9683f17',
 releaseSha256:'e56abdae8d530e797cc2eed22153aeeaa712673434e6ef5b0160c50398b04692'
} as const;
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
export class DesktopArtifactError extends Error {}
function check(ok:unknown,reason='desktop_package_invalid'):asserts ok{
 if(!ok)throw new DesktopArtifactError(reason);
}
export async function verifyDesktopSource(root:string){
 const pkg=desktopRelease.provider;
 const name='vendor/pi-coffee-desktop-provider-'+pkg.version+'.tgz';
 const [archive,manifest,lock]=await Promise.all([readFile(join(root,name)),readFile(join(root,'package.json'),'utf8'),readFile(join(root,'package-lock.json'),'utf8')]);
 const packages=JSON.parse(lock).packages;
 const item=packages['node_modules/'+pkg.name];
 check(archive.length===pkg.bytes&&digest(archive)===pkg.sha256&&
   'sha512-'+createHash('sha512').update(archive).digest('base64')===pkg.npmIntegrity&&
   item?.version===pkg.version&&item?.integrity===pkg.npmIntegrity&&item?.resolved==='https://raw.githubusercontent.com/awangs1986/pi-coffee-v2/31b81f1ea358f942921bb2a2900168a22bc8fb22/'+name&&
   item.optional===true&&packages[''].optionalDependencies?.[pkg.name]===item.resolved&&
   JSON.parse(manifest).optionalDependencies?.[pkg.name]===item.resolved);
}
// Optional npm installation lets an intentionally lean build work offline.
// Every ordinary build still verifies both original pins and the installed tree.
export async function verifyDesktopBuild(root:string,profile='full'){
 const install=resolve(root,'node_modules',desktopRelease.provider.name);
 const candidate=await lstat(resolve(root,'node_modules',R16.name)).catch(error=>{if(error.code!=='ENOENT')throw error;});
 if(profile==='omit'){
  const present=await lstat(install).catch(error=>{if(error.code!=='ENOENT')throw error;});
  check(!present&&!candidate,'desktop_install_present');
  return;
 }
 check(profile==='full','desktop_profile_invalid');
 await verifyDesktopSource(root);
 await verifyDesktopInstall(install);
 // A missing optional candidate must not turn off the stable provider.
 if(candidate){
  await verifyR16Archive(join(root,'vendor',R16.tgz));
  await verifyR16Provider(root);
 }
}
function installedProvider(){
 // Never resolve an absent installation from another release's ancestor directory.
 const {name,entry}=desktopRelease.provider;
 const base=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
 const local=resolve(base,basename(base)==='dist'?'..':'.','node_modules',name);
 check(fileURLToPath(import.meta.resolve(name))===resolve(local,entry),'desktop_install_mismatch');
 return local;
}
export async function verifyDesktopInstall(root=installedProvider()){
 await verifyInventory(root,desktopRelease.provider);
}
async function verifyInventory(root:string,pin:Pick<typeof desktopRelease.provider|typeof R16,'inventorySha256'|'inventoryEntries'>){
 check(resolve(await realpath(root))===resolve(root));
 const list=join(root,'FILES.sha256');
 const strict=pin===R16;
 if(strict)await regularFile(list,2914);
 const inventory=await readFile(list);
 check(digest(inventory)===pin.inventorySha256,'desktop_inventory_mismatch');
 const expected=new Map(inventory.toString('utf8').trimEnd().split('\n').map(line=>[line.slice(66),line.slice(0,64)] as const));
 check(expected.size===pin.inventoryEntries);
 expected.set('FILES.sha256',pin.inventorySha256);
 async function visit(dir:string){
  for(const entry of await readdir(join(root,dir),{withFileTypes:true})){
   const key=dir?dir+'/'+entry.name:entry.name;
   if(entry.isDirectory()){
    if(strict)check([...expected.keys()].some(k=>k.startsWith(key+'/')),'desktop_install_mismatch');
    await visit(key);continue;
   }
   check(entry.isFile()&&expected.has(key),'desktop_install_mismatch');
   const path=join(root,key);
   if(strict)await regularFile(path);
   check(digest(await readFile(path))===expected.get(key),'desktop_install_mismatch');
   expected.delete(key);
  }
 }
 await visit('');
 check(!expected.size,'desktop_install_incomplete');
}
async function regularFile(path:string,bytes?:number){
 const file=await lstat(path);
 check(file.isFile()&&file.nlink===1&&resolve(await realpath(path))===resolve(path)&&
  (bytes===undefined?file.size<=2*1024*1024:file.size===bytes),'desktop_install_mismatch');
}
async function verifyR16Archive(path:string){
 await regularFile(path,R16.tgzBytes);
 const tgz=await readFile(path);
 check(digest(tgz)===R16.tgzSha256&&'sha512-'+createHash('sha512').update(tgz).digest('base64')===R16.npmIntegrity);
}
async function verifyR16Provider(root:string){
 const prefix='node_modules/'+R16.name,archive='vendor/'+R16.tgz;
 for(const name of ['package.json','package-lock.json'])await regularFile(join(root,name));
 const manifest=JSON.parse(await readFile(join(root,'package.json'),'utf8'));
 const {packages}=JSON.parse(await readFile(join(root,'package-lock.json'),'utf8'));
 const item=packages?.[prefix];
 check(item?.version===R16.version&&item.integrity===R16.npmIntegrity&&item.optional===true&&!item.link&&
  item.resolved==='https://raw.githubusercontent.com/awangs1986/pi-coffee-v2/4ba46a998586b34c2704e3e05d344789871dd529/'+archive&&packages['']?.optionalDependencies?.[R16.name]===item.resolved&&
  manifest.optionalDependencies?.[R16.name]===item.resolved&&
  !Object.keys(packages).some(key=>key.endsWith('/'+prefix)||key.startsWith(prefix+'/')),'desktop_lock_mismatch');
 // Reject a closer Node resolution before any candidate module can execute.
 for(const dir of ['src','src/host','dist','dist/src','dist/src/host']){
  const nested=await lstat(join(root,dir,prefix)).catch(error=>{if(error.code!=='ENOENT')throw error;});
  check(!nested,'desktop_install_mismatch');
 }
 await verifyInventory(resolve(root,prefix),R16);
}

// Verify the entire extracted full-288282a directory, including the checksums
// file. Never trust a manifest supplied by the distribution to authenticate it.
export async function verifyR16Install(root:string,assets:string):Promise<void>{
 await verifyR16Provider(root);
 check(isAbsolute(assets)&&resolve(await realpath(assets))===resolve(assets),'desktop_assets_unavailable');
 const files=new Map<string,[number,string]>([
  ['release.json',[1108,R16.releaseSha256]],
  ['files.json',[2599,'97867d622c52b4dbb42aa63780faa9f4ff16b3ca4b6e249046f93bdcecfaea1c']],
  ['pins.json',[468,'c2141b9827b89b5a56451b348c583c669a1a0a7926cd314db3b48c3d5d6782c9']],
  ['SHA256SUMS',[431,'470434c10ceec9fde57b06d581021823f8fa4400a79d198023371616a3a93a02']],
  [R16.zip,[R16.zipBytes,R16.zipSha256]]
 ]);
 // scripts/release.mjs stages the lock and installed tree without vendor/.
 // Authenticate the exact same archive from the private delivery at startup.
 check((await readdir(assets)).length===files.size+1,'desktop_asset_mismatch');
 await verifyR16Archive(join(assets,R16.tgz));
 for(const [name,[bytes,sha256]] of files){
  const path=join(assets,name);
  await regularFile(path,bytes);
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(path))hash.update(chunk);
  check(hash.digest('hex')===sha256,'desktop_asset_mismatch');
 }
 const release=JSON.parse(await readFile(join(assets,'release.json'),'utf8'));
 check(release.source?.commit===R16.source&&release.buildId===R16.buildId&&release.profile===R16.profile&&
  release.version===R16.version&&release.protocol===R16.protocol&&release.driverVersion===R16.driver&&
  release.provider?.hash===R16.tgzSha256&&release.hash===R16.zipSha256,'desktop_asset_mismatch');
}
export async function verifyDesktopAssets(root:string){
 check(isAbsolute(root)&&resolve(await realpath(root))===resolve(root),'desktop_assets_unavailable');
 for(const {file,bytes,sha256} of desktopRelease.assets){
  const path=join(root,file);
  const stat=await lstat(path).catch(()=>undefined);
  check(stat&&stat.isFile(),'desktop_asset_missing');
  check(stat.size===bytes,'desktop_asset_mismatch');
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(path))hash.update(chunk);
  check(hash.digest('hex')===sha256,'desktop_asset_mismatch');
 }
}
export function verifyDesktopContract(provider:WindowsProvider,version:string=desktopRelease.provider.version){
 const names=new Map([['desktop.status','read'],['desktop.inspect','observe'],['desktop.run','write']]);
 check(provider.id===desktopRelease.provider.id&&provider.version===version,'desktop_provider_version_mismatch');
 check([provider.open,provider.resume,provider.shutdown,provider.events,provider.work,provider.insights,provider.report].every(fn=>typeof fn==='function'));
 for(const capability of provider.capabilities){
  check(names.get(capability.name)===capability.effect&&names.delete(capability.name)&&capability.inputSchema.type==='object','desktop_schema_mismatch');
 }
 check(!names.size,'desktop_capability_missing');
}

export interface DesktopPackage {
 root:string;
 version:string;
 files:readonly string[];
 digest:string;
}

// Independent replacement uses the inventory bound by the combination
// record, including the package's bundled dependencies and executable bits.
// The ordinary startup path above still checks the source-pinned package.
export async function verifyDesktopPackage({root,version,files,digest:expected}:DesktopPackage){
 const pkg=desktopRelease.provider;
 const prefix='node_modules/'+pkg.name;
 const base=resolve(root,prefix);
 check(await realpath(base)===base);
 const inventory=new Map<string,{sha256:string;executable:boolean}>();
 async function visit(name:string){
  for(const item of await readdir(resolve(root,name),{withFileTypes:true})){
   const key=name+'/'+item.name;
   if(item.isDirectory()){await visit(key);continue;}
   const path=resolve(root,key);
   check(item.isFile()&&await realpath(path)===path);
   inventory.set(key,{sha256:digest(await readFile(path)),executable:!!((await lstat(path)).mode&0o111)});
  }
 }
 await visit(prefix);
 const names=[...inventory.keys()].sort();
 check(JSON.stringify(names)===JSON.stringify([...files].sort())&&
   digest(Buffer.from(JSON.stringify(names.map(name=>[name,inventory.get(name)]))))===expected);
 const metadata=JSON.parse(await readFile(join(base,'package.json'),'utf8'));
 const entry=resolve(base,pkg.entry);
 check(metadata.name===pkg.name&&metadata.version===version&&inventory.has(prefix+'/provider/index.mjs'));
 return entry;
}
