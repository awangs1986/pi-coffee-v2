import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AgentSessionFactory} from '../src/host/agent-adapter.js';
import {ConversationIndex, type HotIndexCache} from '../src/host/conversation-index.js';
import {ConversationHotCache} from '../src/host/conversation-hot-cache.js';

// The production memory policy is tested separately. This store can also hand
// back retired bytes to exercise the independent SQLite transaction checks.
function cache(enabled = true) {
  const pages = new Map<string, Buffer>();
  let slot = Symbol();
  return {
    enabled, pages, retire: () => {slot = Symbol(); pages.clear();},
    generation: () => slot,
    get: vi.fn((_id: string, mode: string) => pages.get(mode)),
    set: vi.fn((_id: string, mode: string, value: Buffer) => {pages.set(mode, value);}),
    invalidate: vi.fn((_id: string, hard: boolean) => {
      pages.clear();
      if (hard) slot = Symbol();
    }),
    commit: vi.fn(), reused: vi.fn(), built: vi.fn(),
  } satisfies HotIndexCache & {pages: Map<string, Buffer>; retire():void};
}

const directories = new Set<string>();
const indexes: ConversationIndex[] = [];
async function make(hot?: HotIndexCache, userScope = 'a', root?: string) {
  root ??= await mkdtemp(join(tmpdir(), 'coffee-hot-index-'));
  directories.add(root);
  const index = new ConversationIndex({root, userScope, factory: {} as AgentSessionFactory, hot, auditIntervalMs: 0});
  indexes.push(index);
  return {index, root};
}
afterEach(async () => {
  for (const index of indexes.splice(0)) await index.close();
  for (const root of directories) await rm(root, {recursive: true, force: true});
  directories.clear();
});
const current = {binding:'pi:branch', sourceGeneration:'generation-1', sourceFreshness:'current', checkedAt:'2026-01-01T00:00:00.000Z'};
const text = (id:string, value=id) => ({id,kind:'assistant',text:value});
const compact = {displayMode:'compact'};

