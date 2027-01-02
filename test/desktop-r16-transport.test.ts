import {afterEach,expect,it,vi} from 'vitest';
import {createHash} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {authorize,retireTurn,type DesktopAuthority} from '../src/host/desktop-authority.js';
import type {DesktopBinding} from '../src/host/desktop-provider.js';
import {r16Transport,type R16SshTrace} from '../src/host/desktop-r16-transport.js';

vi.mock('node:dns/promises',()=>({lookup:vi.fn()}));
const dirs:string[]=[];
afterEach(async()=>{
 vi.unstubAllEnvs();
 vi.mocked(lookup).mockReset();
 for(const root of dirs.splice(0))await rm(root,{recursive:true,force:true});
});

// The fake binaries only consume local pipes. Never start OpenSSH or a Windows app.
async function fixture(purpose:'testing'|'sshme'='testing'){
 const root=await mkdtemp(join(tmpdir(),'desktop-ssh-fixture-'));dirs.push(root);
 const log=join(root,'invocations');
 const program='#!'+process.execPath+'\n'+`
const fs=require('node:fs'),args=process.argv.slice(2);
const password=args[0]==='-d'?fs.readFileSync(3,'utf8'):null;
const command=args.at(-1);
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args,
  fd:password==='test-only-password\\n',leaked:Object.values(process.env).includes('test-only-password')})+'\\n');
if(command==='relay')process.stdin.pipe(process.stdout);
else if(command==='hang'){setInterval(()=>{},1000);}
else if(command==='early-exit'){process.exit(0);}
else {
 const hash=require('node:crypto').createHash('sha256');
 process.stdin.on('data',chunk=>hash.update(chunk));
 process.stdin.on('end',()=>{
  if(command.startsWith('where.exe'))process.exitCode=1;
  else if(command==='large-output')process.stdout.write('x'.repeat(131072));
  else process.stdout.write(hash.digest('hex'));
 });
}
`;
 for(const name of ['ssh','sshpass'])await writeFile(join(root,name),program,{mode:0o700});
 vi.stubEnv('PATH',root);
 vi.mocked(lookup).mockResolvedValue({address:'192.0.2.51',family:4} as never);
 const parent=new AbortController(),lifetime=new AbortController();
 const binding:DesktopBinding={scope:'fixture',task:'work',generation:'gen',runtimeId:'runtime',turn:'one',engine:'pi',
  target:{purpose,revision:'revision',alias:'display'},signal:parent.signal,current:async()=>true};
 const row={platform:'windows' as const,host:'desk.invalid',port:2244,username:'demo'};
 const known=join(root,'known_hosts');
 const grant:DesktopAuthority={mode:'control',grantId:'user-grant',purpose,runnerRoot:root,current:async()=>true,stopped(){},
  withConnection:async open=>open(row,known,'test-only-password')};
 authorize(binding,grant);
 const trace:R16SshTrace[]=[];
 const transport=r16Transport(binding,grant,root,x=>trace.push(x));
 const context={scope:'fixture',task:'work',generation:'gen',target:{domain:purpose,revision:'revision'},mode:'view' as const};
 const request={context,signal:lifetime.signal};
 async function calls(){
  const text=await readFile(log,'utf8').catch(()=>'');
  expect(text).not.toContain('test-only-password');
  return text.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
 }
 return {transport,grant,binding,trace,calls,request,parent,lifetime,row,known};
}

