import {randomBytes} from 'node:crypto';

export type StartEvidence={
 phase:'workdir'|'wsl'|'command'|'transport'|'authentication'|'connection'|'inputs';
 businessStarted:'not_started'|'started'|'unknown';
 directory?:'existing'|'prepared'|'failed'|'login'|'staged';
 reason?:string;
};

const sh=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'";
const failures=['drive_unavailable','access_denied','not_directory','create_failed','enter_failed',
 'wsl_mapping_failed','wsl_start_failed','inputs_failed'] as const;

// Only the launcher emits this per-invocation prefix, before exposing stdout
// to the payload. Never use translated shell error text or test output to
// decide whether it is safe to run a command again.
export function runnerStart(dir:string,staged=false){
 const tag='coffee-'+randomBytes(16).toString('hex')+':';
 const shell=(value:string)=>`printf '%s\\n' '${tag}${value}'`;
 const windows=(value:string)=>`[Console]::Out.WriteLine('${tag}${value}')`;
 const reject=(value:string)=>`{ ${shell(value)}; exit 73; }`;
 function posix(){
  if(!dir)return '';
  return `(
   d=${sh(dir)}
   if [ -d "$d" ]; then exit 0; fi
   if [ -e "$d" ] || [ -L "$d" ]; then exit 2; fi
   mkdir -p -- "$d" && [ -d "$d" ] && exit 3
   parent=$(dirname -- "$d")
   while [ "$parent" != / ] && [ ! -e "$parent" ]; do parent=$(dirname -- "$parent"); done
   [ -d "$parent" ] || exit 2
   [ -w "$parent" ] && [ -x "$parent" ] || exit 4
   exit 5
  )
  case $? in
   0) ${shell('existing')} ;;
   2) ${reject('not_directory')} ;;
   3) ${shell('prepared')} ;;
   4) ${reject('access_denied')} ;;
   *) ${reject('create_failed')} ;;
  esac
  cd -- ${sh(dir)} || ${reject('enter_failed')}
`;
 }
 function powershell(){
  if(!dir)return '';
  // PowerShell also treats typographic apostrophes as delimiters.
  // Carry the path as data so every directory name survives the parser.
  return `& {
 $d=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${Buffer.from(dir,'utf16le').toString('base64')}'))
 $why='enter_failed'
 try {
  $state='existing'
  if(![IO.Directory]::Exists($d)){
   if([IO.File]::Exists($d)){ ${windows('not_directory')}; exit 73 }
   $why='create_failed'
   $null=[IO.Directory]::CreateDirectory($d)
   $state='prepared'
  }
  $why='enter_failed'
  Set-Location -LiteralPath $d -ErrorAction Stop
  [Console]::Out.WriteLine('${tag}'+$state)
 }catch{
  $e=$_.Exception.GetBaseException()
  if($e -is [UnauthorizedAccessException] -or $_.CategoryInfo.Category -eq 'PermissionDenied'){$why='access_denied'}
  elseif($e -is [IO.DriveNotFoundException] -or ($d -match '^[a-z]:' -and ![IO.Directory]::Exists([IO.Path]::GetPathRoot($d)))){$why='drive_unavailable'}
  elseif([IO.File]::Exists($d)){$why='not_directory'}
  [Console]::Out.WriteLine('${tag}'+$why)
  exit 73
 }
}
`;
 }
 function wsl(){
  if(!dir)return '';
  // Compare identities, not a guessed /mnt/<letter> path. WSL can
  // silently start in HOME when its inherited Windows cwd is unmapped.
  return `expected=$(wslpath -u ${sh(dir)}) || ${reject('wsl_mapping_failed')}
[ -n "$expected" ] && [ . -ef "$expected" ] || ${reject('wsl_mapping_failed')}
unset expected
`;
 }
 function read(stdout:string,code:number,stderr:string){
  let directory:StartEvidence['directory']=dir?undefined:staged?'staged':'login';
  let evidence:StartEvidence|undefined;
  const first=stdout.indexOf(tag);
  if(first>=0){
   let at=first, kept=stdout.slice(0,first), consumed=0;
   // WSL can print its startup notices between the Windows directory
   // marker and the marker from inside the distribution.
   for(let n=0;n<2&&at>=0;n++){
    const end=stdout.indexOf('\n',at);if(end<0)break;
    const value=stdout.slice(at+tag.length,end).replace(/\r$/,'');
    if(value==='existing'||value==='prepared')directory=value;
    else if(value==='started')evidence={phase:'command',businessStarted:'started',directory};
    else if(code===73&&failures.some(reason=>reason===value)){
     const phase=value.startsWith('wsl_')?'wsl':value==='inputs_failed'?'inputs':'workdir';
     evidence={phase,businessStarted:'not_started',reason:value,directory:phase==='workdir'?'failed':directory};
    }else break;
    kept+=stdout.slice(consumed||first,at);
    consumed=end+1;
    if(evidence)break;
    at=stdout.indexOf(tag,consumed);
   }
   if(consumed)stdout=kept+stdout.slice(consumed);
  }
  if(!evidence){
   // Only SSH's own pre-session failures qualify. Exit 255 can also
   // come from the payload or a connection lost after dispatch.
   if(first<0&&(code===5&&/^Permission denied, please try again\.\s*$/.test(stderr)||[5,255].includes(code)&&/^[^\r\n]+@[^\r\n]+: Permission denied \([a-z,-]+\)\.\s*$/i.test(stderr)))
    evidence={phase:'authentication',businessStarted:'not_started',reason:'ssh_authentication_failed'};
   else if(first<0&&code===255&&/^ssh: connect to host [^\r\n]+ port \d+: (Connection refused|Network is unreachable|No route to host|Connection timed out)\s*$/i.test(stderr))
    evidence={phase:'connection',businessStarted:'not_started',reason:'runner_offline'};
   else evidence={phase:'transport',businessStarted:'unknown',reason:'remote_command_interrupted',directory};
  }
  return {stdout,execution:evidence};
 }
 return {posix,powershell,wsl,read,started:windows('started'),shellStarted:shell('started'),
  wslFailed:windows('wsl_start_failed'),inputsFailed:windows('inputs_failed'),shellInputsFailed:reject('inputs_failed')};
}
