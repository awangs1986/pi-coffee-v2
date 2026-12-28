import {isDeepStrictEqual} from 'node:util';
import {sha256} from './artifacts.mjs';

const paths={
 V1:['sshme-desktop-integration','runner-guidance','coffee-tools'],
 V2:['ordinary-ssh'],
 V3:['sshme-ui','sshme-desktop-grant','runner-native'],
 V4:['runners-http','runner-only','tool-revocation'],
 V5:['web-logout-revocation','queue-handoff','input-queue','sshme-attachments','r10-delivery'],
 V6:['codex-sshme-mode','codex-sshme-wire','sshme-assist-cli'],
 V7:['remote-p0-receipt'],
};
export const remoteSuites=Object.values(paths).flat();
function check(ok){if(!ok)throw Object.assign(Error('remote_p0_pending'),{releaseCode:'remote_p0_pending'});}
export function remoteResult(report){
 check(report.success===true&&Array.isArray(report.testResults));
 return remoteSuites.map(suite=>{
  const matches=report.testResults.filter(row=>row.name.endsWith('/test/'+suite+'.test.ts'));
  const tests=matches[0]?.assertionResults;
  check(matches.length===1&&matches[0].status==='passed'&&tests?.length>0&&
    tests.every(t=>t.status==='passed'&&typeof t.fullName==='string'&&t.fullName.length));
  return [suite,tests.length,sha256(JSON.stringify(tests.map(t=>t.fullName).sort()))];
 });
}

// Extract once from the ordinary suite. No user text, names from test cases,
// filesystem paths, endpoint inventory or screenshots enter the evidence.
export function remoteRuns(full){
 const prefix='COFFEE_REMOTE_P0 ';
 const lines=full.toString().split('\n').filter(line=>line.startsWith(prefix));
 check(lines.length===1);
 const runs=JSON.parse(lines[0].slice(prefix.length));
 check(Array.isArray(runs)&&runs.length===remoteSuites.length&&runs.every((row,i)=>
  Array.isArray(row)&&row.length===3&&row[0]===remoteSuites[i]&&Number.isSafeInteger(row[1])&&
  row[1]>0&&typeof row[2]==='string'&&/^[a-f0-9]{64}$/.test(row[2])));
 return runs;
}
export function remoteReceipt(full,{commit,tree,manifests}){
 const runs=remoteRuns(full);
 check([commit,tree].every(id=>/^[a-f0-9]{40}$/.test(id))&&
  ['host','web','browser'].every(role=>/^[0-9a-f]{64}$/.test(manifests?.[role])));
 return {revision:'remote-access-r1',status:'passed',commit,tree,
   manifests:{host:manifests.host,web:manifests.web,browser:manifests.browser},
   requirements:Array.from({length:27},(_,i)=>'RA-'+String(i+1).padStart(2,'0')),
   paths,runs,source:sha256(full)};
}

// Only the historical side of a combination may use a pre-r1 format.
// Its original READY digest, source, artifacts and scripts are still checked.
export function verifyRemoteReceipt(full,{commit,tree},summary,{version,archived=false}){
 if(archived&&/^2\.(?:00|0\.[0-7])$/.test(version)&&!Object.hasOwn(summary,'remoteP0'))return;
 const receipt=remoteReceipt(full,{commit,tree,manifests:summary.manifests});
 check(isDeepStrictEqual(receipt,summary.remoteP0));
 return receipt;
}
