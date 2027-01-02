import { it } from 'vitest';
import assert from 'node:assert/strict';
// @ts-expect-error browser module
import { ConversationRepository } from '../public/conversation-repository.js';
const id='a', epoch='e';
const item=(id:string,kind='assistant',text=id)=>({id,kind,text,entityRevision:'1'});
const A=item('A','user','before automatic compaction');
const note=item('compact','note','已压缩上下文。');
const rows=[note,...Array.from({length:39},(_,i)=>item('reply'+i))];
const json=(data:unknown)=>new Response(JSON.stringify(data),{status:200});
const body=(rev:string,snapshotId:string,entries:ReturnType<typeof item>[]=[],olderCursor:string|null=null)=>({userScope:'u',syncProtocol:2,conversationId:id,bindingEpoch:epoch,snapshotId,baseRevision:rev,headRevision:rev,sourceFreshness:'current',runState:'settled',oldestAvailableRevision:'0',entries,olderCursor});
const start=(olderCursor:string|null=null)=>body('1','s1',[A],olderCursor);
const after=body('41','s41',rows,'fresh');
const changes={...body('41','s41'),fromExclusive:'1',throughRevision:'41',operations:rows.map((entry,i)=>({opId:'r'+(i+2),revision:String(i+2),entityId:entry.id,entityRevision:entry.entityRevision,type:'replaceText',payload:{entry,isNew:true}})),hasMore:false};
const repo=(fetch:(url:string)=>Promise<Response>)=>{const r=new ConversationRepository({indexedDB:null,useWorkers:false,fetch});r.setScope('u');return r;};
function path(u:string){return new URL(u,'https://example.invalid');}
it('first trim preserves A while authoritative page is unavailable, then loads A through its current cursor',async t=>{
 let fail=true;const calls:string[]=[];
 const r=repo(async u=>{const p=path(u);calls.push(p.pathname+p.search);if(p.pathname.endsWith('/meta'))return json(after);if(p.pathname.endsWith('/changes'))return json(changes);
 if(p.searchParams.get('cursor')==='fresh')return json(body('41','s41',[A]));return fail?new Response('{}',{status:503}):json(after);});t.onTestFinished(()=>r.dispose());
 await r.acceptSnapshot(id,start());await r.sync(id);
 assert.deepEqual(r.peek(id).entries.map((e:any)=>e.id),['A']);assert.equal(r.peek(id).appliedRevision,'1');
 fail=false;await r.sync(id);assert.equal(r.peek(id).olderCursor,'fresh');assert.equal(r.peek(id).entries.length,40);assert.equal(r.peek(id).entries.some((e:any)=>e.id==='A'),false);
 const older=await r.loadOlder(id,r.peek(id).olderCursor,r.peek(id).entries[0].id);assert.deepEqual(older.entries.map((e:any)=>e.id),['A']);
 assert.equal(calls.filter(x=>x.includes('/page')&&!x.includes('cursor=')).length,2);
});
it('trim with an existing cursor does not resnapshot each update; old cursor reanchors and returns A exactly once',async t=>{
 const calls:string[]=[];const existing=item('prior','user','older');
 const r=repo(async u=>{const p=path(u);calls.push(p.pathname+p.search);if(p.pathname.endsWith('/meta'))return json(after);if(p.pathname.endsWith('/changes'))return json(changes);
 if(p.searchParams.get('cursor')==='old')return new Response('{}',{status:409});
 assert.equal(p.searchParams.get('anchorEntityId'),'compact');
 return json({...body('41','s41',[existing,A,note]),anchorEntityId:'compact',anchorAdjusted:false});});t.onTestFinished(()=>r.dispose());
 await r.acceptSnapshot(id,start('old'));await r.sync(id);assert.equal(r.peek(id).entries.length,40);assert.equal(r.peek(id).olderCursor,'old');assert.equal(calls.filter(x=>x.includes('/page')).length,0);
 const older=await r.loadOlder(id,'old','compact');assert.deepEqual(older.entries.map((e:any)=>e.id),['prior','A']);assert.equal(r.peek(id).appliedRevision,'41');
});
it('stale reanchor cannot mix a newer snapshot with a concurrent update',async t=>{
 let finish:(value:Response)=>void=()=>{};let started:()=>void=()=>{};const barrier=new Promise<void>(r=>started=r);
 const advanced={...body('42','s42'),fromExclusive:'41',throughRevision:'42',operations:[{opId:'r42',revision:'42',entityId:'reply38',entityRevision:'2',type:'replaceText',payload:{isNew:false,entry:{...rows.at(-1),entityRevision:'2',text:'updated'}}}],hasMore:false};
 const r=repo(async u=>{const p=path(u);if(p.pathname.endsWith('/meta'))return json(after);if(p.pathname.endsWith('/changes'))return json(changes);
 if(p.searchParams.get('cursor')==='old')return new Response('{}',{status:409});
 if(p.searchParams.has('anchorEntityId')){started();return new Promise<Response>(r=>finish=r);}
 return new Response('{}',{status:503});});t.onTestFinished(()=>r.dispose());
 await r.acceptSnapshot(id,start('old'));await r.sync(id);
 const reading=r.loadOlder(id,'old','compact');await barrier;await r.acceptChanges(id,advanced);
 finish(json({...body('41','s41',[A,note]),anchorEntityId:'compact',anchorAdjusted:false}));
 await assert.rejects(reading,{code:'reset_required'});assert.equal(r.peek(id).appliedRevision,'42');assert.equal(r.peek(id).entries.at(-1).text,'updated');
});
it('offline older-page lookup leaves latest content and cursor untouched',async t=>{
 const r=repo(async()=>new Response('{}',{status:503}));t.onTestFinished(()=>r.dispose());
 await r.acceptSnapshot(id,start('old'));await assert.rejects(r.loadOlder(id,'old','A'),{code:'http_error'});assert.deepEqual(r.peek(id).entries.map((e:any)=>e.id),['A']);assert.equal(r.peek(id).olderCursor,'old');
});
