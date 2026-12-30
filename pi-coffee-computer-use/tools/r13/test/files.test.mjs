import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,rename,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {evidence} from '../device/files.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function file(t){
  const dir=await mkdtemp(join(tmpdir(),'pc-file-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return join(dir,"文稿 'one'.txt");
}
test('only a new or different byte image can verify a save, and only with a matching expectation',async t=>{
  const path=await file(t),expectedText='结果 1\n';
  const before=await evidence({path});
  assert.deepEqual(before,{state:'missing'});
  await writeFile(path,expectedText);
  const sha256=hash(expectedText),bytes=Buffer.byteLength(expectedText);
  const seen=await evidence({path});
  assert.deepEqual(seen,{state:'observed',sha256,bytes});
  assert.deepEqual(await evidence({path},before),{state:'changed',sha256,bytes});
  assert.deepEqual(await evidence({path,sha256,expectedText},before),{state:'disk_verified',sha256,bytes,encoding:'utf8'});
  await writeFile(path+'.new',expectedText);
  await rename(path+'.new',path);
  assert.deepEqual(await evidence({path,expectedText},seen),{state:'unchanged'});
  await writeFile(path,'different');
  assert.deepEqual(await evidence({path,expectedText},seen),{state:'mismatch'});
  assert.deepEqual(await evidence({path,sha256,expectedText:'different'},seen),{state:'mismatch'});
  assert.equal((await evidence({path,sha256:hash('different')},seen)).state,'disk_verified');
  assert.deepEqual(await evidence({path,expectedText:'different'},{state:'file_unavailable'}),{state:'file_unavailable'});
});
test('fresh handles detect delayed replacement and common BOM and newline variants without reporting text or path',async t=>{
  const path=await file(t),expectedText='私密 α\n下一行';
  const prior=await evidence({path});
  const bytes=Buffer.from('\ufeff私密 α\r\n下一行','utf16le').swap16();
  const save=sleep(40).then(()=>writeFile(path,bytes));
  const after=await evidence({path,expectedText},prior);
  await save;
  assert.deepEqual(after,{state:'disk_verified',bytes:bytes.length,sha256:hash(bytes),encoding:'utf16be-bom'});
  for(const encoding of ['utf16le-bom','utf8-bom']){
    await writeFile(path,'\ufeff'+expectedText,encoding.split('-')[0]);
    assert.equal((await evidence({path,expectedText})).encoding,encoding);
  }
});
test('nonregular targets and invalid expectations never yield save receipts',async t=>{
  const path=await file(t);
  for(const spec of [{path:'relative'},{path:'/a/../b'},{path:'/x\0'},{path,expectedText:42},{path,sha256:'abc'}])
    await assert.rejects(evidence(spec),/invalid_file_target/);
  await writeFile(path,'');
  assert.equal((await evidence({path,expectedText:''})).state,'disk_verified');
  await symlink(path,path+'.link');
  assert.deepEqual(await evidence({path:path+'.link'}),{state:'file_unavailable'});
  assert.deepEqual(await evidence({path:tmpdir()}),{state:'file_unavailable'});
});