it('streams a complete R16-sized payload unmodified, sends EOF and keeps the original host key across commands',async()=>{
 const f=await fixture();
 expect(await f.calls()).toEqual([]);
 expect(await f.transport.execute('where.exe /q powershell.exe',undefined,f.request)).toEqual({code:1,stdout:''});
 const input=new Uint8Array(62929579).fill(255);
 input.set([80,75,0,10,13,26,0,128]);
 const command='pwsh.exe -NoLogo -EncodedCommand YQ==';
 expect(await f.transport.execute(command,input,f.request)).toEqual({code:0,stdout:createHash('sha256').update(input).digest('hex')});
 const calls=await f.calls();
 expect(calls).toHaveLength(2);
 expect(calls[1]).toMatchObject({fd:true,leaked:false});
 expect(calls[1].args).toEqual(expect.arrayContaining(['-T','StrictHostKeyChecking=yes','UserKnownHostsFile='+f.known,
  'HostKeyAlias=[desk.invalid]:2244','-p','2244','-l','demo']));
 expect(calls[1].args.slice(-3)).toEqual(['--','192.0.2.51',command]);
 expect(lookup).toHaveBeenCalledTimes(1);
 expect(f.trace.at(-1)).toMatchObject({stage:'upload',inputBytes:input.byteLength,stdinFinished:true,code:0,stdoutType:'string'});
 expect(JSON.stringify(f.trace)).not.toMatch(/desk\.invalid|test-only-password|pwsh|192\.0\.2|known_hosts/);
},15000);

it('keeps the relay duplex until the provider finishes its stop acknowledgement',async()=>{
 const f=await fixture('sshme');
 f.grant.withConnection=async open=>open(f.row,f.known);
 const stream=await f.transport.launch('relay',f.request);
 const closed=new Promise<void>(resolve=>stream.once('close',resolve));
 try{
  for(const item of ['open','close']){
   if(item==='close')f.parent.abort();
   const reply=once(stream.stdout,'data');
   stream.stdin.write(item);
   expect(String((await reply)[0])).toBe(item);
  }
 }finally{f.lifetime.abort();await closed;}
 expect((await f.calls())[0].args).toContain('BatchMode=yes');
});

it('never substitutes another scope, device, login or mode for the initial binding',async()=>{
 const f=await fixture('sshme');
 const execute=()=>f.transport.execute('probe',undefined,f.request);
 const {context}=f.request;
 for(const invalid of [{scope:'other'},{task:'other'},{generation:'next'},{target:{domain:'testing',revision:'revision'}},
   {target:{domain:'sshme',revision:'next'}}]){
  await expect(f.transport.execute('probe',undefined,{...f.request,context:{...context,...invalid}})).rejects.toThrow();
 }
 expect(await f.calls()).toEqual([]);
 await execute();
 await expect(f.transport.launch('relay',{...f.request,context:{...context,mode:'control'}})).rejects.toThrow();
 f.row.host='second.invalid';
 await expect(execute()).rejects.toThrow();
 expect(await f.calls()).toHaveLength(1);
});

it('rechecks authorization after DNS and fails closed on local destinations',async()=>{
 const f=await fixture();
 const dns=Promise.withResolvers<{address:string;family:number}>();
 vi.mocked(lookup).mockReturnValueOnce(dns.promise as never);
 const pending=f.transport.launch('relay',f.request);
 await vi.waitFor(()=>expect(lookup).toHaveBeenCalled());
 retireTurn(f.binding);
 dns.resolve({address:'192.0.2.51',family:4});
 await expect(pending).rejects.toThrow();
 expect(await f.calls()).toEqual([]);
 const local=await fixture();
 vi.mocked(lookup).mockResolvedValueOnce({address:'127.0.0.1',family:4} as never);
 await expect(local.transport.execute('probe',undefined,local.request)).rejects.toThrow();
 expect(await local.calls()).toEqual([]);
});

it('terminates an in-flight upload on revocation and records only a safe failure',async()=>{
 const f=await fixture();
 const operation=f.transport.execute('hang',new Uint8Array(8*1024*1024),f.request);
 await vi.waitFor(async()=>expect(await f.calls()).toHaveLength(1));
 f.parent.abort(Error('test-only-password'));
 await expect(operation).rejects.toThrow('binding_changed');
 expect(f.trace.at(-1)).toMatchObject({stage:'upload',reason:'binding_changed'});
 expect(JSON.stringify(f.trace)).not.toContain('test-only-password');
 expect(await f.calls()).toHaveLength(1);
});

it('rejects a premature successful exit or unbounded stdout without replaying',async()=>{
 const f=await fixture();
 await expect(f.transport.execute('early-exit',new Uint8Array(8*1024*1024),f.request)).rejects.toThrow();
 await expect(f.transport.execute('large-output',undefined,f.request)).rejects.toThrow();
 expect(await f.calls()).toHaveLength(2);
});