describe('default latest-page reuse', () => {
  it('returns a fresh object and identical bounded page with real pagination, bypassing every non-default read', async () => {
    const hot = cache(), {index} = await make(hot);
    await index.reconcile('c',Array.from({length:60},(_,i)=>text('m'+i)),current);
    const first = await index.page('c',compact);
    expect(first.entries).toHaveLength(40);
    expect(first.olderCursor).toBeTruthy();
    expect(JSON.stringify(first)).not.toContain('hotProof');
    const hit = await index.page('c',{...compact,limitBytes:'65536'});
    expect(hit).toEqual(first);
    hit.entries[0].text='poison';
    expect(await index.page('c',compact)).toEqual(first);
    expect(hot.reused).toHaveBeenCalledTimes(2);
    expect(hot.built).toHaveBeenCalledTimes(1);
    expect((await index.page('c',{...compact,cursor:first.olderCursor})).entries.at(-1).id).toBe('m19');
    expect((await index.page('c',{...compact,anchorEntityId:'m18'})).entries.at(-1).id).toBe('m18');
    await index.page('c',{...compact,limitBytes:4096});
    await index.peerPage('c');
    await index.page('c',{...compact,hotProof:'client-supplied'});
    expect(hot.reused).toHaveBeenCalledTimes(2);
    expect(hot.set).toHaveBeenCalledTimes(1);
    expect((await index.page('c',{...compact,hotProof:'fake'})).entries).toEqual(first.entries);
  });

  it('observes new metadata without rebuilding unchanged bodies after a successful audit', async () => {
    const hot=cache(), {index}=await make(hot);
    const history=[text('a')];
    await index.reconcile('c',history,current);
    await index.page('c',compact);
    const checkedAt='2026-02-01T00:00:00.000Z';
    await index.reconcile('c',history,{...current,checkedAt});
    const page=await index.page('c',compact);
    expect(page.lastSourceCheckAt).toBe(checkedAt);
    expect(hot.built).toHaveBeenCalledTimes(1);
    expect(hot.reused).toHaveBeenCalledTimes(1);
    await index.command('c','request','accepted');
    const after=await index.page('c',compact);
    expect(BigInt(after.headRevision)).toBeGreaterThan(BigInt(page.headRevision));
    expect(hot.built).toHaveBeenCalledTimes(2);
    expect(hot.commit.mock.calls.at(-1)?.[1]).not.toHaveProperty('command');
    expect(JSON.stringify(hot.commit.mock.calls)).not.toContain('request');
  });

  it('is off by default and never promotes an unverified or unbound page', async () => {
    const hot = cache(false), {index} = await make(hot);
    await index.reconcile('c',[text('m')],current);
    await index.page('c'); await index.page('c');
    expect(hot.set).not.toHaveBeenCalled();
    hot.enabled = true;
    for (const change of [{sourceGeneration:''},{sourceFreshness:'unknown'},{sourceFreshness:'reconciling'},{checkedAt:'bad'}]) {
      await index.reconcile('c',[text('m')],{...current,...change});
      expect((await index.page('c')).entries[0].id).toBe('m');
    }
    const cold = (await make()).index;
    await cold.reconcile('c',[text('m')],current);
    expect((await cold.page('c')).entries[0].text).toBe('m');
    expect(hot.set).not.toHaveBeenCalled();
    expect(hot.reused).not.toHaveBeenCalled();
  });

  it('does not project changes, fill or reuse pages for a task without an active Host slot', async () => {
    const hot={...cache(),generation:()=>undefined};
    const {index}=await make(hot);
    await index.reconcile('c',[text('m')],current);
    await index.reconcile('c',[text('m','update')],{...current,trackHot:true});
    const page=await index.page('c');
    expect(page.entries[0].text).toBe('update');
    expect(hot.get).not.toHaveBeenCalled();
    expect(hot.commit).not.toHaveBeenCalled();
    expect(hot.set).not.toHaveBeenCalled();
    expect(hot.built).toHaveBeenCalledOnce();
  });

  it('cannot borrow a proof across mode, principal, generation, or an unknown freshness with unchanged revision', async () => {
    const hot = cache(), {index,root} = await make(hot);
    const data = [text('m','a')];
    await index.reconcile('c',data,current);
    const first = await index.page('c',compact);
    const retired = hot.pages.get('compact')!;
    expect(retired).toBeInstanceOf(Buffer);
    hot.pages.set('detailed',retired);
    await index.page('c');
    await index.reconcile('c',data,{...current,sourceGeneration:'generation-2'});
    hot.pages.set('compact',retired);
    expect((await index.page('c',compact)).headRevision).toBe(first.headRevision);
    await index.recentDisplay('c',true);
    hot.pages.set('compact',retired);
    expect(await index.page('c',compact)).toMatchObject({headRevision:first.headRevision,sourceFreshness:'unknown'});
    const bob = (await make(hot,'b',root)).index;
    await bob.reconcile('c',[text('m','b')],current);
    hot.pages.set('compact',retired);
    expect((await bob.page('c',compact)).entries[0].text).toBe('b');
    expect(hot.reused).not.toHaveBeenCalled();
  });

  it('never restores a compact-only body to detailed, or stores tool payloads, authorization URLs or unknown fields', async () => {
    const hot = cache(), {index} = await make(hot);
    await index.reconcile('c',[text('m'),{kind:'tool',id:'t',name:'process',args:{},result:'private-output'}],current);
    await index.page('c',compact);
    expect((await index.page('c',compact)).entries).toHaveLength(1);
    expect(hot.reused).toHaveBeenCalledTimes(1);
    expect((await index.page('c')).entries).toHaveLength(2);
    expect(hot.pages.has('detailed')).toBe(false);
    expect(hot.pages.get('compact')?.toString()).not.toContain('private-output');
    for (const entry of [text('m','Authorization: Bearer sample-test-value'),{...text('m'),imageCount:1},
                         {...text('m'),status:{untrusted:true}},text('m','long'.repeat(10000))]) {
      await index.reconcile('c',[entry],current);
      await index.page('c',compact);
      expect(hot.pages.size).toBe(0);
    }
  });

  it('drops a delayed fill or hit after slot eviction and rechecks an admitted writer', async () => {
    const hot = cache(), {index} = await make(hot);
    await index.reconcile('c',[text('m','before')],current);
    const filling=index.page('c');
    hot.retire();
    await filling;
    expect(hot.pages.size).toBe(0);
    await index.page('c');
    const evicted=index.page('c');
    hot.retire();
    expect((await evicted).entries[0].text).toBe('before');
    await index.page('c');
    const running=index.page('c');
    const write=index.reconcile('c',[text('m','after!')],current);
    expect((await running).entries[0].text).toBe('after!');
    await write;
    expect(hot.pages.size).toBe(0);
    expect(hot.reused).not.toHaveBeenCalled();
    expect((await index.page('c')).entries[0].text).toBe('after!');
  });

  it('rebuilds corrupted, released and unavailable entries without trusting the read candidate', async () => {
    const hot = cache(), {index} = await make(hot);
    await index.reconcile('c',[text('m','original')],current);
    const page=await index.page('c');
    const buf=hot.pages.get('detailed')!;
    buf[buf.length-1]^=1;
    expect(await index.page('c')).toEqual(page);
    hot.get.mockImplementationOnce(()=>{throw Error('unavailable');});
    hot.set.mockImplementationOnce(()=>{throw Error('unavailable');});
    expect(await index.page('c')).toEqual(page);
    expect(hot.reused).not.toHaveBeenCalled();
  });

  it('publishes sanitized deltas after commit only, fences failed writes and cleans destructive changes', async () => {
    const hot = cache(false), {index} = await make(hot);
    await index.reconcile('c',[text('m')],current);
    hot.commit.mockClear();
    hot.invalidate.mockClear();
    index.event('c',{type:'message_delta',id:'m',delta:'!'});
    index.event('c',{type:'sync_pending',requests:[{id:'do-not-cache'}]});
    expect(hot.commit).not.toHaveBeenCalled();
    await index.flush('c');
    const calls=hot.commit.mock.calls;
    expect(calls[0][2]).toMatchObject([{type:'replaceText',entityId:'m',entityRevision:'2',payload:{entry:{text:'m!'},isNew:false}}]);
    expect(calls[1][2]).toMatchObject([{type:'setMetadata',payload:{}}]);
    expect(JSON.stringify(calls)).not.toContain('do-not-cache');
    expect(hot.invalidate).not.toHaveBeenCalledWith('c',true);
    hot.commit.mockClear();
    await expect(index.reconcile('c',[text('m','changed'),text('m')],current)).rejects.toMatchObject({code:'duplicate_entity'});
    expect(hot.commit).not.toHaveBeenCalled();
    await index.reconcile('c',[text('m','m!'),text('z')],current);
    hot.invalidate.mockClear();
    await index.reconcile('c',[text('z'),text('m','m!')],current);
    expect(hot.invalidate).toHaveBeenCalledWith('c',true);
    hot.invalidate.mockClear();
    await index.reconcile('c',[text('z')],current);
    expect(hot.invalidate).toHaveBeenCalledWith('c',true);
    hot.invalidate.mockClear();
    await index.reconcile('c',[text('z')],{...current,binding:'pi:other'});
    expect(hot.invalidate).toHaveBeenCalledWith('c',true);
    hot.invalidate.mockClear();
    index.event('c',{type:'compaction_end'});
    expect(hot.invalidate).toHaveBeenCalledWith('c',true);
    await index.flush();
    await index.remove('c');
    hot.invalidate.mockClear();
    await index.recover('c','new-generation');
    expect(hot.invalidate).toHaveBeenCalledWith('c',true);
    expect((await index.page('c')).entries).toEqual([]);
  });

  it('keeps the first real Host slot through an initial import and advances only its contiguous prior index', async () => {
    const store=new ConversationHotCache('indexed',{timer:false});
    try {
      const hot=store.scope(), {index}=await make(hot);
      const lease=hot.begin('c','compact','view');
      const history=Array.from({length:80},(_,id)=>text('m'+id));
      await index.reconcile('c',history,current);
      const page=await index.page('c',compact);
      hot.publish(lease,'view',page,'index');
      expect(hot.preview('c','compact','view')?.entries.at(-1)?.text).toBe('m79');
      expect(await index.page('c',compact)).toEqual(page);
      expect(store.stats()).toMatchObject({reused:1,built:1});
      index.event('c',{type:'message_delta',id:'m79',delta:'!'});
      await index.flush();
      expect(hot.preview('c','compact','view')?.entries.at(-1)?.text).toBe('m79!');
      expect(hot.get('c','compact')).toBeUndefined();
      expect((await index.page('c',compact)).sourceFreshness).toBe('unknown');
      await index.reconcile('c',history.slice(1),current);
      expect(hot.preview('c','compact','view')).toBeUndefined();
    } finally {store.close();}
  });
});
