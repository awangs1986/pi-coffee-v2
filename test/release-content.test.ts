import {expect,it} from 'vitest';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,writeFile,readFile,lstat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

const run=promisify(execFile);
const cli=resolve('scripts/release-content.mjs');
async function project(root:string,version:string){
 const cwd=join(root,version);
 await mkdir(cwd);
 const env={...process.env,COFFEE_CONTENT_ROOT:join(root,'cache'),HOME:root};
 await writeFile(join(cwd,'package.json'),JSON.stringify({name:'fixture',version}));
 await writeFile(join(cwd,'package-lock.json'),JSON.stringify({name:'fixture',version,lockfileVersion:3,packages:{'':{name:'fixture',version}}}));
 return {cwd,env,prepare:async()=>JSON.parse((await run(process.execPath,[cli,'prepare','offline'],{cwd,env})).stdout)};
}

it.runIf(process.platform==='linux')('prepares two clean versions from one locked installation without giving either a READY',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-content-'));
 try{
  const one=await project(root,'2.1.3'),two=await project(root,'2.1.4');
  const first=await one.prepare();
  expect(first).toMatchObject({component:'install',reused:false});
  const second=await two.prepare();
  expect(second).toMatchObject({reused:true,digest:first.digest,inputs:first.inputs,installed:false});
  expect(second).not.toHaveProperty('status');
  expect((await lstat(join(two.cwd,'node_modules'))).isDirectory()).toBe(true);
  expect(await readFile(join(two.cwd,'package.json'),'utf8')).toContain('2.1.4');
 }finally{await rm(root,{recursive:true,force:true});}
},15000);

it.runIf(process.platform==='linux').each([0o400,0o600])('rejects a damaged object before projection, and invalidates a changed lock (mode %i)',async mode=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-content-'));
 try{
  const first=await project(root,'2.1.3'),second=await project(root,'2.1.4'),third=await project(root,'2.1.5');
  const result=await first.prepare();
  const object=join(root,'cache','install-'+result.key+'-'+result.digest);
  // In the read-only case the inventory check must independently catch tampering.
  await writeFile(join(object,'node_modules','extra'),'damaged',{mode,flag:'wx'});
  await expect(second.prepare()).rejects.toThrow('damaged');
  await expect(lstat(join(second.cwd,'node_modules'))).rejects.toMatchObject({code:'ENOENT'});
  const lock=join(third.cwd,'package-lock.json');
  await writeFile(lock,JSON.stringify({...JSON.parse(await readFile(lock,'utf8')),requires:true}));
  expect(await third.prepare()).toMatchObject({installed:true,reason:'locked-inputs-changed'});
 }finally{await rm(root,{recursive:true,force:true});}
},15000);

it.runIf(process.platform==='linux')('caches browser vendor output against the actual build recipe and locked install',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-content-'));
 try{
  const one=await project(root,'2.1.3'),two=await project(root,'2.1.4');
  for(const p of [one,two]){
   await mkdir(join(p.cwd,'scripts'));
   await writeFile(join(p.cwd,'scripts','vendor-diffs.js'),'fixture');
   await writeFile(join(p.cwd,'scripts','build-vendor.mjs'),`
    import {mkdir,writeFile} from 'node:fs/promises';
    await mkdir('public/vendor',{recursive:true});
    await writeFile('public/vendor/main.js','ready');
    await writeFile('built','1');
   `);
   await p.prepare();
  }
  const build=async(p:typeof one)=>JSON.parse((await run(process.execPath,[cli,'vendor'],p)).stdout);
  const first=await build(one);
  const second=await build(two);
  expect(second).toMatchObject({digest:first.digest,reused:true});
  expect(await readFile(join(two.cwd,'public/vendor/main.js'),'utf8')).toEqual('ready');
  await expect(lstat(join(two.cwd,'built'))).rejects.toMatchObject({code:'ENOENT'});
 }finally{await rm(root,{recursive:true,force:true});}
},15000);

