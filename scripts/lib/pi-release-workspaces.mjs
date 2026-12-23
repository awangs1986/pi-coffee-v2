// npm links these packages outside node_modules. Keep their locations intact
// so Node and Pi resolve both compiled imports and native extension entries.
import {cp,lstat,readFile,readdir,realpath} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';

const packages=new Map([
  ['pi-coffee-harness','harness'],
  ['pi-coffee-lsp','lsp'],
  ['pi-goalplus','goalplus'],
  ['context-handoff','context-handoff']
]);
const folder='plugin/agents/pi/extensions';

export async function workspaceLink(base,key,target){
  const name=packages.get(key);
  const exe=key==='.bin/coffee-lsp'&&target==='../pi-coffee-lsp/dist/src/lsp/bin.js';
  if(!exe&&(!name||target!=='../'+folder+'/'+name))return;
  const root=resolve(base,'..',folder,exe?'lsp':name);
  const expected=exe?join(root,'dist/src/lsp/bin.js'):root;
  if(await realpath(join(base,key))!==expected)throw Error('Unexpected workspace destination');
  if(exe)return {link:target};

  // Never follow another link from inside a selected workspace. Include
  // executable bits and nested dependencies in the verification receipt.
  const files=Object.create(null);
  async function record(path){
    const file=join(root,path),info=await lstat(file);
    if(info.isDirectory()){
      for(const entry of (await readdir(file)).sort())await record(path+'/'+entry);
    }else if(info.isFile()){
      files[path]={sha256:createHash('sha256').update(await readFile(file)).digest('hex'),executable:!!(info.mode&0o111)};
    }else throw Error('Unsupported workspace entry');
  }
  const roots=['package.json','dist'];
  if(key==='pi-goalplus')roots.push('src');
  if(key==='context-handoff')roots.push('src/plugin');
  if((await readdir(root)).includes('node_modules'))roots.push('node_modules');
  for(const path of roots){
    if(await realpath(join(root,path))!==join(root,path))throw Error('Unexpected workspace path');
    await record(path);
  }
  if(JSON.parse(await readFile(join(root,'package.json'),'utf8')).name!==key)throw Error('Workspace package mismatch');
  return {link:target,roots,files};
}

export async function copyReleaseWorkspaces(source,destination,dependencies){
  for(const [key,name] of packages){
    const entry=dependencies[key];
    if(!entry?.roots)continue;
    for(const path of entry.roots){
      const relative=join(folder,name,path);
      await cp(join(source,relative),join(destination,relative),{recursive:true,verbatimSymlinks:true});
    }
  }
}
