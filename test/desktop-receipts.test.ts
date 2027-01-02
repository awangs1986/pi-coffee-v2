import {it,expect} from 'vitest';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {DesktopTurn} from '../src/host/tool-registry/desktop.js';
import {DesktopJournal} from '../src/host/desktop-journal.js';
import type {DesktopBinding,DesktopReply} from '../src/host/desktop-provider.js';
import type {ManagedProvider} from '../src/host/desktop-authority.js';

const binding=():DesktopBinding=>({scope:'one',task:'job',generation:'g1',target:{purpose:'testing',alias:'pc',revision:'a'.repeat(64)},
 engine:'pi',runtimeId:randomUUID(),turn:randomUUID(),current:async()=>true,signal:new AbortController().signal});
const args={base:'view-secret',steps:[{op:'set',value:'sensitive-title'}]};
const signal=new AbortController().signal;
const verified:DesktopReply={status:'ok',result:{status:'verified',dispatch:'sent',id:'device-1',verifiedThrough:2}};
const unknown:DesktopReply={status:'effect_unknown',result:{dispatch:'unknown'}};
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'desktop-journal-'));
 const sends:string[]=[],queries:string[]=[];
 let result=unknown,lookup=unknown;
 const start=async(b:DesktopBinding,requestId:string)=>{
  const journal=await DesktopJournal.open(root);
  const provider:ManagedProvider={id:'desktop-runner',version:'0.10.0',journal,capabilities:[],
   async open(){journal.opened(b);return {async invoke(req){
    if(req.name==='desktop.inspect')return {status:'ok' as const,result:{status:'observed',view:args.base,access:'control'}};
    sends.push(req.operationId);return result;
   },async receipt(id:string){queries.push(id);return lookup;},async close(){}};},
   async lastStop(who){return journal.latest(who);}};
  const turn=new DesktopTurn(provider,b,'control',requestId);
  const run=(call='a',body=args)=>turn.invoke('desktop.run',body,signal,randomUUID(),call.repeat(64));
  const inspect=()=>turn.invoke('desktop.inspect',{requestControl:true},signal,randomUUID());
  const status=()=>turn.invoke('desktop.status',{},signal,randomUUID());
  return {inspect,run,status,journal};
 };
 return {root,start,sends,queries,reply:(r:DesktopReply)=>{result=r;},answer:(r:DesktopReply)=>{lookup=r;},
  dispose:()=>rm(root,{recursive:true,force:true,maxRetries:3})};
}
it('reconciles only the original host id after a lost reply, query refusal, new turn and restart',async()=>{
 const f=await fixture();
 try{
  const first=await f.start(binding(),'r1');
  await first.inspect();
  expect(await first.run()).toMatchObject({status:'effect_unknown',canReplay:false});
  first.journal.close();
  const b=binding(),resumed=await f.start(b,'r2');
  f.answer({status:'refused',reason:'binding_changed',result:{status:'refused',dispatch:'not_sent'}});
  await resumed.status();
  expect(resumed.journal.latest(b)?.operation).toMatchObject({operationId:f.sends[0],status:'effect_unknown',dispatch:'unknown'});
  await resumed.inspect();
  expect(await resumed.run('b')).toMatchObject({status:'effect_unknown',canReplay:false});
  expect(f.sends).toHaveLength(1);
  f.answer(verified);
  await resumed.status();
  expect(new Set(f.queries)).toEqual(new Set([f.sends[0]]));
  expect(resumed.journal.latest(b)?.operation).toMatchObject({operationId:f.sends[0],id:'device-1',status:'verified'});
  for(const other of [{...b,generation:'g2'},{...b,scope:'other'},{...b,task:'other'},
    {...b,target:{...b.target,revision:'a'.repeat(63)+'b'}}])expect(resumed.journal.latest(other)).toBeUndefined();
  resumed.journal.close();
 }finally{await f.dispose();}
});
it('keeps a single operation across RPC ids, rejects conflicts, permits a new explicit request and never journals raw input',async()=>{
 const f=await fixture();
 try{
  f.reply(verified);
  const a=await f.start(binding(),'request1');
  await a.inspect();await a.run();a.journal.close();
  const b=await f.start(binding(),'request1');
  expect(await b.run('b')).toMatchObject({status:'verified',operationId:f.sends[0],replay:true,id:'device-1'});
  expect((await b.run('c',{...args,steps:[]})).reason).toBe('operation_conflict');
  b.journal.close();
  const c=await f.start(binding(),'request2');
  await c.inspect();await c.run('d');c.journal.close();
  expect(new Set(f.sends).size).toBe(2);
  const db=await readFile(join(f.root,'host-receipts','desktop.sqlite'));
  for(const text of ['view-secret','sensitive-title'])expect(db.includes(text)).toBe(false);
 }finally{await f.dispose();}
});
it('preserves independent stop, early display failure and device withdrawal with no device crossover',async()=>{
 const f=await fixture();
 try{
  const b=binding(),{journal}=await f.start(b,'r1');
  journal.opened(b);
  journal.display(b,'unconfirmed','display_return_unconfirmed');
  journal.stopped(b,{confirmed:true,lastOperation:{id:'device-2',status:'effect_unknown',verifiedThrough:1}});
  expect(journal.latest(b)).toMatchObject({display:'unconfirmed',displayReason:'display_return_unconfirmed',confirmed:true,
   outcome:'effect_unknown',lastOperation:{id:'device-2',verifiedThrough:1}});
  const other=binding();
  journal.opened(other);journal.stopped(other,{confirmed:false,displayReturned:true});
  journal.stopped(b,{confirmed:true});
  expect(journal.latest(b)).toMatchObject({display:'returned',confirmed:false});
  journal.close();
 }finally{await f.dispose();}
});
it('does not dispatch when the durable intent cannot be committed',async()=>{
 const f=await fixture();
 try{
  const b=binding(),{journal,inspect,run}=await f.start(b,'r1');
  await inspect();journal.close();
  expect(await run()).toMatchObject({status:'refused',dispatch:'not_sent'});
  expect(f.sends).toHaveLength(0);
  await writeFile(join(f.root,'bad'),'x');
  await expect(DesktopJournal.open(join(f.root,'bad'))).rejects.toThrow();
 }finally{await f.dispose();}
});
it('records verified file proof without its private payload and keeps an ambiguous save fenced across targets',async()=>{
 const f=await fixture();
 try{
  const b=binding(),a=await f.start(b,'save');
  f.reply({status:'ok',result:{status:'effect_unknown',reason:'pending_receipt',dispatch:'sent',effect:'unknown',
   id:'save-17',progress:'waiting_reopen',fileEvidence:{state:'disk_verified',sha256:'a'.repeat(64),bytes:7,path:'private-path'}}});
  await a.inspect();
  expect(await a.run()).toMatchObject({status:'verified',deviceStatus:'effect_unknown'});
  const op=a.journal.latest(b)?.operation;
  expect(op).toMatchObject({id:'save-17',status:'verified',fileEvidence:{state:'disk_verified',bytes:7}});
  expect(op?.fileEvidence).not.toHaveProperty('path');
  a.journal.close();
  const second=await f.start(binding(),'save-again');
  f.reply(unknown);await second.inspect();await second.run();second.journal.close();
  const other=await f.start({...binding(),target:{...b.target,revision:'x'}},'new-target');
  await other.inspect();
  expect(await other.run()).toEqual({status:'refused',reason:'unresolved_prior_operation',dispatch:'not_sent',canReplay:false});
  expect(f.sends).toHaveLength(2);
  other.journal.close();
 }finally{await f.dispose();}
});
it.each(['verified','delivered'])('keeps disk proof of a %s save separate from close, exit, later unknown input and restart',async(status)=>{
 const f=await fixture(),b=binding();
 let journal=await DesktopJournal.open(f.root);
 try{
  journal.opened(b);
  const write=(id:string,extra:Record<string,unknown>={})=>{
   expect(journal.reserve(b,'request',undefined,{base:id},id,true)).toBeUndefined();
   journal.settle(b,id,{id:'device-'+id,status:'verified',dispatch:'sent',...extra});
  };
  const evidence={progress:'waiting_reopen',fileEvidence:{state:'disk_verified',sha256:'b'.repeat(64),path:'private'}};
  write('save',{...evidence,status});write('close');
  const pending=journal.latest(b)!;
  expect(pending.document).toEqual({operationId:'save',file:'disk_verified',progress:'waiting_reopen'});
  journal.reopened(b,'save');
  expect(journal.latest(b)!.revision).toBeGreaterThan(pending.revision);
  write('exit');
  journal.stopped(b,{confirmed:true,lastOperation:{id:'device-exit',status:'verified'}});
  journal.close();journal=await DesktopJournal.open(f.root);
  expect(journal.latest(b)).toMatchObject({operation:{operationId:'exit'},confirmed:true,
    document:{operationId:'save',progress:'reopened',file:'disk_verified'}});
  expect(journal.latest({...b,target:{...b.target,revision:'different'}})).toBeUndefined();
  journal.opened({...b,turn:randomUUID()});
  expect(journal.latest(b)?.document?.progress).toBe('reopened');
  journal.opened(b);
  write('new',evidence);
  journal.reopened(b,'save');
  expect(journal.latest(b)?.document).toMatchObject({operationId:'new',progress:'waiting_reopen'});
  expect(journal.reserve(b,'request',undefined,{base:'uncertain'},'uncertain',true)).toBeUndefined();
  journal.reopened(b,'new');
  expect(journal.latest(b)).toMatchObject({operation:{operationId:'uncertain',status:'effect_unknown'},
    document:{operationId:'new',progress:'reopened'}});
  expect(journal.reserve(b,'another',undefined,{base:'next'},'next',true)).toMatchObject({status:'effect_unknown',canReplay:false});
 }finally{journal.close();await f.dispose();}
});
it('never infers reopened text from the raw action or from missing disk evidence',async()=>{
 const f=await fixture(),b=binding(),journal=await DesktopJournal.open(f.root);
 try{
  journal.opened(b);
  journal.reserve(b,'request',undefined,{base:'v'},'save',true);
  journal.settle(b,'save',{status:'verified',id:'saved',dispatch:'sent',progress:'reopened',fileEvidence:{state:'mismatch'}});
  journal.reopened(b,'save');
  expect(journal.latest(b)?.document).toEqual({operationId:'save',file:'mismatch'});
 }finally{journal.close();await f.dispose();}
});
it('surfaces a rejected close and cannot infer a successful stop from missing device evidence',async()=>{
 const b=binding(),f=await fixture();
 try{
  const journal=await DesktopJournal.open(f.root);
  const turn=new DesktopTurn({id:'desktop-runner',version:'0.10.0',capabilities:[],journal,
    async open(){journal.opened(b);return {async invoke(){return {status:'ok',result:{status:'observed'}};},
     async close(){throw Error('stop lost');}};},
    closeFailed(who){journal.stopped(who,{confirmed:false});}
   },b,'view','observe-only');
  await turn.invoke('desktop.inspect',{},signal,randomUUID());
  await expect(turn.close()).rejects.toThrow('stop lost');
  expect(journal.latest(b)).toMatchObject({confirmed:false,outcome:'none'});
  journal.close();
 }finally{await f.dispose();}
});

