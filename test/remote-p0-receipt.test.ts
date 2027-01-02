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

it('requires the integration extension on current acceptance without weakening the original 19 suites',async()=>{
 const mod=await import('../scripts/lib/remote-p0.mjs');
 expect(mod.integrationSuites).toContain('ordinary-ssh-native');
 expect(mod.integrationSuites).toContain('temporary-ssh-receiver');
 expect(mod.integrationSuites).toContain('sshme-pi-goalplus');
 for(const suite of ['localsend','runner-localsend','r16-transfer-probe','runner-target-scope','remote-recovery','desktop-receipt-web','desktop-receipt-browser'])
  expect(mod.integrationSuites).toContain(suite);
 const suites=[...remoteSuites,...mod.integrationSuites];
 expect(new Set(suites).size).toBe(suites.length);
 const rows=suites.map(name=>({name:'/fixture/test/'+name+'.test.ts',status:'passed',
  assertionResults:[{status:'passed',fullName:'fixture-only-private'}]}));
 const report={success:true,testResults:rows};
 const p0='COFFEE_REMOTE_P0 '+JSON.stringify(remoteResult(report));
 const extra=mod.integrationResult(report);
 expect(JSON.stringify(extra)).not.toContain('fixture-only-private');
 const extended=p0+'\nCOFFEE_REMOTE_INTEGRATION '+JSON.stringify(extra)+'\n';
 expect(()=>mod.integrationRuns(p0)).toThrow();
 expect(mod.integrationRuns(extended)).toEqual(extra);
 expect(()=>mod.integrationRuns(extended+extended)).toThrow();
 rows.find(row=>row.name.endsWith('ordinary-ssh-native.test.ts'))!.assertionResults[0].status='pending';
 expect(()=>mod.integrationResult(report)).toThrow();
 expect(()=>mod.integrationResult({...report,testResults:rows.slice(0,-1)})).toThrow();
});

it('leaves an existing hooksPath untouched when this checkout lacks a pre-push hook',async()=>{
 const {mkdtemp,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os');
 const {resolve,join}=await import('node:path'),{spawnSync}=await import('node:child_process');
 const cwd=await mkdtemp(join(tmpdir(),'no-hook-'));
 const git=(...args:string[])=>spawnSync('git',args,{cwd,encoding:'utf8'});
 try{
  expect(git('init','-q').status).toBe(0);
  expect(git('config','--local','core.hooksPath','custom').status).toBe(0);
  const install=spawnSync(process.execPath,[resolve('scripts/install-hooks.mjs')],{cwd,encoding:'utf8'});
  expect(install.status).not.toBe(0);expect(install.stderr).toContain('Git configuration left unchanged');
  expect(git('config','--local','core.hooksPath').stdout.trim()).toBe('custom');
 }finally{await rm(cwd,{recursive:true,force:true});}
});
