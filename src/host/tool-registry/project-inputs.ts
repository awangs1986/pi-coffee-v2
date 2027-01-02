import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {mkdir,mkdtemp,open,realpath,rm,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {RunnerOperation,RunnerResult} from '../runner-ssh.js';

export interface RunnerEndpoint {
 windows:boolean;
 runner:{workdir:string;run:(operation:RunnerOperation,current?:()=>Promise<boolean>)=>Promise<RunnerResult>};
}
export type ProjectSource=RunnerEndpoint&{valid:()=>Promise<boolean>};
interface ProjectRequest {
 workspace:string; source?:ProjectSource; target:RunnerEndpoint;
 inputs:string[]; signal:AbortSignal; operationId:string;
 equivalent?:{commit:string;inputsDigest:string};
}
const limit=8*1024*1024;
const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const invalid=()=>Error('invalid_project_inputs');
const failed=()=>Error('project_transfer_failed');
const command=promisify(execFile);

// Distinguish a failed pre-dispatch proof from a dropped SSH response.
export class ProjectSourceUnavailable extends Error {
 constructor(){super('project_connection_unavailable');}
}
export class UnverifiedEnvironment extends Error {
 constructor(){super('equivalence_unverified');}
}
function publication(target:RunnerEndpoint,source?:ProjectSource):RunnerEndpoint{
 if(!source)return target;
 const current=async()=>{
  if(!await source.valid().catch(()=>false))throw new ProjectSourceUnavailable();
  return true;
 };
 return {...target,runner:{...target.runner,run:async op=>{
  await current();
  return target.runner.run(op,current);
 }}};
}

function component(part:string){
 return /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(part)&&!/[. ]$/.test(part)&&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);
}
function fileList(values:string[]){
 if(!Array.isArray(values)||values.length<1||values.length>32)throw invalid();
 const names=new Set<string>();
 for(const name of values){
  if(typeof name!=='string'||!name||name.length>220||name.normalize('NFC')!==name||
    name.split('/').some(part=>!component(part)||Buffer.byteLength(part)>255||
     /(?:credential|password|secret|private.key|id_(?:rsa|ed25519|dsa|ecdsa)|^(?:node_modules|auth|accounts|runners|cookies?|sessions?|tokens?|keychain|apikeys?|ssh_config)(?:\.|$)|\.(?:pem|key|pfx|p12|jks|keystore|env|kdbx|ppk|sqlite|db)$)/i.test(part)))
   throw invalid();
  const key=name.toUpperCase();
  for(const prior of names)if(key===prior||key.startsWith(prior+'/')||prior.startsWith(key+'/'))throw invalid();
  names.add(key);
 }
 return [...values].sort();
}

// Do not accept globbing, shell syntax, aliases or a filesystem root as
// an SSHME project path. Transfer paths use OpenSSH's slash spelling.
function remoteDirectory(value:string,windows:boolean){
 if(typeof value!=='string'||value.length>1024)throw invalid();
 const dir=(windows?value.replaceAll('\\','/'):value).replace(/\/$/,'');
 if(windows?!/^[a-z]:\//i.test(dir):!dir.startsWith('/'))throw invalid();
 if(!dir.slice(windows?3:1).split('/').every(part=>component(part)))throw invalid();
 return dir;
}

function checkContent(data:Buffer){
 if(data.includes(0))throw invalid();
 let text:string;
 try{text=new TextDecoder('utf-8',{fatal:true}).decode(data);}catch{throw invalid();}
 if(/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-|xai-|oc_sk_|AKIA)[a-zA-Z0-9_-]{12,}|\bBearer\s+[a-zA-Z0-9=_.+/-]{8,}|\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:]+:[^\s/]+@/i.test(text)||
    /(?:password|passwd|passphrase|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|authorization|secret|token|密码|密钥|口令)["']?\s*[:=]\s*(?:["'`][^"'`\r\n]+["'`]|[^\s"'`,;]{6,})/i.test(text))throw invalid();
}

async function readSource(path:string,signal:AbortSignal){
 if(await realpath(path)!==path)throw invalid();
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  if(process.platform==='linux'&&await realpath('/proc/self/fd/'+file.fd)!==path)throw invalid();
  const stat=await file.stat();
  if(!stat.isFile()||stat.nlink!==1||stat.size>limit)throw invalid();
  // Bounded reads even if another process appends continuously.
  const data=Buffer.alloc(stat.size);
  let offset=0;
  while(offset<data.length){
   signal.throwIfAborted();
   const {bytesRead}=await file.read(data,offset,data.length-offset,offset);
   if(!bytesRead)throw invalid();
   offset+=bytesRead;
  }
  const after=await file.stat();
  if(after.size!==offset||stat.ctimeMs!==after.ctimeMs||stat.mtimeMs!==after.mtimeMs)throw invalid();
  checkContent(data);
  return {data,hash:sha(data),executable:!!(stat.mode&0o111)};
 }finally{await file.close();}
}