it('reserves only the pinned testing WTS query before revocation, without a new credential read',async()=>{
 const personal=await fixture('sshme');
 await expect(personal.transport.reserveDisplayProbe(personal.request)).rejects.toThrow();
 expect(await personal.calls()).toEqual([]);
 const f=await fixture();
 const fixed=await f.transport.reserveDisplayProbe(f.request);
 expect(fixed.address).toBe('192.0.2.51');
 expect(await f.calls()).toEqual([]);
 f.parent.abort();
 retireTurn(f.binding);
 f.grant.withConnection=vi.fn(async()=>{throw Error('unexpected credential access');});
 f.row.host='replacement.invalid';
 expect(await fixed.read(AbortSignal.timeout(2000))).toMatchObject({code:0});
 await expect(f.transport.reserveDisplayProbe(f.request)).rejects.toThrow();
 expect(f.grant.withConnection).not.toHaveBeenCalled();
 const [call]=await f.calls();
 expect(call.fd).toBe(true);
 expect(call.args.at(-2)).toBe('192.0.2.51');
 const source=Buffer.from(call.args.at(-1).match(/-EncodedCommand ([a-zA-Z0-9+/=]+)/)[1],'base64').toString('utf16le');
 expect(source).toContain('Get-CoffeeSession');
 expect(source).not.toContain('replacement.invalid');
 expect(f.trace[0]).toMatchObject({stage:'display',stdinFinished:true,inputBytes:0});
});

it('pins both transfer methods to the same authorized SSH route and cancels stale uploads',async()=>{
 const f=await fixture();
 const {context,signal}=f.request;
 const input=Buffer.from('private-grant-test');
 const response=await f.transport.file({kind:'exec',localSendInput:input,command:'fixture'},context,signal);
 expect(response.stdout).toBe(createHash('sha256').update(input).digest('hex'));
 const upload={kind:'upload' as const,local:'/tmp/fixture.zip',remote:'C:/temp/fixture.zip'};
 expect((await f.transport.file(upload,context,signal)).code).toBe(0);
 const calls=await f.calls();
 expect(calls).toHaveLength(2);
 expect(JSON.stringify(calls)).not.toContain('private-grant-test');
 for(const c of calls)expect(c.args).toEqual(expect.arrayContaining(['StrictHostKeyChecking=yes','UserKnownHostsFile='+f.known,'HostKeyAlias=[desk.invalid]:2244']));
 expect(calls[1].args.slice(-2)).toEqual(['/tmp/fixture.zip','demo@192.0.2.51:C:/temp/fixture.zip']);
 f.parent.abort();
 await expect(f.transport.file(upload,context,signal)).rejects.toThrow();
 expect(await f.calls()).toHaveLength(2);
});

it('reports a missing SCP process as not sent and leaves a post-spawn failure unresolved on the same operation',async()=>{
 const f=await fixture();
 const {rustTransfer}=await import('../src/host/desktop-rust.js');
 const {context,signal}=f.request;
 const target={scope:'fixture',task:'work',target:'fixture',revision:'revision',current:async()=>true,
  execute:async()=>{throw Error('LocalSend must not start');}};
 const bridge=rustTransfer(undefined,target,context,f.transport);
 const upload={source:'/tmp/fixture.zip',destination:'C:/temp/fixture.zip',operationId:'transfer-1',signal};
 const bin=join(f.grant.runnerRoot,'sshpass');
 await rm(bin);
 expect(await bridge.transfer.scp(upload)).toEqual({operationId:'transfer-1',state:'not_sent'});
 expect(await f.calls()).toHaveLength(0);
 await writeFile(bin,'#!'+process.execPath+'\nprocess.exit(255);',{mode:0o700});
 await expect(bridge.transfer.scp({...upload,operationId:'transfer-2'})).rejects.toThrow('desktop_scp_failed');
 f.parent.abort();
 await expect(bridge.transfer.scp({...upload,operationId:'transfer-3'})).rejects.toThrow('binding_changed');
});
