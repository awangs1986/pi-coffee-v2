import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WebSocket} from 'ws';
import {it, expect} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {HostBusinessController} from '../src/host/business-controller.js';
import {stage} from './host-business-fixture.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'coffee-controls-'));
  const business = new HostBusinessController();
  const source = await readFile('dist/src/host/business.js','utf8');
  const old = await stage(root,1,source);
  const candidate = await stage(root,2,source+'\n');
  (await business.prepare(old)).activate(null);
  const sockets: WebSocket[] = [];
  const writes: string[] = [],prompts:string[]=[];
  let notify: (event: unknown) => void;
  let lost = false;
  const factory = {
    list: async () => [], delete: async () => false,
    create: async () => ({
      getState: async () => ({isStreaming:false,messageCount:1}),
      getHistory: async () => ({entries:[],leafId:null}),
      onEvent: (send: (event:unknown)=>void) => {notify = send;return () => {};},
      prompt: async (text:string) => {prompts.push(text);notify({type:'agent_start'});},
      abort: async () => {writes.push('abort');if(lost)throw Error('Reply lost');notify({type:'agent_settled'});},
      respondUi: async (answer:any) => {
        writes.push(JSON.stringify(answer));
        if(lost)throw Error('Reply lost');
      },
      stop: async () => {},
    }),
  };
  const host = new HostServer({port:0,token:'synthetic',requireUser:true,scopeForUser:()=>({factory:factory as any}),factory:factory as any,business});
  await host.start();
  const attach = async (user='alice') => {
    const ws = new WebSocket('ws://127.0.0.1:'+host.address().port+'/host',{headers:{authorization:'Bearer synthetic','x-pi-coffee-user':user}});
    sockets.push(ws);
    const frames:any[] = [];
    ws.on('message',data=>frames.push(JSON.parse(String(data))));
    await once(ws,'open');
    const send=(frame:object)=>ws.send(JSON.stringify({v:1,...frame}));
    const next=async(check:(frame:any)=>boolean)=>{
      await expect.poll(()=>frames.some(check),{timeout:3000}).toBe(true);
      return frames.splice(frames.findIndex(check),1)[0];
    };
    const command=async(frame:{requestId:string;[key:string]:unknown})=>{
      send(frame);
      return next(f=>f.requestId===frame.requestId&&['ack','error'].includes(f.type));
    };
    send({type:'open',sessionId:'task'});
    const opened=await next(f=>f.type==='opened');
    return {ws,next,command,opened,send};
  };
  return {writes,prompts,attach,old,candidate,finish:()=>notify({type:'agent_settled'}),loseReply:()=>{lost=true;},
    ask:()=>notify({type:'extension_ui_request',id:'dialog',method:'confirm',title:'Approve?'}),
    switch:async()=>{(await business.prepare(candidate)).activate(old.digest);},
    close:async()=>{for(const ws of sockets)ws.terminate();await host.close();await business.close();await rm(root,{recursive:true,force:true});}};
}

it('binds approval and Stop to the original turn while business changes and the dialog ID is reused',async()=>{
  const app=await fixture();
  try{
    const first=await app.attach();
    await first.command({type:'prompt',requestId:'run',text:'start'});
    await first.next(f=>f.event?.type==='agent_start');
    app.ask();
    const question=await first.next(f=>f.event?.id==='dialog');
    first.ws.close();await once(first.ws,'close');
    await app.switch();
    const current=await app.attach();
    const approval={type:'ui_response',id:'dialog',requestId:'answer',confirmed:true,
      dialogCursor:question.cursor,controlEpoch:question.controlEpoch};
    expect(await current.command(approval)).toMatchObject({type:'ack',businessDigest:app.old.digest});
    app.ask();
    expect(await current.command({...approval,requestId:'stale'})).toMatchObject({type:'error'});
    expect(await current.command(approval)).toMatchObject({type:'ack',businessDigest:app.old.digest});
    const stop={type:'abort',requestId:'cancel',controlEpoch:question.controlEpoch};
    expect(await current.command(stop)).toMatchObject({type:'ack',businessDigest:app.old.digest});
    await current.next(f=>f.event?.type==='agent_settled');
    expect(await current.command({type:'prompt',requestId:'next',text:'new'})).toMatchObject({businessDigest:app.candidate.digest});
    await current.next(f=>f.event?.type==='agent_start'&&f.requestId==='next');
    expect(await current.command(stop)).toMatchObject({type:'ack',businessDigest:app.old.digest});
    expect(await current.command({...stop,requestId:'late'})).toMatchObject({type:'error'});
    expect(app.writes).toEqual(['{"id":"dialog","confirmed":true}', 'abort']);
  }finally{await app.close();}
},20000);

