import {createHash,randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {open,link,lstat,realpath,unlink,mkdtemp,rmdir} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,dirname,basename} from 'node:path';
import {isCredentialFileName} from '../transfer.js';
import type {Binding} from './service.js';
import {refused} from './registry.js';
import {resolveRunner,type Capability} from './runner.js';

const max=256*1024*1024;
function relative(value:string){
 return value.length<=220&&!isCredentialFileName(basename(value))&&value.split('/').every(name=>
  /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(name)&&!/[. ]$/.test(name)&&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)&&
  !/(?:credential|password|private.key|secret|\.pem$|\.pfx$)/i.test(name));
}
async function digest(path:string,snapshot?:string){
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 let copy;
 try{
  if(process.platform==='linux'&&await realpath('/proc/self/fd/'+file.fd)!==path)throw Error('unsafe_file');
  const stat=await file.stat();
  if(!stat.isFile()||stat.nlink!==1||stat.size>max)throw Error('unsafe_file');
  if(snapshot)copy=await open(snapshot,'wx',0o600);
  const hash=createHash('sha256');let size=0;
  for await(const bytes of file.createReadStream({autoClose:false})){
   size+=bytes.length;if(size>max)throw Error('oversize');
   if(copy)await copy.writeFile(bytes);
   hash.update(bytes);
  }
  if(size!==stat.size)throw Error('size_changed');
  return {bytes:size,sha256:hash.digest('hex')};
 }finally{await Promise.all([file.close(),copy?.close()]);}
}
export function transferCapability(binding:Binding):Capability{
 const property={type:'string',minLength:1,maxLength:220};
 return {
  definition:{name:'runner.transfer',providerId:'runner',entrypointId:'runner.transfer',version:1,priority:1,
   scopes:['work'],effect:'write',timeoutMs:330000,aliases:['发送构建包','传文件','回传','下载文件','上传','取回副本','文件传输','send a build','transfer files'],
   tags:['upload','download','transfer','文件','样本'],description:'Transfer a regular workspace file to or from the bound task folder. Use relative paths. Never overwrite existing files.',
   inputSchema:{type:'object',required:['direction','local','remote'],additionalProperties:false,properties:{
    direction:{type:'string',enum:['upload','download']},local:property,remote:property
   }}},
  load:async()=>({invoke:async(args,signal,operationId,active)=>{
   const local=String(args.local),remote=String(args.remote),upload=args.direction==='upload';
   if(!relative(local)||!relative(remote)||!binding.workspace)return refused('invalid_path');
   const target=await resolveRunner(binding,active);
   if(!target?.runner)return refused('target_unavailable');
   const runner=target.runner;
   const work=await realpath(binding.workspace);
   const dest=join(work,local),folder=dirname(dest);
   const stage='coffee-'+randomUUID()+'.part',tmp=join(folder,'.'+stage);
   const id=createHash('sha256').update(JSON.stringify([binding.scope,binding.task])).digest('hex').slice(0,32);
   const info={operationId,direction:args.direction,alias:target.alias,revision:target.revision.slice(0,12),purpose:target.purpose,canReplay:false};
   let phase='prepare',remoteRoot='',staged=false,started=false;
   let spool:string|undefined;
   const current=async()=>!signal.aborted&&!!await active.current?.()&&!!await target.valid?.()&&!signal.aborted;
   const guard=async()=>{if(!await current())throw Error('cancelled');};
   const files=binding.transfer?.bind({
    scope:JSON.stringify(binding.scope),task:binding.task,target:active.target,windows:target.windows,
    revision:JSON.stringify([binding.generation,binding.projectIdentity,active.owner?.projectRevision]),current,
    execute:({command,input,signal})=>runner.run({kind:'exec',workdir:'login',environment:target.windows?'windows':undefined,
     requireKnownHost:true,command,localSendInput:input,signal})
   });
   const stageBytes=async(local:string,remote:string,expected:{bytes:number;sha256:string})=>{
    await guard();
    const file={local,remote,operationId,bytes:expected.bytes,sha256:expected.sha256,signal};
    let receipt=await files?.[upload?'send':'receive'](file);
    await guard();
    if(receipt?.state==='unknown')receipt=await files!.status(operationId);
    if(receipt&&receipt.state!=='not_sent'){
     if(receipt.state!=='staged'||receipt.operationId!==operationId||receipt.bytes!==expected.bytes||
         receipt.sha256!==expected.sha256)throw Error('transfer_unknown');
     return;
    }
    await guard();
    const copy=await runner.run({kind:upload?'upload':'download',singleFile:true,local,remote,signal});
    if(copy.code!==0)throw Error('transfer_failed');
   };
   const exec=async(command:string)=>{
    await guard();
    started=true;
    const result=await runner.run({kind:'exec',workdir:'login',environment:target.windows?'windows':undefined,signal,command});
    if(result.code!==0)throw Error('transfer_failed');
    if(target.windows)return JSON.parse(result.stdout.trim());
    const [root,sha256,bytes]=result.stdout.trim().split('\n');
    if(!/^\/[\p{L}\p{N} ._/-]+$/u.test(root)||root.includes('..'))throw Error('invalid_remote_root');
    return {root,sha256,bytes:Number(bytes)};
   };
   const paths=(create=false)=>target.windows?`$base=$env:LOCALAPPDATA
foreach($part in @('PI-Coffee','transfers','${id}')){
 $base=Join-Path $base $part
 ${create?'[void][IO.Directory]::CreateDirectory($base)':''}
 if((Get-Item -LiteralPath $base -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'unsafe root'}
}
$dir=$base
foreach($part in @(${remote.split('/').slice(0,-1).map(p=>"'"+p+"'").join(',')})){
 $dir=Join-Path $dir $part
 ${create?'[void][IO.Directory]::CreateDirectory($dir)':''}
 if((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'unsafe folder'}
}
$file=Join-Path $dir '${basename(remote)}'
$tmp=Join-Path $base '${stage}'
`:`set -eu
umask 077
base="$HOME/.pi-coffee-${id}"
${create?'if [ ! -e "$base" ]; then mkdir "$base"; fi':''}
[ -d "$base" ] && [ ! -L "$base" ] || exit 1
dir="$base"
${remote.split('/').slice(0,-1).map(part=>`dir="$dir"/'${part}'
${create?'if [ ! -e "$dir" ]; then mkdir "$dir"; fi':''}
[ -d "$dir" ] && [ ! -L "$dir" ] || exit 1`).join('\n')}
file="$dir"/'${basename(remote)}'
tmp="$base"/'${stage}'
`;
   const prefix=paths();
   const posixMeasure=`[ -f "$check" ] && [ ! -L "$check" ] || exit 1
size=$(wc -c < "$check")
[ "$size" -le ${max} ] || exit 1
if command -v sha256sum >/dev/null; then sum=$(sha256sum < "$check"); else sum=$(shasum -a 256 < "$check"); fi
set -- $sum
sha="$1"
`;
   const posixOutput=`printf '%s\\n' "$base" "$sha" "$size"`;

   const measure=`
$item=Get-Item -LiteralPath $check -Force
if($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt ${max}){throw 'invalid file'}
$sha=(Get-FileHash -LiteralPath $check -Algorithm SHA256).Hash.ToLowerInvariant()
`;
   const output='@{root=$base;sha256=$sha;bytes=$item.Length}|ConvertTo-Json -Compress';
   try{
    if(await realpath(folder)!==folder)return refused('invalid_path');
    if(upload){
     if(await realpath(dest)!==dest)return refused('invalid_path');
     spool=await mkdtemp(join(tmpdir(),'coffee-transfer-'));
     const snapshot=join(spool,'payload');
     const source=await digest(dest,snapshot);
     await guard();
     const reply=await exec(paths(true)+(target.windows?"if(Test-Path -LiteralPath $file){throw 'exists'};@{root=$base}|ConvertTo-Json -Compress":'test ! -e "$file" && test ! -L "$file" && echo "$base"'));
     remoteRoot=String(reply.root).replaceAll('\\','/');
     if(target.windows&&!/^[a-z]:\/[\p{L}\p{N} _./-]+$/iu.test(remoteRoot)||remoteRoot.includes('..'))return refused('invalid_remote_root');
     phase='upload';staged=true;
     await stageBytes(snapshot,remoteRoot+'/'+stage,source);
     phase='verify';
     // Keep this operation's original hard link until the response. A
     // Windows move consumes the stage, so leave an exclusive receipt there.
     // A same-named or even byte-identical file alone is insufficient.
     const proof=randomUUID();
     const publish=target.windows?'$check=$tmp'+measure+
      `if($sha -ne '${source.sha256}' -or $item.Length -ne ${source.bytes}){throw 'checksum'}
[IO.File]::Move($tmp,$file)
$marker=[IO.File]::Open($tmp,[IO.FileMode]::CreateNew)
try{$marker.Write([Text.Encoding]::ASCII.GetBytes('${proof}'),0,36)}finally{$marker.Dispose()}
`+output:'check="$tmp"\n'+posixMeasure+`[ "$sha" = '${source.sha256}' ] && [ "$size" -eq ${source.bytes} ] || exit 1
[ ! -e "$file" ] && [ ! -L "$file" ] || exit 1
ln "$tmp" "$file"
[ "$tmp" -ef "$file" ] || exit 1
`+posixOutput;
     const check=target.windows?
      `$marker=Get-Item -LiteralPath $tmp -Force
if(($marker.Attributes -band 1024) -or $marker.Length -ne 36 -or [IO.File]::ReadAllText($tmp) -cne '${proof}'){throw 'unknown'}
$check=$file`+measure+output:
      '[ -f "$tmp" ] && [ ! -L "$tmp" ] && [ "$tmp" -ef "$file" ] || exit 1\ncheck="$file"\n'+posixMeasure+posixOutput;
     let result,reconciled=false;
     try{result=await exec(prefix+publish);}
     catch{
      result=await exec(prefix+check);
      reconciled=true;
     }
     if(String(result.root).replaceAll('\\','/')!==remoteRoot||result.sha256!==source.sha256||result.bytes!==source.bytes)
      throw Error('checksum');
     return {...info,...source,status:'verified',dispatch:'sent',stage:'published',remotePath:remoteRoot+'/'+remote,
      ...(reconciled?{reconciled:true}:{})};
    }
    const exists=await lstat(dest).then(()=>true,(e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT')throw e;return false;});
    if(exists)return refused('already_exists');
    const expected=await exec(prefix+(target.windows?'$check=$file'+measure+output:'check="$file"\n'+posixMeasure+posixOutput));
    remoteRoot=String(expected.root).replaceAll('\\','/');
    if(target.windows&&!/^[a-z]:\/[\p{L}\p{N} _./-]+$/iu.test(remoteRoot)||remoteRoot.includes('..'))return refused('invalid_remote_root');
    phase='download';staged=true;
    await stageBytes(tmp,remoteRoot+'/'+remote,expected);
    phase='verify';
    const actual=await digest(tmp);
    if(expected.sha256!==actual.sha256||expected.bytes!==actual.bytes)throw Error('checksum');
    await guard();
    if(await realpath(folder)!==folder)throw Error('unsafe_folder');
    await link(tmp,dest);
    return {...info,...actual,status:'verified',dispatch:'sent',stage:'published',remotePath:remoteRoot+'/'+remote};
   }catch(error){
    if(phase==='prepare'&&error instanceof Error&&['local_target','runner_offline','testing_policy_unknown'].includes(error.message))
     return refused(error.message);
    return {...info,status:'error',dispatch:started?'unknown':'not_sent',stage:phase,reason:'transfer_failed'};
   }finally{
    if(spool){
     await unlink(join(spool,'payload')).catch(()=>{});
     await rmdir(spool).catch(()=>{});
    }
    if(staged&&!upload)await unlink(tmp).catch(()=>{});
    if(staged&&upload&&!signal.aborted)await exec(prefix+(target.windows?'[IO.File]::Delete($tmp); "{}"':'rm -f "$tmp"; echo "$base"')).catch(()=>{});
   }
  }})
 };
}