// These responses are consumed only by the path/digest validators below.
// A user command (including the staged command) never enters this set.
const transfers=new WeakSet<RunnerOperation>();
export function isProjectTransfer(op:RunnerOperation){return transfers.has(op);}
async function run(endpoint:RunnerEndpoint,op:RunnerOperation){
 op.signal?.throwIfAborted();
 transfers.add(op);
 try{
  const result=await endpoint.runner.run(op);
  if(result.code!==0)throw failed();
  return result.stdout.trim();
 }finally{transfers.delete(op);}
}
function execute(endpoint:RunnerEndpoint,command:string,signal:AbortSignal){
 return run(endpoint,{kind:'exec',workdir:'login',environment:endpoint.windows?'windows':undefined,command,signal});
}

const checksum=`coffee_sum(){
 if command -v sha256sum >/dev/null 2>&1; then s=$(sha256sum < "$1") || return 1
 else s=$(shasum -a 256 < "$1") || return 1; fi
 printf '%s' "\${s%% *}"
}
`;
const windowsCheck=`function Require-Plain($path){
 $f=Get-Item -LiteralPath $path -Force
 while($null -ne $f){
  if($f.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'unsafe input'}
  if($f -is [IO.DirectoryInfo]){$f=$f.Parent}else{$f=$f.Directory}
 }
}
function File-Sum($path){(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()}
`;

// A temporary test may borrow only the read side of an existing personal
// project. Only pull() can mint these operations, bound to one exact reader.
const sourceReads=new WeakMap<RunnerOperation,RunnerEndpoint>();
export function consumeProjectRead(source:RunnerEndpoint,op:RunnerOperation){
 if(sourceReads.get(op)!==source)return false;
 sourceReads.delete(op);
 return true;
}
async function sourceRead(source:RunnerEndpoint,op:RunnerOperation){
 Object.freeze(op);
 sourceReads.set(op,source);
 try{return await run(source,op);}
 finally{sourceReads.delete(op);}
}

async function pull(source:RunnerEndpoint,name:string,local:string,signal:AbortSignal){
 const root=remoteDirectory(source.runner.workdir,source.windows);
 const path=root+'/'+name;
 const inspect=source.windows?windowsCheck+`$p='${path}'
Require-Plain $p
$f=Get-Item -LiteralPath $p -Force
if($f.PSIsContainer -or $f.LinkType -eq 'HardLink' -or $f.Length -gt ${limit}){throw 'unsafe input'}
Write-Output ("{0} {1} 0" -f (File-Sum $p),$f.Length)`:
  checksum+`p='${path}'
[ -f "$p" ] && [ ! -L "$p" ] && [ "$(cd -P '${dirname(path)}' && pwd -P)" = '${dirname(path)}' ] || exit 1
links=$(stat -c %h "$p" 2>/dev/null || stat -f %l "$p") || exit 1
[ "$links" = 1 ] || exit 1
size=$(wc -c < "$p") || exit 1
[ "$size" -le ${limit} ] || exit 1
x=0; if [ -x "$p" ]; then x=1; fi
printf '%s %s %s\\n' "$(coffee_sum "$p")" "$size" "$x"`;
 const result=await sourceRead(source,{kind:'exec',workdir:'login',environment:source.windows?'windows':undefined,command:inspect,signal});
 const match=/^([a-f0-9]{64})\s+(\d{1,9}) ([01])$/.exec(result);
 if(!match||Number(match[2])>limit)throw failed();
 await sourceRead(source,{kind:'download',singleFile:true,remote:path,local,signal});
 const snapshot=await readSource(local,signal);
 if(snapshot.hash!==match[1]||snapshot.data.length!==Number(match[2]))throw failed();
 return {...snapshot,executable:match[3]==='1'};
}

