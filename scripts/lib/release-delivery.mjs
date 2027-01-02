// Run deliver on the receiving side with a read-only runner mount. A pinned
// inventory lets us skip opening cached payloads on the source entirely.
import {execFileSync} from 'node:child_process';
import {lstatSync,readFileSync,writeFileSync,realpathSync,readdirSync,readlinkSync,
 mkdirSync,linkSync,symlinkSync,renameSync,rmSync,createWriteStream} from 'node:fs';
import {spawn} from 'node:child_process';
import {pipeline} from 'node:stream/promises';
import {createGzip} from 'node:zlib';
import {join,dirname,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {privateEntry,sha256} from './artifacts.mjs';
import {contentRoot} from './release-content.mjs';

const digest=/^[a-f0-9]{64}$/;
function check(condition,error){if(!condition)throw Error(error);}
function read(path,pin){
 check(lstatSync(path).isFile()&&realpathSync(path)===path,'Unsafe content file');
 const bytes=readFileSync(path);
 check(sha256(bytes)===pin,'Changed content file');
 return bytes;
}
const runtime=()=>sha256(JSON.stringify([process.platform,process.arch,process.version,sha256(readFileSync(process.execPath))]));
async function archive(stage,out){
 const tar=spawn('/usr/bin/tar',['--sort=name','--mtime=@0','--owner=0','--group=0','--numeric-owner',
  '--mode=u+rwX,go-rwx','--hard-dereference','-cf','-','packages','recovery'],
  {cwd:stage,env:{LC_ALL:'C'},stdio:['ignore','pipe','inherit']});
 const exit=new Promise((ok,fail)=>{
  tar.on('error',fail);
  tar.on('close',(code,signal)=>code===0&&signal===null?ok():fail(Error('Release archive failed')));
 });
 await Promise.all([exit,pipeline(tar.stdout,createGzip({level:1}),createWriteStream(join(out,'release.tar.gz'),{flags:'wx',mode:0o600}))]);
}

export async function pack(run,out){
 const start=Date.now(),stage=join(run,'stage'),files=[];
 function walk(path){
  const from=join(stage,path),stat=lstatSync(from);
  if(stat.isDirectory()){
   files.push({path,type:'dir'});
   for(const name of readdirSync(from).sort())walk(path+'/'+name);
  }else if(stat.isSymbolicLink()){
   const target=readlinkSync(from);
   check(!target.startsWith('/')&&realpathSync(from).startsWith(stage+'/'),'External package link');
   files.push({path,type:'link',target});
  }else{
   check(stat.isFile(),'Special package file');
   files.push({path,type:'file',executable:!!(stat.mode&0o111),hash:sha256(readFileSync(from))});
  }
 }
 walk('packages');walk('recovery');
 await archive(stage,out);
 const result={runtime:runtime(),packMs:Date.now()-start};
 writeFileSync(join(run,'stage-index.json'),JSON.stringify({...result,files}),{mode:0o600});
 return result;
}

function materialize(index,source,stage,objects,report){
 let used=0,count=0;
 for(const id of readdirSync(objects)){
  const stat=lstatSync(join(objects,id));
  check(stat.isFile()&&!(stat.mode&0o222),'Writable or unsafe cache entry');
  used+=stat.size;count++;
 }
 const links=[];
 for(const {path,type,hash,executable,target} of index.files){
  const output=join(stage,path);
  check(path.split('/').every(p=>p&&p!=='.'&&p!=='..')&&/^(packages|recovery)(\/|$)/.test(path)&&
   resolve(output)===output&&realpathSync(dirname(output))===dirname(output),'Unsafe package path');
  if(type==='dir'){mkdirSync(output,{mode:0o700});continue;}
  if(type==='link'){links.push({output,target});continue;}
  check(type==='file'&&digest.test(hash)&&typeof executable==='boolean','Invalid file record');
  const blob=join(objects,(executable?'x-':'r-')+hash),mode=executable?0o500:0o400;
  const prior=lstatSync(blob,{throwIfNoEntry:false});
  let body;
  if(prior){
   check(prior.isFile()&&(prior.mode&0o7777)===mode,'Unsafe cached content');
   body=read(blob,hash);
   report.reusedBytes+=body.length;
  }else{
   body=read(join(source,path),hash);
   used+=body.length;count++;
   check(used<=6*1024**3&&count<=200000,'Delivery cache at capacity');
   writeFileSync(blob,body,{flag:'wx',mode});
   report.uploadedBytes+=body.length;
   if(path.includes('/node_modules/'))report.dependencyBytes+=body.length;
  }
  if(privateEntry(path))writeFileSync(output,body,{flag:'wx',mode});
  else linkSync(blob,output);
 }
 for(const {output,target} of links){
  check(!target.startsWith('/')&&resolve(dirname(output),target).startsWith(stage+'/'),'Escaping dependency link');
  symlinkSync(target,output);
 }
 for(const {output} of links)check(realpathSync(output).startsWith(stage+'/'),'Invalid dependency link');
}

export async function deliver(run,destination,pin){
 const started=Date.now(),base=join(run,'output');
 check(digest.test(pin),'Supply a trusted inventory digest');
 const sums=read(join(base,'SHA256SUMS'),pin);
 const names=['verified-summary.json','verified.tgz','proof.tgz','release.tar.gz'];
 const lines=sums.toString().trimEnd().split('\n');
 check(lines.length===names.length&&names.every((name,i)=>lines[i].slice(64)==='  '+name&&digest.test(lines[i].slice(0,64))),'Invalid inventory');
 const receipt={uploadedBytes:sums.length,dependencyBytes:0,reusedBytes:0,inventory:pin};
 const root=await contentRoot(destination),lock=join(root,'.busy');
 const pending=join(root,'.pending-'+randomUUID()),out=join(pending,'output'),stage=join(pending,'stage');
 // The receiver can be interrupted while reconstructing an archive.
 // Keep a stable inode and let the kernel reclaim the descriptor on exit.
 const {acquireFileLease}=await import('../../dist/src/host/linux-file-lease.js');
 const lease=acquireFileLease(lock,'exclusive');
 check(lease,'Delivery busy');
 try{
  mkdirSync(pending);mkdirSync(out);mkdirSync(stage);
  writeFileSync(join(out,'SHA256SUMS'),sums,{mode:0o600});
  for(const [i,name] of names.slice(0,-1).entries()){
   const body=read(join(base,name),lines[i].slice(0,64));
   receipt.uploadedBytes+=body.length;
   writeFileSync(join(out,name),body,{mode:0o600});
  }
  const {commit}=JSON.parse(readFileSync(join(out,names[0])));
  check(/^[0-9a-f]{40}$/.test(commit)&&!lstatSync(join(root,commit),{throwIfNoEntry:false}),'Invalid or previously delivered candidate');
  const index=JSON.parse(execFileSync('/usr/bin/tar',['-xOzf',join(out,'proof.tgz'),'stage-index.json'],{maxBuffer:64*1024**2,env:{PATH:'/usr/bin:/bin'}}));
  check(index.runtime===runtime(),'Target runtime mismatch');
  const objects=await contentRoot(join(root,'.objects'));
  materialize(index,join(run,'stage'),stage,objects,receipt);
  const uploadMs=Date.now()-started;
  await archive(stage,out);
  execFileSync('/usr/bin/sha256sum',['--quiet','--strict','-c','SHA256SUMS'],{cwd:out});
  Object.assign(receipt,{commit,packMs:index.packMs,uploadMs,elapsedMs:Date.now()-started});
  writeFileSync(join(pending,'delivery.json'),JSON.stringify(receipt)+'\n',{mode:0o600});
  lease.assertHeld();
  renameSync(pending,join(root,commit));
  return receipt;
 }finally{lease.release();rmSync(pending,{recursive:true,force:true});}
}
