import {expect,it} from 'vitest';
import {tmpdir} from 'node:os';
import {cp,writeFile,appendFile,mkdtemp,rm} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {verifyDesktopInstall,verifyDesktopAssets,verifyDesktopSource,desktopRelease} from '../src/host/desktop-artifacts.js';

it('pins the installed R14 tree and its own file list, including the provider entry',async()=>{
 const root=await mkdtemp(join(tmpdir(),'desktopRelease-artifacts-'));
 try{
  const original=resolve('node_modules',desktopRelease.provider.name);
  await verifyDesktopSource(process.cwd());
  await cp(original,root,{recursive:true});
  await verifyDesktopInstall(root);
  await appendFile(join(root,desktopRelease.provider.entry),'changed');
  await expect(verifyDesktopInstall(root)).rejects.toThrow('desktop_install_mismatch');
  await appendFile(join(root,'FILES.sha256'),'forged');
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
