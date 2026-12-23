import {it,expect} from 'vitest';
import {readFile,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {readPluginProvenance} from '../src/host/plugin-provenance.js';
import {HostPiRuntime} from '../src/host/pi-runtime.js';

it('loads the three local workspaces without reporting historical tarball provenance',async()=>{
  const runtime=await HostPiRuntime.load({PI_COFFEE_GOALPLUS:'off',PI_COFFEE_XAI_OAUTH:'off'});
  expect(runtime.status().mode).toBe('normal');
  const inventory=await readPluginProvenance({releaseDir:process.cwd(),selectedRoots:runtime.extensions(),mishuEligible:false});
  const local={'pi-coffee-harness':'0.3.5','pi-coffee-lsp':'0.4.8','context-handoff':'0.2.0-experimental.8'};
  const upstream={'@earendil-works/pi-coding-agent':'1.6.0','pi-web-access':'0.48.0','pi-subagents':'0.89.2'};
  for(const [name,version] of Object.entries({...local,...upstream})){
    const path=await realpath(join('node_modules',name));
    expect(JSON.parse(await readFile(join(path,'package.json'),'utf8'))).toMatchObject({name,version});
    if(name in local){
      expect(path).toBe(resolve('plugin/agents/pi/extensions',name.replace('pi-coffee-','')));
      const row=inventory.find(item=>item.name===name);
      expect(row).toMatchObject({state:'selected',installedVersion:version,effectiveVersion:version});
      expect(row?.source).toBeUndefined();
    }else expect(path).toBe(resolve('node_modules',name));
  }
  expect(JSON.stringify(inventory)).not.toContain(process.cwd());
});

it('uses the bundled GoalPlus 0.4.2 workspace once by default, even with an old optional install',async()=>{
 const enabled=await HostPiRuntime.load({PI_COFFEE_XAI_OAUTH:'off'});
 expect(enabled.status().mode).toBe('normal');
 const roots=await Promise.all(enabled.extensions().map(p=>realpath(p)));
 const goal=resolve('plugin/agents/pi/extensions/goalplus');
 expect(roots.filter(path=>/goalplus$/.test(path))).toEqual([goal]);
 expect(JSON.parse(await readFile(join(goal,'package.json'),'utf8'))).toMatchObject({name:'pi-goalplus',version:'0.4.2'});
 const off=await HostPiRuntime.load({PI_COFFEE_GOALPLUS:'off',PI_COFFEE_XAI_OAUTH:'off'});
 expect(off.extensions().some(p=>/goalplus$/.test(p))).toBe(false);
});