// Remote shells see only the random operation directory, fixed commands
// and digests. All source bytes travel over the single-file transfer path.
function commands(windows:boolean,id:string,owner:string,digest:string,archive:string){
 const base=windows?`$b=Join-Path $env:LOCALAPPDATA '${id}'
`:`b="$HOME/${id}"
`;
 const create=windows?base+`$null=New-Item -ItemType Directory -Path $b -ErrorAction Stop
[IO.File]::WriteAllText((Join-Path $b 'owner'),'${owner}')
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Write-Output $b`:base+`umask 077
[ -n "$HOME" ] && [ "$(cd -P "$HOME" && pwd -P)" = "$HOME" ] || exit 1
mkdir "$b" && printf '%s' '${owner}' >"$b/owner" && printf '%s\\n' "$b"`;
 const guard=windows?base+windowsCheck+`Require-Plain (Join-Path $b 'owner')
if([IO.File]::ReadAllText((Join-Path $b 'owner')) -cne '${owner}'){throw 'wrong project'}
$t=Join-Path $b 'tree'
$m=Join-Path $b 'manifest'
`:base+`[ ! -L "$b" ] && [ -d "$b" ] && [ "$(cd -P "$b" && pwd -P)" = "$b" ] &&
 [ -f "$b/owner" ] && [ ! -L "$b/owner" ] && [ "$(cat "$b/owner")" = '${owner}' ] || exit 1
t="$b/tree"
m="$b/manifest"
`;
 const verify=windows?`Require-Plain $m
if((File-Sum $m) -cne '${digest}'){throw 'manifest'}
foreach($line in [IO.File]::ReadAllLines($m)){
 $pair=$line.Split([char]9)
 $p=Join-Path $t $pair[1]
 Require-Plain $p
 if((File-Sum $p) -cne $pair[0]){throw 'checksum'}
}
`:`[ ! -L "$m" ] && [ -f "$m" ] && [ "$(coffee_sum "$m")" = '${digest}' ] || exit 1
while IFS="$(printf '\\t')" read -r hash name; do
 p="$t/$name"
 [ -f "$p" ] && [ ! -L "$p" ] && [ "$(cd -P "$(dirname "$p")" && pwd -P)" = "$(dirname "$p")" ] &&
 [ "$(coffee_sum "$p")" = "$hash" ] || exit 1
done <"$m"
`;
 const unpack=windows?guard+`$a=Join-Path $b 'payload.tar'
Require-Plain $a
if((File-Sum $a) -cne '${archive}'){throw 'checksum'}
$null=New-Item -ItemType Directory -Path $t -ErrorAction Stop
& "$env:SystemRoot\\System32\\tar.exe" -xf $a -C $t
if($LASTEXITCODE -ne 0){throw 'unpack'}
[IO.File]::Move((Join-Path $t '.coffee-manifest'),$m)
[IO.File]::Delete($a)
`+verify+`Write-Output '${digest}'`:
  guard+checksum+`umask 077
unset TAR_OPTIONS
[ -f "$b/payload.tar" ] && [ ! -L "$b/payload.tar" ] && [ "$(coffee_sum "$b/payload.tar")" = '${archive}' ] || exit 1
mkdir "$t" && tar -xf "$b/payload.tar" -C "$t" && mv "$t/.coffee-manifest" "$m" && rm "$b/payload.tar" || exit 1
`+verify+`printf '%s\\n' '${digest}'`;
 const prefix=windows?guard+verify+`Set-Location -LiteralPath $t -ErrorAction Stop
`:guard+checksum+verify+`cd -P "$t" || exit 1
`;
 // Refuse a replaced root or marker. Never follow links produced by tests.
 const cleanup=windows?guard+`function Remove-Owned($path){
 foreach($f in Get-ChildItem -LiteralPath $path -Force){
  if(!$f.PSIsContainer){[IO.File]::Delete($f.FullName)}
  elseif($f.Attributes -band [IO.FileAttributes]::ReparsePoint){[IO.Directory]::Delete($f.FullName)}
  else{Remove-Owned $f.FullName}
 }
 [IO.Directory]::Delete($path)
}
Remove-Owned $b`:guard+`find "$b" -xdev -depth -delete`;
 return {create,unpack,prefix,cleanup};
}

