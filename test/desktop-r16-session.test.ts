import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it,vi} from 'vitest';
import type {DesktopBinding,DesktopTool} from '../src/host/desktop-provider.js';
import type {Mode} from '../src/host/desktop-authority.js';
import {DesktopJournal} from '../src/host/desktop-journal.js';
import {DesktopTurn} from '../src/host/tool-registry/desktop.js';
import {adaptR16Session} from '../src/host/desktop-r16-session.js';
import type {Session} from '../src/host/desktop-r16-contract.js';

// Synthetic replies from the consumer contract. No Windows device, shell or application.
const picture={mimeType:'image/png',data:'fixture'};
const proof={openedPath:'C:\\fixture.txt',ref:'r1'};
const edit={base:'view1',steps:[{op:'set',ref:'r1',value:'checked'}]};
function fixture(mode:Mode='control',purpose:DesktopBinding['target']['purpose']='testing'){
 const grant=new AbortController(),end=vi.fn(async()=>{});
 const current=vi.fn(async()=>true);
 const binding:DesktopBinding={scope:'fixture',task:'work',generation:'1',engine:'pi',runtimeId:'fixture',turn:'1',
  target:{purpose,revision:'rev',alias:'display'},current,signal:grant.signal};
 const provider={
  status:vi.fn(async()=>({status:'ok',result:{state:'unverified',access:mode}})),
  inspect:vi.fn(async({window,requestControl}:Parameters<Session['inspect']>[0])=>window==='duplicate'?
   {status:'refused',reason:'ambiguous_window',phase:'inspect',result:{status:'refused',dispatch:'not_sent',windows:[{id:'w1'},{id:'w2'}]}}:
   {status:'ok',result:{status:'observed',windowId:window==='Document'?'w1':window,
    access:requestControl?'control':'view',view:'view1'}}),
  run:vi.fn(async(_args:unknown,operationId:string)=>({status:'ok',phase:'dispatch',
    result:{operationId,status:'delivered',dispatch:'sent',effect:'save_requested'}})),
  receipt:vi.fn(),reconcile:vi.fn(),resumeReceipt:vi.fn(),reopen:vi.fn(),verifyReopenedText:vi.fn(),checkResources:vi.fn()
 };
 const session=adaptR16Session(provider as unknown as Session,binding,mode,end);
 const invoke=(name:DesktopTool,args:object={},id='operation',signal=new AbortController().signal)=>
  session.invoke({name,arguments:{...args},operationId:id,signal});
 const acquire=async()=>{
  await invoke('desktop.inspect',{window:'Document'});
  return invoke('desktop.inspect',{window:'w1',requestControl:true});
 };
 return {session,provider,invoke,acquire,end,binding,current,grant};
}

it('preserves local status, ambiguity and selected IDs before accepting a one-use control view',async()=>{
 const {invoke,provider}=fixture();
 expect(await invoke('desktop.status')).toMatchObject({status:'ok',result:{state:'unverified'}});
 expect(provider.inspect).not.toHaveBeenCalled();
 expect(await invoke('desktop.inspect',{window:'duplicate'})).toMatchObject({
  status:'refused',reason:'ambiguous_window',phase:'inspect',result:{windows:[{id:'w1'},{id:'w2'}]}});
 expect(await invoke('desktop.inspect',{window:'w1',requestControl:true})).toMatchObject({reason:'inspect_first'});
 expect(provider.inspect).toHaveBeenCalledTimes(1);
 for(const window of ['w1','w2'])await invoke('desktop.inspect',{window});
 await invoke('desktop.inspect',{window:'w1',requestControl:true});
 expect(await invoke('desktop.run',edit,'trusted')).toMatchObject({status:'ok',phase:'dispatch',
  result:{status:'delivered',operationId:'trusted',dispatch:'sent'}});
 expect(await invoke('desktop.run',edit,'other')).toMatchObject({reason:'inspect_first'});
 expect(provider.run).toHaveBeenCalledExactlyOnceWith(edit,'trusted');
});

it('passes a matched image and frame together and never lets an argument supply the operation ID',async()=>{
 const {invoke,provider}=fixture();
 await invoke('desktop.inspect',{window:'Document'});
 const observed={status:'ok',image:picture,result:{windowId:'w1',view:'view1',status:'observed',access:'control',
  frame:'frame1',visual:{clickable:true,canWatch:true}}};
 provider.inspect.mockResolvedValueOnce(observed as any);
 const query={window:'w1',requestControl:true,image:true,region:{x:1,y:2,width:3,height:4}};
 expect(await invoke('desktop.inspect',query)).toEqual(observed);
 expect(provider.inspect).toHaveBeenLastCalledWith(query);
 expect((await invoke('desktop.run',{...edit,operationId:'supplied'})).status).toBe('refused');
 expect(provider.run).not.toHaveBeenCalled();
});

