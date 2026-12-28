import {it,expect} from 'vitest';
import {remoteResult,remoteReceipt,remoteSuites} from '../scripts/lib/remote-p0.mjs';

it('binds remote acceptance to the complete original result and exact staged manifests',()=>{
 const commit='a'.repeat(40),tree='c'.repeat(40);
 const manifests={web:'1'.repeat(64),host:'2'.repeat(64),browser:'3'.repeat(64)};
 const rows=remoteSuites.map((name:string)=>({name:'/fixture/test/'+name+'.test.ts',status:'passed',
   assertionResults:[{status:'passed',fullName:'fixture-only-private'}]}));
 const report=(testResults:unknown[])=>remoteResult({success:true,testResults});
 expect(()=>report(rows.slice(1))).toThrow();
 expect(()=>report([...rows,rows[0]])).toThrow();
 const result=report(rows);
 const full='COFFEE_REMOTE_P0 '+JSON.stringify(result)+'\n';
 const evidence=remoteReceipt(full,{commit,tree,manifests});
 expect(evidence.requirements).toHaveLength(27);
 expect(JSON.stringify(evidence)).not.toContain('fixture-only-private');
 expect(()=>remoteReceipt('old 35 tickets',{commit,tree,manifests})).toThrow();
 expect(()=>remoteReceipt(full+full,{commit,tree,manifests})).toThrow();
 expect(remoteReceipt(full,{commit,tree,manifests:{...manifests,host:'4'.repeat(64)}})).not.toEqual(evidence);
 rows[0].assertionResults[0].status='pending';
 expect(()=>report(rows)).toThrow();
});

it('only archived originals predating the new scope can use their original evidence format',async()=>{
 const {verifyRemoteReceipt}=await import('../scripts/lib/remote-p0.mjs');
 const identity={commit:'c'.repeat(40),tree:'d'.repeat(40)};
 const previous={version:'2.0.7',archived:true};
 expect(verifyRemoteReceipt('old log',identity,{},previous)).toBeUndefined();
 for(const options of [{...previous,archived:false},{...previous,version:'2.0.8'},{...previous,version:'2.1.0'}])
  expect(()=>verifyRemoteReceipt('old log',identity,{},options)).toThrow('remote_p0_pending');
 const manifest='b'.repeat(64),manifests={web:manifest,host:manifest,browser:manifest};
 const suites=['sshme-desktop-integration','runner-guidance','coffee-tools','ordinary-ssh','sshme-ui',
  'sshme-desktop-grant','runner-native','runners-http','runner-only','tool-revocation','web-logout-revocation',
  'queue-handoff','input-queue','sshme-attachments','r10-delivery','codex-sshme-mode','codex-sshme-wire',
  'sshme-assist-cli','remote-p0-receipt'];
 const full='COFFEE_REMOTE_P0 '+JSON.stringify(suites.map(s=>[s,1,manifest]));
 const remoteP0=remoteReceipt(full,{...identity,manifests});
 expect(verifyRemoteReceipt(full,identity,{remoteP0,manifests},{version:'2.0.8'})).toEqual(remoteP0);
 expect(()=>verifyRemoteReceipt(full,identity,{remoteP0,manifests:{...manifests,host:'4'.repeat(64)}},
  {version:'2.0.8'})).toThrow('remote_p0_pending');
});
