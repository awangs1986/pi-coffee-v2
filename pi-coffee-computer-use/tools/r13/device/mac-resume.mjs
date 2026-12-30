// Initial admission is separate from an in-progress action. Never unlock
// during dispatch or continue using an old Cua token after the seat changed.
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {nativeSystem,prepareMac,seatKey} from './mac.mjs';
import {setupDevice} from './mac-setup.mjs';
import {managedSeat} from './seat-client.mjs';

const fail=reason=>{throw Error(reason)};
const digest=key=>createHash('sha256').update(key).digest('hex');
const hasGeneration=id=>Number.isSafeInteger(id)&&id>0||typeof id==='string'&&id.trim().length>0;

function identify(row,uid){
  // Validate physical login ownership without reporting a locked seat as
  // available. Unlock and lock are checked separately on the same digest.
  const key=seatKey({...row,locked:false},uid);
  if(typeof row.locked!=='boolean')fail('desktop_session_unknown');
  return {id:String(row.id),instance:digest(key),locked:row.locked};
}

export async function prepareResumableMac(options={}){
  const {policy={},signal=new AbortController().signal,system=nativeSystem(signal),
    authorized=async()=>true,takeover=async()=>false,pollMs=350,restoreTimeoutMs=6000}=options;
  const {uid}=system;
  let relocked=false,service,driver,closing,taken=false,ended=false,requested=false,accepted=false;
  async function wasTaken(){
    if(!taken)try{taken=await takeover()!==false;}catch{taken=true;}
    return taken;
  }
  async function guard(){
    if(ended||signal.aborted)fail('desktop_stopped');
    if(await wasTaken())fail('desktop_taken_over');
    let allowed=false;
    try{allowed=await authorized()===true;}catch{}
    if(!allowed)fail('desktop_not_authorized');
    if(ended||signal.aborted)fail('desktop_stopped');
  }
  await guard();
  const row=await system.session();
  const {id,instance,locked}=identify(row,uid);
  if(policy.expectedInstance!==undefined&&policy.expectedInstance!==instance||
     policy.sessionId!==undefined&&String(policy.sessionId)!==id)fail('desktop_session_changed');
  if(locked&&policy.allowReconnect!==true)fail('desktop_locked');
  if((locked||policy.expectedInstance!==undefined)&&!hasGeneration(row.generation))fail('desktop_session_unknown');
  const resuming=locked||options.resuming===true;
  if(resuming){
    const setup=await setupDevice({action:'status',system,signal});
    await guard();
    if(setup.state!=='ready')fail('mac_setup_required');
  }

  const identity=deadline=>({uid,id,instance,seat:'console',type:'macos',signal:deadline});
  async function read(source=system){
    const seat=await source.session();
    if(source.uid!==uid||identify(seat,uid).instance!==instance)fail('desktop_session_changed');
    return seat;
  }
  async function admit(){
    await guard();
    const seat=await read();
    if(seat.locked){relocked=true;fail('desktop_locked');}
    if(service&&!await service.current())fail('desktop_service_unavailable');
    await guard();
    return seat;
  }
  async function resume(){
    const limit=policy.macResumeTimeoutMs??12000;
    if(!Number.isSafeInteger(limit)||limit<1||limit>30000)fail('desktop_resume_timeout');
    const until=performance.now()+limit;
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(limit)]);
    async function check(){
      await guard();
      if(deadline.aborted||performance.now()>until)fail('desktop_resume_timeout');
    }
    await check();
    if(policy.seatService===true&&(await read()).locked){
      await check();
      service=options.managed??managedSeat(uid,{runDir:'/private/var/run'});
      requested=true;
      let ack;
      try{
        ack=await service.resume(identity(deadline));
        accepted=true;
      }
      catch{
        await check();
        fail('desktop_service_unavailable');
      }
      await check();
      if(ack?.instance!==instance||ack?.id!==id)fail('desktop_session_changed');
    }
    for(;;){
      await check();
      if(service&&!await service.current())fail('desktop_service_unavailable');
      const current=await read();
      await check();
      if(!current.locked)return;
      await delay(pollMs,undefined,{signal:deadline}).catch(()=>{});
    }
  }
  async function returnDisplay(){
    // Only a service can own a temporary unlock. A person who unlocked
    // their own screen must never be locked out by this task.
    if(!requested)return true;
    const deadline=AbortSignal.timeout(restoreTimeoutMs);
    // Use a fresh deadline for cleanup even if the Work signal is aborted.
    const source=options.system??nativeSystem(deadline);
    try{
      const same=await read(source).catch(()=>null);
      if(!same||await wasTaken()){
        if(await service.current())await service.takeover();
        return false;
      }
      // An unavailable service that never granted a lease is different
      // from losing a previously accepted lease before the return receipt.
      if(!await service.current())return !accepted&&same.locked;
      await service.restore(identity(deadline));
      while(!deadline.aborted){
        if(await wasTaken())return false;
        if((await read(source)).locked)return true;
        await delay(pollMs,undefined,{signal:deadline});
      }
    }catch{return false;}
    return false;
  }
  function release(){
    ended=true;
    signal.removeEventListener('abort',release);
    return closing??=(async()=>{
      let stopped=true;
      if(driver)try{stopped=await driver.release()===true;}catch{stopped=false;}
      try{return await returnDisplay()&&stopped;}
      finally{service?.close();}
    })();
  }
  async function current(){
    if(ended||signal.aborted)return false;
    try{
      await guard();
      if(await driver.current()&&!ended&&!signal.aborted)return true;
    }catch{}
    await release();
    return false;
  }
  try{
    if(locked)await resume();
    // Each check inside prepareMac, including the check immediately before
    // sending an action, stays bound to the original login and lease.
    const bound=Object.create(system);
    bound.session=admit;
    if(resuming)bound.permissions=async(...args)=>{
      const report=await system.permissions(...args);
      if(report?.accessibility===true&&report.screen_recording!==true)fail('mac_screen_recording_required');
      return report;
    };
    driver=await prepareMac({...options,system:bound,signal});
    await guard();
    signal.addEventListener('abort',release,{once:true});
    if(!await current())fail('desktop_session_changed');
    return {...driver,instance,reconnected:resuming,newLogin:false,interruptedByLock:()=>relocked,
      recovery:service?'managed':resuming?'owner_unlock':'existing',current,release};
  }catch(error){
    if(!await release())fail('display_return_unconfirmed');
    throw error;
  }
}
