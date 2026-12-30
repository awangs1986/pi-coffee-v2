// Synthetic protocol exercise for an independent host. It does not connect to
// a machine, start Rust or assert that a Windows task has been accepted.
import {createComputerUse,release} from '@computer-use/provider';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {binding,fixture,hello} from './standalone.mjs';

const refuse=reason=>({status:'refused',dispatch:'not_sent',reason});
const unknown={status:'effect_unknown',dispatch:'unknown',reason:'receipt_unavailable'};

// The state here belongs to the fake device. Only the verifier reads it.
// A consumer obtains all its observations and receipts from the public API.
export function businessFixture(scenario='success'){
 if(!['success','loss','unknown','stop'].includes(scenario))throw Error('unknown_fixture');
 let value='Pending',view,seq=0,receipt,writes=0,login=0,windowId,held;
 const token=randomUUID();
 const endpoint=fixture(({name,args},child)=>{
  if(name==='open'){
   if(login&&(args.expectedInstance!==hello.instance||args.previousWorker!=='worker-'+login))
    return refuse('stop_unknown');
   windowId='window-'+(++login);
   held=false;
   return {...hello,workerId:'worker-'+login,capabilities:{windows:true,controls:true,input:{background:true}}};
  }
  if(name==='inspect'){
   if(!['Review',windowId].includes(args.window))return refuse('window_not_found');
   if(args.requestControl&&args.window!==windowId)return refuse('inspect_first');
   held=!!args.requestControl;
   view='view-'+(++seq);
   return {status:'observed',dispatch:'not_sent',windowId,view,
    access:args.requestControl?'control':'view',controls:[{id:'note-'+seq,role:'Edit',
     name:'Note',enabled:true,value,actions:args.requestControl?['set']:[]}]};
  }
  if(name==='run'){
   const step=args.steps?.[0];
   if(!held||!view||args.base!==view||args.steps?.length!==1||step?.op!=='set'||
      step.ref!=='note-'+seq||typeof step.value!=='string')return refuse('invalid_control');
   view=undefined;
   ++writes;
   value=step.value;
   if(scenario==='unknown')return unknown;
   receipt={status:'verified',dispatch:'sent',operationId:args.operationId,
    effect:'value_readback',route:'background',executor:'cua'};
   if(scenario==='loss'){
    // Application already received the edit. Drop stdout before returning it.
    held=false;
    child.stdout.end();
    return null;
   }
   return receipt;
  }
  if(name==='reconcile'){
   if(receipt?.operationId!==args.id||args.ack!==undefined&&args.ack!==token)return unknown;
   return {...receipt,token,settled:args.ack===token};
  }
  if(name==='receipt')return receipt?.operationId===args.id?receipt:unknown;
  if(name==='close'){held=false;return {confirmed:true}}
 });
 return {...endpoint,writes:()=>writes};
}

export async function runBusiness(scenario='success'){
 const device=businessFixture(scenario);
 const root=await mkdtemp(join(tmpdir(),'cu-example-'));
 const provider=createComputerUse({...device.options,root});
 const sample={evidence:'synthetic',scenario,profile:release.profile,buildId:release.buildId};
 try{
  const session=await provider.open(binding('background'));
  const first=await session.inspect({window:'Review'});
  const {result:status}=await session.status();
  sample.handshake=first.status==='ok'&&status.state==='connected'&&
   status.assistantVersion===release.assistant&&status.driverVersion===release.driver&&
   status.profile===release.profile&&status.buildId===release.buildId&&
   status.scheduler?.version===release.assistant&&status.scheduler?.protocol===release.protocol;
  if(!sample.handshake)throw Error(first.reason??'invalid_handshake');
  const window=first.result.windowId;
  const {result:edit}=await session.inspect({window,requestControl:true});
  const field=edit.controls?.find(c=>c.name==='Note'&&c.actions.includes('set'));
  if(edit.access!=='control'||!field)throw Error('background_control_unavailable');
  const id=randomUUID(); // trusted host metadata, never a model argument
  const input={base:edit.view,steps:[{op:'set',ref:field.id,value:'Reviewed ✓'}]};
  if(scenario==='stop')await session.close();
  const result=await session.run(input,id);
  sample.initial=result.result.status;
  if(scenario!=='stop'){
   // A reconnect invalidates old window IDs. Re-observe, never repeat run().
   const after=await session.inspect({window:'Review'});
   sample.reconciled=after.result.reconciliation?.settled===true;
   sample.readback=after.result.controls?.find(c=>c.name==='Note')?.value;
   sample.receipt=(await session.receipt(id)).result.status;
   sample.resume=(await session.resumeReceipt(id)).next;
  }
  sample.closed=(await session.close()).confirmed;
  sample.events=device.sent.map(m=>m.name).filter(n=>n!=='ping');
  sample.writes=device.writes();
  return sample;
 }finally{
  await provider.shutdown();
  // Only the isolated synthetic fixture may discard its disposable ledger.
  await rm(root,{recursive:true,force:true,maxRetries:3});
 }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 console.log(JSON.stringify(await runBusiness(process.argv[2])));
}