// A busy-machine substitution needs fresh evidence from the actual source.
// Only regular inputs included in the attested manifest may be dirty.
async function checkCheckout(workspace:string,source:ProjectSource|undefined,files:string[],commit:string,signal:AbortSignal){
 const git=async(...args:string[])=>{
  const flags=['--no-optional-locks','-c','core.fsmonitor=false','-c','core.quotePath=false'];
  if(source){
   const dir=remoteDirectory(source.runner.workdir,source.windows);
   return sourceRead(source,{kind:'exec',workdir:'login',environment:source.windows?'windows':undefined,signal,
    command:"git -C '"+dir+"' "+[...flags,...args].join(' ')});
  }
  const {stdout}=await command('/usr/bin/git',[...flags,...args],{cwd:workspace,signal,timeout:10000,
   env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});
  return stdout.trim();
 };
 try{
  if(await git('rev-parse','--verify','HEAD')!==commit)throw new UnverifiedEnvironment();
  const status=await git('status','--porcelain=v1','--no-renames','--untracked-files=all');
  for(const line of status?status.split(/\r?\n/):[]){
   const match=/^([AM? ]{1,2}) (.+)$/.exec(line);
   if(!match||!files.includes(match[2]))throw new UnverifiedEnvironment();
  }
 }catch{throw new UnverifiedEnvironment();}
}
export async function stageProjectInputs({workspace,source,target,inputs,signal,operationId,equivalent}:ProjectRequest):
 Promise<{command:(cmd:string)=>string;run:RunnerEndpoint['runner']['run'];digest:string;cleanup:()=>Promise<void>}>{
 signal.throwIfAborted();
 const files=fileList(inputs);
 if(!source&&(!isAbsolute(workspace)||resolve(workspace)!==await realpath(workspace).catch(()=>undefined)))throw invalid();
 const spool=await mkdtemp(join(tmpdir(),'coffee-inputs-'));
 const tree=join(spool,'tree'),packet=join(spool,'payload.tar');
 let cleanup:(()=>Promise<void>)|undefined;
 try{
  await mkdir(tree,{mode:0o700});
  let bytes=0,manifest='';
  for(const name of files){
   signal.throwIfAborted();
   const snapshot=source?await pull(source,name,join(spool,'pull-'+randomUUID()),signal):
    await readSource(join(workspace,name),signal);
   bytes+=snapshot.data.length;
   if(bytes>32*1024*1024)throw invalid();
   const dest=join(tree,name);
   await mkdir(dirname(dest),{recursive:true,mode:0o700});
   await writeFile(dest,snapshot.data,{flag:'wx',mode:snapshot.executable?0o700:0o600});
   manifest+=snapshot.hash+'\t'+name+'\n';
  }
  const digest=sha(manifest);
  if(equivalent){
   if(equivalent.inputsDigest!==digest)throw new UnverifiedEnvironment();
   await checkCheckout(workspace,source,files,equivalent.commit,signal);
  }
  await writeFile(join(tree,'.coffee-manifest'),manifest,{flag:'wx',mode:0o600});
  // Only private, already-checked copies enter tar. No workspace glob,
  // source symlink, Git data, ambient TAR_OPTIONS or project command.
  await command('/usr/bin/tar',['--numeric-owner','--owner=0','--group=0','-cf',packet,'-C',tree,'--','.coffee-manifest',...files],
   {env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'},signal,timeout:30000});
  const handle=await open(packet,'r');
  const hash=createHash('sha256');
  try{for await(const chunk of handle.createReadStream({autoClose:false}))hash.update(chunk);}
  finally{await handle.close();}
  const id='coffee-input-'+sha(operationId).slice(0,16)+'-'+randomUUID();
  const scripts=commands(target.windows,id,randomUUID(),digest,hash.digest('hex'));
  const checked=publication(target,source);
  const raw=await execute(checked,scripts.create,signal);
  let closed:Promise<void>|undefined;
  cleanup=()=>closed??=execute(target,scripts.cleanup,AbortSignal.timeout(15000)).then(()=>{});
  const root=remoteDirectory(raw,target.windows);
  if(!root.endsWith('/'+id))throw failed();
  await run(checked,{kind:'upload',local:packet,remote:root+'/payload.tar',singleFile:true,signal});
  if(await execute(checked,scripts.unpack,signal)!==digest)throw failed();
  if(equivalent){
   await checkCheckout(workspace,source,files,equivalent.commit,signal);
   for(const name of files){
    const current=source?await pull(source,name,join(spool,'verify-'+randomUUID()),signal):
     await readSource(join(workspace,name),signal);
    if(!manifest.includes(current.hash+'\t'+name+'\n'))throw new UnverifiedEnvironment();
   }
  }
  signal.throwIfAborted();
  return {digest,cleanup,run:checked.runner.run,command:cmd=>{
   signal.throwIfAborted();
   if(closed||!cmd.trim()||cmd.includes('\0'))throw invalid();
   return scripts.prefix+cmd;
  }};
 }catch(error){
  if(cleanup)await cleanup().catch(()=>{});
  if(signal.aborted)signal.throwIfAborted();
  if(error instanceof ProjectSourceUnavailable||error instanceof UnverifiedEnvironment)throw error;
  throw error instanceof Error&&error.message==='invalid_project_inputs'?invalid():failed();
 }finally{await rm(spool,{recursive:true,force:true});}
}
