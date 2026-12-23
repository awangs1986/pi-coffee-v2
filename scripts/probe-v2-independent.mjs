// Compile a test-only entry into private copies of the installed application.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cp,mkdir,mkdtemp,readFile,readdir,rename,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {transform} from 'esbuild';

const id='x-work-probe';
const root=await mkdtemp(resolve('.scratch-independent-'));
async function fingerprint(dir){
  const hash=createHash('sha256');
  for(const file of (await readdir(dir,{recursive:true,withFileTypes:true})).filter(f=>f.isFile())
    .map(f=>join(f.parentPath,f.name).slice(dir.length+1)).sort()){
    if(!file.startsWith('plugin/agents/'+id+'/'))hash.update(file).update(await readFile(join(dir,file)));
  }
  return hash.digest('hex');
}
async function run(tree,mode,disabled=''){
  const {stdout}=await promisify(execFile)(process.execPath,[resolve('test/fixtures/v2-client.mjs'),mode],{
    cwd:tree,timeout:60000,env:{PATH:process.env.PATH,HOME:root,PI_OFFLINE:'1',V2_ACK_CONTROL:process.env.V2_ACK_CONTROL,PI_COFFEE_DISABLED_AGENTS:disabled}
  });
  process.stdout.write(stdout);
}
try{
  const tree=join(root,'app');
  await cp('dist',tree,{recursive:true});
  const before=await fingerprint(tree);
  await run(tree,'baseline');
  const entry=join(tree,'plugin/agents',id);
  await mkdir(entry);
  const source=await readFile('test/fixtures/v2-independent.ts','utf8');
  await writeFile(join(entry,'index.ts'),source);
  const {code}=await transform(source,{loader:'ts',format:'esm'});
  await writeFile(join(entry,'index.js'),code);
  await run(tree,'mismatch');
  await run(tree,'work-only');
  await run(tree,'scopes');
  await run(tree,'chat');
  // Host paths are durable. Restore each snapshot at its original absolute path.
  const state=join(root,'chat');
  const snapshot=join(root,'snapshot');
  await rename(state,snapshot);
  for(const mode of ['disabled','removed']){
    await cp(snapshot,state,{recursive:true});
    const parked=join(root,'parked');
    if(mode==='removed')await rename(entry,parked);
    await run(tree,mode,mode==='disabled'?id:'');
    if(mode==='removed')await rename(parked,entry);
    await run(tree,'restored');
    await rename(state,join(root,mode+'-result'));
  }
  // This fixture upgrade changes only the test plugin. Both builds resolve the
  // same read-only dependency tree, identified by its installed npm lock.
  const lock=await readFile('node_modules/.package-lock.json');
  const candidate=join(root,'candidate');
  await cp(tree,candidate,{recursive:true});
  const upgraded=source.replace("name:'Independent'","name:'Independent V2'");
  const candidateEntry=join(candidate,'plugin/agents',id);
  await writeFile(join(candidateEntry,'index.ts'),upgraded);
  await writeFile(join(candidateEntry,'index.js'),(await transform(upgraded,{loader:'ts',format:'esm'})).code);
  assert.equal(await fingerprint(candidate),before);
  await cp(snapshot,state,{recursive:true});
  await run(candidate,'upgraded');
  await rename(state,join(root,'upgraded-result'));
  await cp(snapshot,state,{recursive:true});
  assert.deepEqual(await readFile('node_modules/.package-lock.json'),lock);
  await run(tree,'rollback');
  assert.equal(await readFile(join(entry,'index.ts'),'utf8'),source);
  console.log('G2 restored original build, lock, task, native binding and display checkpoint');
  await run(tree,'no-defaults','pi,codex');
  assert.equal(await fingerprint(tree),before);
  console.log('X1 core unchanged, six builtins retained');
}finally{await rm(root,{recursive:true,force:true});}
