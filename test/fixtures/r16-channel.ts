import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import type {Binding,ChannelRequest} from '../../src/host/desktop-r16-contract.js';
import {R16} from '../../src/host/desktop-artifacts.js';

type Command={id:string;name:string;args:Record<string,unknown>};
// Only the far end of the duplex channel is synthetic. Exercise the released
// npm module, including its validators, handshake and receipt ledger.
export function r16Fixture(reply?:(m:Command)=>unknown){
 const sent:Command[]=[],contexts:Binding[]=[];
 async function channel({context}:ChannelRequest){
  contexts.push(context);
  const stream=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
  createInterface({input:stream.stdin}).on('line',line=>{
   const m:Command=JSON.parse(line);
   sent.push(m);
   if(m.name==='ping')return;
   const defaults:Record<string,unknown>={
    open:{platform:'windows',assistantVersion:R16.version,driverVersion:R16.driver,executor:'cua',
     profile:'full',buildId:R16.buildId,scheduler:{engine:'rust',version:R16.version,protocol:1},
     workerId:'fixture-worker',instance:'fixture-login',capabilities:{windows:true}},
    inspect:{status:'observed',access:m.args.requestControl?'control':'view',windowId:'w1',view:'v1',controls:[]},
    run:{status:'delivered',dispatch:'sent',operationId:m.args.operationId},
    close:{confirmed:true}
   };
   const result=reply?.(m)??defaults[m.name];
   stream.stdout.write(JSON.stringify(result?{id:m.id,result}:{id:m.id,error:'unsupported_tool'})+'\n');
  });
  return stream;
 }
 return {sent,contexts,channel};
}