it('does not repeat an unconfirmed native answer or cancellation even with a new operation ID',async()=>{
  const app=await fixture();
  try{
    const first=await app.attach();
    await first.command({type:'prompt',requestId:'run',text:'start'});
    await first.next(f=>f.event?.type==='agent_start');
    app.ask();
    const question=await first.next(f=>f.event?.id==='dialog');
    app.loseReply();
    const answer={type:'ui_response',id:'dialog',requestId:'answer',value:'test',controlEpoch:question.controlEpoch};
    const stop={type:'abort',requestId:'stop',controlEpoch:question.controlEpoch};
    expect(await first.command(answer)).toMatchObject({type:'error'});
    expect(await first.command(stop)).toMatchObject({type:'error'});
    first.ws.close();
    await once(first.ws,'close');
    await app.switch();
    const second=await app.attach();
    for(const op of [answer,stop]) {
      expect(await second.command(op)).toMatchObject({type:'error'});
      expect(await second.command({...op,requestId:op.requestId+'-retry'})).toMatchObject({type:'error'});
    }
    expect(app.writes).toEqual(['{"id":"dialog","value":"test"}','abort']);
  }finally{await app.close();}
},20000);

it('binds an early Stop to its own pending prompt, even if the acknowledgement is in flight',async()=>{
 const app=await fixture();
 try{
  const first=await app.attach(),viewer=await app.attach();
  first.send({type:'prompt',requestId:'early',text:'never submit'});
  const stop={type:'abort',requestId:'instant-stop',promptRequestId:'early'};
  expect(await first.command(stop)).toMatchObject({type:'ack'});
  await first.next(f=>f.requestId==='early'&&f.type==='error');
  expect(app.prompts).toEqual([]);
  const run=await first.command({type:'prompt',requestId:'second',text:'second'});
  await first.next(f=>f.requestId==='second'&&f.event?.type==='agent_start');
  expect(await first.command(stop)).toMatchObject({type:'ack'});
  expect(await first.command({...stop,requestId:'late'})).toMatchObject({type:'error'});
  expect(await viewer.command({...stop,requestId:'foreign',promptRequestId:'second'})).toMatchObject({type:'error'});
  expect(await first.command({...stop,requestId:'stale',promptRequestId:'second',controlEpoch:first.opened.controlEpoch})).toMatchObject({type:'error'});
  expect(await first.command({...stop,requestId:'current',promptRequestId:'second'})).toMatchObject({type:'ack'});
  expect(run.controlEpoch).not.toBe(first.opened.controlEpoch);
  expect(app.prompts).toEqual(['second']);
  expect(app.writes).toEqual(['abort','abort']);
 }finally{await app.close();}
},20000);

it('does not let an ambiguous legacy Stop cancel a later turn from another controller',async()=>{
 const app=await fixture();
 try{
  const old=await app.attach(),other=await app.attach();
  await old.command({type:'prompt',requestId:'first',text:'one'});
  await old.next(f=>f.event?.type==='agent_start');
  expect(await old.command({type:'abort',requestId:'once'})).toMatchObject({type:'ack'});
  await old.next(f=>f.event?.type==='agent_settled');
  await other.command({type:'prompt',requestId:'second',text:'two'});
  await old.next(f=>f.event?.type==='agent_start'&&f.requestId==='second');
  expect(await old.command({type:'abort',requestId:'once'})).toMatchObject({type:'ack'});
  expect(await old.command({type:'abort',requestId:'delayed'})).toMatchObject({type:'error'});
  expect(app.writes).toEqual(['abort']);
  const current=await app.attach();
  expect(await current.command({type:'abort',requestId:'fresh'})).toMatchObject({type:'ack'});
  expect(app.writes).toEqual(['abort','abort']);
 }finally{await app.close();}
},20000);

