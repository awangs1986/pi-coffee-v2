import {expect,it} from 'vitest';
import {tmpdir} from 'node:os';
import {cp,writeFile,rename,mkdir,mkdtemp,rm,symlink,readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {verifyDesktopBuild,verifyDesktopInstall,verifyDesktopAssets,desktopRelease,R16,verifyR16Install} from '../src/host/desktop-artifacts.js';

// Copies of cached packages retain their read-only mode. Replace just the
// disposable fixture inode, keeping the installed bytes and permissions intact.
async function corruptFixture(file:string,suffix:string){
 const temp=file+'.test-change';
 await writeFile(temp,Buffer.concat([await readFile(file),Buffer.from(suffix)]),{flag:'wx',mode:0o600});
 await rename(temp,file);
}

it('pins the installed R14 tree and its own file list, including the provider entry',async()=>{
 const root=await mkdtemp(join(tmpdir(),'desktopRelease-artifacts-'));
 try{
  const original=resolve('node_modules',desktopRelease.provider.name);
  await verifyDesktopBuild(process.cwd());
  await cp(original,root,{recursive:true});
  await verifyDesktopInstall(root);
  await corruptFixture(join(root,desktopRelease.provider.entry),'changed');
  await expect(verifyDesktopInstall(root)).rejects.toThrow('desktop_install_mismatch');
  await corruptFixture(join(root,'FILES.sha256'),'forged');
  await expect(verifyDesktopInstall(root)).rejects.toThrow('desktop_inventory_mismatch');
 }finally{await rm(root,{recursive:true,force:true});}
});
it('fails closed for missing and damaged Windows assets',async()=>{
 const root=await mkdtemp(join(tmpdir(),'desktopRelease-assets-'));
 try{
  await expect(verifyDesktopAssets(root)).rejects.toThrow('desktop_asset_missing');
  await writeFile(join(root,desktopRelease.assets[0].file),'wrong');
  await expect(verifyDesktopAssets(root)).rejects.toThrow('desktop_asset_mismatch');
 }finally{await rm(root,{recursive:true,force:true});}
});

it('requires an explicit clean core build and never downgrades a failed full build',async()=>{
 const root=await mkdtemp(join(tmpdir(),'desktop-core-'));
 try{
  // No provider archive, npm package or assistance payload is present.
  await expect(verifyDesktopBuild(root)).rejects.toThrow();
  await expect(verifyDesktopBuild(root,'omit')).resolves.toBeUndefined();
  await expect(verifyDesktopBuild(root,'off')).rejects.toThrow('desktop_profile_invalid');
  // A cached or damaged install cannot masquerade as a core-only tree.
  const candidate=join(root,'node_modules',R16.name);
  await mkdir(candidate,{recursive:true});
  await expect(verifyDesktopBuild(root,'omit')).rejects.toThrow('desktop_install_present');
  await rm(candidate,{recursive:true});
  await mkdir(join(root,'node_modules',desktopRelease.provider.name),{recursive:true});
  await expect(verifyDesktopBuild(root,'omit')).rejects.toThrow('desktop_install_present');
  await expect(verifyDesktopBuild(root)).rejects.toThrow();
 }finally{await rm(root,{recursive:true,force:true});}
});

async function stageR16(root:string){
 for(const file of ['package.json','package-lock.json','node_modules/'+R16.name])
  await cp(resolve(file),join(root,file),{recursive:true});
}
it('pins the source archive during a full build even when the installed R16 package is intact',async()=>{
 const root=await mkdtemp(join(tmpdir(),'desktop-source-'));
 try{
  await stageR16(root);
  for(const file of ['vendor/pi-coffee-desktop-provider-'+desktopRelease.provider.version+'.tgz',
   'node_modules/'+desktopRelease.provider.name,'vendor/'+R16.tgz])await cp(resolve(file),join(root,file),{recursive:true});
  await verifyDesktopBuild(root);
  const path=join(root,'vendor',R16.tgz),changed=await readFile(path);
  changed[0]^=1;
  await writeFile(path,changed);
  await expect(verifyDesktopBuild(root)).rejects.toThrow('desktop_package_invalid');
 }finally{await rm(root,{recursive:true,force:true});}
});
it('rejects R16 package shadowing, lock drift and modified installed code before loading it',async()=>{
 const root=await mkdtemp(join(tmpdir(),'desktop-candidate-'));
 const assets=join(root,'assets'),prefix='node_modules/'+R16.name;
 try{
  await mkdir(assets);
  await stageR16(root);
  // An empty assets folder cannot be accepted, even with a valid provider.
  await expect(verifyR16Install(root,assets)).rejects.toThrow('desktop_asset_mismatch');
  const shadow=join(root,'dist/src/host',prefix);
  await mkdir(shadow,{recursive:true});
  await expect(verifyR16Install(root,assets)).rejects.toThrow('desktop_install_mismatch');
  await rm(shadow,{recursive:true});
  const lock=JSON.parse(await readFile(join(root,'package-lock.json'),'utf8'));
  lock.packages[prefix].integrity='forged';
  await writeFile(join(root,'package-lock.json'),JSON.stringify(lock));
  await expect(verifyR16Install(root,assets)).rejects.toThrow('desktop_lock_mismatch');
  await cp(resolve('package-lock.json'),join(root,'package-lock.json'));
  const entry=join(root,prefix,R16.entry);
  await corruptFixture(entry,'changed');
  await expect(verifyR16Install(root,assets)).rejects.toThrow('desktop_install_mismatch');
  await rm(entry);
  await symlink(resolve(prefix,R16.entry),entry);
  await expect(verifyR16Install(root,assets)).rejects.toThrow('desktop_install_mismatch');
 }finally{await rm(root,{recursive:true,force:true});}
});

const candidateAssets=process.env.PI_COFFEE_R16_TEST_ASSETS;
it.runIf(candidateAssets)('admits a staged Host without vendor only with the intact full-288282a delivery',async()=>{
 const root=await mkdtemp(join(tmpdir(),'desktop-pair-')),copy=join(root,'assets');
 try{
  await stageR16(root);
  await cp(candidateAssets!,copy,{recursive:true});
  await verifyR16Install(root,copy);
  const archive=join(copy,R16.tgz),corrupt=await readFile(archive);
  corrupt[0]^=1;
  await writeFile(archive,corrupt);
  await expect(verifyR16Install(root,copy)).rejects.toThrow('desktop_package_invalid');
  await cp(join(candidateAssets!,R16.tgz),archive);
  const manifest=join(copy,'pins.json'),original=await readFile(manifest);
  const changed=Buffer.from(original);changed[0]^=1;
  await writeFile(manifest,changed);
  await expect(verifyR16Install(root,copy)).rejects.toThrow('desktop_asset_mismatch');
  await writeFile(manifest,original);
  await mkdir(join(copy,'old'));
  await expect(verifyR16Install(root,copy)).rejects.toThrow('desktop_asset_mismatch');
  await rm(join(copy,'old'),{recursive:true});
  const zip=join(copy,R16.zip);
  await rm(zip);await symlink(join(candidateAssets!,R16.zip),zip);
  await expect(verifyR16Install(root,copy)).rejects.toThrow('desktop_install_mismatch');
 }finally{await rm(root,{recursive:true,force:true});}
});
