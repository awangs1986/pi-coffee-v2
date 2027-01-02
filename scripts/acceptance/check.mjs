import {postChecks,scoped} from './candidate/scripts/lib/verification-risk.mjs';
import {applicationEvidence} from './candidate/scripts/lib/verification-attempts.mjs';
import {remoteReceipt} from './candidate/scripts/lib/remote-p0.mjs';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {sourceIdentity} from './candidate/scripts/lib/source-identity.mjs';
import {artifacts,dependencyArtifacts,sha256} from './candidate/scripts/lib/artifacts.mjs';
import {requireVerification} from './candidate/scripts/lib/verification-receipt.mjs';
import {verifyOriginals} from './candidate/scripts/lib/verification-progress.mjs';
import {checkedReleaseVersion} from './candidate/scripts/lib/release-version.mjs';

const {b,sha,tree,version,review_digest,post_key}=process.env;
assert.ok(b&&sha&&tree&&version&&review_digest&&post_key&&b===process.cwd());
const read=file=>readFile(join(b,file),'utf8');
const load=async file=>JSON.parse(await read(file));
const repo=join(b,'candidate');
assert.equal(await checkedReleaseVersion(repo),version);
const identity=await sourceIdentity(repo);
const verified=await load('verified.json');
const full=await readFile('full.log');
assert.equal(verified.fullLogSha256,sha256(full),'verification log mismatch');
await verifyOriginals(verified,full,name=>readFile(join(b,'previous',name)));
const limited=scoped(verified.risk);
const application=limited?undefined:applicationEvidence(full);
const reviewBytes=await readFile(join(repo,'.coffee-verification/review.json'));
const review=JSON.parse(reviewBytes);
const evidence=await readFile('review.md');
const plan=await requireVerification(repo,identity,verified,{reviewBytes,evidence,full});
for(const obj of [identity,verified,review]){
  assert.equal(obj.commit,sha);
  assert.equal(obj.tree,tree);
  assert.equal(obj.sourceFingerprint,identity.sourceFingerprint);
}
assert.equal(review.evidenceSha256,review_digest);
assert.equal(verified.risk,plan.risk??'complete');
assert.equal(verified.node,'v22.23.2');
assert.ok(verified.startedAt&&verified.finishedAt);
if(!limited)assert.deepEqual(plan.steps.map(s=>s.name),['check-without-mishu','goalplus-workspace','goalplus-activation']);
assert.deepEqual(verified.steps.map(s=>s.name),plan.steps.map(s=>s.name));
const required=postChecks(verified.risk);
assert.ok(JSON.stringify(verified.dependencies)===JSON.stringify(await dependencyArtifacts(join(repo,'node_modules'))),'dependency inventory mismatch');
if(process.argv[2]==='verify'){console.log(required.join(' '));process.exit(0);}
assert.equal(process.argv[2],'archive');
const after=(await readdir('results')).filter(f=>f.endsWith('.ok')).map(f=>f.slice(0,-3)).sort();
assert.deepEqual(after,required.sort());
for(const label of after){
  const log=await readFile(join('results',label+'.log'));
  assert.ok(log.length>0);
  assert.equal((await read('results/'+label+'.ok')).trim(),post_key+' '+sha256(log),'stale evidence '+label);
}
const roles=['host','web','browser'];
const manifests={};
for(const role of roles){
  const dir=join('stage/packages',sha+'-'+role),file=join(dir,'release.json');
  const m=await load(file);
  manifests[role]=sha256(await readFile(file));
  assert.equal(m.sourceCommit,sha);assert.equal(m.sourceTree,tree);
  assert.equal(m.formatVersion,1);assert.equal(m.state,'staged');
  assert.equal(m.role,role);assert.equal(m.version,version);
  assert.deepEqual(m.assets,{...await artifacts(join(dir,'public'))});
  if(role!=='browser'){
    assert.ok(JSON.stringify(m.runtime)===JSON.stringify(verified.artifacts),'runtime mismatch');
    assert.ok(JSON.stringify(m.runtime)===JSON.stringify(await artifacts(join(dir,'dist'))),'dist differs');
    assert.ok(JSON.stringify(m.dependencies)===JSON.stringify(await dependencyArtifacts(join(dir,'node_modules'))),'installed dependencies mismatch');
    for(const key of ['VERSION','package.json','package-lock.json'])assert.equal(m.metadata[key],sha256(await readFile(join(dir,key))));
  }
}
// Check the actual staged Host, whose vendor directory is deliberately absent.
const {verifyR16Install,R16}=await import('./stage/packages/'+sha+'-host/dist/src/host/desktop-artifacts.js');
await verifyR16Install(join(b,'stage/packages',sha+'-host'),join(b,'r16'));
const r16={buildId:R16.buildId,source:R16.source,provider:R16.tgzSha256,device:R16.zipSha256};
const recovery=await load('stage/recovery/recovery-manifest.json');
assert.equal(recovery.version,version);
assert.deepEqual(recovery.release,{version,sourceCommit:sha});
assert.equal(recovery.platform,'linux');
assert.equal(recovery.node,'22.23.2');
assert.equal(recovery.arch,'x64');
assert.equal(recovery.files.restic,'20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639');
const inventory=await artifacts('stage/recovery');
delete inventory['recovery-manifest.json'];
assert.deepEqual({...inventory},recovery.files);
const last=async label=>JSON.parse((await read('results/'+label+'.log')).trim().split('\n').at(-1));
const http=await last('http'),online=await last('http-r14');
for(const result of [http,online]){
  assert.equal(result.commit,sha);assert.equal(result.version,version);assert.equal(result.health,200);
  assert.deepEqual(result.roster,['pi','codex']);
}
assert.equal(http.desktop.availability,'unavailable');
assert.deepEqual(online.desktop,{policy:'runner-only',availability:'registered',version:'0.13.2'});
const lines=full.toString().split('\n').filter(x=>/^ *Tests +\d+ passed|^ *Test Files +\d+ passed|^BROWSER |^VERIFY |^ *Duration  /.test(x)).map(s=>s.trim());
const {commit,status,risk,startedAt,finishedAt,steps,planSha256,node}=verified;
const remoteP0=limited?undefined:remoteReceipt(full,{commit,tree,manifests});
if(!limited)assert.ok(remoteP0.integration?.length,'remote integration evidence missing');
if(!limited)assert.ok(lines.includes('BROWSER probe-remote-work.mjs'),'remote browser check missing');
const summary={commit,tree,remoteP0,application,...(limited?{stepLogs:verified.stepLogs}:{}),status,risk,startedAt,finishedAt,steps,planSha256,node,roles,lines,after,http,r16,r14:online.desktop,
  sourceFingerprint:identity.sourceFingerprint,reviewSha256:verified.reviewSha256,manifests,upstream:'loopback fixture, isolated Linux, no production sessions'};
const {writeFile}=await import('node:fs/promises');
await writeFile('verified-summary.json',JSON.stringify(summary,null,2)+'\n',{mode:0o600});
