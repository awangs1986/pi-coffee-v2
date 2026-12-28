// The Windows runner cannot exercise POSIX uid, flock or directory fsync.
// Exercise the real Host, workspace, HTTP and Pi paths in an isolated temp
// tree using the nearest available OS primitives. Linux runs use the originals.
import {vi} from 'vitest';
import {tmpdir} from 'node:os';
import {closeSync, fstatSync, lstatSync, openSync, unlinkSync} from 'node:fs';
import {lstat, mkdir, realpath, rename, writeFile} from 'node:fs/promises';
import {relative, resolve, sep} from 'node:path';
import {randomUUID} from 'node:crypto';

function isolated(path: string) {
  if (!/^coffee-roster-[a-zA-Z0-9]{6}$/.test(relative(tmpdir(), path).split(sep)[0]))
    throw Error('Outside isolated Windows fixture');
}

vi.mock('../../src/host/execution-capability.js', async importOriginal => {
  const os = await importOriginal<typeof import('../../src/host/execution-capability.js')>();
  if (process.platform !== 'win32') return os;
  return {...os, inspectExecutionCapability: () => os.inspectExecutionCapability(async (name, args) => {
    if (name === 'id' && args.join(' ') === '-u') return {stdout: '1001', stderr: ''};
    throw Error('unavailable in the isolated Windows fixture');
  }, {uid: 1001, home: tmpdir()})};
});

vi.mock('../../src/host/linux-file-lease.js', async importOriginal => {
  const linux = await importOriginal<typeof import('../../src/host/linux-file-lease.js')>();
  if (process.platform !== 'win32') return linux;
  return {...linux, acquireFileLease(path: string, mode: string) {
    isolated(path);
    if (mode !== 'exclusive') throw Error('Only exclusive test leases supported');
    let fd: number;
    try {fd = openSync(path, 'wx');}
    catch (error: any) {if (error.code === 'EEXIST') return; throw error;}
    let held = true;
    return {fd, mode,
      assertHeld() {if (!held || lstatSync(path).ino !== fstatSync(fd).ino) throw Error('lease lost');},
      release() {if (held) {held = false; closeSync(fd); unlinkSync(path);}},
    };
  }};
});

vi.mock('../../src/host/restore-files.js', async importOriginal => {
  const files = await importOriginal<typeof import('../../src/host/restore-files.js')>();
  if (process.platform !== 'win32') return files;
  return {...files,
    async syncDir(path: string) {isolated(path);},
    async privateDir(path: string, create = false) {
      isolated(path);
      if (create) await mkdir(path, {recursive: true});
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink() || relative(await realpath(path), resolve(path)))
        throw Error('Unsafe fixture directory');
      return {dev: info.dev, ino: info.ino, uid: info.uid};
    },
    async durableJson(path: string, value: unknown) {
      isolated(path);
      const temp = path + '.' + randomUUID();
      await writeFile(temp, JSON.stringify(value), {flag: 'wx', flush: true});
      await rename(temp, path);
    },
  };
});

// The shared display-index worker retains SQLite files until its process
// exits. Windows refuses to unlink open mappings. Never hide other failures.
export async function cleanRosterTemp(root: string) {
  isolated(root);
  const {rm} = await import('node:fs/promises');
  try {await rm(root, {force: true, recursive: true, maxRetries: 0});}
  catch (error: any) {
    if (process.platform !== 'win32' || error.code !== 'EBUSY' ||
        !relative(root, error.path).includes('conversation-index' + sep)) throw error;
    console.warn('Pooled display index still open. Clean the isolated test directory after worker exit:', root);
  }
}
