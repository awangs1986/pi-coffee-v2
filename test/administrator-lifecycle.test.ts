import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import type {InputContext} from '../src/host/input-context.js';
import {HostSession} from '../src/host/session.js';

async function fixture(id='work-one',beforeDelivery?:()=>Promise<void>) {
  const auth=new AbortController(), ledger:unknown[][]=[], delivered:{text:string,context?:InputContext}[]=[];
  let emit!:(event:unknown)=>void;
  const finish=()=>emit({type:'agent_settled'});
  const adapter={
    getState:async()=>({isStreaming:false,messageCount:0}),
    onEvent:(callback:typeof emit)=>{emit=callback;return ()=>{};},
    administratorTestPid:()=>process.pid,
    prompt:async(text:string)=>{delivered.push({text});emit({type:'agent_start'});},
    promptWithContext:async(text:string,_images:unknown,context:InputContext)=>{
      delivered.push({text,context});emit({type:'agent_start'});
    },
    abort:vi.fn(async()=>finish()),stop:async()=>{},
  };
  const session=new HostSession({id,factory:{create:async()=>adapter} as any,
    onCommand:async(...args)=>{ledger.push(args);},beforeDelivery,externalPollMs:0});
  await session.start();
  const admission={actor:'alice',scope:'gitea-123',signal:auth.signal};
  const send=async(request:string,admin=true)=>{
    await session.preparePrompt(request,false,'digest',0,undefined,'web',undefined,admin?admission:undefined);
    await session.prompt(request,'same task');
  };
  const root=()=>{
    const context=delivered[0]?.context;
    if(context?.kind!=='administrator-test')throw Error('Missing private test context');
    return context.root;
  };
  return {session,auth,send,emit,finish,root,ledger,delivered,adapter,admission};
}

it('binds one direct input without writing authority to the ledger or changing a concurrent conversation',async()=>{
  const one=await fixture(),other=await fixture('work-two');
  try{
    await one.send('first');
    const live=join(one.root(),'.live');
    expect(JSON.parse(readFileSync(live,'utf8'))).toMatchObject({pid:process.pid,nativePid:process.pid});
    expect(existsSync(join(one.root(),'work'))).toBe(true);
    expect(JSON.stringify([one.ledger,one.session.currentState,one.session.queueHandoff()])).not.toMatch(/administrator|coffee-test-|gitea-123|alice/);
    expect(one.ledger.find(row=>row[2]==='delivering')?.[4]).toBe('same task');
    expect(one.session.singleUseTurn).toBe(true);
    await other.send('second',false);
    expect(other.delivered).toEqual([{text:'same task'}]);
    other.finish();
    one.finish();
    expect(existsSync(live)).toBe(false);
    await one.send('third',false);
    one.auth.abort();
    expect(one.adapter.abort).not.toHaveBeenCalled();
    expect(one.delivered.at(-1)).toEqual({text:'same task'});
    one.finish();
  }finally{await one.session.stop();await other.session.stop();}
});

it.each(['stop','deadline','disconnect','logout','interrupted','close'])('ends the live Host test on %s',async reason=>{
  const f=await fixture();
  try{
    if(reason==='deadline')vi.useFakeTimers();
    await f.send('job');
    const live=join(f.root(),'.live');
    switch(reason){
      case 'stop':await f.session.abort();break;
      case 'deadline':await vi.advanceTimersByTimeAsync(30*60*1000);break;
      case 'disconnect':f.auth.abort();break;
      case 'logout':f.session.invalidateAdmission();break;
      case 'interrupted':f.emit({type:'agent_process_exit'});break;
      case 'close':await f.session.stop();break;
    }
    expect(existsSync(live)).toBe(false);
    if(!['close','interrupted'].includes(reason))expect(f.adapter.abort).toHaveBeenCalledTimes(1);
  }finally{vi.useRealTimers();await f.session.stop();}
});

it('fences an asynchronous admission and never sends it as an ordinary prompt on revocation',async()=>{
  let resume!:()=>void,started!:()=>void;
  const entered=new Promise<void>(done=>started=done);
  const f=await fixture('preparing',()=>new Promise<void>(done=>{resume=done;started();}));
  try{
    const pending=f.send('preparing');
    await entered;
    f.auth.abort();resume();
    await expect(pending).rejects.toThrow();
    expect(f.delivered).toEqual([]);
  }finally{await f.session.stop();}
});

it('fails closed on absent native support, internal dispatch and reused authorization',async()=>{
  const f=await fixture();
  try{
    await expect(f.session.preparePrompt('job',false,'digest',0,undefined,'internal',undefined,f.admission)).rejects.toThrow();
    await expect(f.session.preparePrompt('job',true,'digest',0,undefined,'web',undefined,f.admission)).rejects.toThrow();
    f.adapter.administratorTestPid=()=>undefined as any;
    await expect(f.send('missing')).rejects.toThrow();
    f.auth.abort();
    await expect(f.send('stale')).rejects.toThrow();
    expect(f.delivered).toEqual([]);
  }finally{await f.session.stop();}
});

it.each(['subagent_count','goal_updated'])('withdraws on %s during delivery and prevents mutation from another controller',async type=>{
  let resume!:()=>void,started!:()=>void;
  const entered=new Promise<void>(done=>started=done);
  const f=await fixture('exclusive',()=>new Promise<void>(done=>{resume=done;started();}));
  try{
    const pending=f.send('one');
    await entered;
    await expect(f.session.runCommand('goal','resume')).rejects.toThrow();
    f.emit({type,count:1,goal:{status:'active'}});
    resume();
    await expect(pending).rejects.toThrow();
    expect(f.delivered).toEqual([]);
    expect(f.adapter.abort).toHaveBeenCalledTimes(1);
  }finally{await f.session.stop();}
});

it('blocks a pending native goal change and scopes answers to the initiating authenticated connection',async()=>{
  const f=await fixture();
  try{
    let done!:()=>void;
    const wait=new Promise<void>(resolve=>done=resolve);
    Object.assign(f.adapter,{runCommand:async()=>{await wait;return {goal:null};}});
    const changing=f.session.runCommand('goal','resume');
    await expect(f.send('concurrent')).rejects.toThrow();
    done();await changing;
    await f.send('own');
    expect(()=>f.session.assertDialogOwner(new AbortController().signal)).toThrow();
    f.session.assertDialogOwner(f.admission.signal);
    await expect(f.session.runCommand('goal','resume')).rejects.toThrow();
    await expect(f.session.runCommand('goal','')).resolves.toContain('goal');
    f.finish();
    f.session.assertDialogOwner(new AbortController().signal);
  }finally{await f.session.stop();}
});
