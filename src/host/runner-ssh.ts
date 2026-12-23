import {readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {resolve} from 'node:path';
import type {Writable} from 'node:stream';
import type {Runner} from './runners.js';
export type RunnerOperation=({kind:'test';environment?:'windows'|'wsl'}|{kind:'exec';command:string;requireKnownHost?:true;desktopSetup?:boolean;desktopInput?:Buffer;desktopTimeoutMs?:number;checkDesktop?:boolean;environment?:'windows'|'wsl'}|{kind:'upload';local:string;desktopSetup?:boolean;desktopTimeoutMs?:number;remote:string}|{kind:'download';local:string;remote:string})&{signal?:AbortSignal;singleFile?:boolean};
export interface RunnerResult {code:number;stdout:string;stderr:string;}
const sh=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'";
const ps=(s:string)=>"'"+s.replaceAll("'","''")+"'";
// The outer cmd resolves a PATH entry or an absolute fallback, never a bare
// executable from the working directory. Probe before sending the payload.
// An exit from the payload (even nonzero) is final, not a reason to try again.
export function windowsLauncher(script:string,desktop=false){
 return String.raw`C:\Windows\System32\cmd.exe /d /s /c "for %P in (powershell.exe pwsh.exe "%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" "%ProgramFiles%\PowerShell\7\pwsh.exe") do @for %Q in ("%~$PATH:P" "%~P") do @if not "%~Q"=="" if /i "%~Q"=="%~fQ" if exist "%~Q" ("%~Q" -NoLogo -NoProfile -NonInteractive -Command exit 0 >nul 2>&1 & if not errorlevel 1 ("%~Q" -NoLogo -NoProfile -NonInteractive ${desktop?'-ExecutionPolicy RemoteSigned ':''}-EncodedCommand ${Buffer.from(script,'utf16le').toString('base64')} & exit /b)) & exit /b 127"`;
}
export function runnerInvocation(runner:Runner,knownHosts:string,operation:RunnerOperation,password:boolean){
 const options=['-F','/dev/null','-o',`UserKnownHostsFile=${knownHosts}`,'-o',operation.kind==='exec'&&operation.requireKnownHost?'StrictHostKeyChecking=yes':'StrictHostKeyChecking=accept-new','-o','ConnectTimeout=10','-o','ConnectionAttempts=1','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=2','-o','ForwardAgent=no','-o','ClearAllForwardings=yes','-o',`BatchMode=${password?'no':'yes'}`,'-o','NumberOfPasswordPrompts=1'];
 if(password)options.push('-o','PreferredAuthentications=password,keyboard-interactive');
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
 // Stream UTF-8 directly to wsl.exe: avoid PowerShell's legacy native quoting and ASCII pipeline.
 const wslScript=`$p=New-Object System.Diagnostics.Process; $p.StartInfo.FileName='wsl.exe'; $p.StartInfo.Arguments='--exec sh'; $p.StartInfo.UseShellExecute=$false; $p.StartInfo.WorkingDirectory=(Get-Location).ProviderPath; $p.StartInfo.RedirectStandardInput=$true; if (-not $p.Start()) { throw 'Unable to start WSL' }; $bytes=[Convert]::FromBase64String('${Buffer.from(command+'\n','utf8').toString('base64')}'); $p.StandardInput.BaseStream.Write($bytes,0,$bytes.Length); $p.StandardInput.BaseStream.Close(); $p.WaitForExit(); exit $p.ExitCode`;
 const script=runner.platform==='windows'
  ? "$ErrorActionPreference='Stop'; "+(runner.workdir&&!(operation.kind==='exec'&&operation.desktopSetup)?`Set-Location -LiteralPath ${ps(runner.workdir)}; `:'')+(useWsl?wslScript:`& { ${command}\n}; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (-not $?) { exit 1 }`)
  : (runner.workdir?`cd -- ${sh(runner.workdir)} && `:'')+`sh -lc ${sh(command)}`;
 const remote=runner.platform==='windows'?windowsLauncher(script):script;
 return {program:'ssh',args:[...options,'-p',String(runner.port),'-l',runner.username,'--',runner.host,remote]};
}
export function runRunner(runner:Runner,password:string|undefined,knownHosts:string,operation:RunnerOperation):Promise<RunnerResult>{
 operation.signal?.throwIfAborted();
 const invocation=runnerInvocation(runner,knownHosts,operation,Boolean(password));
 const input=operation.kind==='exec'?operation.desktopInput:undefined;
 if(input&&(operation.kind!=='exec'||!operation.desktopSetup||runner.platform!=='windows'||operation.environment!=='windows'||
    input.length>4*1024*1024))throw Error('Invalid desktop package stream');
 const setupTimeout='desktopSetup' in operation&&operation.desktopSetup
   ? Math.min(45000,Math.max(1,operation.desktopTimeoutMs??45000)):600000;
 return new Promise((resolve,reject)=>{
  const child=spawn(password?'sshpass':invocation.program,password?['-d','3',invocation.program,...invocation.args]:invocation.args,{detached:process.platform!=='win32',stdio:[input?'pipe':'ignore','pipe','pipe',password?'pipe':'ignore']});
  let stdout='',stderr='',size=0,failure:string|undefined;
  const kill=()=>{
   // sshpass starts SSH in a new session. Include descendants before killing the wrapper.
   const descendants=(pid:number):number[]=>{try{return readFileSync(`/proc/${pid}/task/${pid}/children`,'utf8').trim().split(/\s+/).filter(Boolean).map(Number).flatMap(id=>[...descendants(id),id]);}catch{return [];}};
   if(child.pid)for(const pid of [...descendants(child.pid),child.pid]){try{process.kill(pid,'SIGKILL');}catch{}}
   try{if(process.platform!=='win32'&&child.pid)process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}catch{}
  };
  const fail=(message:string)=>{failure=message;kill();child.stdout?.destroy();child.stderr?.destroy();clearTimeout(timer);reject(new Error(message));};
  const timer=setTimeout(()=>{fail('Remote operation timed out');},operation.kind==='test'||operation.kind==='exec'&&operation.checkDesktop?20000:setupTimeout);
  const cancel=()=>fail('Remote operation interrupted');
  operation.signal?.addEventListener('abort',cancel,{once:true});
  child.once('close',()=>operation.signal?.removeEventListener('abort',cancel));
  const collect=(chunk:Buffer,out:boolean)=>{size+=chunk.length;if(size>1024*1024){fail('Remote output exceeded 1 MiB');return;}if(out)stdout+=chunk.toString();else stderr+=chunk.toString();};
  child.stdout!.on('data',c=>collect(c,true));child.stderr!.on('data',c=>collect(c,false));
  child.on('error',()=>{clearTimeout(timer);reject(new Error('SSH could not start; install openssh-client and sshpass on the Host for password authentication'));});
  child.on('close',code=>{clearTimeout(timer);if(failure)reject(new Error(failure));else resolve({code:code??1,stdout,stderr});});
  if(input){
   // Package bytes travel on stdin. sshpass reads only its dedicated fd 3.
   child.stdin!.on('error',()=>fail('Desktop package stream interrupted'));
   child.stdin!.end(input);
  }
  if(password){const pipe=child.stdio[3] as Writable;pipe.on('error',()=>undefined);pipe.end(password+'\n');}
 });
}
