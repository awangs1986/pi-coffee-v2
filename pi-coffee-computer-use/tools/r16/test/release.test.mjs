import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

const build=join(import.meta.dirname,'../build.mjs');
const sha=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
function scratch(t){
 const dir=mkdtempSync(join(tmpdir(),'cu-release-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 return dir;
}
test('an unpinned runtime archive cannot become a release',t=>{
 const dir=scratch(t),base=join(dir,'input.zip');
 writeFileSync(base,'wrong archive');
 assert.throws(()=>execFileSync(process.execPath,[build,base,'missing.exe',join(dir,'out'),'read'],
  {stdio:'pipe'}),/wrong runtime archive/);
 assert.deepEqual(readdirSync(dir),['input.zip']);
});

// Opt in only on an isolated build runner with actual release inputs.
const base=process.env.CU_BASE_ZIP,scheduler=process.env.CU_WINDOWS_SCHEDULER;
test('P0 tarball accepts its paired read-only worker and refuses control and other profiles',
 {skip:base&&scheduler?false:'requires CU_BASE_ZIP and CU_WINDOWS_SCHEDULER'},async t=>{
 const dir=scratch(t),out=join(dir,'out');
 execFileSync(process.execPath,[build,resolve(base),resolve(scheduler),out,'read']);
 const release=JSON.parse(readFileSync(join(out,'release.json')));
 const archive=join(out,release.file),npm=join(out,release.provider.file);
 assert.equal(sha(archive),release.hash);
 assert.equal(sha(npm),release.provider.hash);
 assert.equal(sha(scheduler),release.schedulerHash);
 assert.equal(release.profile,'read');
 execFileSync('tar',['-xzf',npm,'-C',dir]);
 const root=join(dir,'package');
 const pins=JSON.parse(readFileSync(join(root,'provider/pins.json')));
 assert.match(readFileSync(join(root,'TRANSFER.md'),'utf8'),/openSshScp/);
 assert.equal(pins.hash,release.hash);
 assert.equal(pins.profile,'read');
 const {createComputerUse}=await import(pathToFileURL(join(root,'provider/index.mjs')).href);
 const {fixture,hello,binding}=await import(pathToFileURL(join(root,'examples/standalone.mjs')).href);
 const f=fixture();
 const p=createComputerUse(f.options);
 t.after(()=>p.shutdown());
 assert.equal(p.describe().release.profile,'read');
 await assert.rejects(p.open(binding('control')),/read_only_candidate/);
 assert.deepEqual(f.sent,[]);
 const s=await p.open(binding());
 assert.equal((await s.inspect({window:'doc'})).result.windowId,'w1');
 assert.equal((await s.inspect({window:'w1',requestControl:true})).status,'refused');
 assert.equal((await s.run({base:'v1',steps:[{op:'activate'}]},'once')).status,'refused');
 await s.close();
 assert.deepEqual(f.sent.map(m=>m.name),['open','inspect','close']);
 const wrong=fixture(m=>m.name==='open'?{...hello,profile:'business'}:undefined);
 const other=createComputerUse(wrong.options);
 t.after(()=>other.shutdown());
 const mismatch=await (await other.open(binding())).inspect({window:'doc'});
 assert.equal(mismatch.reason,'release_mismatch');
 assert.deepEqual(wrong.sent.map(m=>m.name),['open','close']);
});

test('offline installation of the business tarball runs public consumer scenarios without host configuration',
 {skip:base&&scheduler?false:'requires CU_BASE_ZIP and CU_WINDOWS_SCHEDULER'}, t=>{
 const dir=scratch(t),out=join(dir,'out');
 execFileSync(process.execPath,[build,resolve(base),resolve(scheduler),out,'business']);
 const pair=JSON.parse(readFileSync(join(out,'release.json')));
 assert.equal(pair.profile,'business');
 assert.equal(sha(join(out,pair.file)),pair.hash);
 const tarball=join(out,pair.provider.file);
 assert.equal(sha(tarball),pair.provider.hash);
 writeFileSync(join(dir,'package.json'),JSON.stringify({name:'isolated-client',private:true}));
 const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(PI_COFFEE|COFFEE_|CU_|NODE_PATH|NODE_OPTIONS)/i.test(key)));
 const cli=process.env.CU_NPM_CLI??process.env.npm_execpath;
 const npm=cli?[process.execPath,resolve(cli)]:process.platform==='win32'?
  [process.execPath,resolve(process.execPath,'../node_modules/npm/bin/npm-cli.js')]:['npm'];
 execFileSync(npm[0],[...npm.slice(1),'install','--offline','--ignore-scripts','--no-audit','--no-fund',
  '--no-package-lock','--cache',join(dir,'npm-cache'),tarball],{cwd:dir,env});
 const example=join(dir,'node_modules','@computer-use','provider','examples','business.mjs');
 assert.match(readFileSync(resolve(example,'../../CLI.md'),'utf8'),/computer-use/);
 const bin=join(dir,'node_modules','.bin',process.platform==='win32'?'computer-use.cmd':'computer-use');
 assert.ok(readFileSync(bin).length);
 const independent=JSON.parse(execFileSync(process.execPath,[resolve(example,'../cli.mjs')],{cwd:dir,env}));
 assert.deepEqual(independent,{evidence:'synthetic',readback:'Reviewed ✓',receipt:'verified',confirmed:true});
 for(const [scenario,receipt,count] of [['success','verified',1],['loss','verified',1],['unknown','effect_unknown',1],['stop',undefined,0]]){
  const result=JSON.parse(execFileSync(process.execPath,[example,scenario],{cwd:dir,env}));
  assert.equal(result.evidence,'synthetic');
  assert.equal(result.profile,'business');
  assert.equal(result.buildId,pair.buildId);
  assert.equal(result.handshake,true);
  assert.equal(result.receipt,receipt);
  assert.equal(result.writes,count);
  assert.equal(result.closed,true);
 }
});

test('the full release must match both external pins and its declared source before staging',
 {skip:base&&scheduler?false:'requires CU_BASE_ZIP and CU_WINDOWS_SCHEDULER'},async t=>{
 const {checkPair}=await import('../check-pair.mjs');
 const dir=scratch(t),out=join(dir,'full');
 const commit='c'.repeat(40);
 execFileSync(process.execPath,[build,resolve(base),resolve(scheduler),out,'full'],
  {env:{...process.env,R16_SOURCE_BRANCH:'example',R16_SOURCE_COMMIT:commit}});
 const pair=JSON.parse(readFileSync(join(out,'release.json')));
 const pins={metadata:sha(join(out,'release.json')),device:pair.hash,provider:pair.provider.hash,commit,profile:'full'};
 assert.equal(checkPair(out,pins).buildId,pair.buildId);
 assert.throws(()=>checkPair(out,{...pins,metadata:'0'.repeat(64)}),/metadata/);
 assert.throws(()=>checkPair(out,{...pins,profile:'read'}),/profile/);
 assert.throws(()=>checkPair(out,{...pins,commit:'d'.repeat(40)}),/source/);
 assert.throws(()=>checkPair(out,{...pins,provider:'0'.repeat(64)}),/provider/);
 writeFileSync(join(out,pair.file),'interrupted');
 assert.throws(()=>checkPair(out,pins),/device/);
});
