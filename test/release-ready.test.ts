import {mkdtemp,writeFile,symlink,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {it,expect} from 'vitest';
import {stepKey,validateCheck,validateReceipts,validateRemote,verifyInventory} from '../scripts/lib/release-candidate.mjs';
import {requirements} from '../scripts/lib/release-forge.mjs';
import {sha256} from '../scripts/lib/artifacts.mjs';

function acceptance(){
 const identity={commit:'b'.repeat(40),tree:'a'.repeat(40),sourceFingerprint:'c'.repeat(64)};
 const evidence=Buffer.from('Reviewed '+identity.commit);
 const reviewBytes=Buffer.from(JSON.stringify({...identity,status:'passed',evidenceSha256:sha256(evidence)}));
 const plan=Buffer.from(JSON.stringify({steps:[{name:'check-without-mishu'}]}));
 const raw={...identity,reviewSha256:sha256(reviewBytes),planSha256:sha256(plan),node:process.version,status:'passed',
   steps:[{name:'check-without-mishu',exitCode:0}],risk:'complete',startedAt:'2026-12-01T00:00:00Z',finishedAt:'2026-12-01T00:01:00Z'};
 const summary={...structuredClone(raw),roles:['host','web','browser'],
   after:'stage-host stage-web stage-browser http http-r14 actual-client pi-ack-0 codex-ack-0 pi-ack-1 codex-ack-1 installed-goal standalone-kit startup roles native-boundaries cutover codex-exit mixed-new mixed-neighbor menu network recovery browser-control browser-preparation browser-before-ack browser-after-ack browser-background'.split(' '),
   http:{health:200,commit:identity.commit,roster:['pi','codex']},r14:{availability:'registered',policy:'runner-only'}};
 return {identity,evidence,reviewBytes,plan,raw,summary};
}

it('requires the original evidence on the same revision, plan, runtime and stages',()=>{
 expect(()=>validateReceipts(acceptance())).not.toThrow();
 for(const mutate of [
   x=>x.raw.tree='f'.repeat(40), x=>x.summary.status='failed', x=>x.raw.steps[0].exitCode=1,
   x=>x.raw.status='running',x=>x.plan=Buffer.from('{}'),x=>x.evidence=Buffer.from('unbound'),
   x=>x.summary.after.pop(),x=>x.raw.node='v1',x=>x.summary.roles.pop(),x=>x.summary.http.roster.push('mishu')
 ] as Array<(x:ReturnType<typeof acceptance>)=>void>){
   const value=acceptance();mutate(value);expect(()=>validateReceipts(value)).toThrow();
 }
});

it('does not accept a cached remote claim if main advanced, CI is unknown or a required check failed',()=>{
 const {identity}=acceptance(),ref=identity.commit+'\trefs/heads/main';
 const remote={main:identity.commit,tree:identity.tree,required:['ci'],ciState:'success'};
 expect(()=>validateRemote(remote,identity,ref)).not.toThrow();
 expect(()=>validateRemote({...remote,ciState:'pending',required:[]},identity,ref)).not.toThrow();
 expect(()=>validateRemote({...remote,required:null},identity,ref)).toThrow();
 expect(()=>validateRemote({...remote,ciState:'pending'},identity,ref)).toThrow();
 expect(()=>validateRemote({...remote,tree:identity.commit},identity,ref)).toThrow();
 expect(()=>validateRemote(remote,identity,ref.replace('b','c'))).toThrow();
});

it('rejects changed bytes, redirected files, duplicate rows, path escapes and partial inventories',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ready-inventory-'));
 try{
  const row=sha256('original')+'  a';
  const check=(files=['a'])=>verifyInventory(root,'list',files);
  await writeFile(join(root,'a'),'original');await writeFile(join(root,'list'),row+'\n');
  await expect(check()).resolves.toEqual({a:sha256('original')});
  await expect(check(['a','b'])).rejects.toThrow();
  await writeFile(join(root,'a'),'different');await expect(check()).rejects.toThrow('changed_file');
  await writeFile(join(root,'list'),row+'\n'+row);await expect(check()).rejects.toThrow('invalid_inventory');
  await writeFile(join(root,'list'),sha256('original')+'  ../a');await expect(check(['../a'])).rejects.toThrow();
  await symlink('a',join(root,'b'));await writeFile(join(root,'list'),sha256('different')+'  b');await expect(check(['b'])).rejects.toThrow('unsafe_file');
 }finally{await rm(root,{recursive:true,force:true});}
});

it('binds post checks to the same input bytes, raw result and exact log',()=>{
 const files=Object.fromEntries(['run.sh','post.sh','check.mjs','verified.json','identity.txt','assets/coffee-094.zip'].map(x=>[x,sha256(x)]));
 const key=stepKey(files),log=Buffer.from('success'),mark=Buffer.from(key+' '+sha256(log)+'\n');
 expect(()=>validateCheck(key,log,mark)).not.toThrow();
 expect(()=>validateCheck(key,Buffer.from('another check'),mark)).toThrow();
 for(const file of Object.keys(files))expect(()=>validateCheck(stepKey({...files,[file]:sha256('changed')}),log,mark)).toThrow();
});

it('matches each protected branch context to its successful Gitea status',()=>{
 const commit='a'.repeat(40),branch={commit:{id:commit},enable_status_check:true,status_check_contexts:['linux']};
 const state={sha:commit,state:'success',statuses:[{context:'linux',status:'success'}]};
 expect(requirements(branch,state,commit)).toEqual(['linux']);
 expect(()=>requirements(branch,{...state,statuses:[]},commit)).toThrow();
 expect(()=>requirements(branch,{...state,sha:'wrong'},commit)).toThrow();
 expect(requirements({...branch,enable_status_check:false},{...state,state:'pending'},commit)).toEqual([]);
});
