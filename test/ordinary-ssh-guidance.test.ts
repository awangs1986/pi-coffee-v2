import {afterEach,expect,it,vi} from 'vitest';
import {requestTool} from '../src/host/tool-registry/client.js';

const endpoint={registry:true,url:'http://127.0.0.1:1/coffee-tools',token:'fixture',access:'session'} as const;
const lookup={query:'runner.inspect',intent:'test',platform:'linux'};
const refusal={status:'refused',reason:'target_changed',dispatch:'not_sent',canReplay:false,matches:[]};

afterEach(()=>vi.unstubAllGlobals());

async function modelReceipt(tool:string,args:object,reply:object){
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json(reply)));
 const result=await requestTool(endpoint,tool,args);
 expect(result.isError).toBe(true);
 const content=result.content[0];
 if(content.type!=='text')throw Error('Expected a text tool receipt');
 return JSON.parse(content.text);
}

it.each(['target_changed','target_unavailable','selection_unavailable','selection_storage_failed'])('keeps independent SSH available after a new managed lookup returns %s',async reason=>{
 const reply={...refusal,reason,next:'Keep the intended target.'};
 const receipt=await modelReceipt('search',lookup,reply);
 expect(receipt).toMatchObject({...refusal,reason});
 expect(receipt.next).toContain(reply.next);
 expect(receipt.next).toContain('independent SSH login');
 expect(receipt.next).toContain('No saved connection or /sshme is required.');
});

it.each([
 ['personal origin','search',{...lookup,origin:'sshme'},refusal],
 ['personal intent','search',{...lookup,intent:'assist'},refusal],
 ['resolved personal route','search',lookup,{...refusal,origin:'sshme'}],
 ['continuation','search',{...lookup,resume:'auto'},refusal],
 ['original receipt','search',lookup,{...refusal,operationId:'fixture'}],
 ['unknown dispatch','search',lookup,{...refusal,dispatch:'unknown'}],
 ['revocation','search',lookup,{...refusal,reason:'permission_revoked'}],
 ['operation','exec',lookup,refusal],
] as const)('gives no independent SSH guidance for %s',async(_,tool,args,reply)=>{
 const receipt=await modelReceipt(tool,args,reply);
 expect(receipt).toMatchObject({reason:reply.reason,dispatch:reply.dispatch,canReplay:false});
 expect(receipt.next??'').not.toContain('independent SSH login');
});
