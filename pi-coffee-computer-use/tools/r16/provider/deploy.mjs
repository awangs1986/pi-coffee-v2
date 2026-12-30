import {createHash,randomBytes} from 'node:crypto';
import {lstat,readFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {release} from './contract.mjs';
import {validDestination} from './transfer.mjs';

const sha=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const version=release.assistant,file='computer-use-'+version+'.zip';

// Only trusted pins, sizes and generated staging IDs enter these fixed
// programs. Paths, ZIP data, window names and credentials never enter argv.
function bootstrap(shell,pins,body){
 const source=`$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$hash='${pins.hash}'
$manifest='${pins.manifest}'
if(![Environment]::Is64BitProcess){exit 11}
$parent=Join-Path $env:LOCALAPPDATA 'ComputerUse'
$base=Join-Path $parent 'windows'
$dest=Join-Path $base ('${version}-'+$hash.Substring(0,16))
foreach($p in @($parent,$base)){
 [void][IO.Directory]::CreateDirectory($p)
 if([IO.File]::GetAttributes($p) -band 1024){exit 12}
}
function Valid($dir){
 try{
  if(![IO.Directory]::Exists($dir) -or ([IO.File]::GetAttributes($dir) -band 1024)){return $false}
  $m=Join-Path $dir 'files.json'
  if((Get-FileHash -LiteralPath $m).Hash -ne $manifest){return $false}
  $map=[IO.File]::ReadAllText($m)|ConvertFrom-Json
  $count=0
  foreach($item in (Get-ChildItem -LiteralPath $dir -Force -Recurse)){
   if($item.Attributes -band 1024){return $false}
   if(!$item.PSIsContainer){$count++}
  }
  foreach($k in $map.PSObject.Properties){
   $f=Join-Path $dir $k.Name
   if((Get-FileHash -LiteralPath $f).Hash -ne $k.Value){return $false}
   $count--
  }
  return $count -eq 1
 }catch{return $false}
}
${body}`;
 const command=shell+' -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -EncodedCommand '+
   Buffer.from(source.replace(/^ +/gm,''),'utf16le').toString('base64');
 if(command.length>8000)throw Error('bootstrap_too_large');
 return command;
}

// Verify in a unique staging directory before publishing. Preserve a
// nonconforming prior directory for investigation without executing it.
const receive=`
$out=[IO.File]::Open($zip,'CreateNew','Write','None')
try{[Console]::OpenStandardInput().CopyTo($out)}finally{$out.Dispose()}
`;
const install=`
$stage=Join-Path $base ([guid]::NewGuid().ToString('N'))
$old=$stage+'.previous'
try{
 if((Get-FileHash -LiteralPath $zip).Hash -ne $hash){exit 13}
 Add-Type -AssemblyName System.IO.Compression.FileSystem
 [IO.Compression.ZipFile]::ExtractToDirectory($zip,$stage)
 if(!(Valid $stage)){exit 14}
 if(!(Valid $dest)){
  if([IO.Directory]::Exists($dest)){[IO.Directory]::Move($dest,$old)}
  try{[IO.Directory]::Move($stage,$dest)}
  catch{
   if([IO.Directory]::Exists($old) -and ![IO.Directory]::Exists($dest)){[IO.Directory]::Move($old,$dest)}
   throw
  }
 }
 if(!(Valid $dest)){exit 14}
 [Console]::WriteLine('ready')
}finally{
 [IO.File]::Delete($zip)
 if([IO.Directory]::Exists($stage)){[IO.Directory]::Delete($stage,$true)}
}`;

// Never interpolate a path supplied by the remote shell into the launch
// command. Only these two fixed names may be selected, before any upload.
async function interpreter(execute){
 for(const name of ['powershell.exe','pwsh.exe']){
  const {code}=await execute('where.exe /q '+name);
  if(code===0)return name;
  if(code!==1)throw Error(code===255?'desktop_ssh_failed':'shell_probe_failed');
 }
 throw Error('powershell_unavailable');
}

export async function prepareWindows({execute,assets,signal,valid,context,transfer={}}){
 let pins;
 try{pins=JSON.parse(await readFile(new URL('./pins.json',import.meta.url),{encoding:'utf8',signal}))}
 catch{signal?.throwIfAborted();throw Error('invalid_release')}
 if(!sha(pins?.hash)||!sha(pins.manifest)||pins.file!==file||pins.version!==version)
  throw Error('invalid_release');
 if(release.profile!=='development'&&(pins.profile!==release.profile||pins.buildId!==release.buildId||
    pins.driverVersion!==release.driver||pins.protocol!==release.protocol))
  throw Error('invalid_release');
 async function run(command,input){
  signal?.throwIfAborted();
  const result=await execute(command,input);
  signal?.throwIfAborted();
  return result;
 }
 const shell=await interpreter(run);
 async function send(script,input){
  const {code,stdout}=await run(bootstrap(shell,pins,script),input);
  if(code!==0)throw Error(({11:'unsupported_architecture',12:'deployment_directory_not_private',
   13:'desktop_hash_mismatch',14:'desktop_package_invalid',255:'desktop_ssh_failed'})[code]??'deployment_failed');
  return stdout.trim();
 }
 const state=await send("if(Valid $dest){[Console]::WriteLine('ready')}else{[Console]::WriteLine('need')}");
 const deployment={cached:state==='ready',deviceHash:pins.hash,bytes:0};
 if(state==='need'){
  if(typeof assets!=='string'||!isAbsolute(assets))throw Error('deployment_asset_missing');
  const archive=join(assets,file);
  const info=await lstat(archive).catch(()=>null);
  if(!info?.isFile())throw Error('deployment_asset_missing');
  if(info.size<=0||info.size>256*1024*1024)throw Error('deployment_asset_mismatch');
  const bytes=await readFile(archive,{signal}).catch(()=>{
   signal?.throwIfAborted();
   throw Error('deployment_asset_missing');
  });
  if(createHash('sha256').update(bytes).digest('hex')!==pins.hash)throw Error('deployment_asset_mismatch');
  const metadata={size:bytes.length,sha256:pins.hash};
  async function report(method,state){
   try{await transfer.onAttempt?.({method,state,...metadata})}catch{}
  }
  function stage(id=randomBytes(16).toString('hex')){
   return "$zip=Join-Path $base '"+id+".zip'\n";
  }
  async function verified(path,parts=0){
   const result=await send(path+`for($i=0;$i -lt ${parts};$i++){[IO.File]::Delete($zip+'.'+$i)}
if([IO.File]::Exists($zip) -and !([IO.File]::GetAttributes($zip) -band 1024) -and (Get-Item -LiteralPath $zip).Length -eq ${bytes.length} -and (Get-FileHash -LiteralPath $zip).Hash -eq $hash){[Console]::WriteLine('ready')}
else{[IO.File]::Delete($zip);[Console]::WriteLine('failed')}`);
   if(result!=='ready'&&result!=='failed')throw Error('desktop_package_probe_failed');
   return result==='ready';
  }
  // A failed data channel may have delivered the whole ZIP. The following
  // probe must still succeed on the original SSH binding before proceeding.
  function interrupted(error){
   if(!['desktop_ssh_failed','deployment_failed'].includes(error.message))throw error;
  }
  let uploaded;
  const timeout=transfer.timeoutMs??180000;
  if(!Number.isInteger(timeout)||timeout<1||timeout>2147483647)throw Error('invalid_transfer_timeout');
  for(const method of ['localSend','scp']){
   if(typeof transfer[method]!=='function'){report(method,'unavailable');continue}
   const id=randomBytes(16).toString('hex'),path=stage(id);
   const destination=await send(path+`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::WriteLine($zip)`);
   if(!validDestination(destination)||!destination.endsWith('\\'+id+'.zip'))throw Error('desktop_package_probe_failed');
   if(!await valid())throw Error('binding_changed');
   const stopped=Promise.withResolvers(),limit=new AbortController();
   const uploadSignal=AbortSignal.any([signal,limit.signal]);
   const deadline=setTimeout(()=>limit.abort(),timeout);
   uploadSignal.addEventListener('abort',stopped.resolve,{once:true});
   try{
    const request={context,signal:uploadSignal,source:archive,destination,...metadata};
    await Promise.race([stopped.promise,transfer[method](request)]);
   }catch{
    // The remote digest, not the uploader's reply, determines success.
   }finally{clearTimeout(deadline);uploadSignal.removeEventListener('abort',stopped.resolve)}
   if(!await valid())throw Error('binding_changed');
   if(await verified(path)){
    uploaded=path;
    report(method,'verified');
    break;
   }
   report(method,'failed');
  }
  if(!uploaded){
   const path=stage();
   await send(path+receive,bytes).catch(interrupted);
   if(await verified(path)){uploaded=path;report('stream','verified')}
   else report('stream','failed');
  }
  if(!uploaded){
   const path=stage(),size=1024*1024,count=Math.ceil(bytes.length/size);
   try{
    for(let i=0;i<count;i++){
     const input=bytes.subarray(i*size,(i+1)*size).toString('base64')+'\n';
     await send(path+`$part=[Convert]::FromBase64String([Console]::In.ReadToEnd())
$out=[IO.File]::Open($zip+'.${i}','CreateNew','Write','None')
try{$out.Write($part,0,$part.Length)}finally{$out.Dispose()}`,Buffer.from(input,'ascii'));
    }
    await send(path+`$out=[IO.File]::Open($zip,'CreateNew','Write','None')
try{
 for($i=0;$i -lt ${count};$i++){
  $in=[IO.File]::OpenRead($zip+'.'+$i)
  try{$in.CopyTo($out)}finally{$in.Dispose()}
 }
}finally{$out.Dispose()}`);
   }catch(error){interrupted(error)}
   if(!await verified(path,count)){
    report('chunks','failed');
    throw Error('desktop_transfer_failed');
   }
   report('chunks','verified');
   uploaded=path;
  }
  if(await send(uploaded+install)!=='ready')throw Error('deployment_failed');
  deployment.bytes=bytes.length;
 }else if(state!=='ready')throw Error('desktop_package_probe_failed');
 const relay=`if(!(Valid $dest)){exit 14}
& (Join-Path $dest 'relay.ps1')`;
 return {command:bootstrap(shell,pins,relay),cliCommand:bootstrap(shell,pins,relay+' -Once'),deployment};
}
