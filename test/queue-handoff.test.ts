import {expect,it} from 'vitest';
import {HostSessionRegistry} from '../src/host/session.js';
import {DeliveryCancelledError} from '../src/host/agent-adapter.js';
import {InputQueue} from '../src/host/input-queue.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));

it('keeps the original owner during follow-up validation before the first queue row exists',async()=>{
  const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const deliveries:string[]=[];
  const registry=new HostSessionRegistry({factory:{
    create:async()=>({
      getState:async()=>({isStreaming:false,messageCount:1}),
      onEvent:()=>()=>{},
      validateFollowUp:async()=>{entered.resolve();await release.promise;},
      prompt:async(text:string)=>{deliveries.push(text);},
      stop:async()=>{},
    }),
  } as any});
  try {
    const owner=await registry.connect('task');
    const adding=owner.enqueue('follow_up','first',undefined,'one');
    await entered.promise;
    try {
      expect(owner.queueFrame.items).toEqual([]);
      await expect(registry.stopIdle('task')).rejects.toThrow();
      expect(owner.queueHandoff()).toMatchObject({ready:false,blockers:expect.arrayContaining(['admission'])});
    } finally {release.resolve();await adding.catch(()=>{});}
    await expect.poll(()=>deliveries).toEqual(['first']);
    expect(registry.get('task')).toBe(owner);
  } finally {release.resolve();await registry.close();}
});

it.each(['delivered','cancelled'])('guards an empty-looking %s queue until its final checkpoint is proven',async scenario=>{
  const entered=Promise.withResolvers<void>(),commit=Promise.withResolvers<void>();
  let deliveries=0;
  const q=new InputQueue({
    busy:()=>true,validate:async()=>{},changed:()=>{},
    deliver:async()=>{deliveries++;},
    persist:async rows=>{if(rows.length===0){entered.resolve();await commit.promise;}},
  });
  const initial=q.handoff();
  await q.add('one',undefined,'request-id');
  const action=q.change({...q.items[0],action:scenario==='cancelled'?'cancel':'promote'});
  await entered.promise;
  try {
    expect(q.items).toEqual([]);
    expect(q.handoff()).toMatchObject({ready:false,blockers:expect.arrayContaining(['checkpoint'])});
  }finally{commit.resolve();await action;}
  expect(q.handoff().revision).toBeGreaterThan(initial.revision);
  expect(q.handoff().ready).toBe(true);
  expect(deliveries).toBe(scenario==='cancelled'?0:1);
});

it('does not release ownership or overtake an unconfirmed final write',async()=>{
  let busy=true,fail=false;
  const sent:string[]=[];
  const q=new InputQueue({busy:()=>busy,validate:async()=>{},changed:()=>{},
    deliver:async text=>{sent.push(text);fail=true;},
    persist:async()=>{if(fail)throw Error('checkpoint not acknowledged');},
  });
  await q.add('one');await q.add('two');
  await expect(q.change({...q.items[0],action:'promote'})).rejects.toThrow('checkpoint');
  fail=false;busy=false;
  q.wake();await tick();await tick();
  expect(sent).toEqual(['one']);
  expect(q.handoff()).toMatchObject({ready:false,blockers:expect.arrayContaining(['checkpoint_unknown'])});
  await q.change({...q.items[0],action:'cancel'});
  expect(q.handoff().ready).toBe(true);
});

it('distinguishes a dispatchable row, user hold, target refusal and lost receipt without replaying any of them',async()=>{
  let disk:any[]=[];
  const calls:string[]=[];
  const q=new InputQueue({busy:()=>true,validate:async()=>{},changed:()=>{},target:async()=> 'original',
    persist:async rows=>{disk=rows;},
    deliver:async(text,_images,_promote,_request,target)=>{
      expect(target).toBe('original');
      if(text==='different target')throw Error('target_changed');
      calls.push(text);
      throw Error('missing response');
    },
  });
  await q.add('hold');await q.add('different target');await q.add('unknown');
  expect(q.handoff()).toMatchObject({ready:false,pending:3,blockers:['pending']});
  q.holdAfterStop();await q.flush();
  expect(q.handoff()).toMatchObject({ready:true,held:3,unknown:0});
  await expect(q.change({...q.items[1],action:'promote'})).rejects.toThrow('target_changed');
  await expect(q.change({...q.items[2],action:'promote'})).rejects.toThrow('missing response');
  expect(q.handoff()).toMatchObject({ready:true,held:1,failed:1,unknown:1,pending:0});
  const next=new InputQueue({busy:()=>false,validate:async()=>{},changed:()=>{},deliver:async text=>{calls.push(text);}});
  next.restore(disk);next.resume();next.wake();await tick();
  expect(next.handoff()).toMatchObject({ready:true,held:1,failed:1,unknown:1,pending:0});
  expect(next.items[0]).toMatchObject({held:true,status:'failed'});
  expect(next.items[1].error).toContain('未发送');
  expect(next.items.every(item=>!('target' in item))).toBe(true);
  expect(calls).toEqual(['unknown']);
});

