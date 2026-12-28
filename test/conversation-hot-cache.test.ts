import {describe,it,expect} from 'vitest';
import {ConversationHotCache} from '../src/host/conversation-hot-cache.js';
import {availableBytes,workingSet} from '../src/host/hot-cache-pressure.js';

const KiB=1024;
function setup(options:any={}){
  let time=0;
  const cache=new ConversationHotCache('indexed',{now:()=>time,timer:false,...options});
  const slot=cache.scope(),other=cache.scope();
  const put=(id:string,text:string,scope=slot)=>{
    const lease=scope.begin(id,'compact','view');
    scope.publish(lease,'view',{entries:[{kind:'assistant',id:'message',text}]},'legacy');
  };
  const get=(id:string,scope=slot)=>scope.preview(id,'compact','view');
  return {cache,slot,other,get,put,advance:(ms:number)=>{time+=ms;}};
}

describe('bounded display projections',()=>{
  it('accounts for reclaimable filesystem cache, not just Linux free pages',()=>{
    expect(availableBytes('MemFree: 14 kB\nMemAvailable: 45000 kB\n')).toBe(45000*KiB);
    expect(availableBytes('MemFree: 14 kB\n')).toBeUndefined();
    expect(workingSet(1000,'active_file 30\ninactive_file 700\n')).toBe(300);
    expect(workingSet(1000,'inactive_file 2000\n')).toBe(1000);
  });
  it('expires indexed bytes independently of later preview refills and vice versa',()=>{
    const {cache,slot,advance,put,get}=setup();
    put('a','before');
    slot.set('a','detailed',Buffer.from('old-index'));
    for(let i=0;i<60;i++){advance(60_000);put('a','fresh');}
    cache.sweep();
    expect(slot.get('a','detailed')).toBeUndefined();
    expect(get('a')?.entries[0].text).toBe('fresh');
  });
  it('charges both modes and indexed data to the same account, never promoting polls',()=>{
    const {cache,slot,other,put,get,advance}=setup({accountTasks:2,maxTasks:4});
    put('a','keep');advance(2000);put('a','keep');
    put('b','cold');put('a','different',other);
    for(let i=0;i<50;i++)get('b');
    put('c','cold too');
    expect(get('a')?.entries[0].text).toBe('keep');
    expect(get('b')).toBeUndefined();
    expect(get('a',other)?.entries[0].text).toBe('different');
    const before=cache.stats().bytes;
    slot.set('a','compact',Buffer.alloc(1000));
    slot.set('a','detailed',Buffer.alloc(2000));
    expect(cache.stats().bytes).toBeGreaterThanOrEqual(before+3000);
    slot.invalidate('a',false);
    expect(cache.stats().bytes).toBe(before);
    expect(get('a')).toBeDefined();
    slot.clear();expect(get('a')).toBeUndefined();
    expect(get('a',other)).toBeDefined();
    cache.close();expect(cache.stats()).toMatchObject({tasks:0,bytes:0});
  });

  it('fences late opens across evictions, new views, rolling writes and disposal',()=>{
    const {cache,slot,put,get}=setup({maxTasks:1});
    const close=(lease:any)=>slot.publish(lease,'view',{entries:[{id:'m',kind:'user',text:'old'}]},'recent');
    const evicted=slot.begin('a','compact','view');
    put('b','newest');put('a','visible');close(evicted);
    expect(get('a')?.entries[0].text).toBe('visible');
    const prior=slot.begin('a','compact','view');
    slot.invalidate('a',true);close(prior);
    expect(get('a')).toBeUndefined();
    const rebound=slot.begin('a','compact','view');
    slot.begin('a','compact','new-view');close(rebound);
    expect(slot.preview('a','compact','new-view')).toBeUndefined();
    const disposed=slot.begin('c','compact','view');
    cache.close();close(disposed);put('d','ignored');
    expect(cache.stats().bytes).toBe(0);
  });

  it('reclaims on idle, absolute expiry and memory pressure without growing counters by task ID',()=>{
    const {cache,put,get,advance}=setup();
    put('a','idle');advance(300_001);expect(get('a')).toBeUndefined();
    put('b','hot');advance(2000);put('b','hot');advance(300_001);cache.sweep();
    expect(get('b')).toBeDefined();
    for(let i=0;i<500;i++)put(String(i),'plain text');
    expect(cache.stats().tasks).toBeLessThanOrEqual(128);
    cache.observe({used:0.83,available:0.4});
    cache.observe({used:0.85,available:0.4});
    put('pending','no');expect(get('pending')).toBeUndefined();
    cache.observe({used:0.96,available:0.4});
    expect(cache.stats()).toMatchObject({pressure:'critical',bytes:0});
    advance(60_000);cache.observe({});
    put('after','no');expect(get('after')).toBeUndefined();
    cache.observe({used:0.6,available:0.5});advance(30_001);cache.observe({used:0.55,available:0.5});
    put('after','yes');expect(get('after')).toBeDefined();
    advance(3_600_001);cache.sweep();expect(cache.stats().bytes).toBe(0);
  });

  it('drops operations and system guidance, never propagating a token, scope or tool arguments',()=>{
    const {slot,get,cache}=setup();
    slot.publish(slot.begin('c','compact','view'),'view',{entries:[
      {kind:'user',id:'a',text:'Authorization: Bearer synthetic-value'},
      {kind:'assistant',id:'b',text:'https://invalid/path?token=synthetic'},
      {kind:'tool',id:'private',args:{token:'secret'},result:'hidden'},
      {kind:'assistant',id:'c',text:'private response',pendingRequestId:'unsafe'},
      {kind:'user',id:'d',text:'hello',contentToken:'private'},
      {kind:'assistant',id:'e',text:'文本😀'.repeat(50000)+'LAST'},
    ]},'legacy');
    const value=get('c');
    expect(value?.entries).toHaveLength(2);
    expect(value?.entries[1].text.endsWith('LAST')).toBe(true);
    const encoded=JSON.stringify(value);
    expect(encoded).not.toMatch(/synthetic|hidden|private|unsafe|token|\\ud[89ab][0-9a-f]{2}/i);
    expect(Buffer.byteLength(encoded)).toBeLessThan(64*KiB);
    expect(cache.stats().bytes).toBeLessThan(16*KiB);
  });

  it('keeps contiguous index updates but cannot reuse a late or incomplete change',()=>{
    const {slot,get}=setup();
    const page={bindingEpoch:'epoch',headRevision:'7',entries:[{kind:'assistant',id:'m',entityRevision:'3',text:'initial'}]};
    slot.publish(slot.begin('task','compact','view'),'view',page,'index');
    const op={revision:'8',entityId:'m',entityRevision:'4',type:'replaceText',payload:{entry:{...page.entries[0],entityRevision:'4',text:'updated'},isNew:false}};
    const late=slot.begin('task','compact','view');
    slot.commit('task',{bindingEpoch:'epoch',headRevision:'8'} as any,[op]);
    slot.publish(late,'view',page,'index');
    expect(get('task')?.entries[0].text).toBe('updated');
    slot.commit('task',{bindingEpoch:'epoch',headRevision:'10'} as any,[{...op,revision:'10'}]);
    expect(get('task')).toBeUndefined();
  });

  it('accounts a large replacement before admission, bypassing it on budget exhaustion',()=>{
    const {cache,put,get,slot}=setup({maxBytes:96*KiB,accountBytes:96*KiB,taskBytes:10*KiB});
    put('a','small');
    slot.set('a','compact',Buffer.alloc(12*KiB));
    expect(slot.get('a','compact')).toBeUndefined();
    expect(get('a')?.entries[0].text).toBe('small');
    for(let i=0;i<80;i++)put(String(i),'x'.repeat(6000));
    expect(cache.stats().bytes).toBeLessThanOrEqual(96*KiB);
  });
});
