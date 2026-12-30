// Independent host and real CLI subprocesses, with a synthetic device only.
// The host owns SSH and the session. No product config, MCP or API key.
import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {createComputerUse} from '@computer-use/provider';
import {bindCli} from '@computer-use/provider/cli';
import {binding} from './standalone.mjs';
import {businessFixture} from './business.mjs';

const device=businessFixture();
const provider=createComputerUse(device.options);
const session=await provider.open(binding('background'));
const cli=await bindCli(session,{signal:device.control.signal});
const entry=join(import.meta.dirname,'../provider/cli.mjs');

async function call(command,args={}){
 const output=await new Promise((resolve,reject)=>{
  const child=execFile(process.execPath,[entry,command],{
   windowsHide:true,env:cli.env,maxBuffer:50*1024*1024
  },(error,stdout)=>stdout?resolve(stdout):reject(error??Error('missing_reply')));
  child.stdin.on('error',reject);
  child.stdin.end(JSON.stringify(args));
 });
 const reply=JSON.parse(output);
 if(reply.status!=='ok')throw Error(reply.reason??reply.status);
 return reply.result;
}

try{
 const first=await call('inspect',{window:'Review'});
 const edit=await call('inspect',{window:first.windowId,requestControl:true});
 const note=edit.controls.find(c=>c.name==='Note'&&c.actions.includes('set'));
 await call('run',{base:edit.view,steps:[{op:'set',ref:note.id,value:'Reviewed ✓'}]});
 const after=await call('inspect',{window:'Review'});
 const receipt=await call('receipt');
 const stop=await call('stop');
 console.log(JSON.stringify({evidence:'synthetic',
  readback:after.controls.find(c=>c.name==='Note').value,
  receipt:receipt.status,confirmed:stop.confirmed}));
}finally{
 await cli.close();
 await provider.shutdown();
}
