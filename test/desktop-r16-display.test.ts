import {afterEach,expect,it,vi} from 'vitest';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {authorize,retireTurn,type DesktopAuthority} from '../src/host/desktop-authority.js';
import type {DesktopBinding} from '../src/host/desktop-provider.js';
import type {r16Transport} from '../src/host/desktop-r16-transport.js';
import {registeredR16Display} from '../src/host/desktop-r16-display.js';

const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const Login='a'.repeat(64),Instance='b'.repeat(64),instance=hash(Login+'/'+Instance),client='PCabcdef123456';
const locked={Login,Instance,Id:7,Ownership:'matched',Connection:'active',Lock:'locked',Console:true,Client:'',
 Reason:'desktop_session_locked',Display:'unknown'};
const active={...locked,Lock:'unlocked',Reason:''};
const disconnected={...locked,Connection:'disconnected',Console:false,Reason:'desktop_session_disconnected'};
const vacant={Login:null,Instance:null,Id:0,Ownership:'vacant',Connection:'unknown',Lock:'unknown',Console:false,Client:'',
 Reason:'desktop_login_required',Display:'unknown'};
function result(row:unknown){return {code:0,stdout:JSON.stringify(row)};}

// No desktop or network. The public WTS reply, Host registration and
// FreeRDP client are separate fixtures so each trust boundary can fail.
async function fixture(options:{personal?:boolean;allowLogin?:boolean;allowReconnect?:boolean}={}){
 const root=await mkdtemp(join(tmpdir(),'r16-display-'));roots.push(root);
 const file=join(root,'display.json'),id=randomUUID(),credentialFile=join(root,id+'.'+randomUUID()+'.password');
 const row={id,platform:'windows',host:'desk.invalid',port:22,username:'fixture',credentialFile};
 const scope='owner',revision=hash(JSON.stringify(row)),purpose=options.personal?'sshme':'testing';
 const device={scope,revision,domain:'machine',fingerprint:'c'.repeat(64),
  allowReconnect:options.allowReconnect??true,allowLogin:options.allowLogin??false,reuseRunnerCredential:true};
 const save=async()=>writeFile(file,JSON.stringify({version:1,devices:[device]}),{mode:0o600});
 await save();
 await writeFile(join(root,'runners.json'),JSON.stringify({version:1,runners:[row]}),{mode:0o600});
 await writeFile(credentialFile,'fixture-only',{mode:0o600});
 const parent=new AbortController();
 const binding:DesktopBinding={scope,task:'work',generation:'g1',turn:'lease',runtimeId:'fixture',engine:'pi',
  target:{purpose,revision,alias:id.slice(0,8)},current:async()=>true,signal:parent.signal};
 const grant:DesktopAuthority={runnerRoot:root,grantId:'authority',mode:'control',current:async()=>true,purpose,stopped(){}};
 authorize(binding,grant);
 const context={scope,task:'work',generation:'g1',target:{domain:purpose,revision},mode:'control' as const};
 const request={context,signal:parent.signal},start={...request,client,newLogin:false};
 const child={active:()=>true,close:vi.fn(async()=>{})};
 const begin=vi.fn(async()=>child);
 const freeRdpConnector=vi.fn(()=>begin);
 const execute=vi.fn(async()=>result(locked));
 const read=vi.fn(async()=>result(disconnected));
 const reserveDisplayProbe=vi.fn(async()=>({host:row.host,username:row.username,port:row.port,address:'192.0.2.48',read}));
 const transport={execute,reserveDisplayProbe} as unknown as ReturnType<typeof r16Transport>;
 const create=(path=file)=>registeredR16Display(path,root,binding,grant,transport,{freeRdpConnector});
 return {root,file,create,execute,read,request,start,child,begin,freeRdpConnector,device,save,context,reserveDisplayProbe,
  revoke(){retireTurn(binding);parent.abort();}};
}

it('does not consult testing display files for personal assistance or an unregistered target',async()=>{
 const f=await fixture({personal:true});
 expect(await f.create('/missing-registration')).toBeUndefined();
 expect(f.execute).not.toHaveBeenCalled();
 const off=await fixture({allowReconnect:false});
 expect(await off.create()).toBeUndefined();
 expect(off.freeRdpConnector).not.toHaveBeenCalled();
});

it('uses the pinned R16 read-only WTS contract and never prepares another release',async()=>{
 const f=await fixture(),display=(await f.create())!;
 expect(f.execute).not.toHaveBeenCalled();
 const sample=async(row:unknown)=>{
  f.execute.mockResolvedValueOnce(result(row));return display.probe(f.request);
 };
 expect(await sample(active)).toEqual({state:'active',instance,locked:false,client:'console'});
 expect(await sample({...active,Console:false,Client:client})).toEqual({state:'active',instance,locked:false,client});
 expect(await sample(disconnected)).toEqual({state:'disconnected',instance,locked:true});
 expect(await sample({...disconnected,Lock:'unlocked'})).toEqual({state:'disconnected',instance,locked:false});
 expect(await sample(locked)).toMatchObject({state:'locked',instance});
 for(const invalid of [{...active,Instance:null},{...active,Ownership:'unknown'},{...active,Console:false},
    {...active,Display:'unavailable'},{...disconnected,Lock:'unknown'},{...vacant,Login}]){
  expect(await sample(invalid)).toEqual({state:'unavailable'});
 }
 const [command,input]=f.execute.mock.calls[0] as unknown as [string,unknown];
 expect(input).toBeUndefined();
 expect(command.length).toBeLessThanOrEqual(8000);
 const script=Buffer.from(command.match(/-EncodedCommand ([a-zA-Z0-9+/=]+)/)![1],'base64').toString('utf16le');
 expect(script).toContain('0.16.0-rc.1-46775e43229a529a');
 expect(script).toContain('43c34f3c2206d4804bf20a964b5613074da31b16fb8de6346d6b625b161ab30c');
 expect(script).toContain('Get-CoffeeSession');
 expect(script).not.toMatch(/coffee-094|Install|ExtractToDirectory|Start-Process|SendKeys|Set-Content/);
 expect(f.freeRdpConnector).not.toHaveBeenCalled();
});