it('rejects a late legacy answer after the same dialog ID is reused, but permits a freshly attached viewer',async()=>{
 const app=await fixture();
 try{
  const page=await app.attach();
  await page.command({type:'prompt',requestId:'run',text:'start'});
  await page.next(f=>f.event?.type==='agent_start');
  app.ask();
  const first=await page.next(f=>f.event?.id==='dialog');
  const approval={type:'ui_response',id:'dialog',requestId:'approved',confirmed:true};
  expect(await page.command(approval)).toMatchObject({type:'ack'});
  app.ask();
  const second=await page.next(f=>f.event?.id==='dialog');
  expect(second.cursor).not.toBe(first.cursor);
  expect(await page.command(approval)).toMatchObject({type:'ack'});
  expect(await page.command({...approval,requestId:'stale'})).toMatchObject({type:'error'});
  expect(await page.command({...approval,requestId:'partial',controlEpoch:first.controlEpoch})).toMatchObject({type:'error'});
  expect(app.writes).toEqual(['{"id":"dialog","confirmed":true}']);
  const current=await app.attach();
  expect((await current.next(f=>f.event?.id==='dialog')).cursor).toBe(second.cursor);
  expect(await current.command({...approval,requestId:'current',confirmed:false})).toMatchObject({type:'ack'});
  expect(app.writes).toEqual(['{"id":"dialog","confirmed":true}','{"id":"dialog","confirmed":false}']);
 }finally{await app.close();}
},20000);

it('keeps stopped drafts without making the next Web prompt busy or stranding its follow-ups',async()=>{
  const app=await fixture();
  try{
    const first=await app.attach();
    const run=await first.command({type:'prompt',requestId:'run',text:'old'});
    await first.next(f=>f.event?.type==='agent_start');
    expect(await first.command({type:'prompt',mode:'follow_up',requestId:'draft',text:'never replay'})).toMatchObject({type:'ack'});
    expect(await first.command({type:'abort',requestId:'stop',preserveQueue:true,controlEpoch:run.controlEpoch})).toMatchObject({type:'ack'});
    await first.next(f=>f.event?.type==='agent_settled');
    const held=await first.next(f=>f.type==='queue_state'&&f.items[0]?.held);
    const second=await app.attach();
    const next=await second.command({type:'prompt',requestId:'fresh',text:'new'});
    expect(next).toMatchObject({type:'ack',operation:'prompt'});
    await second.next(f=>f.event?.type==='agent_start'&&f.requestId==='fresh');
    expect(await first.command({type:'abort',requestId:'old-stop',controlEpoch:run.controlEpoch})).toMatchObject({type:'error'});
    await second.command({type:'prompt',requestId:'new-followup',mode:'follow_up',text:'when done'});
    app.finish();
    await second.next(f=>f.event?.type==='agent_start'&&f.requestId==='new-followup');
    expect(app.prompts).toEqual(['old','new','when done']);
    expect((await second.next(f=>f.type==='queue_state'&&f.items.some((item:any)=>item.held))).items[0]).toEqual(held.items[0]);
  }finally{await app.close();}
},20000);

it('releases the failed Stop fence only on a definitive native terminal and never retries the old Stop',async()=>{
  const app=await fixture();
  try{
    const first=await app.attach();
    const run=await first.command({type:'prompt',requestId:'old',text:'old'});
    await first.next(f=>f.event?.type==='agent_start');
    app.loseReply();
    const stop={type:'abort',requestId:'cancel',preserveQueue:true,controlEpoch:run.controlEpoch};
    expect(await first.command(stop)).toMatchObject({type:'error',code:'control_uncertain'});
    expect(await first.command({type:'prompt',requestId:'blocked',text:'blocked'})).toMatchObject({type:'error',code:'busy',runActive:true});
    app.finish();
    await first.next(f=>f.event?.type==='agent_settled');
    expect(await first.command({type:'prompt',requestId:'new',text:'new'})).toMatchObject({type:'ack'});
    expect(await first.command(stop)).toMatchObject({type:'error',code:'control_uncertain'});
    expect(app.writes).toEqual(['abort']);
    expect(app.prompts).toEqual(['old','new']);
  }finally{await app.close();}
},20000);
