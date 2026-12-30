// A lock invalidates the entire UI snapshot. Only a new read-only title
// lookup may acquire a new driver. There is no replay queue.
const refused=reason=>({status:'refused',reason,dispatch:'not_sent',canReplay:false});
export async function withMacContinuation(options,open){
 const resources={};
 let live=await open({...options,resources});
 const instance=live.status.instance;
 let ended=false,uncertain=false,admitting,closing,failed;
 const allowed=async()=>!ended&&!options.signal?.aborted&&
   (!options.authorized||await options.authorized()===true)&&!ended&&!options.signal?.aborted;
 const known=new Set();
 function remember(result){
  if(result.windowId)known.add(result.windowId);
  for(const w of result.windows??[])known.add(w.id);
  return result;
 }
 async function reconnect(){
  const receipt=await live.close();
  if(!receipt?.confirmed||!receipt.displayReturned||!instance||!await allowed())return false;
  try{
   live=await open({...options,resources,resuming:true,policy:{...options.policy,expectedInstance:instance}});
  }catch(e){
   if(['display_return_unconfirmed','mac_daemon_return_unconfirmed','driver_stop_unconfirmed'].includes(e.message))
    failed={confirmed:false,displayReturned:false};
   throw e;
  }
  if(live.status.instance!==instance||!await allowed()){
   ended=true;await live.close();return false;
  }
  return true;
 }
 async function current(){return !admitting&&await allowed()&&await live.current()}
 async function inspect(args){
  if(await current())return remember(await live.inspect(args));
  if(admitting||uncertain||!await allowed()||!live.interruptedByLock?.())return refused('binding_changed');
  if(args.requestControl||args._noResume||typeof args.window!=='string'||!args.window.trim()||
     known.has(args.window)||/^w[a-f0-9]{24}$/.test(args.window))return refused('fresh_selector_required');
  // One attempt per interruption. No automatic retry after a timeout.
  admitting=reconnect();
  if(!await admitting)return refused('binding_changed');
  admitting=undefined;
  const result=remember(await live.inspect(args));
  return {...result,recovery:live.status.recovery,reconnected:true};
 }
 async function run(args){
  if(!await current())return refused('binding_changed');
  let result;
  try{
   result=await live.run(args);
   return remember(result);
  }finally{
   if(!result||result.status==='effect_unknown'||result.dispatch==='unknown')uncertain=true;
  }
 }
 function close(){
  ended=true;
  return closing??=(async()=>{
   await admitting?.catch(()=>{});
   return failed??live.close();
  })();
 }
 return {inspect,run,current,close,get status(){return live.status},
   resources:args=>live.resources(args),evidence:args=>live.evidence(args)};
}
