import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const build=join(import.meta.dirname,'../build.mjs');
const {PC_R12_TGZ:base,PC_NPM_CLI:npm}=process.env;
function target(t){
  const path=mkdtempSync(join(tmpdir(),'r13 bundle-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  return path;
}
const run=(input,dest)=>execFileSync(process.execPath,[build,input,dest,...(npm?[npm]:[])],
  {encoding:'utf8',stdio:'pipe',timeout:120000});

test('a substituted R12 package is rejected before creating output',t=>{
  const dir=target(t),file=join(dir,'other.tgz'),out=join(dir,'out');
  writeFileSync(file,'tampered');
  assert.throws(()=>run(file,out),/r12_package_mismatch/);
  assert.equal(existsSync(out),false);
});

test('R13 builds from the pinned R12, keeps a single bundled ws, validates packed files and loads offline',
  {skip:!base||!npm},t=>{
  const out=join(target(t),'output');
  const report=JSON.parse(run(base,out));
  assert.equal(report.version,'0.12.0');
  assert.equal(report.installed,true);
  assert.match(report.sha256,/^[a-f0-9]{64}$/);
  const sum=readFileSync(join(out,'package/FILES.sha256'),'utf8');
  for(const path of ['provider/index.mjs','provider/transport.mjs','device/worker.mjs','windows/index.mjs','MAC-RESUME.md',
    'device/mac-continuation.mjs','device/mac-resume.mjs','device/mac-drag.mjs',
    'windows/dist/packages/desktop-runner/coffee-090.zip','node_modules/ws/LICENSE','node_modules/ws/index.js'])
    assert.ok(sum.includes('  '+path+'\n'),path);
  assert.equal(sum.includes('windows/node_modules/'),false);
  assert.equal(sum.includes('  test/'),false);
  assert.throws(()=>run(base,out),/EEXIST/);
});
