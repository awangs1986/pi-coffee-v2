import {forkTurn,handoffPrompt,seedForkPrompt,HANDOFF_END,FORK_END} from '../src/host/fork.js';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';
import {copyForkTree} from '../src/host/fork-files.js';
import {forkHistoryReceipt} from '../src/host/fork-evidence.js';

const MiB=1024*1024;
const clean:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const dispose of clean.splice(0).reverse())await dispose()});
async function fixture(volume:object){
 const cwd=await mkdtemp(join(tmpdir(),'coffee-fork-')),id=randomUUID();
 clean.push(()=>rm(cwd,{recursive:true,force:true}));
 await writeFile(join(cwd,'fake-threads.json'),JSON.stringify({[id]:{id,cwd,turns:[],createdAt:100,updatedAt:101}}));
 await writeFile(join(cwd,'fork-evidence-volume.json'),JSON.stringify({...volume,threadId:id}));
 const factory=new CodexSessionFactory({cwd,preparation:true,cliPath:process.execPath,commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],codexHome:cwd,mappingFile:join(cwd,'map.json')});
 clean.push(()=>factory.close());
 return {id,cwd,factory};
}

it.each([[1,33],[7,7]])('preserves every tool result in %i turns of %i MiB, even across the old page boundary',async(turns,size)=>{
 const {factory,id,cwd}=await fixture({turns,bytesPerTurn:size*MiB});
 await writeFile(join(cwd,'capture-history-requests'),'');
 const {history}=await factory.inspectForkSource(id);
 expect(history.entries.map(e=>e.id)).toEqual(Array.from({length:turns},(_,i)=>'volume-tool-'+i));
 for(const e of history.entries)expect(e.kind==='tool'&&e.result?.length).toBe(size*MiB);
 expect(history.leafId).toBe('volume-tool-'+(turns-1));
 if(turns>1){
  const calls=(await readFile(join(cwd,'history-requests.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  expect(calls[1].limit).toBeLessThan(calls[0].limit);
  expect(calls[1].cursor).toBe(String(calls[0].limit));
 }
 expect(forkHistoryReceipt(history).bytes).toBeGreaterThan(32*MiB);
},45000);

it('does not charge transient image bytes to the saved evidence budget',async()=>{
 const {factory,id}=await fixture({turns:52,bytesPerTurn:5*MiB,images:true});
 const {history}=await factory.inspectForkSource(id);
 expect(history.entries).toHaveLength(52);
 expect(history.entries.at(-1)).toMatchObject({id:'image-51',kind:'user',text:'turn 51',imageCount:1});
 expect(forkHistoryReceipt(history).bytes).toBeLessThan(MiB);
},60000);

it('still rejects activity on the last page after a large page',async()=>{
 const {factory,id}=await fixture({turns:7,bytesPerTurn:7*MiB,activeIndex:6});
 await expect(factory.inspectForkSource(id)).rejects.toThrow(/Source tool work is active/);
},45000);

it.each([['overlap',/identity missing or repeated/],['stuck',/cursor did not advance/]] as const)(
 'refuses %s in a later Fork page without publishing incomplete history',async (flag,reason)=>{
  const {factory,id}=await fixture({turns:12,bytesPerTurn:512,[flag]:true});
  await expect(factory.inspectForkSource(id)).rejects.toThrow(reason);
 },15000);

it('switches a nonempty Fork preset without fetching its complete history',async()=>{
 const {factory,cwd,id}=await fixture({turns:2,bytesPerTurn:32});
 await writeFile(join(cwd,'capture-history-requests'),'');
 const session=await factory.create({sessionId:id,requireExisting:true});
 try{
  await session.setContextPreset!('maximum');
  expect(session.getHistoryBinding?.()).toBe(id);
  const requests=(await readFile(join(cwd,'history-requests.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({limit:1,itemsView:'summary'});
 }finally{await session.stop()}
},15000);

it('copies artifact files without importing their nested Git stores, still refuses nested workspaces',async()=>{
 const {cwd}=await fixture({});
 const dir=join(cwd,'source');
 await mkdir(join(dir,'sample','.git'),{recursive:true});
 await writeFile(join(dir,'sample','.git','config'),'private');
 await writeFile(join(dir,'sample','file.txt'),'evidence');
 await copyForkTree(dir,join(cwd,'copy'),{artifact:true});
 expect(await readFile(join(cwd,'copy/sample/file.txt'),'utf8')).toBe('evidence');
 await expect(readFile(join(cwd,'copy/sample/.git/config'))).rejects.toMatchObject({code:'ENOENT'});
 await expect(copyForkTree(dir,join(cwd,'checkout'),{workspace:true})).rejects.toThrow(/nested Git/);
});

it('checks inherited background work on later pages before accepting Handoff',async()=>{
 const {factory,id}=await fixture({turns:8,bytesPerTurn:50,activeIndex:7});
 const session=await factory.create({sessionId:id,requireExisting:true});
 try{await expect(session.backgroundState!()).rejects.toThrow(/Source tool work is active/)}
 finally{await session.stop()}
});

it('can fork the native binding, summarize, seed a fresh thread and reopen with no duplicate prompt',async()=>{
 const {factory,id,cwd}=await fixture({turns:1,bytesPerTurn:33*MiB});
 const original={id,cwd,createdAt:100,updatedAt:101,turns:[{id:'first',status:'completed',items:[{id:'msg',type:'userMessage',content:[{type:'text',text:'original'}]}]}]};
 await writeFile(join(cwd,'fake-threads.json'),JSON.stringify({[id]:original}));
 const {history}=await factory.inspectForkSource(id);
 expect(forkHistoryReceipt(history).bytes).toBeGreaterThan(32*MiB);
 const target=join(cwd,'new');
 await mkdir(target);
 const makeFactory=(key:string)=>{
  const f=new CodexSessionFactory({cwd:target,preparation:true,cliPath:process.execPath,commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],codexHome:cwd,mappingFile:join(cwd,key+'.json')});
  clean.push(()=>f.close());
  return f;
 };
 const summaryFactory=makeFactory('summary'),signal=new AbortController().signal;
 const temporary=await summaryFactory.forkNative(id,{sessionId:randomUUID(),cwd:target,sourceCwd:cwd});
 const childId=temporary.getHistoryBinding!();
 expect(childId).not.toBe(id);
 await temporary.setContextPreset!('maximum');
 const records=join(target,'source-history.json');
 const summary=await forkTurn(temporary,handoffPrompt(records,target,true),HANDOFF_END,signal);
 expect(summary).toContain('Pending');
 await temporary.stop();await summaryFactory.close();
 const seedFactory=makeFactory('seed'),session=await seedFactory.create({sessionId:randomUUID()});
 await forkTurn(session,seedForkPrompt(summary,records,target),FORK_END,signal);
 const binding=session.getHistoryBinding!();
 expect(binding).not.toBe(childId);expect(binding).not.toBe(id);
 await session.stop();await seedFactory.close();
 const reopened=await makeFactory('reopen').create({sessionId:binding,requireExisting:true});
 try{
  const {entries}=await reopened.getHistory();
  expect(entries.filter(e=>e.kind==='user')).toHaveLength(1);
  expect(entries.at(-1)).toMatchObject({kind:'assistant',text:expect.stringContaining(FORK_END)});
  expect(JSON.parse(await readFile(join(cwd,'fake-threads.json'),'utf8'))[id]).toEqual(original);
 }finally{await reopened.stop()}
},60000);

it('does not relax the canonical 256 MiB limit to accommodate image-heavy wire data',async()=>{
 const {factory,id}=await fixture({turns:52,bytesPerTurn:5*MiB});
 await expect(factory.inspectForkSource(id)).rejects.toThrow(/256 MiB evidence budget/);
},60000);
