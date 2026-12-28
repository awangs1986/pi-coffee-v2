import {mkdtemp, mkdir, rename, rm, writeFile, readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it} from 'vitest';
import {PersonalBackup} from '../src/host/personal-backup.js';

const roots:string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root,{recursive:true,force:true}); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(),'coffee-personal-source-'));
  roots.push(root);
  const backup = join(root,'backup'), marker = join(backup,'unmanaged-writer-seen'), source = join(root,'work');
  await mkdir(source,{mode:0o700});
  const open = async () => {
    const personal = await PersonalBackup.open(backup);
    personal.registerSources('alice', async () => [source]);
    return personal;
  };
  const personal = await open();
  const launch = await personal.custody.prepare({executable:'/bin/true'});
  const child = spawn(process.execPath,[launch.cliPath],{env:{PATH:process.env.PATH,...launch.env}});
  expect((await once(child,'close'))[0]).toBe(0);
  await personal.uncoordinatedWriter();
  return {personal, open, marker, source, backup};
}

it('requires independent approval inside the stable capture window and preserves the historical warning', async () => {
  const {personal, open, marker} = await fixture();
  const original = await readFile(marker,'utf8');
  expect(await personal.sourceProof()).toMatchObject({known:false, reason:'unmanaged_writer'});
  await expect(personal.requalify(async () => false)).rejects.toThrow();
  expect((await personal.sourceProof()).known).toBe(false);
  const result = await personal.requalify(async () => true);
  expect(result).toMatchObject({known:true});
  expect(await (await open()).sourceProof()).toEqual(result);
  await personal.uncoordinatedWriter();
  expect(await readFile(marker,'utf8')).toBe(original);
  expect((await (await open()).sourceProof()).known).toBe(false);
},15000);

it('rejects active writers and invalidates qualification on metadata, scope or warning drift', async () => {
  const {personal, open, source, marker} = await fixture();
  const release = personal.fence.beginWriter('platform');
  try { await expect(personal.requalify(async () => true)).rejects.toThrow(); }
  finally { release(); }
  await expect(personal.requalify(async () => {
    await rename(source, source + '.old');
    await mkdir(source,{mode:0o700});
    return true;
  })).rejects.toThrow();
  await personal.requalify(async () => true);
  personal.registerSources('bob',async () => [source]);
  expect((await personal.sourceProof()).known).toBe(false);
  await writeFile(marker,await readFile(marker));
  expect((await (await open()).sourceProof()).known).toBe(false);
  await rm(marker);
  expect((await (await open()).sourceProof()).known).toBe(false);
},15000);

it('does not publish a new qualification if the independent verifier leaves before commitment',async()=>{
  const {personal,open}=await fixture();
  let connected=true;
  await expect(personal.requalify(async()=>{connected=false;return true;},()=>{
    if(!connected)throw Error('private verifier unavailable');
  })).rejects.toThrow('private verifier unavailable');
  expect((await (await open()).sourceProof()).known).toBe(false);
},15000);
