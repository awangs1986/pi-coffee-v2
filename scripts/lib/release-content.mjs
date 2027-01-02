// Optional, private Linux runner cache. No publication or verification authority.
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {once} from 'node:events';
import {open,lstat,mkdir,readFile,readdir,realpath,rename,rm} from 'node:fs/promises';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stageTree,sha256} from './artifacts.mjs';

const exec=promisify(execFile);
const hash=value=>sha256(JSON.stringify(value));
const present=file=>lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
const fileHash=async file=>sha256(await readFile(file));
const extensions='plugin/agents/pi/extensions';

export async function contentRoot(root){
 if(process.platform!=='linux'||!root||resolve(root)!==root)throw Error('Absolute private Linux content directory required');
 await mkdir(root,{recursive:true,mode:0o700});
 const stat=await lstat(root);
 if(!stat.isDirectory()||stat.uid!==process.getuid()||stat.mode&0o077||await realpath(root)!==root)
  throw Error('Unsafe content directory');
 return root;
}

async function inputs(repo){
 const pkg=JSON.parse(await readFile(join(repo,'package.json')));
 const lock=JSON.parse(await readFile(join(repo,'package-lock.json')));
 // Only the project's version fields change during bump-version. No dependency
 // fields, workspace versions, integrity pins or package scripts are stripped.
 if(pkg.version!==lock.version||pkg.version!==lock.packages?.['']?.version)throw Error('Dependency metadata mismatch');
 delete pkg.version;delete lock.version;if(lock.packages?.[''])delete lock.packages[''].version;
 const paths=['.npmrc',...Object.keys(lock.packages??{}).flatMap(k=>
  /^plugin\/agents\/pi\/extensions\/[\w.-]+$/.test(k)?[k+'/package.json']:[])];
 for(const row of Object.values(lock.packages??{})){
  if(!row.resolved?.startsWith('file:'))continue;
  if(!/^file:vendor\/[\w.-]+\.tgz$/.test(row.resolved))throw Error('Unbounded local dependency');
  paths.push(row.resolved.slice(5));
 }
 const files={};
 for(const path of paths)files[path]=await present(join(repo,path))?await fileHash(join(repo,path)):null;
 const npm=(await exec('which',['npm'])).stdout.trim();
 const config=(await exec('npm',['config','get','omit','include','install-strategy','legacy-peer-deps','ignore-scripts','bin-links','install-links','cpu','os','libc'],{cwd:repo})).stdout;
 return {platform:process.platform,arch:process.arch,libc:process.report.getReport().header.glibcVersionRuntime,
  node:process.version,runtime:await fileHash(process.execPath),npm:(await exec('npm',['--version'])).stdout.trim(),
  toolchain:hash([await fileHash(npm),config,await fileHash(fileURLToPath(import.meta.url))]),
  locked:hash(lock),package:hash(pkg),files:hash(files)};
}

// GNU tar includes modes, names, empty directories, relative symlinks and bytes.
// Normalizing link counts and timestamps keeps the digest independent of readers.
async function inventory(dir){
 const tar=spawn('tar',['--hard-dereference','--sort=name','--mtime=@0','--owner=0','--group=0','--numeric-owner','-cf','-','.'],
  {cwd:dir,env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},stdio:['ignore','pipe','inherit']});
 const digest=createHash('sha256');
 return new Promise((ok,fail)=>{
  tar.stdout.on('data',chunk=>digest.update(chunk));tar.on('error',fail);
  tar.on('close',code=>code===0?ok(digest.digest('hex')):fail(Error('Content changed while reading')));
 });
}
async function project(source,target,paths,share){
 for(const name of paths){
  const from=join(source,name),to=join(target,name);
  if(!await present(from))continue;
  if(!(await lstat(from)).isDirectory()||await realpath(from)!==from||await present(to))throw Error('Fresh content destination required');
  await mkdir(dirname(to),{recursive:true});
  if(await realpath(dirname(to))!==dirname(to))throw Error('Redirected content destination');
  if(share)stageTree(source,target,name);
  else await exec('cp',['-a','--',from,to]);

 }
}

