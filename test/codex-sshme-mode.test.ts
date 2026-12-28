import {it,expect} from 'vitest';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';
import {HostSession} from '../src/host/session.js';

async function fixture(notices:string,run:(s:HostSession,log:()=>Promise<any[]>,states:string[],home:string)=>Promise<void>){
 const home=await mkdtemp(join(tmpdir(),'coffee-sshme-mode-')),trace=join(home,'mode.jsonl');
 const factory=new CodexSessionFactory({cwd:home,codexHome:home,model:'gpt-fake',reasoningEffort:'medium',
  coffeeTools:async()=>({url:'http://127.0.0.1:1/coffee-tools',token:'fixture'}),
  cliPath:process.execPath,commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],
  env:{FAKE_MODE_TRACE:trace,FAKE_MODE_NOTICES:notices}});
 const states:string[]=[];
 const session=new HostSession({id:randomUUID(),factory,onCommand:async(_,id,state)=>{if(id.startsWith('web-sshme-'))states.push(state)},beforeDelivery:async(_id,_text,id)=>id?.startsWith('web-sshme-')});
 const log=async()=>(await readFile(trace,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
 try{await session.start();await run(session,log,states,home)}
 finally{await session.stop();await factory.close();await rm(home,{recursive:true,force:true})}
}
async function send(s:HostSession,assistance:boolean){
 const id=(assistance?'web-sshme-':'web-')+randomUUID();
 const count=(await s.readNativeState()).messageCount;
 await s.preparePrompt(id);await s.prompt(id,'report speech instructions');
 await expect.poll(async()=>{const st=await s.readNativeState();return !st.isStreaming&&st.messageCount>count}).toBe(true);
}
it.each(['coalesce','noise','drop-first'])('scopes SSHME with %s settings notices without mutating the live thread',async notices=>{
 await fixture(notices,async(session,log)=>{
  await send(session,true);await send(session,false);
  const history=(await session.getHistory()).entries;
  expect(history.filter(e=>e.kind==='user').map(e=>e.text)).toEqual(['report speech instructions','report speech instructions']);
  const replies=history.filter(e=>e.kind==='assistant').map(e=>JSON.parse(e.text));
  expect(replies).toHaveLength(2);
  expect(replies[0].instructions).toMatch(/^NATIVE_DEFAULT\n\nThis confirmed SSHME/);
  expect(replies[1]).toMatchObject({threadId:replies[0].threadId,instructions:'NATIVE_DEFAULT'});
  const events=await log();
  expect(events.filter(e=>e.kind==='turn').map(e=>e.id)).toEqual([replies[0].threadId,replies[0].threadId]);
  expect(events.filter(e=>e.kind==='settings'&&!e.ephemeral)).toEqual([]);
  const probes=events.filter(e=>e.kind==='probe');
  expect(probes).toHaveLength(notices==='drop-first'?2:1);
  expect(probes[0]).toMatchObject({sandbox:'read-only',approval:'never'});
  expect(events.filter(e=>e.kind==='dispose').map(e=>e.id)).toEqual(probes.map(e=>e.id));
 });
},18000);
it('does not deliver an unscoped request or strand the task after a missing native receipt',async()=>{
 await fixture('silence',async(session,log,states)=>{
  await expect(send(session,true)).rejects.toThrow(/SSHME|mode instructions/);
  expect((await log()).filter(e=>e.kind==='turn')).toHaveLength(0);
  expect(states.at(-1)).toBe('cancelled');
  expect(session.isBusy).toBe(false);
  await send(session,false);
  const answers=(await session.getHistory()).entries.filter(e=>e.kind==='assistant');
  expect(answers).toHaveLength(1);expect(JSON.parse(answers[0].text).instructions).toBe('NATIVE_DEFAULT');
 });
},18000);

it('does not try to replace the Codex turn profile while inserting a confirmed SSHME message',async()=>{
 await fixture('coalesce',async(session,_log,_states,home)=>{
  const id='web-sshme-'+randomUUID();
  await session.preparePrompt(id);
  await session.prompt(id,'fixture:hold-first-delta');
  await expect.poll(()=>session.isStreaming).toBe(true);
  await expect(session.enqueue('steer','再查这里',undefined,'web-sshme-'+randomUUID())).resolves.toBeUndefined();
  expect(session.isStreaming).toBe(true);
  await writeFile(join(home,'allow-remaining-deltas'),'');
  await expect.poll(()=>session.isStreaming).toBe(false);
 });
},18000);
