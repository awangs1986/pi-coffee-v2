import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,readFile,realpath,readdir} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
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
   packages[''].dependencies[pkg.name]===item.resolved&&JSON.parse(manifest).dependencies[pkg.name]===item.resolved);
}
export async function verifyDesktopInstall(root=resolve(dirname(fileURLToPath(import.meta.resolve('@pi-coffee/desktop-provider'))),'..')){
 check(resolve(await realpath(root))===resolve(root));
 const inventory=await readFile(join(root,'FILES.sha256'));
 check(digest(inventory)===desktopRelease.provider.inventorySha256,'desktop_inventory_mismatch');
 const expected=new Map(inventory.toString('utf8').trimEnd().split('\n').map(line=>[line.slice(66),line.slice(0,64)] as const));
 check(expected.size===desktopRelease.provider.inventoryEntries);
 expected.set('FILES.sha256',desktopRelease.provider.inventorySha256);
 async function visit(dir:string){
  for(const entry of await readdir(join(root,dir),{withFileTypes:true})){
   const key=dir?dir+'/'+entry.name:entry.name;
   if(entry.isDirectory()){await visit(key);continue;}
   check(entry.isFile()&&expected.has(key)&&digest(await readFile(join(root,key)))===expected.get(key),'desktop_install_mismatch');
   expected.delete(key);
  }
 }
 await visit('');
 check(!expected.size,'desktop_install_incomplete');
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
