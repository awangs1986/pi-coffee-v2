import {it,expect} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DesktopTurn} from '../src/host/tool-registry/desktop.js';
import {DesktopJournal} from '../src/host/desktop-journal.js';
import type {DesktopBinding,DesktopReply} from '../src/host/desktop-provider.js';
import type {ManagedProvider} from '../src/host/desktop-authority.js';

function binding():DesktopBinding{
 return {scope:'test',task:'one',generation:'g',engine:'codex',runtimeId:'runtime',turn:'turn',
  signal:new AbortController().signal,current:async()=>true,target:{purpose:'testing',alias:'fixture',revision:'v1'}};
}

it.each(['verified','not_sent','lost','wrong_operation','wrong_ack','revoked','unsettled'])(
 'durably reconciles only the old input after a read-only observation (%s)',async scenario=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-141-'));
 const b=binding(),writes:string[]=[],queries:string[]=[];
 let journal=await DesktopJournal.open(root),observed=false,live=true;
 b.current=async()=>live;
 const terminal=scenario==='not_sent'?{status:'refused',dispatch:'not_sent'}:{status:'verified',dispatch:'sent'};
 const unknown:DesktopReply={status:'effect_unknown',result:{status:'effect_unknown',dispatch:'unknown'}};
 const provider:ManagedProvider={id:'desktop-runner',version:'0.13.1',journal,capabilities:[],
  async open(){
   journal.opened(b);
   return {
    async invoke(req){
     if(req.name==='desktop.run'){writes.push(req.operationId);return unknown;}
     if(req.arguments.requestControl)return {status:'ok' as const,result:{status:'observed',access:'control',view:'view-'+writes.length}};
     observed=true;
     return {status:'ok' as const,result:{status:'observed',access:'view',
      reconciliation:{...terminal,id:scenario==='wrong_ack'?'another':'original',settled:scenario!=='unsettled'}}};
    },
    async receipt(id:string):Promise<DesktopReply>{
     queries.push(id);
     if(!observed||scenario==='lost'||scenario==='wrong_ack'||scenario==='unsettled')return unknown;
     if(scenario==='revoked')live=false;
     return {status:scenario==='not_sent'?'refused':'ok',result:{...terminal,
      operationId:scenario==='wrong_operation'?'other':id,id:'device-action'}};
    },
    async close(){}
   };
  }};
 try{
  const turn=new DesktopTurn(provider,b,'control','req');
  const inspect=(requestControl:boolean)=>turn.invoke('desktop.inspect',{window:'example',requestControl},b.signal,'check');
  const run=(id:string)=>turn.invoke('desktop.run',{base:'view-'+writes.length,steps:[{op:'invoke',ref:'button'}]},b.signal,id);
  await inspect(true);
  expect(await run('original')).toMatchObject({status:'effect_unknown',canReplay:false});
  await inspect(false);
  const resolved=scenario==='verified'||scenario==='not_sent';
  const expected=resolved?terminal.status:'effect_unknown';
  expect(journal.latest(b)?.operation).toMatchObject({operationId:'original',status:expected,canReplay:false});
  expect(new Set(queries)).toEqual(new Set(['original']));
  expect(writes).toEqual(['original']);
  journal.close();
  journal=await DesktopJournal.open(root);
  provider.journal=journal;
  expect(journal.latest(b)?.operation?.status).toBe(expected);
  if(!live)return;
  await inspect(true);
  await run('new-action');
  expect(writes).toEqual(resolved?['original','new-action']:['original']);
 }finally{journal.close();await rm(root,{recursive:true,force:true,maxRetries:3});}
});

it('checks trusted command resources without opening a desktop and stops on revocation',async()=>{
 const b=binding(),records:unknown[]=[],checks:unknown[]=[];
 let live=true;
 b.current=async()=>live;
 const provider:ManagedProvider={id:'desktop-runner',version:'0.13.1',capabilities:[],
  async open(){throw Error('no device access');},
  resources:{probe:async()=> 'trusted-probe'} as NonNullable<ManagedProvider['resources']>,
  work:()=>({
   async register(record:unknown){records.push(record);return {ref:'one'};},
   async check(input:unknown){checks.push(input);return {reminder:'done'};}
  } as unknown as ReturnType<NonNullable<ManagedProvider['work']>>)};
 const turn=new DesktopTurn(provider,b,'control','req');
 const work=turn.work()!;
 turn.setCommandProbe(async query=>{expect(query).toBe('trusted-probe');return undefined;});
 await work.commandLaunched('launch1');
 expect(records).toEqual([{source:'runner',launchId:'runner/launch1',retention:'unknown'}]);
 expect(await turn.finish()).toMatchObject({reminder:'done'});
 expect(checks).toHaveLength(1);
 live=false;
 await expect(work.commandLaunched('launch2')).rejects.toThrow('binding_changed');
 expect(await turn.finish()).toBeUndefined();
 expect(checks).toHaveLength(1);
});
