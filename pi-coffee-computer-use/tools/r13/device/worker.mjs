// Single-use, bounded, private NDJSON connection. Never run a model-supplied
// program or use a login shell for an action.
import {openSession,failedAdmission} from './session.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createInterface} from 'node:readline';
const life=new AbortController();
let failure,live,root,closing,busy,expiry,opened=false;
function arm(){
 clearTimeout(expiry);
 expiry=setTimeout(()=>void stop(),30000);
}
function answer(packet){
 if(!process.stdout.destroyed)process.stdout.write(JSON.stringify(packet)+'\n');
}
async function cleanup(id){
 clearTimeout(expiry);
 life.abort();
 let receipt={confirmed:true,displayReturned:true};
 try{
  await busy;
  if(live)receipt=await live.close();
  else if(failure)receipt=failure;
  if(root&&receipt.displayReturned)await rm(root,{recursive:true,force:true});
 }catch{receipt={confirmed:false,displayReturned:false}}
 if(id)answer({id,result:receipt});
 process.stdin.destroy();
}
const stop=id=>closing??=cleanup(id);
for(const sig of ['SIGINT','SIGTERM','SIGHUP'])process.once(sig,()=>void stop());
process.stdout.on('error',()=>void stop());
process.stdin.on('error',()=>void stop());
const lines=createInterface({input:process.stdin});
lines.once('close',()=>void stop());
async function processRequest({name,args={}}){
 if(name==='open'){
  if(opened||!/^[a-f0-9]{64}$/.test(args.owner))throw Error('owner_required');
  opened=true;
  root=await mkdtemp(join(tmpdir(),'pi-desktop-'));
  const {platform,driver,mode,policy}=args;
  live=await openSession({platform,driver,mode,root,policy,guarded:true,signal:life.signal})
   .catch(error=>{failure=failedAdmission(error);throw error});
  return live.status;
 }
 if(!live)throw Error('inspect_first');
 if(!['inspect','run','resources','evidence'].includes(name))throw Error('unsupported_tool');
 return live[name](args);
}
arm();
lines.on('line',line=>{
 if(closing)return;
 if(line.length>2*1024*1024)return void stop();
 let msg;
 try{msg=JSON.parse(line)}catch{return void stop()}
 if(msg?.name==='ping'){arm();return}
 if(!Number.isSafeInteger(msg?.id)||msg.id<=0)return void stop();
 const id=msg.id;
 if(msg.name==='close')return void stop(id);
 if(busy)return answer({id,error:'desktop_busy'});
 busy=processRequest(msg).then(result=>answer({id,result}),e=>answer({id,error:/^[a-z][a-z0-9_]{0,63}$/.test(e?.message)?e.message:'desktop_unavailable'}))
  .finally(()=>{busy=null});
});