it('preserves arrival order and the confirmed targets when concurrent admissions finish validation out of order',async()=>{
  const release=Promise.withResolvers<void>();
  const deliveries:string[]=[];
  const q=new InputQueue({
    busy:()=>false,changed:()=>{},target:async id=>'target-'+id,
    validate:async text=>{if(text==='one')await release.promise;},
    deliver:async(text,_images,_promote,id,target)=>{deliveries.push([text,id,target].join('/'));},
  });
  const first=q.add('one',undefined,'1'), second=q.add('two',undefined,'2');
  await tick();await tick();
  try{expect(deliveries).toEqual([]);}finally{release.resolve();await Promise.all([first,second]);}
  await tick();await tick();
  expect(deliveries).toEqual(['one/1/target-1','two/2/target-2']);
  expect(q.handoff().ready).toBe(true);
});

it.each(['follow_up','steer'] as const)('keeps the original owner through %s admission while its durable receipt is pending',async mode=>{
  const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const deliveries:string[]=[];
  const registry=new HostSessionRegistry({
    onCommand:async(_id,_request,state)=>{if(state==='accepted'){entered.resolve();await release.promise;}},
    factory:{create:async()=>({
      getState:async()=>({isStreaming:mode==='steer',messageCount:1}),onEvent:()=>()=>{},
      prompt:async(text:string)=>{deliveries.push(text);},
      steer:async(text:string)=>{deliveries.push(text);},
      stop:async()=>{},
    })} as any,
  });
  try {
    const owner=await registry.connect('task');
    const before=owner.queueHandoff();
    const adding=owner.enqueue(mode,'one',undefined,'request');
    await entered.promise;
    try {
      expect(owner.queueFrame.items).toEqual([]);
      expect(owner.queueHandoff()).toMatchObject({ready:false,blockers:expect.arrayContaining(['admission'])});
      await expect(registry.stopIdle('task')).rejects.toThrow();
    } finally {release.resolve();await adding;}
    await expect.poll(()=>deliveries).toEqual(['one']);
    expect(owner.queueHandoff().revision).toBeGreaterThan(before.revision);
  } finally {release.resolve();await registry.close();}
});

it('keeps an idle session during steer admission but cancels without starting a turn',async()=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const states:string[]=[],deliveries:string[]=[];
  const registry=new HostSessionRegistry({
    onCommand:async(_id,_request,state)=>{
      states.push(state);
      if(state==='accepted'){entered.resolve();await release.promise;}
    },
    factory:{create:async()=>({
      getState:async()=>({isStreaming:false,messageCount:1}),onEvent:()=>()=>{},
      prompt:async(text:string)=>{deliveries.push(text);},
      steer:async(text:string)=>{deliveries.push(text);},
      stop:async()=>{},
    })} as any,
  });
  try {
    const owner=await registry.connect('task');
    const adding=owner.enqueue('steer','stale',undefined,'request');
    await entered.promise;
    try {
      expect(owner.queueHandoff().blockers).toContain('admission');
      await expect(registry.stopIdle('task')).rejects.toThrow();
    } finally {
      release.resolve();
      await expect(adding).rejects.toBeInstanceOf(DeliveryCancelledError);
    }
    expect(states.at(-1)).toBe('cancelled');
    expect(deliveries).toEqual([]);
    expect(owner.queueFrame.items).toEqual([]);
    expect(owner.queueHandoff().ready).toBe(true);
  } finally {release.resolve();await registry.close();}
});

