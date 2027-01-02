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
 expect(receipt.next).toContain('Never assume the Host username');
});

it.each(['call','exec'])('%s uses the business start evidence, not SSH dispatch, stderr, exit code or test discovery',async tool=>{
 const base={provider:'runner',origin:'testing',status:'error',operationId:'same-operation',dispatch:'sent',
  code:1,stderr:'Set-Location: PathNotFound',testStarted:false,canReplay:false};
 const response=(changes:object)=>modelReceipt(tool,{handle:'fixture',arguments:{}},{...base,...changes});
 for(const phase of ['workdir','wsl']){
  const failed=await response({phase,businessStarted:'not_started',directoryPolicy:'configured'});
  expect(failed).toMatchObject({...base,phase,businessStarted:'not_started'});
  expect(failed.next).toContain('Keep the same target and login');
  expect(failed.next).toContain('workdir=login');
  expect(failed.next).toContain('If the user did not specify a directory');
  expect(failed.next).toContain('production Host');
 }
 const explicit=await response({phase:'workdir',businessStarted:'not_started',directoryPolicy:'explicit'});
 expect(explicit.next).toContain('Ask the user before running it in a different directory');
 expect(explicit.next).not.toContain('workdir=login');
 const command=await response({phase:'command',businessStarted:'started'});
 expect(command.next).toContain('The command started');
 const unknown=await response({phase:'transport',businessStarted:'unknown',code:255,dispatch:'unknown'});
 expect(unknown).toMatchObject({operationId:base.operationId,canReplay:false,next:expect.stringContaining('Never replay')});
 expect((await response({status:'effect_unknown',phase:'workdir',businessStarted:'not_started',dispatch:'unknown'})).next)
  .toContain('Never replay');
 expect((await response({})).next).toBeUndefined();
 expect((await response({phase:'workdir',businessStarted:'not_started',next:'Host decision'})).next).toBe('Host decision');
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
