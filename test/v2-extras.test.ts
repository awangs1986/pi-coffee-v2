import {existsSync} from 'node:fs';
import {it,expect,vi} from 'vitest';
import {mkdtemp,cp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {HostPiRuntime} from '../src/host/pi-runtime.js';

const flags={'pi-xai-oauth':'PI_COFFEE_XAI_OAUTH'};
const marker='synthetic-login-not-for-output';
it.skipIf(Object.keys(flags).some(n=>existsSync(join('.coffee-extras',n,'node_modules',n,'package.json'))))('warns for each missing optional package while keeping Harness and respecting explicit roots',async()=>{
  const warnings=vi.spyOn(console,'warn').mockImplementation(()=>{});
  try{
    const env={XAI_API_KEY:marker};
    const normal=await HostPiRuntime.load(env);
    expect(normal.status().mode).toBe('normal');
    expect(normal.extensions().some(p=>p.endsWith('/harness'))).toBe(true);
    for(const [name,key] of Object.entries(flags)){
      expect(warnings.mock.calls.flat().join(' ')).toContain(name+' unavailable');
      const off=await HostPiRuntime.load({...env,[key]:'off'});
      expect(off.extensions()).toEqual(normal.extensions());
      const forced=await HostPiRuntime.load({...env,[key]:'on'});
      expect(forced.status()).toEqual({mode:'emergency',reason:'plugin_unavailable'});
      expect(forced.extensions()).toEqual([]);
      const custom=await HostPiRuntime.load({...env,[key]:'on',PI_COFFEE_EXTENSIONS:normal.extensions()[0]});
      expect(custom.extensions()).toEqual([normal.extensions()[0]]);
      expect(JSON.stringify([normal.status(),forced.status(),warnings.mock.calls])).not.toContain(marker);
    }
  }finally{warnings.mockRestore();}
});

it('rejects each bad archive before changing either installed extra or the workspace lock',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'extras-'));
  try{
    for(const path of ['scripts/install-pi-extras.mjs','plugin/agents/pi/extras.json','package-lock.json']){
      await cp(path,join(cwd,path));
    }
    const lock=await readFile(join(cwd,'package-lock.json'));
    for(const name of Object.keys(flags)){
      const root=join(cwd,'.coffee-extras',name,'node_modules',name);
      await mkdir(root,{recursive:true});
      await writeFile(join(root,'package.json'),name);
    }
    for(const name of Object.keys(flags)){
      await writeFile(join(cwd,name+'.tgz'),'invalid archive '+name);
      const result=await promisify(execFile)(process.execPath,['scripts/install-pi-extras.mjs',name+'.tgz'],
        {cwd,env:{PATH:process.env.PATH,XAI_API_KEY:marker}}).catch(error=>error);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('not a pinned PI Coffee extra');
      expect(result.stdout+result.stderr).not.toContain(marker);
      for(const other of Object.keys(flags)){
        expect(await readFile(join(cwd,'.coffee-extras',other,'node_modules',other,'package.json'),'utf8')).toBe(other);
      }
      expect((await readFile(join(cwd,'package-lock.json'))).equals(lock)).toBe(true);
    }
  }finally{await rm(cwd,{recursive:true,force:true});}
});