it.each(['confirmed','stop_lost','display_lost','revoked','unproven'])('renews only a settled R12 save at the next named inspect (%s)',async mode=>{
 const f=await fixture(),b=binding(),journal=await DesktopJournal.open(f.root);
 let opens=0,saves=0,closed=0,sequence=0;
 const provider:ManagedProvider={id:'desktop-runner',version:'0.10.0',journal,capabilities:[],
  async open(binding){journal.opened(binding);const n=++opens;
   return {async invoke(req){
    if(req.name==='desktop.inspect')return {status:'ok' as const,result:{status:'observed',
     access:req.arguments.requestControl?'control':'view',view:'v'+ ++sequence,windowId:'editor',commands:['keys'],
     focused:true,canSwitch:true,capabilities:{display:'verified'}}};
    if(n===2)return verified;
    saves++;
    return {status:'ok' as const,result:{id:'save',status:'delivered',dispatch:'sent',effect:'save_requested',
     progress:'waiting_reopen',fileEvidence:{state:mode==='unproven'?'missing':'disk_verified'}}};
   },async receipt(){return unknown;},async close(){
    closed++;journal.stopped(binding,{confirmed:mode!=='stop_lost',displayReturned:mode!=='display_lost',lastOperation:{id:'save',status:'verified'}});
   }};
  }};
 const turn=new DesktopTurn(provider,b,'control','request',async()=>mode==='revoked'?undefined:{...b});
 const inspect=()=>turn.invoke('desktop.inspect',{window:'editor',requestControl:true},signal,randomUUID());
 try{
  await inspect();
  const save={base:'v1',steps:[{op:'keys',keys:['Ctrl+S']}]};
  await turn.invoke('desktop.run',save,signal,randomUUID());
  expect(closed).toBe(0);
  const view=await inspect();
  if(mode==='confirmed'){
   expect(view).toMatchObject({status:'observed',access:'view'});
   expect(journal.latest(b)?.confirmed).toBe(false);
   expect(await turn.invoke('desktop.run',save,signal,randomUUID())).toMatchObject({replay:true});
   const next=await inspect();
   expect(await turn.invoke('desktop.run',{base:next.view,steps:[{op:'invoke',ref:'w:systemClose'}]},signal,randomUUID())).toMatchObject({status:'verified'});
   expect(journal.latest(b)?.document?.progress).toBe('waiting_reopen');
  }else if(mode!=='unproven')expect(view.status).toBe('refused');
  expect(opens).toBe(mode==='confirmed'?2:1);
  expect(saves).toBe(1);
 }finally{await turn.close();journal.close();await f.dispose();}
});

it('retains bounded provider facts on an original-id query without persisting arbitrary text',async()=>{
 const f=await fixture();
 try{
  const b=binding(),a=await f.start(b,'request1');
  f.reply({status:'effect_unknown',phase:'dispatch',reason:'receipt_unconfirmed',
   result:{status:'effect_unknown',dispatch:'sent',effect:'unknown',detail:'private-window-title'}});
  await a.inspect();await a.run();
  const facts={status:'effect_unknown',phase:'dispatch',reason:'receipt_unconfirmed',effect:'unknown',
   operationId:f.sends[0],dispatch:'sent',canReplay:false};
  expect(a.journal.latest(b)?.operation).toMatchObject(facts);
  expect(await a.run('b')).toMatchObject({...facts,replay:true});
  expect(f.sends).toHaveLength(1);
  a.journal.close();
  const bytes=await readFile(join(f.root,'host-receipts','desktop.sqlite'));
  expect(bytes.includes('private-window-title')).toBe(false);
 }finally{await f.dispose();}
});
