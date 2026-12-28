import {chmod,link,lstat,mkdir,mkdtemp,readFile,realpath,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import {markRepositoryWrite,protectRepositoryState} from '../src/host/repository-rollback-fence.js';
import {nativeEnvironment} from '../src/host/native/process.js';
import {buildHostChildEnv} from '../src/host/pi-adapter.js';

const key='PI_COFFEE_REPOSITORY_ROLLBACK_FENCE',commit='a'.repeat(40);
let root:string|undefined;
afterEach(async()=>{
  vi.unstubAllEnvs();
  if(root)await rm(root,{recursive:true,force:true});
  root=undefined;
});
async function fixture(){
  root=await realpath(await mkdtemp(join(tmpdir(),'coffee-fence-')));
  const dir=join(root,commit,'rollback'),armed=join(dir,'armed'),used=join(dir,'used');
  await mkdir(dir,{recursive:true,mode:0o700});await writeFile(armed,commit,{mode:0o600});
  vi.stubEnv(key,used);
  return {dir,armed,used};
}

it('keeps unconfigured installs compatible and rejects malformed settings without exposing paths',async()=>{
  vi.stubEnv(key,undefined);await markRepositoryWrite();
  for(const path of ['','private-path/rollback/used',join(tmpdir(),'private-path','rollback','used')]){
    vi.stubEnv(key,path);
    await expect(markRepositoryWrite()).rejects.toMatchObject({code:'repository_rollback_fence',message:'Recovery refused: repository_rollback_fence'});
  }
});

it('protects publication of restored revisions and coalesces concurrent writes without caching success',async()=>{
  const {used}=await fixture();
  await protectRepositoryState({});
  await expect(lstat(used)).rejects.toMatchObject({code:'ENOENT'});
  await Promise.all(Array.from({length:20},()=>protectRepositoryState({repositoryRevision:1})));
  const info=await lstat(used);
  expect(await readFile(used,'utf8')).toBe('used\n');
  if(process.getuid)expect(info.mode&0o077).toBe(0);
  await markRepositoryWrite();
  expect((await lstat(used)).ino).toBe(info.ino);
  await writeFile(used,'');
  await expect(protectRepositoryState({repositoryRevision:1})).rejects.toMatchObject({code:'repository_rollback_fence'});
});

it.each(['wrong-commit','linked-arm','linked-marker','redirected-dir','wrong-format'])('fails closed on %s',async kind=>{
  const {dir,armed,used}=await fixture();
  if(kind==='wrong-commit')await writeFile(armed,'b'.repeat(40));
  if(kind==='linked-arm')await link(armed,join(dir,'copy'));
  if(kind==='linked-marker'){await writeFile(used,'used\n',{mode:0o600});await link(used,join(dir,'copy'))}
  if(kind==='redirected-dir'){await rename(dir,dir+'-other');await symlink(dir+'-other',dir,'junction')}
  if(kind==='wrong-format')await writeFile(used,'junk\n',{mode:0o600});
  await expect(markRepositoryWrite()).rejects.toMatchObject({code:'repository_rollback_fence'});
  if(kind!=='linked-marker'&&kind!=='wrong-format')await expect(lstat(used)).rejects.toMatchObject({code:'ENOENT'});
});

it.skipIf(!process.getuid)('refuses a shared directory or a public arm file',async()=>{
  const {dir,armed}=await fixture();
  await chmod(dir,0o755);
  await expect(markRepositoryWrite()).rejects.toMatchObject({code:'repository_rollback_fence'});
  await chmod(dir,0o700);await chmod(armed,0o644);
  await expect(markRepositoryWrite()).rejects.toMatchObject({code:'repository_rollback_fence'});
});

it('keeps the Host-only path out of Pi and Codex even when a session supplies overrides',()=>{
  vi.stubEnv(key,'host-only');
  const overrides={[key]:'session',SAFE_SETTING:'kept'};
  for(const env of [nativeEnvironment(overrides),buildHostChildEnv(overrides)]){
    expect(env[key]).toBeUndefined();expect(env.SAFE_SETTING).toBe('kept');
  }
  expect(process.env[key]).toBe('host-only');
});