it('keeps reads and personal sessions independent of privileged extensions',async()=>{
 const read=fixture('view');
 await read.invoke('desktop.inspect',{window:'Document'});
 expect((await read.invoke('desktop.inspect',{window:'w1',requestControl:true})).reason).toBe('view_only');
 expect((await read.invoke('desktop.run',edit)).reason).toBe('view_only');
 expect(read.provider.inspect).toHaveBeenCalledTimes(1);
 expect(read.provider.run).not.toHaveBeenCalled();
 const personal=fixture('control','sshme');
 await personal.acquire();
 expect((await personal.invoke('desktop.run',{base:'view1',steps:[{op:'launch',ref:'launch'}]})).status).toBe('refused');
 await personal.session.checkResources?.('finish');
 await personal.session.reopen?.('save');
 await personal.session.verifyReopenedText?.('save',proof);
 for(const f of [personal.provider.run,personal.provider.reopen,personal.provider.verifyReopenedText,personal.provider.checkResources])
  expect(f).not.toHaveBeenCalled();
});

it('does not elevate nested success and resolves lost writes only by their original IDs',async()=>{
 const {session,provider,acquire,invoke}=fixture('background');
 await acquire();
 provider.run.mockResolvedValueOnce({status:'error',reason:'wire_error',result:{status:'verified',operationId:'a',dispatch:'sent'}} as any);
 expect(await invoke('desktop.run',edit,'a')).toMatchObject({status:'error',reason:'wire_error'});
 await acquire();
 provider.run.mockRejectedValueOnce(Error('synthetic transport detail'));
 expect(await invoke('desktop.run',edit,'b')).toMatchObject({status:'effect_unknown',result:{dispatch:'unknown',canReplay:false}});
 const receipt={status:'effect_unknown',result:{status:'effect_unknown',dispatch:'unknown'}};
 provider.receipt.mockResolvedValue(receipt);
 provider.resumeReceipt.mockResolvedValue({last:receipt,next:'verify_only'});
 provider.reconcile.mockResolvedValue({settled:false});
 expect(await session.receipt('b')).toEqual(receipt);
 expect(await session.resumeReceipt('b')).toEqual({last:receipt,next:'verify_only'});
 expect(await session.reconcile('b')).toEqual({settled:false});
 for(const f of [provider.receipt,provider.resumeReceipt,provider.reconcile])expect(f).toHaveBeenCalledExactlyOnceWith('b');
 expect(provider.run).toHaveBeenCalledTimes(2);
});

it('fences in-flight cancellation, late results and repeated close',async()=>{
 const {session,provider,invoke,acquire,end}=fixture();
 const sent=Promise.withResolvers<void>(),response=Promise.withResolvers<any>(),request=new AbortController();
 await acquire();
 provider.run.mockImplementationOnce(async()=>{sent.resolve();return response.promise;});
 const op=invoke('desktop.run',edit,'one',request.signal);
 await sent.promise;request.abort();
 await expect.poll(()=>end.mock.calls.length).toBe(1);
 response.resolve({status:'ok',result:{status:'verified',operationId:'one',dispatch:'sent'}});
 expect((await op).status).toBe('effect_unknown');
 expect((await invoke('desktop.status')).status).toBe('refused');
 await Promise.all([session.close(),session.close()]);
 expect(end).toHaveBeenCalledTimes(1);
 expect(provider.run).toHaveBeenCalledTimes(1);
});

it('preserves R16 delivery in the V2 journal when there is only a Host operation ID',async()=>{
 const {session,provider,binding}=fixture(),operationId=randomUUID(),signal=new AbortController().signal;
 const root=await mkdtemp(join(tmpdir(),'r16-adapter-')),journal=await DesktopJournal.open(root);
 const turn=new DesktopTurn({id:'desktop-runner',version:'0.16.0-rc.1',capabilities:[],journal,
  async open(b){journal.opened(b);return session;}},binding,'control','request');
 try{
  await turn.invoke('desktop.inspect',{window:'Document'},signal,randomUUID());
  await turn.invoke('desktop.inspect',{window:'w1',requestControl:true},signal,randomUUID());
  expect(await turn.invoke('desktop.run',edit,signal,operationId)).toMatchObject({status:'delivered',operationId});
  expect(journal.latest(binding)?.operation).toMatchObject({status:'delivered',dispatch:'sent',operationId});
  expect(provider.run).toHaveBeenCalledTimes(1);
 }finally{await turn.close();journal.close();await rm(root,{recursive:true,force:true});}
});

