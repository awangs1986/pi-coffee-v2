import {it,expect} from 'vitest';
import {createServer} from 'node:http';
import {mkdir,mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HostSession} from '../src/host/session.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';

// No network SSH client is used. The absolute executable is a two-alias
// fixture so the test cannot connect to a real machine even if PATH changes.
it('preserves independent native administration before, during and after assistance',async()=>{
 const cwd=await mkdtemp(join(tmpdir(),'native-ops-'));
 const agentDir=join(cwd,'agent'),alias=join(cwd,'ssh'),log=join(cwd,'calls');
 await mkdir(agentDir);
 await writeFile(alias,'#!/bin/sh\necho "$1" >> "'+log+'"\ncase "$1" in\n web-a|db-b) echo "from-$1";;\n *) echo site-unavailable; exit 1;;\nesac\n',{mode:0o700});
 const results:string[]=[],calls=['web-a','db-b','missing','web-a'];
 const provider=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw),last=body.messages.at(-1);
  const host=last.role==='user'?calls.shift():undefined;
  if(last.role==='tool')results.push(JSON.stringify(last.content));
  const delta=host?{role:'assistant',tool_calls:[{index:0,id:'call_'+randomUUID().replaceAll('-',''),type:'function',
    function:{name:'bash',arguments:JSON.stringify({command:'"'+alias+'" '+host})}}]}:{role:'assistant',content:'done'};
  res.writeHead(200,{'content-type':'text/event-stream'});
  for(const choice of [{index:0,delta,finish_reason:null},{index:0,delta:{},finish_reason:host?'tool_calls':'stop'}])
   res.write('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'fixture',choices:[choice]})+'\n\n');
  res.end('data: [DONE]\n\n');
 });
 await new Promise<void>(r=>provider.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+(provider.address() as any).port;
 await writeFile(join(agentDir,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:url+'/v1',api:'openai-completions',apiKey:'synthetic',models:[{id:'fixture',name:'fixture',input:['text'],contextWindow:128000,maxTokens:2048}]}}}));
 const factory=new RpcPiSessionFactory({cwd,agentDir,provider:'fixture',model:'fixture',sessionDir:join(cwd,'sessions'),
  coffeeTools:async()=>({url:'http://127.0.0.1:1/coffee-tools',token:'synthetic'}),
  args:['--offline','--no-skills','--no-extensions'],env:{PI_OFFLINE:'1',PI_COFFEE_INITIAL_MODE:'work'}});
 const s=new HostSession({id:randomUUID(),factory,beforeDelivery:async(_,__,id)=>id?.startsWith('web-sshme-')});
 try{
  await s.start();
  for(const prefix of ['web-','web-sshme-','web-','web-']){
   const id=prefix+randomUUID(),before=results.length;
   await s.preparePrompt(id);await s.prompt(id,'Read the next server status');
   await expect.poll(()=>results.length,{timeout:10000}).toBe(before+1);
   await expect.poll(async()=>(await s.readNativeState()).isStreaming).toBe(false);
  }
  expect(await readFile(log,'utf8')).toBe('web-a\ndb-b\nmissing\nweb-a\n');
  expect(results).toEqual(['from-web-a','from-db-b','site-unavailable','from-web-a'].map(x=>expect.stringContaining(x)));
  expect(results.join('')).not.toMatch(/sshme|configure a test/i);
 }finally{await s.stop();provider.closeAllConnections();provider.close();await rm(cwd,{recursive:true,force:true});}
},65000);
