import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp, readFile, rename, rm} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {expect, it} from 'vitest';

const run = promisify(execFile);
const script = resolve('scripts/package-recovery.mjs');
const restic = process.env.PI_COFFEE_TEST_RESTIC;

it.skipIf(!restic)('a relocated recovery kit can invoke both offline commands without a checkout or npm', async () => {
  const root = await mkdtemp(join(tmpdir(), 'v2-kit-'));
  try {
    const output = join(root, 'staged');
    const kit = join(root, 'offline');
    const built = await run(process.execPath, [script, '--output', output, '--restic', restic!]);
    expect(JSON.parse(built.stdout)).toMatchObject({packaged: true});
    await rename(output, kit);
    expect(await readFile(join(kit, 'README.md'), 'utf8')).toContain('offline-open');
    for (const [cli, error] of [['backup', 'invalid_cli_request'], ['restore', 'invalid_command']]) {
      const result = await run(process.execPath, [join(kit, 'src', cli + '-cli.js')], {
        cwd: root, env: {HOME: root, PATH: '/usr/bin:/bin'}
      }).then(() => null, e => e);
      expect(result?.stderr.trim()).toBe(JSON.stringify({error}));
    }
  } finally {
    await rm(root, {recursive:true,force:true});
  }
}, 30000);

it.skipIf(!restic)('missing runtime files leave no published kit and building never replaces an existing directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'v2-kit-failure-'));
  const {mkdir,writeFile,stat} = await import('node:fs/promises');
  const output = join(root,'offline');
  const build = () => run(process.execPath, [script, '--output',output,'--restic',restic!], {cwd:root});
  try {
    await mkdir(join(root,'dist/src'),{recursive:true});
    await writeFile(join(root,'dist/src/backup-cli.js'),'throw Error("incomplete");');
    await expect(build()).rejects.toThrow();
    await expect(stat(output)).rejects.toMatchObject({code:'ENOENT'});
    await mkdir(output);
    await writeFile(join(output,'original'),'keep');
    await expect(build()).rejects.toThrow();
    expect(await readFile(join(output,'original'),'utf8')).toBe('keep');
  } finally {
    await rm(root,{recursive:true,force:true});
  }
},30000);

it.skipIf(!restic)('a kit missing a supported recovery schema is rejected before publication',async()=>{
  const root=await mkdtemp(join(tmpdir(),'v2-kit-assets-'));
  const {cp,mkdir,stat}=await import('node:fs/promises');
  const output=join(root,'kit');
  try{
    for(const name of ['dist/src','dist/plugin/agents/builtins.js','dist/public/release-manifest.json',
      'docs/deployment/personal-backup.md','VERSION']){
      const path=join(root,name);
      await mkdir(join(path,'..'),{recursive:true});
      await cp(resolve(name),path,{recursive:true,filter:src=>!src.endsWith('/codex-schema-01773.json')});
    }
    await expect(run(process.execPath,[script,'--output',output,'--restic',restic!],{cwd:root}))
      .rejects.toThrow(/codex-schema-01773/);
    await expect(stat(output)).rejects.toMatchObject({code:'ENOENT'});
  }finally{await rm(root,{recursive:true,force:true});}
},30000);