it('permits pixel input only with the matching clickable image and the fresh control view',async()=>{
 const {invoke,provider}=fixture();
 await invoke('desktop.inspect',{window:'Document'});
 const visual={frame:'frame1',visual:{clickable:true,canWatch:true}};
 const query={window:'w1',requestControl:true,image:true,region:{x:1,y:2,width:3,height:4}};
 const click={base:'view1',steps:[{op:'click',frame:visual.frame,x:0,y:0},{op:'waitChange'}]};
 for(const [image,clickable] of [[undefined,true],[picture,false],[picture,true]] as const){
  provider.inspect.mockResolvedValueOnce({status:'ok',image,result:{windowId:'w1',view:'view1',status:'observed',
    access:'control',frame:visual.frame,visual:{...visual.visual,clickable}}} as any);
  const reply=await invoke('desktop.inspect',query);
  if(!image)expect(reply.result.frame).toBeUndefined();
  const result=await invoke('desktop.run',click,randomUUID());
  if(!image||!clickable)expect(result.reason).toBe('fresh_frame_required');
  else expect(result.result.status).toBe('delivered');
 }
 expect(provider.run).toHaveBeenCalledTimes(1);
});

it('limits background commands, checks current authority and cannot attribute another operation to this one',async()=>{
 const {acquire,invoke,provider,grant}=fixture('background');
 await acquire();
 expect((await invoke('desktop.run',{base:'view1',steps:[{op:'activate'}]})).reason).toBe('background_only');
 expect(provider.run).not.toHaveBeenCalled();
 await acquire();
 provider.run.mockResolvedValueOnce({status:'ok',result:{operationId:'other',dispatch:'sent',status:'verified'}} as any);
 expect(await invoke('desktop.run',edit,'new')).toMatchObject({status:'effect_unknown',result:{dispatch:'unknown'}});
 grant.abort();
 expect((await invoke('desktop.inspect',{window:'Document'})).reason).toBe('binding_changed');
 expect(provider.inspect).toHaveBeenCalledTimes(4);
});

it('maps document verification and finish only on the still-authorized testing session',async()=>{
 const {binding,session,provider,current}=fixture();
 provider.reopen.mockResolvedValue({status:'ok',result:{operationId:'save',status:'delivered',dispatch:'sent'}});
 provider.verifyReopenedText.mockResolvedValue(true);
 provider.checkResources.mockResolvedValue({items:[],reminder:'fixture'});
 const turn=new DesktopTurn({id:'desktop-runner',version:'0.16.0-rc.1',capabilities:[],
  open:async()=>session,work:()=>({} as any)},binding,'control');
 await turn.invoke('desktop.inspect',{window:'Document'},new AbortController().signal,randomUUID());
 const work=turn.work()!;
 expect((await work.reopen('save'))?.result.status).toBe('delivered');
 expect(await work.verifyReopenedText('save',proof)).toBe(true);
 expect(await turn.finish()).toMatchObject({reminder:'fixture'});
 current.mockResolvedValue(false);
 expect(await work.verifyReopenedText('save',proof)).toBe(false);
 expect(provider.verifyReopenedText).toHaveBeenCalledExactlyOnceWith('save',proof);
 expect(provider.checkResources).toHaveBeenCalledExactlyOnceWith('finish');
 await turn.close();
});

it('never settles an operation from an unrelated driver id or a receipt missing the Host ID',async()=>{
 const {session,provider,acquire,invoke}=fixture();
 await acquire();
 const unlinked={status:'ok',result:{id:'device-only',dispatch:'sent',status:'verified'}};
 provider.run.mockResolvedValueOnce(unlinked as any);
 expect(await invoke('desktop.run',edit,'original')).toMatchObject({status:'effect_unknown',
  result:{operationId:'original',canReplay:false}});
 provider.receipt.mockResolvedValueOnce(unlinked);
 expect(await session.receipt('original')).toMatchObject({status:'effect_unknown',result:{operationId:'original'}});
 provider.receipt.mockResolvedValueOnce({...unlinked,result:{...unlinked.result,operationId:'original'}});
 expect(await session.receipt('original')).toMatchObject({status:'ok',result:{id:'device-only',operationId:'original'}});
 expect(provider.run).toHaveBeenCalledTimes(1);
});
