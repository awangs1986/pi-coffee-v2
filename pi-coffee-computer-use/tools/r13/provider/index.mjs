// R13 is a boundary around the immutable R12 Windows provider.
import {createDesktopProvider as createWindows} from '../windows/index.mjs';
export * from '../windows/index.mjs';
import {createHash} from 'node:crypto';
import {journal} from './journal.mjs';
import {currentCheckpoint,recordClosure,wasClosed,confirmReopen,verifyReopenedText} from '../windows/receipts.mjs';
import {open,readFile,mkdir,writeFile,rename} from 'node:fs/promises';
import {join} from 'node:path';
const hash=parts=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const version='0.12.0';
const unknown=()=>({status:'effect_unknown',reason:'receipt_unavailable',result:{status:'effect_unknown',dispatch:'unknown',canReplay:false}});
const refused=reason=>({status:'refused',reason,result:{status:'refused',reason,dispatch:'not_sent',canReplay:false}});
const reason=e=>/^[a-z][a-z_0-9]{1,63}$/.test(e?.message)?e.message:'desktop_unavailable';
const identity=b=>[b.scope,b.task,b.generation,b.target.purpose,b.target.revision];
async function policyFor(path,b,platform){
 if(!path)return {};
 const f=await open(path,'r');
 try{
  const s=await f.stat();
  if(!s.isFile()||s.nlink!==1||s.size>262144||process.platform!=='win32'&&(s.uid!==process.getuid()||(s.mode&0o077)))throw Error();
  const conf=JSON.parse(await f.readFile('utf8'));
  if(conf.version!==1||!Array.isArray(conf.devices))throw Error();
  const rows=conf.devices.filter(row=>row.scope===b.scope&&row.platform===platform&&row.revision===b.target.revision);
  if(rows.length>1)throw Error();
  return rows[0]?.policy??{};
 }catch{throw Error('invalid_desktop_policy')}finally{await f.close()}
}
export async function createDesktopProvider(options){
 const grants=new WeakMap(),sessions=new Map();
 let shutting;
 const base=await createWindows({...options,resolve:b=>grants.get(b)??options.resolve(b)});
 const capabilities=structuredClone(base.capabilities);
 for(const c of capabilities){
  if(c.name==='desktop.inspect')c.description='Select an app or title. Inspect its returned ID before requesting control. Controls, foreground and window image availability are independent. '+c.description.replace('SSH starts the Windows assistant. ','');
  if(c.name==='desktop.run')c.description='Linux/macOS: send one observed action per call, optionally followed by check, wait, or waitChange. For a pixel action (including Mac drag) use a fresh focused crop and waitChange. After relock observe the app anew by title before requesting control. Select only if offered. Confirm the result before continuing. Never retry unknown effects. Windows: '+c.description;
 }
 async function openSession(binding){
  if(shutting||!binding?.scope||!binding.task||!binding.generation||!binding.target?.revision||
    !['codex','pi'].includes(binding.engine)||!binding.runtimeId||!binding.turn||!(binding.signal instanceof AbortSignal)||
    binding.target.purpose!=='testing'||binding.signal?.aborted||!await binding.current())throw Error('binding_changed');
  const grant=await options.resolve(binding);
  if(!grant||!await grant.current()||!['control','view','background'].includes(grant.mode))throw Error('desktop_not_authorized');
  const platform=grant.platform??'windows';
  const key=hash([binding.scope,binding.task]);
  await sessions.get(key)?.close();
  if(platform==='windows'){
   grants.set(binding,grant);
   try{return await base.open(binding)}finally{grants.delete(binding)}
  }
  if(!['linux','macos'].includes(platform)||!grant.grantId)throw Error('invalid_desktop_platform');
  const b=Object.freeze({...binding,target:Object.freeze({...binding.target})});
  const signature=hash(identity(b)),history=journal(options.root,b);
  const policy=structuredClone(grant.posixPolicy??await policyFor(options.posixFile??process.env.PI_COFFEE_DESKTOP_POSIX_FILE,b,platform));
  const cancel=new AbortController(),work=base.work(b);
  let client,connecting,status,closing,busy=false,last,stopped=false,observation,sampling;
  const storage=join(options.root,'posix-resources'),ledger=join(storage,hash([b.scope,b.task,platform,b.target.purpose,b.target.revision]));
  async function sample(){
   if(!client||!status)return refused('inspect_first');
   const prior=await readFile(ledger,'utf8').then(JSON.parse,e=>{if(e.code==='ENOENT')return [];throw e});
   const {records,summary}=await client.request('resources',{prior});
   if(!summary||!Array.isArray(records))throw Error('probe_unavailable');
   await mkdir(storage,{recursive:true,mode:0o700});
   const tmp=ledger+'.'+hash([b.turn,Date.now(),process.pid]);
   await writeFile(tmp,JSON.stringify(records),{mode:0o600,flag:'wx'});
   await rename(tmp,ledger);
   if(summary.reminder&&options.onReminder&&!b.signal.aborted){
    try{await options.onReminder(binding,summary.reminder)}catch{summary.notificationFailed=true}
   }
   return summary;
  }
  const collect=()=>sampling??=sample().finally(()=>{sampling=null});
  const authorized=async()=>!b.signal.aborted&&hash(identity(binding))===signature&&
    await binding.current()&&await grant.current()&&!b.signal.aborted;
  const valid=async()=>!closing&&!shutting&&await authorized()&&!closing;
  async function connect(){
   const channel=options.connect??(await import('./transport.mjs')).connect;
   if(!await valid())throw Error('binding_changed');
   client=await channel({platform,grant,policy,assets:options.assets??process.env.COFFEE_DESKTOP_ASSETS,signal:cancel.signal,valid,authorized});
   if(!await valid())throw Error('binding_changed');
   const settings=client.policy??policy;
   const pending=platform==='macos'&&settings.allowReconnect===true&&await history.pending()!==null;
   if(!await valid())throw Error('binding_changed');
   status=await client.request('open',{platform,policy:pending?{...settings,allowReconnect:false}:settings,
    driver:client.driver,mode:grant.mode,owner:hash(identity(b))});
   if(status.platform!==platform||status.assistantVersion!==version||status.driverVersion!=='0.84.1')throw Error('driver_version_mismatch');
   return client;
  }
  async function perform(req){
   if(!await valid()||req.signal?.aborted)return refused('binding_changed');
   const a=structuredClone(req.arguments??{});
   const name=req.name.split('.')[1];
   if(!['desktop.status','desktop.inspect','desktop.run'].includes(req.name))return refused('unsupported_tool');
   if(name==='status')return {status:'ok',result:{status:'observed',state:status?'connected':'unverified',...status,access:grant.mode}};
   if(name==='inspect'&&(!a.window||typeof a.window!=='string'))return refused('window_required');
   if(grant.mode==='view'&&(name==='run'||a.requestControl))return refused('view_only');
   if(!connecting&&(name==='run'||a.requestControl))return refused('inspect_first');
   const c=await (connecting??=connect());
   if(!await valid()||req.signal?.aborted)return refused('binding_changed');
   const previous=observation;
   observation=undefined;
   let spec,before;
   const action=a.steps?.[0];
   const saveShortcut=action?.op==='key'?action.key:action?.op==='keys'?action.keys?.[0]:undefined;
   const explicitSave=/^(ctrl|cmd)\+s$/i.test(saveShortcut??'');
   if(name==='run'&&grant.saveTarget&&(explicitSave||['invoke','click','doubleClick'].includes(action?.op))){
    spec=await grant.saveTarget(binding,req.operationId);
    if(spec){
     req.savePath=spec.path;
     req.window=previous?.windowId;
     try{before=await c.request('evidence',{spec:{path:spec.path}},req.signal)}
     catch{return refused('file_unavailable')}
     if(!['missing','observed'].includes(before?.state)||!await valid()||req.signal?.aborted)return refused('file_unavailable');
    }
   }
   if(platform==='macos'&&name==='inspect'&&policy.allowReconnect===true)
    a._noResume=await history.pending()!==null;
   const {image,_window,...result}=await c.request(name,a,req.signal);
   if(platform==='macos'&&result.reconnected&&status){
    status.reconnected=true;status.recovery=result.recovery;
   }
   if(name==='inspect'&&result.status==='observed'&&_window)
    observation=structuredClone({...result,windowId:_window});
   if(name==='run'&&previous)await recordClosure(options.root,b,previous.windowId,result);
   if(spec&&result.dispatch==='sent'&&['verified','delivered','effect_unknown'].includes(result.status)){
    const file=await c.request('evidence',{spec,before},req.signal).catch(()=>({state:'file_unavailable'}));
    result.fileEvidence=file;
    if(file.state==='disk_verified'){
     result.progress='waiting_reopen';result.status='verified';result.effect='disk_verified';
     delete result.reason;
    }else if(explicitSave||file.state==='mismatch'){
     result.status='effect_unknown';result.reason='save_unconfirmed';result.progress='verify_only';
    }
   }
   result.canReplay=false;
   if(!await valid()||req.signal?.aborted)return name==='run'?unknown():refused('binding_changed');
   if(result.capabilities&&status)status.capabilities=structuredClone(result.capabilities);
   const ok=['observed','delivered','verified'].includes(result.status);
   return {status:ok?'ok':result.status,reason:result.reason,result,...(image?{image}:{})};
  }
  function release(){
   if(!closing)closing=Promise.resolve().then(async()=>{
    b.signal.removeEventListener('abort',abort);
    const receipt={confirmed:!client,lastOperation:last};
    try{
     if(connecting&&!client)cancel.abort();
     const stopClient=()=>client.request('close',{}).catch(()=>({confirmed:false,displayReturned:false}));
     // The worker can receive close while open is waiting on a locked seat.
     const stopping=client&&!status?stopClient():null;
     if(connecting)await connecting.catch(()=>{});
     if(status&&!busy&&!b.signal.aborted)await collect().catch(()=>{receipt.reportUnavailable=true});
     if(client)Object.assign(receipt,await (stopping??stopClient()));
    }finally{
     cancel.abort();client?.destroy();
     if(sessions.get(key)===session)sessions.delete(key);
     if(!stopped){stopped=true;grant.stopped?.()}
     await options.onStop?.(binding,receipt);
    }
   });
   return closing;
  }
  const abort=()=>{void release().catch(()=>{})};
  const session={
   async invoke(req){
    if(busy||sampling)return refused('desktop_busy');
    if(closing)return refused('binding_changed');
    busy=true;
    try{
     let reply;
     try{
      if(!await valid()||req.signal?.aborted)return refused('binding_changed');
      const copy={name:req.name,operationId:req.operationId,arguments:structuredClone(req.arguments),signal:req.signal};
      reply=copy.name==='desktop.run'?await history.write(copy,()=>perform(copy)):await perform(copy);
     }catch(e){reply=req.name==='desktop.run'?unknown():refused(reason(e))}
     if(req.name==='desktop.run')last={id:reply.result.id,status:reply.result.status,progress:reply.result.progress};
     try{
      const logged=await work.record({name:req.name,operationId:req.operationId},reply);
      if(logged)reply.result.eventId=logged.eventId;
     }catch{reply.result.reportUnavailable=true}
     return reply;
    }finally{busy=false}
   },
   close:release,
   async checkResources(){
    if(!await valid())return refused('binding_changed');
    if(busy)return refused('desktop_busy');
    try{const report=await collect();return await valid()?report:refused('binding_changed')}
    catch{return refused('probe_unavailable')}
   },
   async resolveUncertain(id,proof){
    return !busy&&await valid()&&history.resolve(id,proof);
   },
   async receipt(id){
    if(!await valid())return refused('binding_changed');
    const reply=await history.lookup(id);
    return await valid()?reply:refused('binding_changed');
   },
   async verifyReopenedText(id,{openedPath,ref}={}){
    const seen=observation;
    if(!seen||!grant.saveTarget||!await valid()||busy||sampling||!await wasClosed(options.root,b,id,seen.windowId))return false;
    try{
     const spec=await grant.saveTarget(binding,id);
     if(!spec||spec.path!==openedPath||typeof spec.expectedText!=='string')return false;
     const disk=await client.request('evidence',{spec});
     if(!await valid()||seen!==observation)return false;
     return verifyReopenedText(options.root,b,id,spec,seen,ref,disk);
    }catch{return false}
   },
   async confirmReopen(id,proof){
    return await valid()&&confirmReopen(options.root,b,id,proof);
   }
  };
  if(!await valid())throw Error('binding_changed');
  if(sessions.has(key))throw Error('desktop_busy');
  sessions.set(key,session);b.signal.addEventListener('abort',abort,{once:true});
  return session;
 }
 async function stop(){
  await Promise.allSettled([...sessions.values()].map(s=>s.close()));
  await base.shutdown();
 }
 async function resume(binding,{target,operationId}){
  if(['alias','purpose','revision'].some(k=>target?.[k]!==binding.target[k]))throw Error('target_changed');
  const session=await openSession(binding);
  const last=await session.receipt(operationId);
  if(!await currentCheckpoint(options.root,binding,operationId)||last.status!=='ok'||
     !['verified','delivered'].includes(last.result.status)||await journal(options.root,binding).pending()!==null){
    await session.close();return {last,next:'verify_only'};
  }
  return {last,next:'inspect',session};
 }
 return {...base,version,capabilities,open:openSession,resume,shutdown:()=>shutting??=stop()};
}
export {setupMac} from './setup.mjs';
