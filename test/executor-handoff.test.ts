import {once} from 'node:events';
import {renameSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {expect,it} from 'vitest';
import {WebSocket} from 'ws';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import type {ExecutorReplacement} from '../src/host/executor-handoff.js';

function runtime(root:string,steps:string[],sends:string[],readModels?:()=>Promise<void>,retiring?:()=>Promise<void>) {
  const workspaces=new Workspaces(join(root,'projects'));
  const events=new Map<string,(e:object)=>void>();
  let busy=false;
  const adapter=(id:string,version:string)=>({
    executionIdentity:()=>({engine:'pi',nativeId:id,state:'connected'}),
    getState:async()=>({isStreaming:false,messageCount:1}),
    getModels:async()=>{
      await readModels?.();
      return {models:[],thinkingLevel:'high',thinkingLevels:['high'],current:{provider:'test',id:'test'}};
    },
    getHistory:async()=>({entries:[{id:'previous',kind:'assistant',text:'previous answer'}],leafId:'previous'}),
    onEvent:(send:(e:object)=>void)=>{events.set(id,send);return ()=>events.delete(id);},
    probeBackgroundState:()=>({known:!busy,active:0}),
    backgroundState:async()=>({known:!busy,active:0}),
    prompt:async()=>{sends.push(version+':'+id);events.get(id)!({type:'agent_start'});},
    stop:async()=>{steps.push('stop:'+version);if(version==='replacement')await retiring?.();},
  });
  const factory={create:async({sessionId}:{sessionId:string})=>{steps.push('open:'+sessionId);return adapter(sessionId,'initial');},
    list:async()=>[],delete:async()=>false,resetTaskRuntime:async(id:string)=>{steps.push('reset:'+id);}};
  const host=new HostServer({port:0,token:'test',factory:factory as any,workspaces,idleTimeoutMs:retiring?35:undefined,metadataTimeoutMs:retiring?1000:undefined});
  const sockets:WebSocket[]=[];
  const url=()=> 'http://127.0.0.1:'+host.address().port;
  const open=async(id:string,ownerEpoch?:string)=>{
    const ws=new WebSocket(url().replace('http:','ws:')+'/host',{headers:{authorization:'Bearer test'}});
    sockets.push(ws);
    const frames:any[]=[];
    ws.on('message',data=>frames.push(JSON.parse(String(data))));
    await once(ws,'open');
    const send=(value:any)=>ws.send(JSON.stringify({v:1,...value}));
    const until=(type:string)=>expect.poll(()=>frames.find(f=>f.type===type),{timeout:5000});
    send({type:'open',sessionId:id,ownerEpoch});
    return {send,until,frames,ws};
  };
  return {host,workspaces,adapter,open,emit:(event:object)=>events.get('task')!(event),
    busy:(value:boolean)=>{busy=value;},
    close:async()=>{for(const ws of sockets)ws.terminate();await host.close();}};
}

async function fixture(readModels?:()=>Promise<void>,retiring?:()=>Promise<void>) {
  const root=await mkdtemp(join(tmpdir(),'coffee-owner-transfer-'));
  const steps:string[]=[],sends:string[]=[];
  let writers:'quiescent'|'active'|'unknown'='quiescent';
  let current=runtime(root,steps,sends,readModels,retiring);
  for(const id of ['task','other'])await current.workspaces.createChatConversation(id,'pi');
  await current.host.start();
  const first=await current.open('task');
  await first.until('history').toBeDefined();
  const target={engine:'pi' as const,taskId:'task',expectedNativeId:'task',expectedOwnerEpoch:first.frames.find(f=>f.type==='opened').ownerEpoch};
  const replacement:ExecutorReplacement={engine:'pi',version:'v2',
    preflight:async context=>{expect(context.models.thinkingLevel).toBe('high');steps.push('preflight');},
    writers:async(_context,phase)=>{steps.push('writers:'+phase);return writers;},
    resume:async context=>{steps.push('resume');return current.adapter(context.taskId,'replacement') as any;},
  };
  return {first,target,replacement,steps,sends,
    get host(){return current.host;},get workspaces(){return current.workspaces;},
    get adapter(){return current.adapter;},get open(){return current.open;},
    get emit(){return current.emit;},get busy(){return current.busy;},
    writers:(value:typeof writers)=>{writers=value;},
    restart:async()=>{await current.close();current=runtime(root,steps,sends);await current.host.start();},
    close:async()=>{await current.close();await rm(root,{recursive:true,force:true});}};
}

it('never starts a cold task to probe it and requires a stable native owner before replacement',async()=>{
  const f=await fixture();
  try{
    expect(await f.host.handoffTask({...f.target,taskId:'other'})).toMatchObject({status:'blocked'});
    expect(await f.host.handoffTask({...f.target,expectedNativeId:'foreign'})).toMatchObject({status:'blocked'});
    f.busy(true);
    expect(await f.host.handoffTask(f.target,f.replacement)).toMatchObject({status:'blocked'});
    expect(f.steps).toEqual(['open:task']);
    f.busy(false);
    expect(await f.host.handoffTask(f.target)).toMatchObject({status:'ready'});
    const result=await f.host.handoffTask(f.target,f.replacement);
    expect(result).toMatchObject({status:'switched',version:'v2'});
    expect(result.ownerEpoch).not.toBe(f.target.expectedOwnerEpoch);
    expect(f.steps).toEqual(['open:task','preflight','stop:initial','reset:task','writers:source','resume']);
    expect(await f.host.handoffTask(f.target,f.replacement)).toMatchObject({status:'blocked'});
    f.first.send({type:'prompt',requestId:'after',text:'continue'});
    await f.first.until('ack').toBeDefined();
    await expect.poll(()=>f.sends).toEqual(['replacement:task']);
  }finally{await f.close();}
});

it.each(['ok','close','writers','rollback','binding'] as const)(
  'requires proven candidate shutdown and a valid new owner before restoring (%s)', async fault => {
    const f=await fixture();
    try {
      const result=await f.host.handoffTask(f.target,{
        ...f.replacement,rollbackVersion:'previous',
        resume:async()=>({
          ...f.adapter('task','candidate'),
          getState:async()=>{throw Error('candidate not ready');},
          stop:async()=>{
            f.steps.push('stop:candidate');
            if(fault==='close')throw Error('candidate did not confirm shutdown');
            if(fault==='writers')f.writers('active');
          },
        }) as any,
        rollback:async()=>{
          f.steps.push('rollback');
          if(fault==='rollback')throw Error('fallback verification failed');
          return f.adapter(fault==='binding'?'other':'task','previous') as any;
        },
      });
      const steps=f.steps.slice(f.steps.indexOf('stop:candidate'));
      expect(steps.filter(s=>s==='stop:candidate')).toHaveLength(1);
      if(fault==='close')expect(steps).toEqual(['stop:candidate']);
      else if(fault==='writers')expect(steps).toEqual(['stop:candidate','writers:candidate']);
      else expect(steps.slice(0,3)).toEqual(['stop:candidate','writers:candidate','rollback']);
      if(fault==='binding')expect(steps.at(-1)).toBe('stop:previous');
      expect(result.status).toBe(fault==='ok'?'rolled_back':'unknown');
      expect(f.sends).toEqual([]);
      await f.restart();
      expect(f.steps.filter(s=>s==='stop:initial')).toHaveLength(1);
      const reopened=await f.open('task');
      await reopened.until(fault==='ok'?'history':'error').toBeDefined();
    } finally {await f.close();}
  });

it.each(['exit','receipt'] as const)('freezes the task on %s failure at ownership commit without a second resume',async fault=>{
  const f=await fixture();
  const dir=join(f.workspaces.root,'.coffee','executor-handoffs');
  try{
    const result=await f.host.handoffTask(f.target,{
      ...f.replacement,rollbackVersion:'previous',
      resume:async()=>{throw Error('candidate failed');},
      rollback:async()=>{
        f.steps.push('rollback');
        return {
          ...f.adapter('task','previous'),
          onEvent:(send:(event:object)=>void)=>{
            if(fault==='exit')send({type:'agent_process_exit'});
            else renameSync(dir,dir+'-held');
            return ()=>{f.steps.push('detach:previous');};
          },
        } as any;
      },
    });
    if(fault==='receipt')renameSync(dir+'-held',dir);
    expect(result.status).toBe('unknown');
    expect(f.steps.slice(-3)).toEqual(['rollback','detach:previous','stop:previous']);
    await f.restart();
    await (await f.open('task')).until('error').toBeDefined();
    expect(f.sends).toEqual([]);
    expect(f.steps.filter(step=>step==='stop:previous')).toHaveLength(1);
  }finally{await f.close();}
});

it('keeps only the affected task unavailable across a restart if the old native writer cannot be ruled out', async () => {
  const f = await fixture();
  try {
    f.writers('unknown');
    expect(await f.host.handoffTask(f.target,f.replacement)).toMatchObject({status:'unknown'});
    f.first.send({type:'prompt',requestId:'after',text:'never deliver'});
    await f.first.until('error').toBeDefined();
    expect(f.steps).not.toContain('resume');
    // The prior Workspaces object still owns a repository gate. Only the
    // persisted handoff record can protect the task in a fresh authority.
    const prior=f.workspaces;
    await f.restart();
    expect(f.workspaces).not.toBe(prior);
    expect(f.workspaces.root).toBe(prior.root);
    expect(await f.workspaces.lookup('task')).toMatchObject({id:'task',archived:false});
    const attempted = await f.open('task');
    await expect.poll(()=>attempted.frames.find(frame=>['error','opened'].includes(frame.type)))
      .toMatchObject({type:'error',code:'operation_failed',message:'Task lifecycle operation in progress'});
    const other = await f.open('other');
    await other.until('history').toBeDefined();
    expect(f.steps.filter(step=>step==='open:task')).toHaveLength(1);
    other.send({type:'prompt',requestId:'new',text:'unrelated work'});
    await other.until('ack').toMatchObject({operation:'prompt',requestId:'new'});
    await expect.poll(()=>f.sends).toEqual(['initial:other']);
    expect(f.steps.filter(step=>step.startsWith('open:'))).toEqual(['open:task','open:other']);
  } finally { await f.close(); }
});

it('rechecks activity at the release boundary and keeps unrelated tasks available', async () => {
  const f = await fixture();
  try {
    const entered=Promise.withResolvers<void>(), resume=Promise.withResolvers<void>();
    const moving=f.host.handoffTask(f.target,{...f.replacement,preflight:async()=>{entered.resolve();await resume.promise;}});
    await entered.promise;
    const other=await f.open('other');
    await other.until('history').toBeDefined();
    other.send({type:'prompt',requestId:'other',text:'still running'});
    await expect.poll(()=>f.sends).toEqual(['initial:other']);
    f.emit({type:'subagent_count',count:1});
    f.emit({type:'subagent_count',count:0});
    resume.resolve();
    expect(await moving).toMatchObject({status:'blocked'});
    expect(f.steps).toEqual(['open:task','open:other']);
    f.first.send({type:'prompt',requestId:'retained',text:'continue'});
    await expect.poll(()=>f.sends).toEqual(['initial:other','initial:task']);
    expect(await f.host.handoffTask(f.target,f.replacement)).toMatchObject({status:'blocked'});
  }finally{await f.close();}
});

it('drains the actual owner after the final child and Goal release and never opens another task',async()=>{
 const f=await fixture();
 try{
  f.emit({type:'subagent_count',count:1,subagents:[{id:'child',status:'running'}]});
  f.emit({type:'goal_updated',goal:{status:'active'}});
  const drain=f.host.drainExecutor(f.target,f.replacement,{intervalMs:25});
  await expect.poll(()=>drain.observe().reason).toBe('children');
  expect(()=>f.host.drainExecutor(f.target,f.replacement)).toThrow('already draining');
  f.emit({type:'subagent_count',count:0,subagents:[{id:'child',status:'completed'}]});
  await expect.poll(()=>drain.observe().reason).toBe('goal');
  expect(f.steps).toEqual(['open:task']);
  f.emit({type:'goal_updated',goal:{status:'complete'}});
  await expect.poll(()=>drain.observe().status).toBe('retired');
  expect(drain.observe()).toMatchObject({candidateVersion:'v2',version:'v2'});
  expect(f.steps).toEqual(['open:task','preflight','stop:initial','reset:task','writers:source','resume']);
  expect(f.host.retiringExecutors()).toEqual([]);
 }finally{await f.close();}
});
it('retains unknown writer evidence without retry, exposing only scoped counts to operations',async()=>{
 const f=await fixture();
 try{
  f.writers('unknown');
  const drain=f.host.drainExecutor(f.target,f.replacement,{intervalMs:25});
  await expect.poll(()=>drain.observe().status).toBe('unknown');
  expect(f.host.retiringExecutors()).toMatchObject([{engine:'pi',status:'unknown',candidateVersion:'v2'}]);
  expect(drain.observe().version).toBeUndefined();
  expect(JSON.stringify(f.host.retiringExecutors())).not.toContain('task');
  await new Promise(done=>setTimeout(done,75));
  expect(f.steps.filter(step=>step.startsWith('stop:'))).toHaveLength(1);
 }finally{await f.close();}
});

it('reports the restored executor separately from the failed drain candidate',async()=>{
 const f=await fixture();
 try{
  const drain=f.host.drainExecutor(f.target,{
   ...f.replacement,rollbackVersion:'v1',
   resume:async()=>{throw Error('candidate incompatible');},
   rollback:async context=>f.adapter(context.taskId,'v1') as any,
  },{intervalMs:25});
  const pending=drain.observe();
  await expect.poll(()=>drain.observe().status).toBe('rolled_back');
  expect(drain.observe()).toMatchObject({engine:'pi',candidateVersion:'v2',version:'v1'});
  expect(pending).toMatchObject({status:'draining',candidateVersion:'v2'});
  expect(pending.version).toBeUndefined();
  expect(f.host.retiringExecutors()).toEqual([]);
  const execution=await fetch('http://127.0.0.1:'+f.host.address().port+'/api/conversations/task/execution',
   {headers:{authorization:'Bearer test'}});
  expect(await execution.json()).toMatchObject({version:drain.observe().version,state:'connected'});
  f.first.send({type:'prompt',requestId:'after',text:'continue'});
  await expect.poll(()=>f.sends).toEqual(['v1:task']);
 }finally{await f.close();}
});

it('waits for the last metadata reader without abandoning the executor drain',async()=>{
 const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 const f=await fixture(async()=>{entered.resolve();await release.promise;});
 try{
  f.first.send({type:'get_models',requestId:'reading'});
  await entered.promise;
  expect(await f.host.handoffTask(f.target)).toMatchObject({status:'blocked',reason:'task_busy'});
  const drain=f.host.drainExecutor(f.target,f.replacement,{intervalMs:25});
  await expect.poll(()=>drain.observe().reason).toBe('native');
  expect(f.steps).toEqual(['open:task']);
  release.resolve();
  await f.first.until('models').toMatchObject({requestId:'reading',thinkingLevel:'high'});
  await expect.poll(()=>drain.observe().status).toBe('retired');
  expect(f.steps.filter(step=>step==='resume')).toHaveLength(1);
 }finally{release.resolve();await f.close();}
});

it.each(['running','idle'] as const)('waits for durable settlement while the registry still shows %s and the last turn is running',async state=>{
 const f=await fixture();
 try{
  await f.workspaces.markRun('task','running');
  if(state==='idle')await f.workspaces.markRun('task','idle');
  expect(await f.workspaces.lookup('task')).toMatchObject({runState:state,lastRunStatus:'running'});
  expect(await f.host.handoffTask(f.target)).toMatchObject({status:'blocked',reason:'task_busy'});
  const drain=f.host.drainExecutor(f.target,f.replacement,{intervalMs:25});
  await expect.poll(()=>drain.observe().reason).toBe('native');
  expect(f.steps).toEqual(['open:task']);
  await f.workspaces.recordRunStatus('task','settled');
  await expect.poll(()=>drain.observe().status).toBe('retired');
  expect(f.steps.filter(step=>step==='resume')).toHaveLength(1);
 }finally{await f.close();}
});

it.each(['incompatible','unconfirmed'] as const)('does not retry %s handoffs as transient reader contention',async reason=>{
 const f=await fixture();
 try{
  if(reason==='unconfirmed')await f.workspaces.setNativeBinding('task',{state:'bound',id:'task',writers:'unknown'});
  const drain=f.host.drainExecutor(f.target,{
   ...f.replacement,preflight:async()=>{f.steps.push('preflight');throw Error('Incompatible release');},
  },{intervalMs:25});
  await expect.poll(()=>drain.observe().reason).toBeDefined();
  expect(drain.observe()).toMatchObject({status:'blocked',
   reason:reason==='unconfirmed'?'task_unavailable':'preflight_failed'});
  expect(f.host.retiringExecutors()).toEqual([]);
  expect(f.steps).toEqual(reason==='unconfirmed'?['open:task']:['open:task','preflight']);
 }finally{await f.close();}
});

it('does not release an idle owner while its durable command receipt is uncertain',async()=>{
 const f=await fixture();
 try{
  f.first.send({type:'prompt',requestId:'ambiguous',text:'once'});
  await f.first.until('ack').toBeDefined();
  await expect.poll(()=>f.sends).toEqual(['initial:task']);
  f.emit({type:'agent_settled',aborted:true});
  await expect.poll(async()=>(await f.workspaces.lookup('task'))?.lastRunStatus).toBe('settled');
  const result=await f.host.handoffTask(f.target,{...f.replacement,rollbackVersion:'previous',
   rollback:async()=>f.adapter('task','previous') as any});
  expect(result.status).toBe('blocked');
  expect(f.steps).toEqual(['open:task']);
  expect(f.sends).toEqual(['initial:task']);
 }finally{await f.close();}
});

it.each(['confirmed','failed','timeout','shutdown'] as const)('handles ordinary reopen during a %s idle retirement without racing its writer',async result=>{
 const closing=Promise.withResolvers<void>(),finish=Promise.withResolvers<void>();
 const f=await fixture(undefined,async()=>{closing.resolve();await finish.promise;if(result==='failed')throw Error('unconfirmed stop');});
 try{
  const switched=await f.host.handoffTask(f.target,f.replacement);
  expect(switched.status).toBe('switched');
  f.first.ws.close();
  await closing.promise;
  const opening=await f.open('task');
  const stale=await f.open('task',switched.ownerEpoch);
  await stale.until('error').toMatchObject({code:'operation_failed',message:'Execution owner unavailable or changed'});
  const other=await f.open('other');
  await other.until('history').toBeDefined();
  expect(f.steps.filter(s=>s==='open:task')).toHaveLength(1);
  if(result==='shutdown'){
   const disconnected=once(opening.ws,'close');
   const shutdown=f.host.close();
   await disconnected;
   finish.resolve();
   await shutdown;
   expect(f.steps.filter(s=>s==='open:task')).toHaveLength(1);
   return;
  }
  if(result!=='timeout')finish.resolve();
  await expect.poll(()=>opening.frames.find(row=>['error','history'].includes(row.type)),{timeout:3500}).toBeDefined();
  const terminal=opening.frames.find(row=>['error','history'].includes(row.type));
  if(result!=='confirmed')expect(terminal).toMatchObject({type:'error',code:'operation_failed',message:'Execution supervision unknown'});
  else expect(terminal).toMatchObject({type:'history'});
  expect(f.steps.filter(s=>s==='open:task')).toHaveLength(result==='confirmed'?2:1);
  expect(f.sends).toHaveLength(0);
 }finally{finish.resolve();await f.close().catch(error=>{if(result!=='failed'||error.message!=='unconfirmed stop')throw error;});}
});

it.each(['switched','unknown'])('keeps background workspace reads scoped during a %s handoff',async outcome=>{
 const f=await fixture();
 const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
 const post=(id:string)=>fetch('http://127.0.0.1:'+f.host.address().port+'/api/workspace',{
  method:'POST',headers:{authorization:'Bearer test','content-type':'application/json'},
  body:JSON.stringify({action:'status',refresh:false,id})});
 const moving=f.host.handoffTask(f.target,{...f.replacement,resume:async ctx=>{
  entered.resolve();await resume.promise;
  if(outcome==='unknown')throw Error('writer remains unknown');
  return f.replacement.resume(ctx);
 }});
 try{
  await entered.promise;
  let replied=false;
  const pending=post('task').then(res=>{replied=true;return res;});
  expect((await post('other')).status).toBe(200);
  await new Promise(resolve=>setTimeout(resolve,50));
  expect(replied).toBe(false);
  resume.resolve();
  expect((await moving).status).toBe(outcome);
  expect((await pending).status).toBe(outcome==='switched'?200:409);
  if(outcome==='unknown')expect((await post('task')).status).toBe(409);
  expect(f.sends).toEqual([]);
 }finally{resume.resolve();await moving;await f.close();}
});