it.runIf(process.platform==='linux')('reconstructs the exact archived release on the receiver without requesting unchanged payloads',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-content-'));
 try{
  const inbox=join(root,'inbox');
  const stage=async(letter:string)=>{
   const sha=letter.repeat(40),dir=join(root,letter),output=join(dir,'output'),host=join(dir,'stage/packages',sha+'-host');
   await mkdir(output,{recursive:true});
   await mkdir(join(host,'node_modules'),{recursive:true});
   await mkdir(join(dir,'stage/recovery'),{recursive:true});
   await writeFile(join(host,'node_modules','big'),Buffer.alloc(256*1024,1));
   await writeFile(join(host,'app'),letter);
   await writeFile(join(host,'release.json'),JSON.stringify({sourceCommit:sha,role:'host'}));
   await run(process.execPath,[cli,'pack',dir,output]);
   await run('tar',['-czf',join(output,'proof.tgz'),'stage-index.json'],{cwd:dir});
   await writeFile(join(output,'verified-summary.json'),JSON.stringify({commit:sha}));
   await writeFile(join(output,'verified.tgz'),'fixture');
   const hashes=(await run('sha256sum',['verified-summary.json','verified.tgz','proof.tgz','release.tar.gz'],{cwd:output})).stdout;
   await writeFile(join(output,'SHA256SUMS'),hashes);
   const pin=(await run('sha256sum',[join(output,'SHA256SUMS')])).stdout.slice(0,64);
   const deliver=async()=>JSON.parse((await run(process.execPath,[cli,'deliver',dir,inbox,pin])).stdout);
   return {deliver,sha,host,output,target:join(inbox,sha,'stage/packages',sha+'-host')};
  };
  const a=await stage('a'),b=await stage('b');
  await mkdir(inbox,{mode:0o700});
  const {acquireFileLease}=await import('../dist/src/host/linux-file-lease.js');
  const lease=acquireFileLease(join(inbox,'.busy'),'exclusive')!;
  try{await expect(a.deliver()).rejects.toThrow();}finally{lease.release();}
  const authority=await lstat(join(inbox,'.busy'));
  const first=await a.deliver();
  expect((await lstat(join(inbox,'.busy'))).ino).toBe(authority.ino);
  expect(first.uploadedBytes).toBeGreaterThan(256*1024);
  await rm(join(b.host,'node_modules','big'));
  const second=await b.deliver();
  expect(second).toMatchObject({commit:b.sha,dependencyBytes:0});
  expect(second.uploadedBytes).toBeLessThan(first.uploadedBytes);
  const blob=await lstat(join(a.target,'node_modules/big'));
  expect(blob.mode & 0o222).toBe(0);
  expect((await lstat(join(b.target,'node_modules/big'))).ino).toBe(blob.ino);
  expect(await readFile(join(a.target,'app'),'utf8')).toBe('a');
  expect(await readFile(join(b.target,'app'),'utf8')).toBe('b');
  await run('sha256sum',['--strict','-c','SHA256SUMS'],{cwd:join(inbox,b.sha,'output')});
  const c=await stage('c');
  await writeFile(join(c.host,'app'),'corrupted');
  await expect(c.deliver()).rejects.toThrow();
  await expect(lstat(c.target)).rejects.toMatchObject({code:'ENOENT'});
 }finally{await rm(root,{recursive:true,force:true});}
},20000);

it.runIf(process.platform==='linux')('refuses to issue a stage index when the archive writer exits by signal',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-content-'));
 try{
  const out=join(root,'output'),interrupt=join(root,'interrupt.mjs');
  await mkdir(out);
  await mkdir(join(root,'stage/packages'),{recursive:true});
  await mkdir(join(root,'stage/recovery'));
  // Larger than a pipe buffer, so the writer cannot finish before the signal.
  await writeFile(join(root,'stage/packages/body'),Buffer.alloc(2*1024*1024));
  await writeFile(interrupt,`
   import childProcess from 'node:child_process';
   import {syncBuiltinESMExports} from 'node:module';
   const launch=childProcess.spawn;
   childProcess.spawn=(program,...args)=>{
    const child=launch(program,...args);
    if(program==='/usr/bin/tar')child.kill('SIGTERM');
    return child;
   };
   syncBuiltinESMExports();
  `);
  await expect(run(process.execPath,['--import',interrupt,cli,'pack',root,out])).rejects.toThrow('Release archive failed');
  await expect(lstat(join(root,'stage-index.json'))).rejects.toMatchObject({code:'ENOENT'});
 }finally{await rm(root,{recursive:true,force:true});}
});

it.runIf(process.platform==='linux')('reclaims the build cache after its owner exits in the middle of preparation',async()=>{
 const {spawn}=await import('node:child_process');
 const {once}=await import('node:events');
 const root=await mkdtemp(join(tmpdir(),'build-lease-'));
 try{
  const first=await project(root,'2.1.3'),next=await project(root,'2.1.4');
  const code=`
   import {cachedBuild} from './scripts/lib/release-content.mjs';
   await cachedBuild(process.argv[1],'install',['node_modules'],()=>new Promise(()=>{
    process.once('disconnect',()=>process.exit(1));
    process.send('holding');
   }));
  `;
  const child=spawn(process.execPath,['--input-type=module','-e',code,first.cwd],{
   env:first.env,timeout:12000,stdio:['ignore','ignore','inherit','ipc']});
  const exit=once(child,'exit');
  try{
   expect(await Promise.race([once(child,'message'),exit])).toContain('holding');
   await expect(next.prepare()).rejects.toThrow();
   await expect(lstat(join(next.cwd,'node_modules'))).rejects.toMatchObject({code:'ENOENT'});
  }finally{
   if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
   await exit;
  }
  expect(child.signalCode).toBe('SIGKILL');
  expect(await next.prepare()).toMatchObject({installed:true,reused:false});
 }finally{await rm(root,{recursive:true,force:true});}
},20000);
