// Isolated, compiled PI Coffee V2. No real model traffic or production Web.
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm,copyFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';
export async function httpSession({row,policy,knownHosts,password,assets,root,proof,binding,doc,expectedText}){
 const host=resolve(process.env.PC_V2,'dist/src/host');
 const {CoffeeTools}=await import(join(host,'tool-registry/service.js'));
 const {RunnerManager}=await import(join(host,'runners.js'));
 const {createV2DesktopProvider}=await import(join(host,'desktop-r10.js'));
 const {scope,task}=binding;
 const dir=await mkdtemp('/dev/shm/r13-live-');
 const manager=new RunnerManager(dir);
 process.env.COFFEE_DESKTOP_ASSETS=assets;
 process.env.PI_COFFEE_DESKTOP_POSIX_FILE=join(dir,'policy');
 let tools,server;
 async function cleanup(){
  try{await tools?.close()}finally{
   server?.closeAllConnections();server?.close();
   await rm(dir,{recursive:true,force:true});
  }
 }
 try{
  // Runner owns the credential in its normal private mode, in RAM only.
  await manager.handleWeb({action:'save',runner:{...row,name:'R13',password,workdir:''},desktopAllowed:true});
  await copyFile(knownHosts,join(dir,'known_hosts'));
  const target=await manager.boundTarget();
  const revision=target.revision;
  await writeFile(process.env.PI_COFFEE_DESKTOP_POSIX_FILE,JSON.stringify({version:1,devices:[{scope,revision,platform:row.platform,policy}]}),{mode:0o600});
  const provider=await createV2DesktopProvider({root,tasks:[scope+'/'+task],onReminder:async()=>{proof.reminder=true}});
  tools=new CoffeeTools(provider);
  server=createServer((req,res)=>void tools.handle(req,res));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port+'/coffee-tools';
  const ctx={scope,task,engine:process.env.PC_ENGINE??'codex',generation:'one',manager,workspace:root,current:async()=>true};
  const endpoint=tools.open(url,ctx);
  const request=async(tool,args)=>(await fetch(url,{method:'POST',headers:{authorization:'Bearer '+endpoint.token},
   body:JSON.stringify({tool,args})})).json();
  const call=async(name,args)=>{
   const match=(await request('search',{query:name})).matches?.[0];
   assert.equal(match?.name,name);
   const r=await request(ctx.engine==='codex'?name.split('.')[1]:'call',{handle:match.handle,arguments:args});
   if(!['verified','delivered','observed'].includes(r.status))throw Error(name+' '+(r.reason??r.status));
   return r;
  };
  await tools.begin(scope,task,'Edit a document on the assigned computer.',randomUUID());
  const work=tools.desktopWork(scope,task);
  await work.expectDocument({path:doc,expectedText});
  let saved,verified=false;
  proof.http=ctx.engine;
  return {
   async invoke({name,arguments:args,operationId}){
    const result=await call(name,args);
    if(operationId==='save')saved=result.operationId;
    return {result,status:'ok'};
   },
   checkResources:()=>tools.finish(scope,task),
   async verifyReopenedText(id,obs){
    assert.equal(id,'save');assert.ok(saved);
    verified=await work.verifyReopenedText(saved,obs);
    proof.reopenVerified=verified;
    return verified;
   },
   async close(){
    try{
     await tools.settle(scope,task);
     await tools.begin(scope,task,'continue',randomUUID());
     const {previousStop}=await call('desktop.status',{});
     proof.closed=previousStop?.confirmed;
     proof.returned=previousStop?.displayReturned;
    }finally{await cleanup()}
   }
  };
 }catch(e){await cleanup();throw e}
}
