import {it,expect,vi} from 'vitest';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runnerInvocation,runRunner} from '../src/host/runner-ssh.js';
const decodePowerShell=(command:string)=>Buffer.from(command.match(/-EncodedCommand ([A-Za-z0-9+/=]+)/)?.[1]??'','base64').toString('utf16le');
const runner={id:'test',name:'Test',host:'localhost',port:2222,username:'test',platform:'linux' as const,workdir:"/tmp/a' b"};
it('quotes POSIX workdirs, encodes PowerShell commands and keeps SFTP paths as individual arguments',()=>{
 const linux=runnerInvocation(runner,'/private/known_hosts',{kind:'exec',command:'printf hello; exit 7'},false);
 expect(linux.args.at(-1)).toContain('mkdir -p --');
 expect(linux.args.at(-1)).toContain('printf hello; exit 7');
 expect(linux.args).toContain('BatchMode=yes');expect(linux.args).toContain('StrictHostKeyChecking=accept-new');
 const windows=runnerInvocation({...runner,platform:'windows',workdir:"C:\\Test O'Brien"},'/private/known_hosts',{kind:'exec',command:'Write-Output "hello"; exit 9'},true);
 const script=decodePowerShell(windows.args.at(-1)!);
 expect(script).toContain(Buffer.from("C:\\Test O'Brien",'utf16le').toString('base64'));
 expect(script).toContain("Set-Location -LiteralPath $d");expect(script).toContain('exit 9');
 const upload=runnerInvocation(runner,'/private/known_hosts',{kind:'upload',local:'-local.txt',remote:'/tmp/a b.txt'},false);
 expect(upload.program).toBe('scp');expect(upload.args.at(-1)).toBe('test@localhost:/tmp/a b.txt');expect(upload.args).not.toContain('-O');
 expect(()=>runnerInvocation(runner,'/private/known_hosts',{kind:'download',local:'out',remote:'-bad'},false)).toThrow('absolute');
});
it('looks up Windows PowerShell and then pwsh before launching the command once',()=>{
 const {args}=runnerInvocation({...runner,platform:'windows',workdir:''},'/private/known_hosts',{kind:'exec',command:'exit 23'},false);
 const launch=args.at(-1)!;
 expect(launch).toMatch(/\(powershell\.exe pwsh\.exe /i);
 expect(launch).toContain('%SystemRoot%');
 expect(launch.match(/-EncodedCommand /g)).toHaveLength(1);
 expect(decodePowerShell(launch)).toContain('exit 23');
});
it('passes passwords on a private fd, returns command exit status and never puts the password in argv/environment',async()=>{
 const root=await mkdtemp(join(tmpdir(),'runner-ssh-'));const log=join(root,'log');
 const script=`#!${process.execPath}\nconst fs=require('fs');const args=process.argv.slice(2);fs.writeFileSync(process.env.RUNNER_TEST_LOG,JSON.stringify({args,password:fs.readFileSync(3,'utf8'),environment:Object.values(process.env)}));process.stdout.write('output');process.stderr.write('error');process.exit(7);`;
 await writeFile(join(root,'sshpass'),script,{mode:0o700});vi.stubEnv('PATH',root+':'+process.env.PATH);vi.stubEnv('RUNNER_TEST_LOG',log);
 try{
  const result=await runRunner(runner,'fixture-secret',join(root,'known_hosts'),{kind:'exec',command:'exit 7'});expect(result).toMatchObject({code:7,stdout:'output',stderr:'error',execution:{businessStarted:'unknown'}});
  const recorded=JSON.parse(await readFile(log,'utf8'));expect(recorded.args.slice(0,3)).toEqual(['-d','3','ssh']);expect(recorded.password).toBe('fixture-secret\n');expect(recorded.args.join(' ')).not.toContain('fixture-secret');expect(recorded.environment).not.toContain('fixture-secret');
 }finally{vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});}
});
it('bounds output and terminates descendants holding inherited output pipes',async()=>{
 const root=await mkdtemp(join(tmpdir(),'runner-process-tree-'));
 await writeFile(join(root,'ssh'),`#!${process.execPath}\nrequire('child_process').spawn(process.execPath,['-e',"process.stdout.write('x'.repeat(1100000));setInterval(()=>{},1000)"],{stdio:'inherit'});setInterval(()=>{},1000);`,{mode:0o700});
 vi.stubEnv('PATH',root+':'+process.env.PATH);
 try{await expect(runRunner(runner,undefined,join(root,'known_hosts'),{kind:'exec',command:'ignored'})).rejects.toThrow('exceeded');}
 finally{vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});}
},5000);
it('cleans real sshpass descendants even when they ignore the PTY hangup',async()=>{
 const {existsSync}=await import('node:fs');if(!existsSync('/usr/bin/sshpass'))return;
 const root=await mkdtemp(join(tmpdir(),'runner-real-sshpass-')),pidfile=join(root,'pid');
 await writeFile(join(root,'ssh'),`#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(pidfile)},String(process.pid));process.on('SIGHUP',()=>{});process.stdout.write('x'.repeat(1100000));setInterval(()=>{},1000);`,{mode:0o700});
 vi.stubEnv('PATH',root+':/usr/bin:'+process.env.PATH);
 try{
  await expect(runRunner(runner,'fixture-secret',join(root,'known_hosts'),{kind:'exec',command:'ignored'})).rejects.toThrow('exceeded');
  const pid=Number(await readFile(pidfile,'utf8'));await new Promise(r=>setTimeout(r,100));
  // An unreaped zombie is already dead; an executing process must not remain.
  let state='gone';try{state=(await readFile(`/proc/${pid}/stat`,'utf8')).split(' ')[2];}catch{}
  expect(['gone','Z']).toContain(state);
 }finally{vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});}
},5000);
it('runs Linux commands through the same Windows SSH connection and default WSL with exact UTF-8 stdin',()=>{
 const command="printf '%s\\n' '你好 $HOME \"quoted\"'; exit 7";
 const host={...runner,platform:'windows' as const,workdir:'C:/work'};
 const windows=runnerInvocation(host,'/private/known_hosts',{kind:'exec',command:'Get-Location'},true);
 const wsl=runnerInvocation(host,'/private/known_hosts',{kind:'exec',environment:'wsl',command},true);
 expect(wsl.program).toBe('ssh');expect(wsl.args.slice(0,-1)).toEqual(windows.args.slice(0,-1));
 const script=decodePowerShell(wsl.args.at(-1)!);
 expect(script).toContain("FileName='wsl.exe'");expect(script).toContain("Arguments='--exec sh'");expect(script).toContain('RedirectStandardInput=$true');const stdin=Buffer.from(script.match(/\$bytes=\[Convert\]::FromBase64String\('([^']+)'\)/)![1],'base64').toString();
 expect(stdin).toContain("wslpath -u 'C:/work'");
 expect(stdin.endsWith(command+'\n')).toBe(true);expect(script).toContain('exit $p.ExitCode');
 expect(script).not.toContain(command);expect(()=>runnerInvocation(runner,'/private/known_hosts',{kind:'exec',environment:'wsl',command},false)).toThrow('Windows');
});

it('uses native POSIX SSH on macOS without PowerShell or WSL',()=>{
 const command=runnerInvocation({...runner,platform:'macos'},'/private/known_hosts',{kind:'exec',command:'uname -s'},false);
 expect(command.args.at(-1)).toContain('uname -s');
 expect(command.args.join(' ')).not.toMatch(/powershell|wsl.exe/i);
});

it.skipIf(process.platform!=='linux')('creates only the configured directory and separates preparation, cwd choice, and command failures',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-cwd-'));
 const dir=join(root,"O'Brien","dir $exact");
 const ssh=join(root,'ssh');
 // The executable fixture runs the exact receiver payload on this isolated test machine.
 await writeFile(ssh,'#!/bin/sh\nfor last do :; done\nexec /bin/sh -c "$last"\n',{mode:0o700});
 vi.stubEnv('PATH',root+':'+process.env.PATH);
 const run=(workdir:string,command:string,login=false)=>runRunner({...runner,workdir},undefined,join(root,'hosts'),
  {kind:'exec',command,reportStart:true,...(login?{workdir:'login' as const}:{})});
 try{
  expect(await run(dir,'pwd -P; printf x >> sentinel')).toMatchObject({
   code:0,stdout:dir+'\n',execution:{businessStarted:'started',directory:'prepared'}});
  expect(await run(dir,'cat sentinel; echo "Set-Location: PathNotFound" >&2; exit 73')).toMatchObject({
   code:73,stdout:'x',execution:{phase:'command',businessStarted:'started',directory:'existing'}});
  const conflict=join(dir,'sentinel');
  expect(await run(conflict,'echo wrong')).toMatchObject({code:73,stdout:'',
   execution:{phase:'workdir',businessStarted:'not_started',reason:'not_directory'}});
  expect(await run(conflict,'printf alternate',true)).toMatchObject({code:0,stdout:'alternate',
   execution:{phase:'command',directory:'login',businessStarted:'started'}});
  const inExplicit=(workdir:string)=>runRunner({...runner,workdir:dir},undefined,join(root,'hosts'),
   {kind:'exec',command:'pwd -P; printf ran',workdir,reportStart:true});
  const explicit=join(root,'separate');
  expect(await inExplicit(explicit)).toMatchObject({code:0,stdout:explicit+'\nran'});
  expect(await inExplicit(conflict)).toMatchObject({code:73,stdout:'',
   execution:{phase:'workdir',businessStarted:'not_started',reason:'not_directory'}});
  expect(await readFile(conflict,'utf8')).toBe('x');
  const {args}=runnerInvocation({...runner,workdir:conflict},'hosts',{kind:'test'},false);
  expect(args.at(-1)).not.toContain(conflict);
  const prepared=await run(dir,'exit 255');
  expect(prepared.execution?.businessStarted).toBe('started');
 }finally{vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});}
});
it('passes a named Windows directory with typographic quotes as data',()=>{
 const workdir="E:/测试/O’Neill's folder";
 const inv=runnerInvocation({...runner,platform:'windows'},'known',{kind:'exec',workdir,command:'Get-Location'},false);
 const script=decodePowerShell(inv.args.at(-1)!);
 expect(script).not.toContain('Neill');
 const data=script.match(/\$d=\[Text.Encoding\]::Unicode.GetString\(\[Convert\]::FromBase64String\('([^']+)'\)/)![1];
 expect(Buffer.from(data,'base64').toString('utf16le')).toBe(workdir);
});
it('recognizes WSL launch markers with unrelated output between them and keeps that output',()=>{
 const host={...runner,platform:'windows' as const,workdir:'C:/fixture'};
 const {launch}=runnerInvocation(host,'known',{kind:'exec',environment:'wsl',command:'exit 73'},false);
 const tag=/coffee-[a-f0-9]+:/.exec(launch!.started)![0];
 const output='Windows notice\r\n'+tag+'prepared\r\nWSL notice\n'+tag+'started\ncommand output\n';
 expect(launch!.read(output,73,'')).toEqual({stdout:'Windows notice\r\nWSL notice\ncommand output\n',
  execution:{phase:'command',businessStarted:'started',directory:'prepared'}});
 expect(launch!.read(output.replace(tag+'started\n',tag+'wsl_mapping_failed\n'),73,'').execution)
  .toMatchObject({phase:'wsl',businessStarted:'not_started',reason:'wsl_mapping_failed'});
 expect(launch!.read(output.replace(tag+'started\n',''),255,'').execution)
  .toMatchObject({phase:'transport',businessStarted:'unknown',directory:'prepared'});
});
it.skipIf(process.platform!=='linux')('preserves a confirmed business launch if SSH is interrupted before its final response',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-start-'));
 try{
  await writeFile(join(root,'ssh'),'#!/bin/sh\nfor last do :; done\nexec /bin/sh -c "$last"\n',{mode:0o700});
  vi.stubEnv('PATH',root+':'+process.env.PATH);
  const abort=new AbortController();
  const pending=runRunner({...runner,workdir:root},undefined,join(root,'hosts'),
   {kind:'exec',command:'printf observed > ready; exec sleep 10',reportStart:true,signal:abort.signal});
  try{await vi.waitFor(async()=>expect(await readFile(join(root,'ready'),'utf8')).toBe('observed'));}
  finally{abort.abort();}
  expect(await pending).toMatchObject({code:255,execution:{phase:'command',businessStarted:'started'}});
 }finally{vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});}
});
it('does not guess whether a disconnected command ran from an exit code or a path error',()=>{
 const launch=runnerInvocation(runner,'known',{kind:'exec',command:'true'},true).launch!;
 for(const text of ['', 'PathNotFound','Permission denied','Set-Location: missing'])
  expect(launch.read('',255,text).execution.businessStarted).toBe('unknown');
 expect(launch.read('',255,'test@localhost: Permission denied (publickey,password).').execution)
  .toMatchObject({phase:'authentication',businessStarted:'not_started'});
 expect(launch.read('',255,'ssh: connect to host localhost port 22: Connection refused').execution)
  .toMatchObject({phase:'connection',businessStarted:'not_started'});
});
it('keeps the configured SSH user, endpoint and host-key options for same-machine directory discovery',()=>{
 const config={...runner,platform:'windows' as const,workdir:'Q:/offline'};
 const args=(login:boolean)=>runnerInvocation(config,'pinned',{kind:'exec',environment:'windows',
  command:'Get-Location',requireKnownHost:true,...(login?{workdir:'login' as const}:{})},true).args;
 const normal=args(false),discover=args(true);
 expect(normal.slice(0,-1)).toEqual(discover.slice(0,-1));
 expect(discover).toContain('StrictHostKeyChecking=yes');
 expect(discover.slice(-5,-1)).toEqual(['-l','test','--','localhost']);
 expect(decodePowerShell(normal.at(-1)!)).toContain('CreateDirectory');
 expect(decodePowerShell(discover.at(-1)!)).not.toContain('Q:/offline');
 expect(decodePowerShell(runnerInvocation(config,'pinned',{kind:'test'},true).args.at(-1)!)).not.toContain('Q:/offline');
});

it.skipIf(process.platform!=='linux')('does not count staged input validation or an unavailable directory as business execution',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-input-'));
 try{
  await writeFile(join(root,'ssh'),'#!/bin/sh\nfor last do :; done\nexec /bin/sh -c "$last"\n',{mode:0o700});
  vi.stubEnv('PATH',root+':'+process.env.PATH);
  const execute=(guard:string)=>runRunner({...runner,workdir:join(root,'must-not-be-created')},undefined,join(root,'hosts'),
   {kind:'exec',command:guard+'pwd; printf x >> runs',inputPrefix:guard.length,reportStart:true});
  expect(await execute('exit 1\n')).toMatchObject({code:73,stdout:'',
   execution:{phase:'inputs',businessStarted:'not_started',reason:'inputs_failed'}});
  expect(await execute('cd "'+root+'" || exit 1\n')).toMatchObject({code:0,stdout:root+'\n',
   execution:{phase:'command',businessStarted:'started',directory:'staged'}});
  expect(await readFile(join(root,'runs'),'utf8')).toBe('x');
  await expect(readFile(join(root,'must-not-be-created'))).rejects.toMatchObject({code:'ENOENT'});
 }finally{vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});}
});