export async function cachedBuild(repo,component,paths,build,extra={}){
 const start=Date.now(),root=await contentRoot(process.env.COFFEE_CONTENT_ROOT);
 const facts={...await inputs(repo),...extra},key=hash(facts),prefix=component+'-'+key+'-';
 // This runs before dist and the native addon exist. Use the runner's
 // flock on an inherited descriptor, retained here until the build ends.
 const path=join(root,'.busy');
 const lock=await open(path,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
 try{
  const st=await lock.stat(),named=await lstat(path);
  if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||st.mode&0o077||
     named.dev!==st.dev||named.ino!==st.ino)throw Error('Unsafe cache lease');
  const child=spawn('/usr/bin/flock',['-n','3'],{stdio:['ignore','ignore','ignore',lock.fd]});
  const [code]=await once(child,'close');
  if(code!==0)throw Error('Build cache busy');
  const names=await readdir(root);
  const matches=names.filter(name=>name.startsWith(prefix));
  if(matches.length>1)throw Error('Ambiguous cached component');
  let digest,reason;
  const reused=matches.length===1;
  if(reused){
   digest=matches[0].slice(prefix.length);
   const source=join(root,matches[0]);
   if(!/^[a-f0-9]{64}$/.test(digest)||await realpath(source)!==source||!(await lstat(source)).isDirectory()||
      (await exec('find',[source,'-type','f','-perm','/222','-print','-quit'])).stdout||await inventory(source)!==digest)
    throw Error('Cached component damaged');
   await project(source,repo,paths,true);
   reason='locked-inputs-and-output-match';
  }else{
   reason=names.some(name=>name.startsWith(component+'-'))?'locked-inputs-changed':'empty';
   await build();
   const pending=join(root,'.pending-'+randomUUID());
   await mkdir(pending);
   try{
    for(const name of paths){
     const path=join(repo,name);
     if(await present(path))await exec('find',[path,'-type','f','-exec','chmod','a-w','--','{}','+']);
    }
    await project(repo,pending,paths,false);
    digest=await inventory(pending);
    const total=Number((await exec('du',['-sb','--',root])).stdout.split('\t')[0]);
    if(total<=6*1024**3&&names.length<=16)await rename(pending,join(root,prefix+digest));
    else reason='capacity-no-admission';
   }finally{await rm(pending,{recursive:true,force:true});}
  }
  return {component,key,inputs:facts,digest,reason,reused,elapsedMs:Date.now()-start};
 }finally{await lock.close();}
}

export async function prepareDependencies(repo,mode){
 if(!['offline','prefer-offline'].includes(mode))throw Error('Unsupported npm mode');
 const paths=['node_modules'];
 const dirs=join(repo,extensions);
 if(await present(dirs))for(const name of await readdir(dirs))paths.push(join(extensions,name,'node_modules'));
 for(const name of paths)if(await present(join(repo,name)))throw Error('Fresh install required');
 const result=await cachedBuild(repo,'install',paths,async()=>{
  await exec('npm',['ci','--'+mode,'--ignore-scripts','--no-audit','--no-fund'],{cwd:repo});
  await mkdir(join(repo,'node_modules'),{recursive:true});
 });
 return {...result,installed:!result.reused};
}

export async function vendorBuild(repo){
 const started=Date.now();
 const files=['scripts/build-vendor.mjs','scripts/vendor-diffs.js'];
 const recipe=await Promise.all(files.map(path=>fileHash(join(repo,path))));
 if(process.env.ESBUILD_BINARY_PATH)throw Error('External esbuild is not a pinned vendor input');
 const installed=await inventory(join(repo,'node_modules'));
 // The build owns this gitignored output, as in build-vendor itself.
 await rm(join(repo,'public/vendor'),{recursive:true,force:true});
 const result=await cachedBuild(repo,'vendor',['public/vendor'],async()=>{
  await exec(process.execPath,[files[0]],{cwd:repo});
 },{recipe:hash(recipe),installed});
 return {...result,elapsedMs:Date.now()-started};
}

export async function releaseContent(repo,metadata,dependencies){
 const {platform,arch,runtime,node,toolchain,locked}=await inputs(repo);
 return {platform,arch,runtime,node,toolchain,locked,lock:metadata['package-lock.json'],dependencies:hash(dependencies)};
}
