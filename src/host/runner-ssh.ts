import {readFileSync} from 'node:fs';
import {spawn,type ChildProcess} from 'node:child_process';
import {networkInterfaces} from 'node:os';
import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {resolve} from 'node:path';
import type {Writable} from 'node:stream';
import type {Runner} from './runners.js';
import {runnerStart,type StartEvidence} from './runner-start.js';
export type RunnerOperation=({kind:'test';environment?:'windows'|'wsl';requireKnownHost?:true}|{kind:'exec';command:string;workdir?:string;reportStart?:true;inputPrefix?:number;requireKnownHost?:true;localSendInput?:Buffer;desktopSetup?:boolean;desktopInput?:Buffer;desktopTimeoutMs?:number;checkDesktop?:boolean;environment?:'windows'|'wsl'}|{kind:'upload';local:string;requireKnownHost?:true;desktopSetup?:boolean;desktopTimeoutMs?:number;remote:string}|{kind:'download';local:string;remote:string})&{signal?:AbortSignal;singleFile?:boolean};
// Only a failed spawn of the local uploader proves zero bytes dispatched.
// Never expose the original spawn arguments, password pipe or local paths.
export class UploadNotStarted extends Error {}
export interface RunnerResult {code:number;stdout:string;stderr:string;execution?:StartEvidence;}
const sh=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'";
export function validRunnerDirectory(path:string,environment:'windows'|'posix'|'wsl'){
 if(!path||path.length>1024||/[\x00-\x1f\x7f]/.test(path))return false;
 const posix=path.startsWith('/');
 const windows=/^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(path);
 return environment==='windows'?windows:environment==='posix'?posix:posix||windows;
}
// The outer cmd resolves a PATH entry or an absolute fallback, never a bare
// executable from the working directory. Probe before sending the payload.
// An exit from the payload (even nonzero) is final, not a reason to try again.
export function windowsLauncher(script:string,desktop=false){
 return String.raw`C:\Windows\System32\cmd.exe /d /s /c "for %P in (powershell.exe pwsh.exe "%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" "%ProgramFiles%\PowerShell\7\pwsh.exe") do @for %Q in ("%~$PATH:P" "%~P") do @if not "%~Q"=="" if /i "%~Q"=="%~fQ" if exist "%~Q" ("%~Q" -NoLogo -NoProfile -NonInteractive -Command exit 0 >nul 2>&1 & if not errorlevel 1 ("%~Q" -NoLogo -NoProfile -NonInteractive ${desktop?'-ExecutionPolicy RemoteSigned ':''}-EncodedCommand ${Buffer.from(script,'utf16le').toString('base64')} & exit /b)) & exit /b 127"`;
}
function sshOptions(knownHosts:string,password:boolean,requireKnownHost:boolean){
 const options=['-F','/dev/null','-o',`UserKnownHostsFile=${knownHosts}`,'-o',requireKnownHost?'StrictHostKeyChecking=yes':'StrictHostKeyChecking=accept-new','-o','ConnectTimeout=10','-o','ConnectionAttempts=1','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=2','-o','ForwardAgent=no','-o','ClearAllForwardings=yes','-o',`BatchMode=${password?'no':'yes'}`,'-o','NumberOfPasswordPrompts=1'];
 if(password)options.push('-o','PreferredAuthentications=password,keyboard-interactive');
 return options;
}
export function runnerInvocation(runner:Runner,knownHosts:string,operation:RunnerOperation,password:boolean){
 const options=sshOptions(knownHosts,password,'requireKnownHost' in operation&&operation.requireKnownHost===true);
 if(operation.kind==='upload'||operation.kind==='download'){
  if(!operation.remote||/[\x00-\x1f\x7f]/.test(operation.remote)||! /^(?:\/|[a-zA-Z]:[\\/])/.test(operation.remote))throw new Error('Use an absolute remote transfer path');
  const remote=`${runner.username}@${runner.host.includes(':')?'['+runner.host+']':runner.host}:${operation.remote}`;
  const local=resolve(operation.local);
  return {program:'scp',args:[...options,'-P',String(runner.port),...(operation.singleFile?[]:['-r']),'--',...(operation.kind==='upload'?[local,remote]:[remote,local])]};
 }
 const useWsl=operation.environment==='wsl';
 if(useWsl&&runner.platform!=='windows')throw new Error('WSL execution requires a Windows SSH computer');
 const command=operation.kind==='test' ? (runner.platform==='windows'&&!useWsl?"Write-Output 'coffee-runner-ready'":"printf '%s\\n' coffee-runner-ready") : operation.command;
 if(!command||command.length>65536||command.includes('\0'))throw new Error('Invalid remote command');
 // Probes, file transport and staged inputs own their location. A Work
 // command can also explicitly choose the same account's login directory.
 const op=operation.kind==='exec'?operation:undefined;
 const offset=op?.inputPrefix??0;
 const explicit=op?.workdir&&op.workdir!=='configured'&&op.workdir!=='login'?op.workdir:undefined;
 if(explicit&&!validRunnerDirectory(explicit,useWsl?'wsl':runner.platform==='windows'?'windows':'posix'))
  throw Error('Invalid remote working directory');
 const dir=op&&!offset&&!op.desktopSetup&&!op.localSendInput&&op.workdir!=='login'?explicit??runner.workdir:'';
 const wslPath=useWsl&&!!explicit?.startsWith('/');
 const launch=op&&(dir||offset||useWsl||op.reportStart)?runnerStart(dir,!!offset):undefined;
 const guard=command.slice(0,offset),body=command.slice(offset);
 const args=[...options,'-p',String(runner.port),'-l',runner.username,'--',runner.host];
 if(runner.platform!=='windows'){
  const start=launch?launch.posix()+(guard?`trap ${sh(launch.shellInputsFailed)} 0\n${guard}\ntrap - 0\n`:'')+launch.shellStarted+'\n':'';
  args.push('sh -lc '+sh(start+body));
  return {program:'ssh',args,launch};
 }
 let script="$ErrorActionPreference='Stop'; "+(wslPath?'':launch?.powershell()??'');
 if(useWsl){
  // The launch marker belongs inside the selected distribution, after
  // validating its real cwd. A successful wsl.exe spawn is not enough.
  const prefix=launch?(wslPath?launch.posix():launch.wsl())+launch.shellStarted+'\n':'';
  const bytes=Buffer.from(prefix+body+'\n','utf8').toString('base64');
  script+=`$p=New-Object System.Diagnostics.Process; $p.StartInfo.FileName='wsl.exe'; $p.StartInfo.Arguments='--exec sh'; $p.StartInfo.UseShellExecute=$false; $p.StartInfo.WorkingDirectory=(Get-Location).ProviderPath; $p.StartInfo.RedirectStandardInput=$true; try { if (-not $p.Start()) { throw 'Unable to start WSL' } } catch { ${launch?.wslFailed??'throw'}; exit 73 }; $bytes=[Convert]::FromBase64String('${bytes}'); $p.StandardInput.BaseStream.Write($bytes,0,$bytes.Length); $p.StandardInput.BaseStream.Close(); $p.WaitForExit(); exit $p.ExitCode`;
 }else{
  if(guard&&launch)script+=`try {\n${guard}\n} catch { ${launch.inputsFailed}; exit 73 }\n`;
  script+=`${launch?launch.started+'; ':''}& { ${body}\n}; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (-not $?) { exit 1 }`;
 }
 let remote=windowsLauncher(script);
 // cmd.exe truncates long encoded commands. For ordinary commands only,
 // send the complete script as UTF-8 on the otherwise unused input pipe.
 let scriptInput:Buffer|undefined;
 if(remote.length>8000&&op&&!op.localSendInput&&!op.desktopInput&&!op.desktopSetup){
  scriptInput=Buffer.from(script,'utf8');
  remote=windowsLauncher(`$ErrorActionPreference='Stop'; $r=[IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.Encoding]::UTF8); $s=$r.ReadToEnd(); if($s.Length -ne ${script.length}){throw 'Incomplete runner input'}; & ([ScriptBlock]::Create($s))`);
 }
 args.push(remote);
 return {program:'ssh',args,launch,scriptInput};
}
// Resolve at dispatch and use the checked number for SSH/SCP, including
// every staging step. Inventory and tool discovery perform no DNS lookup.
type SshRoute=Pick<Runner,'host'|'username'|'port'>;
const addresses=new WeakMap<SshRoute,Promise<string>>();
export type TestDestination={row:Runner;current:()=>Promise<boolean>};
// lookup() can return a literal IPv6 input unchanged. Compare canonical
// addresses, including the interface list, before handing a number to SSH.
const canonical=(ip:string)=>ip.includes(':')?new URL('http://['+ip.split('%',1)[0]+']/').hostname.slice(1,-1):ip;
// Public Web and Host routes may resolve to a proxy or a second machine
// absent from the interface list. Compare every configured address with
// the actual pinned destination, even when the user selected a DNS alias.
async function productionAddress(host:string,address:string){
 const normalize=(name:string)=>name.trim().toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'');
 try{
  const names=new Set<string>();
  for(const value of [process.env.PI_COFFEE_PUBLIC_URL,process.env.PI_COFFEE_HOST_URL]){
   if(value?.trim())names.add(normalize(new URL(value).hostname));
  }
  for(const value of [process.env.PI_COFFEE_WEB_BIND,process.env.PI_COFFEE_HOST_BIND]){
   if(value?.trim())names.add(normalize(value));
  }
  for(const name of names){
   if(name===normalize(host))return true;
   if(isIP(name)){
    if(canonical(name)===address)return true;
    continue;
   }
   if(!name)throw Error();
   const entries=await lookup(name,{all:true});
   if(!entries.length)throw Error();
   if(entries.some(entry=>canonical(entry.address)===address))return true;
  }
  return false;
 }catch{throw Error('testing_policy_unknown');}
}
export async function testAddress(row:SshRoute){
 let selected=addresses.get(row);
 if(!selected){
  selected=lookup(row.host).then(r=>r.address,()=>{throw Error('runner_offline');});
  addresses.set(row,selected);
 }
 const address=canonical(await selected);
 const local=Object.values(networkInterfaces()).flat().some(entry=>entry&&canonical(entry.address)===address);
 if(local||address==='::'||address==='::1'||address==='0.0.0.0'||address.startsWith('127.')||address.startsWith('::ffff:')||
    await productionAddress(row.host,address))
  throw Error('local_target');
 return address;
}
// Only required for recovery alongside an unresolved dispatch. Compare
// every DNS answer, since a second alias can share a non-primary address.
// An unresolved name cannot establish a separate destination.
export async function independentAddress(host:string,pending:Set<string>,pinned?:string){
 const addressesOf=async(name:string)=>{
  const values=isIP(name)?[canonical(name)]:
   (await lookup(name,{all:true})).map(entry=>canonical(entry.address));
  if(!values.length||values.some(ip=>ip.startsWith('::ffff:')))throw Error('receipt_unavailable');
  return values;
 };
 const addresses=await addressesOf(host);
 if(pinned&&!addresses.includes(pinned))throw Error('receipt_unavailable');
 for(const name of pending){
  if((await addressesOf(name)).some(address=>addresses.includes(address)))throw Error('reconcile_required');
 }
 return pinned??addresses[0];
}
function pinHostKey(args:string[],runner:SshRoute,address:string){
 // A configured hostname keeps its original known_hosts key after pinning.
 if(address!==runner.host)args.unshift('-o','HostKeyAlias='+(runner.port===22?runner.host:'['+runner.host+']:'+runner.port));
}
// Provider commands already include their Windows executable and quoting.
// Pass them verbatim on a non-PTY connection with the runner's host key.
export async function desktopSshArgs(runner:SshRoute,knownHosts:string,password:boolean,command:string){
 const address=await testAddress(runner);
 const args=sshOptions(knownHosts,password,true);
 pinHostKey(args,runner,address);
 return [...args,'-T','-p',String(runner.port),'-l',runner.username,'--',address,command];
}
export function killRunnerChild(child:ChildProcess){
 // sshpass starts SSH in a new session. Include descendants before killing the wrapper.
 const descendants=(pid:number):number[]=>{try{return readFileSync(`/proc/${pid}/task/${pid}/children`,'utf8').trim().split(/\s+/).filter(Boolean).map(Number).flatMap(id=>[...descendants(id),id]);}catch{return [];}};
 if(child.pid)for(const pid of [...descendants(child.pid),child.pid]){try{process.kill(pid,'SIGKILL');}catch{}}
 try{if(process.platform!=='win32'&&child.pid)process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}catch{}
}
export async function runRunner(runner:Runner,password:string|undefined,knownHosts:string,operation:RunnerOperation,testTarget?:TestDestination):Promise<RunnerResult>{
 operation.signal?.throwIfAborted();
 const address=testTarget?await testAddress(testTarget.row):runner.host;
 if(testTarget&&(testTarget.row.host!==runner.host||!await testTarget.current()))throw Error('target_changed');
 operation.signal?.throwIfAborted();
 const invocation=runnerInvocation({...runner,host:address},knownHosts,operation,Boolean(password));
 pinHostKey(invocation.args,runner,address);
 const grant=operation.kind==='exec'?operation.localSendInput:undefined;
 if(grant&&(operation.kind!=='exec'||!operation.requireKnownHost||operation.desktopInput||operation.desktopSetup||
    operation.environment==='wsl'||grant.length>16384))throw Error('Invalid LocalSend grant');
 const scriptInput='scriptInput' in invocation?invocation.scriptInput:undefined;
 const input=operation.kind==='exec'?grant??operation.desktopInput??scriptInput:undefined;
 if(input&&!scriptInput&&!grant&&(operation.kind!=='exec'||!operation.desktopSetup||runner.platform!=='windows'||operation.environment!=='windows'||
    input.length>4*1024*1024))throw Error('Invalid desktop package stream');
 const setupTimeout='desktopSetup' in operation&&operation.desktopSetup
   ? Math.min(45000,Math.max(1,operation.desktopTimeoutMs??45000)):600000;
 return new Promise((resolve,reject)=>{
  const child=spawn(password?'sshpass':invocation.program,password?['-d','3',invocation.program,...invocation.args]:invocation.args,{detached:process.platform!=='win32',stdio:[input?'pipe':'ignore','pipe','pipe',password?'pipe':'ignore']});
  let stdout='',stderr='',size=0,failure:string|undefined;
  const fail=(message:string)=>{
   if(failure)return;
   failure=message;killRunnerChild(child);child.stdout?.destroy();child.stderr?.destroy();clearTimeout(timer);
   const launch='launch' in invocation?invocation.launch:undefined;
   const start=operation.kind==='exec'&&operation.reportStart&&launch?.read(stdout,255,stderr);
   if(start&&start.execution.businessStarted==='started'){
    resolve({code:255,stdout:'',stderr:'',execution:start.execution});return;
   }
   reject(new Error(message));
  };
  const timer=setTimeout(()=>{fail('Remote operation timed out');},operation.kind==='test'||operation.kind==='exec'&&operation.checkDesktop?20000:setupTimeout);
  const cancel=()=>fail('Remote operation interrupted');
  operation.signal?.addEventListener('abort',cancel,{once:true});
  child.once('close',()=>operation.signal?.removeEventListener('abort',cancel));
  const collect=(chunk:Buffer,out:boolean)=>{size+=chunk.length;if(size>1024*1024){fail('Remote output exceeded 1 MiB');return;}if(out)stdout+=chunk.toString();else stderr+=chunk.toString();};
  child.stdout!.on('data',c=>collect(c,true));child.stderr!.on('data',c=>collect(c,false));
  child.on('error',(error:NodeJS.ErrnoException)=>{
   clearTimeout(timer);
   const unavailable=operation.kind==='upload'&&!child.pid&&
    (error.code==='ENOENT'||error.code==='EACCES')&&error.syscall==='spawn '+(password?'sshpass':'scp');
   const Failure=unavailable?UploadNotStarted:Error;
   reject(new Failure('SSH could not start; install openssh-client and sshpass on the Host for password authentication'));
  });
  child.on('close',code=>{
   clearTimeout(timer);
   if(failure)return;
   const result={code:code??255,stdout,stderr};
   if('launch' in invocation&&invocation.launch)
    return resolve({...result,...invocation.launch.read(stdout,result.code,stderr)});
   resolve(result);
  });
  if(input){
   // Private grant or package bytes on stdin. sshpass uses only its dedicated fd 3.
   child.stdin!.on('error',()=>fail(grant?'LocalSend interrupted':scriptInput?'Runner input interrupted':'Desktop package stream interrupted'));
   child.stdin!.end(input);
  }
  if(password){const pipe=child.stdio[3] as Writable;pipe.on('error',()=>undefined);pipe.end(password+'\n');}
 });
}
