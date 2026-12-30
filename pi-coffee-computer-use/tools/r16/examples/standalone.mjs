// A byte-stream fixture for an independent consumer, never a live device.
import {EventEmitter} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {createComputerUse,release} from '@computer-use/provider';
export const binding=(mode='view')=>({scope:'demo',task:'one',generation:1,target:{revision:'local-v1'},mode});
export const hello={platform:'windows',assistantVersion:release.assistant,driverVersion:release.driver,
 profile:release.profile,buildId:release.buildId,scheduler:{engine:'rust',version:release.assistant,protocol:release.protocol},
 executor:'cua',instance:'test-login',workerId:'test-worker',capabilities:{windows:true}};
// Fake endpoints must never read or update a real consumer's receipts.
// Allocate a private root per fixture, with one exit hook per module.
let scratch,serial=0;
function fixtureRoot(){
 if(!scratch){
  const dir=mkdtempSync(join(tmpdir(),'cu-fixture-'));
  process.once('exit',()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  scratch=dir;
 }
 return join(scratch,String(++serial));
}
export function fixture(respond){
 const sent=[],control=new AbortController();
 const options={root:fixtureRoot(),signal:control.signal,current:async()=>true,async channel(){
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
  const reader=createInterface({input:child.stdin});
  reader.on('line',async line=>{
   const m=JSON.parse(line);
   sent.push(m);
   if(m.name==='ping')return;
   const custom=await respond?.(m,child);
   if(custom===null)return;
   const result=custom??({open:hello,inspect:{status:'observed',access:m.args.requestControl?'control':'view',
     windowId:'w1',view:'v1',controls:[]},close:{confirmed:true}})[m.name];
   child.stdout.write(JSON.stringify(result===undefined?{id:m.id,error:'unsupported_tool'}:{id:m.id,result})+'\n');
  });
  return child;
 }};
 return {sent,options,control};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const {options}=fixture();
 const p=createComputerUse(options);
 const s=await p.open(binding());
 try{console.log(JSON.stringify([p.describe(),await s.status(),await s.inspect({window:'doc'})]))}
 finally{await s.close()}
}
