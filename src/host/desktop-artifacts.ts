import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,readFile,realpath,readdir} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {WindowsProvider} from '@pi-coffee/desktop-provider';

// Pin the external delivery independently of the copy inside node_modules.
export const desktopRelease={
  "release": "R14.1",
  "provider": {
    "name": "@pi-coffee/desktop-provider",
    "version": "0.13.1",
    "id": "desktop-runner",
    "node": ">=22.19",
    "format": "ESM",
    "bytes": 395389,
    "sha256": "304e87a2da4c8baae0d3a332f5aa1041ea93f0d1a5564af7b10262bede2105af",
    "npmIntegrity": "sha512-MLxV/TpMkTPWhx5IM+kLdH/jPRO0POEXtyaCauQWSvEqi1TBB/nUxLRQM45bwAmiLkuyokGBEmt4lzmZQ1EVBw==",
    "inventorySha256": "92247a845a48a803e31ace520e1cd38397d68acf570a8a71e3f33c164c37da06",
    "inventoryEntries": 110,
    "entry": "./provider/index.mjs",
    "declarations": "./provider/index.d.mts",
    "bundledDependencies": {
      "ws": "8.21.3"
    }
  },
  "assets": [
    {
      "file": "coffee-093.zip",
      "version": "0.9.3",
      "bytes": 62711178,
      "sha256": "de5337f11c24efd5e4e081e752d2f6029fcd51d051f38e0dbb921c12bfcbb1fa"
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
   item?.version===pkg.version&&item?.integrity===pkg.npmIntegrity&&item?.resolved==='https://raw.githubusercontent.com/awangs1986/pi-coffee-v2/v2.0.2/'+name&&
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
export function verifyDesktopContract(provider:WindowsProvider){
 const names=new Map([['desktop.status','read'],['desktop.inspect','observe'],['desktop.run','write']]);
 check(provider.id===desktopRelease.provider.id&&provider.version===desktopRelease.provider.version,'desktop_provider_version_mismatch');
 check([provider.open,provider.resume,provider.shutdown,provider.events,provider.work,provider.insights,provider.report].every(fn=>typeof fn==='function'));
 for(const capability of provider.capabilities){
  check(names.get(capability.name)===capability.effect&&names.delete(capability.name)&&capability.inputSchema.type==='object','desktop_schema_mismatch');
 }
 check(!names.size,'desktop_capability_missing');
}