it('does not replace a retained queue assignment with a repeated request ID',async()=>{
  const q=new InputQueue({busy:()=>true,validate:async()=>{},deliver:async()=>{},changed:()=>{}});
  await q.add('original',undefined,'same-id');
  await expect(q.add('other',undefined,'same-id')).rejects.toThrow();
  expect(q.items).toMatchObject([{text:'original',requestId:'same-id'}]);
});

it('does not pass the last cancellation receipt to another owner when the row has disappeared',async()=>{
  const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const registry=new HostSessionRegistry({onCommand:async(_id,_request,state)=>{
    if(state==='cancelled'){entered.resolve();await release.promise;}
  },factory:{create:async()=>({getState:async()=>({isStreaming:false,messageCount:0}),onEvent:()=>()=>{},stop:async()=>{}})} as any});
  try{
    const session=await registry.connect('task');
    await session.enqueue('follow_up','cancel me',undefined,'cancel');
    const cancelling=session.changeQueue({...session.queueFrame.items[0],action:'cancel'});
    await entered.promise;
    try{
      expect(session.queueFrame.items).toEqual([]);
      expect(session.queueHandoff().ready).toBe(false);
    }finally{release.resolve();await cancelling;}
    expect(session.queueHandoff().ready).toBe(true);
  }finally{release.resolve();await registry.close();}
});

it.each(['user','maintenance'])('never duplicates an unconfirmed %s Stop while draining the same turn',async origin=>{
  const reply=Promise.withResolvers<void>();
  let calls=0;
  const registry=new HostSessionRegistry({factory:{create:async()=>({
    getState:async()=>({isStreaming:true,messageCount:1}),onEvent:()=>()=>{},
    abort:async()=>{calls++;await reply.promise;},stop:async()=>{},
  })} as any});
  try{
    const owner=await registry.connect('busy');
    const stop=()=>owner.control({v:1,type:'abort',requestId:'stop',controlEpoch:owner.controlEpoch},()=>{});
    const first=origin==='user'?stop():registry.interruptManaged();
    const failed=expect(first).rejects.toThrow('lost stop receipt');
    try{
      expect(registry.maintenanceSummary()).toEqual({busy:1,writes:true});
      await expect(registry.interruptManaged()).rejects.toThrow();
      if(origin==='maintenance')await expect(stop()).rejects.toThrow();
      expect(calls).toBe(1);
    }finally{reply.reject(Error('lost stop receipt'));await failed;}
    expect(registry.maintenanceSummary().writes).toBe(true);
    await expect(registry.interruptManaged()).rejects.toThrow();
    expect(calls).toBe(1);
  }finally{await registry.close();}
});

it.each(['unsent','unknown'] as const)('distinguishes %s from live work at the legacy project switch',async delivery=>{
 const registry=new HostSessionRegistry({
  queueStore:{read:async()=>[{id:'draft',revision:2,status:'failed',delivery,text:'preserve',
    ...(delivery==='unsent'?{held:true}:{})}],write:async()=>{throw Error('unexpected write');}} as any,
  factory:{create:async()=>({getState:async()=>({isStreaming:false,messageCount:1}),
    onEvent:()=>()=>{},stop:async()=>{},prompt:async()=>{throw Error('replayed');}})} as any
 });
 try{
  const s=await registry.connect('task');
  expect(s.isBusy).toBe(true);
  expect(s.blocksProjectRoute).toBe(delivery!=='unsent');
  expect(s.queueFrame.items).toMatchObject([{id:'draft',text:'preserve'}]);
 }finally{await registry.close();}
});

it('does not promote an independent prompt into a one-request testing loan',async()=>{
 const sent:string[]=[];
 const registry=new HostSessionRegistry({factory:{create:async()=>({
  getState:async()=>({isStreaming:false,messageCount:1}),onEvent:()=>()=>{},
  steer:async(text:string)=>{sent.push(text);},prompt:async(text:string)=>{sent.push(text);},
  stop:async()=>{}
 })} as any});
 try{
  const owner=await registry.connect('task');
  await owner.preparePrompt('web-sshme-work-test-single');
  await owner.enqueue('steer','new project test',undefined,'web-other');
  const [row]=owner.queueFrame.items;
  expect(row).toMatchObject({text:'new project test',status:'pending'});
  await expect(owner.changeQueue({id:row.id,revision:row.revision,action:'promote'})).rejects.toThrow();
  expect(owner.queueFrame.items).toHaveLength(1);
  expect(sent).toEqual([]);
 }finally{await registry.close();}
});