it('separates login and reconnect authority and rejects a changed binding or registration',async()=>{
 const f=await fixture(),display=(await f.create())!;
 const verify=display.start!;
 for(const wrong of [{scope:'someone'},{task:'next'},{generation:'other'},{target:{...f.context.target,domain:'sshme'}}]){
  await expect(display.probe({...f.request,context:{...f.context,...wrong}})).rejects.toThrow();
 }
 expect(f.execute).not.toHaveBeenCalled();
 f.execute.mockResolvedValueOnce(result(vacant));
 expect(await display.probe(f.request)).toEqual({state:'vacant'});
 await expect(verify({...f.start,newLogin:true})).rejects.toThrow();
 await expect(verify(f.start)).rejects.toThrow();
 await display.probe(f.request);
 await expect(verify({...f.start,client:'not-a-driver-client'})).rejects.toThrow();
 f.device.fingerprint='e'.repeat(64);
 await f.save();
 await expect(verify(f.start)).rejects.toThrow();
 expect(f.begin).not.toHaveBeenCalled();
 expect(f.reserveDisplayProbe).not.toHaveBeenCalled();
});

it('closes only its own client and retains only a fixed read on the same binding after revocation',async()=>{
 const f=await fixture(),display=(await f.create())!;
 await display.probe(f.request);
 const seat=await display.start!(f.start);
 expect(f.begin).toHaveBeenCalledWith(client,expect.any(AbortSignal));
 const [config]=f.freeRdpConnector.mock.calls[0] as unknown as [Parameters<typeof import('@pi-coffee/desktop-provider').freeRdpConnector>[0]];
 expect(config).toMatchObject({host:'192.0.2.48',user:'fixture',domain:'machine',fingerprint:f.device.fingerprint,runtimeRoot:f.root});
 expect(await config.password(f.request.signal)).toBe('fixture-only');
 f.execute.mockResolvedValueOnce(result({...active,Console:false,Client:client}));
 expect(await display.probe(f.request)).toMatchObject({instance,client,state:'active'});
 const competing=(await f.create())!;
 await expect(competing.probe(f.request)).rejects.toThrow();
 f.revoke();
 const signal=AbortSignal.timeout(1500);
 await expect(config.password(signal)).rejects.toThrow();
 await expect(display.probe({...f.request,signal})).rejects.toThrow();
 await Promise.all([seat.close(),seat.close()]);
 expect(f.child.close).toHaveBeenCalledTimes(1);
 await expect(display.probe({signal,context:{...f.context,generation:'changed'}})).rejects.toThrow();
 expect(f.read).not.toHaveBeenCalled();
 expect(await display.probe({signal,context:f.context})).toEqual({state:'disconnected',instance,locked:true});
 await expect(display.probe({signal,context:f.context})).rejects.toThrow();
 expect(f.reserveDisplayProbe).toHaveBeenCalledTimes(1);
 expect(f.read).toHaveBeenCalledTimes(1);
 expect(f.execute).toHaveBeenCalledTimes(2);
});

it('does not free a managed login on contradictory return evidence',async()=>{
 const f=await fixture({allowLogin:true,allowReconnect:false}),display=(await f.create())!;
 await display.probe(f.request);
 await expect(display.start!(f.start)).rejects.toThrow();
 f.execute.mockResolvedValueOnce(result(vacant));
 await display.probe(f.request);
 const seat=await display.start!({...f.start,newLogin:true});
 f.execute.mockResolvedValueOnce(result({...active,Client:client,Console:false}));
 await display.probe(f.request);
 await seat.close();
 f.read.mockResolvedValueOnce(result({...disconnected,Login:'4'.repeat(64)}));
 const returned=await display.probe({context:f.context,signal:AbortSignal.timeout(1500)});
 expect(returned.instance).not.toBe(instance);
 await expect((await f.create())!.probe(f.request)).rejects.toThrow();
});

it('classifies a different active RDP client as a takeover and never touches it',async()=>{
 const f=await fixture(),display=(await f.create())!;
 await display.probe(f.request);
 const ours=await display.start!(f.start);
 f.execute.mockResolvedValueOnce(result({...active,Console:false,Client:'OTHER'}));
 expect(await display.probe(f.request)).toEqual({state:'taken-over'});
 await ours.close();
 expect(f.child.close).toHaveBeenCalledTimes(1);
 f.read.mockResolvedValueOnce(result({...locked,Console:false,Client:'OTHER'}));
 const signal=AbortSignal.timeout(1500);
 await expect(display.probe({signal,context:{...f.context,mode:'view'}})).rejects.toThrow();
 expect(await display.probe({signal,context:f.context})).toEqual({state:'taken-over'});
 expect(f.begin).toHaveBeenCalledTimes(1);
});
