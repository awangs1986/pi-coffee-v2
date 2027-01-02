import {mkdtemp,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {describe,it,expect,vi,afterEach,onTestFinished} from 'vitest';
import {R16} from '../src/host/desktop-artifacts.js';
import {authorize} from '../src/host/desktop-authority.js';
import {desktopDirectory,type DesktopBinding} from '../src/host/desktop-provider.js';
import {DesktopTurn} from '../src/host/tool-registry/desktop.js';
import {DesktopJournal} from '../src/host/desktop-journal.js';
import {configuredDesktopProvider} from '../src/host/desktop-r10.js';
import {createR16Provider} from '../src/host/desktop-r16.js';
import {r16Fixture} from './fixtures/r16-channel.js';

const assets=process.env.PI_COFFEE_R16_TEST_ASSETS;
const baseline=process.env.PI_COFFEE_R14_TEST_ASSETS;
async function directory(){
 const root=await mkdtemp(join(tmpdir(),'r16-candidate-'));
 onTestFinished(()=>rm(root,{recursive:true,force:true}));
 return root;
}
function binding(root:string){
 const cancel=new AbortController(),stopped=vi.fn();
 const b:DesktopBinding={scope:'fixture',task:'doc',engine:'codex',generation:'v1',turn:randomUUID(),
  runtimeId:'fixture',target:{purpose:'testing',alias:'doc',revision:'test-one'},signal:cancel.signal,current:async()=>!cancel.signal.aborted};
 authorize(b,{mode:'control',runnerRoot:root,grantId:'grant',current:b.current,stopped});
 return {b,cancel,stopped};
}
async function fixture(reply?:Parameters<typeof r16Fixture>[0]){
 const root=await directory(),{channel,sent}=r16Fixture(reply);
 const p=await createR16Provider({root,mode:'business',tasks:['fixture/doc'],assets:assets!,channel});
 const {b,cancel,stopped}=binding(root);
 const turn=new DesktopTurn(p,b,'control','request');
 const read=()=>turn.invoke('desktop.inspect',{window:'Fixture'},b.signal,'read');
 const control=()=>turn.invoke('desktop.inspect',{window:'w1',requestControl:true},b.signal,'control');
 const write=()=>turn.invoke('desktop.run',{base:'v1',steps:[{op:'set',ref:'r1',value:'fixture'}]},b.signal,randomUUID());
 onTestFinished(async()=>{await p.shutdown?.();});
 return {root,p,sent,b,cancel,stopped,turn,read,control,write};
}
afterEach(()=>vi.unstubAllEnvs());

it('persists a pending reopen across a cold restart, excluding the other writer',async()=>{
 const root=await directory(),{b}=binding(root),db=await DesktopJournal.open(root);
 try{
  db.opened(b,true);
  db.reserve(b,'request','call',{base:'fresh'},'save',true);
  db.settle(b,'save',{id:'file',dispatch:'sent',status:'verified',progress:'waiting_reopen',fileEvidence:{state:'disk_verified'}});
  db.stopped(b,{confirmed:true});
 }finally{db.close();}
 const next=await DesktopJournal.open(root);
 try{
  expect(next.retirement().ready).toBe(false);
  expect(()=>next.opened(binding(root).b)).toThrow('desktop_stop_unconfirmed');
  const follow=binding(root).b;
  next.opened(follow,true);
  next.reopened(follow,'save');
  next.stopped(follow,{confirmed:true});
  expect(next.retirement().ready).toBe(true);
 }finally{next.close();}
});

describe.skipIf(!assets)('R16 admission and withdrawal with the released npm package',()=>{
 it('loads only on explicit admission, clips tasks to the existing allowlist and respects the global switch',async()=>{
  const root=await directory();
  vi.stubEnv('COFFEE_DESKTOP_ASSETS',undefined);
  vi.stubEnv('PI_COFFEE_R16_MODE','business');
  vi.stubEnv('PI_COFFEE_R16_ASSETS',assets);
  vi.stubEnv('PI_COFFEE_R16_TASKS','fixture/doc,other/doc');
  vi.stubEnv('PI_COFFEE_DESKTOP_TASKS','fixture/doc');
  vi.stubEnv('PI_COFFEE_DESKTOP_SSH','off');
  expect(await configuredDesktopProvider(root)).toBeUndefined();
  vi.stubEnv('PI_COFFEE_DESKTOP_SSH','on');
  const provider=await configuredDesktopProvider(root);
  try{
   expect(desktopDirectory(provider)).toMatchObject({availability:'registered',version:R16.version});
   expect(provider?.accepts?.('fixture','doc')).toBe(true);
   expect(provider?.accepts?.('other','doc')).toBe(false);
   expect(provider?.delivery?.release).toBe('R16');
  }finally{await provider?.shutdown?.();}
 });
 it.skipIf(!baseline)('keeps stable for other tasks, disables a broken candidate and explicitly switches back only on a new Host',async()=>{
  const root=await directory();
  vi.stubEnv('PI_COFFEE_DESKTOP_SSH','on');
  vi.stubEnv('COFFEE_DESKTOP_ASSETS',resolve(baseline!));
  vi.stubEnv('PI_COFFEE_DESKTOP_TASKS',undefined);
  vi.stubEnv('PI_COFFEE_R16_TASKS','fixture/doc');
  vi.stubEnv('PI_COFFEE_R16_MODE','view');
  for(const path of [assets!,join(root,'missing')]){
   vi.stubEnv('PI_COFFEE_R16_ASSETS',path);
   const provider=await configuredDesktopProvider(root);
   try{
    expect(provider?.forTask?.('fixture','doc')?.version).toBe(path===assets?R16.version:undefined);
    expect(provider?.forTask?.('fixture','other')?.version).toBe('0.13.2');
    expect(provider?.accepts?.('fixture','doc')).toBe(path===assets);
    if(path===assets)expect(await provider?.retire?.()).toEqual({ready:true});
   }finally{await provider?.shutdown?.();}
  }
  vi.stubEnv('PI_COFFEE_R16_MODE','off');
  const old=await configuredDesktopProvider(root);
  try{expect(old?.version).toBe('0.13.2');expect(old?.accepts?.('fixture','doc')).toBe(true);}
  finally{await old?.shutdown?.();}
 });
 it('rejects the previous build at handshake without dispatching an observation or switching executors',async()=>{
  const {read,sent,turn}=await fixture(m=>m.name==='open'?{platform:'windows',assistantVersion:R16.version,
   driverVersion:R16.driver,executor:'cua',profile:'full',buildId:'0'.repeat(64)}:undefined);
  expect(await read()).toMatchObject({status:'refused',phase:'handshake',reason:'release_mismatch',dispatch:'not_sent'});
  await turn.close();
  expect(sent.map(x=>x.name)).toEqual(['open','close']);
 });
 it('aborts an active binding exactly once and allows a clean retirement without terminating the SSH relationship',async()=>{
  const {read,control,write,b,cancel,turn,stopped,p,sent}=await fixture();
  expect(await read()).toMatchObject({access:'view'});
  expect(await control()).toMatchObject({access:'control'});
  cancel.abort();
  await turn.close();
  expect(await write()).toMatchObject({status:'refused'});
  expect(stopped).toHaveBeenCalledOnce();
  expect(sent.filter(x=>x.name==='close')).toHaveLength(1);
  expect(sent.some(x=>x.name==='run')).toBe(false);
  expect(await p.lastStop?.(b)).toMatchObject({confirmed:true});
  expect(await p.retire()).toEqual({ready:true});
  await expect(p.open(b)).rejects.toThrow('provider_retired');
 });
 it('keeps the original operation pending without replay or silent rollback',async()=>{
  const {read,control,write,p,turn,sent}=await fixture(m=>m.name==='run'?
   {status:'effect_unknown',operationId:m.args.operationId,dispatch:'unknown'}:undefined);
  await read();await control();
  const first=await write();
  expect(first).toMatchObject({status:'effect_unknown',canReplay:false});
  expect(await write()).toMatchObject({status:'effect_unknown',operationId:first.operationId,canReplay:false});
  await turn.close();
  expect(sent.filter(m=>m.name==='run')).toHaveLength(1);
  expect(await p.retire()).toEqual({ready:false,reason:'pending_receipt'});
 });
 it('holds the durable stop fence when the worker never confirmed close',async()=>{
  const {p,read,turn,root}=await fixture(m=>m.name==='close'?{confirmed:false}:undefined);
  await read();await turn.close();
  expect(turn.stopConfirmed()).toBe(false);
  expect((await p.retire()).ready).toBe(false);
  const next=await DesktopJournal.open(root);
  try{expect(()=>next.opened(binding(root).b)).toThrow('desktop_stop_unconfirmed');}
  finally{next.close();}
 });
 it.each([true,false])('keeps an opened native session through re-observation and records the actual close (%s)',async confirmed=>{
  const root=await directory(),{channel,sent}=r16Fixture(m=>m.name==='close'?{confirmed}:undefined);
  const provider=await createR16Provider({root,mode:'business',tasks:['fixture/doc'],assets:assets!,channel});
  onTestFinished(()=>provider.shutdown!());
  const {b,stopped}=binding(root);
  b.target.purpose='saved';
  const probe=vi.fn(async()=>{});
  probe.mockRejectedValueOnce(Error('ssh_host_key_unverified'));
  authorize(b,{purpose:'saved',nativeDesktop:true,mode:'control',runnerRoot:root,grantId:'native',
   current:b.current,stopped,async withConnection(open){
    await probe();
    return open({host:'fixture.invalid',username:'ops',port:22,platform:'windows'},'known_hosts');
   }});
  const turn=new DesktopTurn(provider,b,'control');
  const read=(signal:AbortSignal=b.signal)=>turn.invoke('desktop.inspect',{window:'Fixture'},signal,randomUUID());
  expect(await read()).toMatchObject({status:'refused',reason:'ssh_host_key_unverified',dispatch:'not_sent'});
  expect(await read()).toMatchObject({status:'observed'});
  probe.mockRejectedValueOnce(Error('desktop_login_probe_failed'));
  expect(await read()).toMatchObject({status:'observed'});
  expect(probe).toHaveBeenCalledTimes(2);
  const cancel=new AbortController();cancel.abort();
  expect(await read(cancel.signal)).toMatchObject({dispatch:'not_sent'});
  expect(turn.stopConfirmed()).toBe(false);
  await turn.close();
  expect(sent.filter(m=>m.name==='close')).toHaveLength(1);
  expect(await provider.lastStop!(b)).toMatchObject({confirmed});
  expect(turn.stopConfirmed()).toBe(confirmed);
 });
});

it('records stop separately from display return and blocks a changed generation on the same handoff',async()=>{
 const root=await directory(),{b}=binding(root),db=await DesktopJournal.open(root);
 try{
  db.opened(b,true);
  db.display(b,'unconfirmed');
  db.stopped(b,{confirmed:true,displayReturned:false});
  expect(db.latest(b)).toMatchObject({confirmed:true,displayReturned:false,display:'unconfirmed'});
  expect(db.retirement()).toMatchObject({ready:false});
  const later={...binding(root).b,generation:'reconnected'};
  expect(()=>db.opened(later)).toThrow('desktop_stop_unconfirmed');
  expect(()=>db.opened({...later,scope:'other'})).not.toThrow();
 }finally{db.close();}
});

it('requires fresh observation on return to the stable bundle, including across an engine replacement',async()=>{
 const root=await directory(),{b}=binding(root),db=await DesktopJournal.open(root);
 try{
  db.opened(b,true);db.stopped(b,{confirmed:true,displayReturned:true});
  expect(db.retirement()).toEqual({ready:true});
 }finally{db.close();}
 const restored=await DesktopJournal.open(root);
 try{
  const old={...binding(root).b,generation:'restored'};
  restored.opened(old);
  expect(restored.reserve(old,'request',undefined,{base:'pre-switch'},'not-sent',true))
   .toMatchObject({reason:'inspect_first',dispatch:'not_sent'});
  expect(restored.latest(old)?.operation).toBeUndefined();
  restored.observed(b);
  expect(restored.requiresObservation(old)).toBe(true);
  restored.observed(old);
  expect(restored.reserve(old,'request',undefined,{base:'after'},'sent',true)).toBeUndefined();
 }finally{restored.close();}
});

it('does not request control from a restored provider until the same turn has re-observed read-only',async()=>{
 const root=await directory(),db=await DesktopJournal.open(root),{b}=binding(root);
 const later={...binding(root).b,generation:'another'};
 const seen:string[]=[];
 try{
  db.opened(b,true);db.stopped(b,{confirmed:true});
  const turn=new DesktopTurn({
   id:'desktop-runner',version:'0.13.2',capabilities:[],journal:db,
   async open(binding){
    db.opened(binding);
    return {async close(){db.stopped(binding,{confirmed:true});},
     async invoke(req){
      seen.push(req.arguments.requestControl?'edit':'read');
      return {status:'ok',result:{status:'observed',view:'fresh',access:req.arguments.requestControl?'control':'view'}};
     }};
   }
  },later,'control','after');
  const observe=(requestControl:boolean)=>turn.invoke('desktop.inspect',{window:'fixture',requestControl},later.signal,randomUUID());
  expect(await observe(true)).toMatchObject({reason:'inspect_first',dispatch:'not_sent'});
  expect(seen).toEqual([]);
  expect(await observe(false)).toMatchObject({status:'observed'});
  expect(await observe(true)).toMatchObject({access:'control'});
  expect(seen).toEqual(['read','edit']);
  await turn.close();
 }finally{db.close();}
});

it.each(['stop_unknown','display_return_unconfirmed'] as const)(
 'keeps an unconfirmed %s across restart despite a worker exit',async reason=>{
 const root=await directory(),{b}=binding(root);
 let db=await DesktopJournal.open(root);
 try{
  db.opened(b,true);
  db.stopped(b,{confirmed:true,displayReturned:true},reason);
  db.close();db=await DesktopJournal.open(root);
  expect(db.latest(b)).toMatchObject(reason==='stop_unknown'?{confirmed:false}:
   {confirmed:true,display:'unconfirmed',displayReturned:false});
  expect(db.retirement().ready).toBe(false);
  expect(()=>db.opened({...b,generation:'v2'},true)).toThrow('desktop_stop_unconfirmed');
 }finally{db.close();}
});

it('only accepts a stop receipt for the exact original turn and closes that session once',async()=>{
 const root=await directory(),{b}=binding(root),db=await DesktopJournal.open(root);
 const close=vi.fn(async()=>{db.stopped(b,{confirmed:true,displayReturned:true});});
 const turn=new DesktopTurn({id:'desktop-runner',version:'0.17.0',delivery:{release:'Rust'},
  journal:db,capabilities:[],async open(){
   db.opened(b,true);
   return {close,async invoke(){return {status:'ok',result:{status:'observed'}};}};
  }},b,'control');
 try{
  await turn.invoke('desktop.status',{},b.signal,'read');
  await Promise.all([turn.close(),turn.close()]);
  expect(close).toHaveBeenCalledTimes(1);
  expect(turn.stopConfirmed()).toBe(true);
  const later={...b,turn:randomUUID()};
  db.opened(later,true);
  db.stopped(later,{confirmed:false});
  expect(turn.stopConfirmed()).toBe(true);
  expect(db.latest(later)?.confirmed).toBe(false);
  await turn.close();expect(close).toHaveBeenCalledTimes(1);
 }finally{db.close();}
});
