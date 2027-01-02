import {readFile,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {dependencies,publicPluginInventory,type InventoryId,type PluginInventoryItem} from '../shared/plugin-inventory.js';
import {pluginVersion} from '../shared/plugin-release.js';
import {desktopDirectory} from './desktop-provider.js';
import {DesktopReleases} from './tool-registry/desktop-releases.js';
import type {MishuInstallation} from './mishu-roster.js';
import type {HostServerOptions} from './server.js';

async function metadata(root:string){
  try{
    const path=await realpath(root);
    const body=JSON.parse(await readFile(join(path,'package.json'),'utf8'));
    const version=pluginVersion(body.version);
    if(typeof body.name==='string'&&version)return {name:body.name,version,path};
  }catch{/* A missing manifest cannot establish a runtime version. */}
}

/** Read package manifests and already-admitted provider identities only.
 * No slot creation, extension import, readiness probes or device access. */
export async function hostPluginInventory(options:HostServerOptions,installation:MishuInstallation,enabled:boolean){
  const root=options.releaseDir??process.cwd();
  const releases=await options.pluginProvenance?.(enabled).catch(()=>undefined);
  const roots=options.piExtensionRoots?.();
  const selected=await Promise.all((roots??[]).slice(0,64).map(metadata));
  const emergency=options.runtimeStatus?.().mode==='emergency';
  const items=await Promise.all((Object.keys(dependencies) as InventoryId[]).map(async id=>{
    const row:PluginInventoryItem={id,scope:'host',state:'unknown',source:'unknown',dependencies:dependencies[id],management:'maintenance'};
    if(id==='runner.inspect'){
      const controller=options.toolReleases,current=controller?.current(id);
      row.state=controller?.unavailable(id)?'unavailable':'selected';
      row.source=current?'external':'builtin';
      row.effectiveVersion=current?.version;
      if(controller){row.management='controller';row.draining=controller.draining().filter(item=>item.id===id).length;}
      return row;
    }
    if(id==='desktop-runner'){
      const provider=options.desktopProvider,desktop=desktopDirectory(provider);
      row.state=desktop.availability==='registered'?'selected':'unavailable';
      row.source=provider?'external':'unknown';
      row.effectiveVersion=desktop.version;
      row.installedVersion=provider?.delivery?.release==='Rust'||provider instanceof DesktopReleases&&provider.unavailable?desktop.version:
       (await metadata(join(root,'node_modules',provider?.delivery?.release==='R16'?'@computer-use/provider':'@pi-coffee/desktop-provider')))?.version;
      if(provider instanceof DesktopReleases){row.management='controller';row.draining=provider.draining().length;}
      return row;
    }
    const release=releases?.find(item=>item.name===id);
    row.installedVersion=release?.installedVersion;
    if(id==='pi-coffee-mishu'){
      row.state=installation.plugin?(enabled?'conditional':'emergency'):installation.reason;
      if(options.mishuLegacy&&enabled)row.state='conditional';
      row.source=release?.installedVersion||installation.plugin?'external':'unknown';
      // Eligibility is a Host decision. It grants no account a secretary or a target.
      row.effectiveVersion=enabled?installation.plugin?.version:undefined;
      return row;
    }
    const packageRoot=id==='pi-xai-oauth'?join(root,'.coffee-extras',id,'node_modules',id):join(root,'node_modules',id);
    const pkg=roots?await metadata(packageRoot):undefined;
    const installed=pkg?.name===id?pkg:undefined;
    const matches=selected.filter(item=>item?.name===id);
    row.installedVersion??=installed?.version;
    row.state=release?.state??(!roots?'unknown':matches.length?
      matches.length===1&&matches[0]?.path===installed?.path?'selected':'override':
      installed?'disabled':'missing');
    if(emergency&&!matches.length&&row.state==='disabled')row.state='emergency';
    row.effectiveVersion=release?.effectiveVersion??(matches.length===1?matches[0]?.version:undefined);
    if(row.state==='override')row.source='override';
    else if(installed){
      const workspace=await realpath(join(root,'plugin','agents','pi','extensions')).catch(()=>undefined);
      row.source=workspace&&installed.path.startsWith(workspace+'/')?'workspace':'external';
    }else if(release?.source)row.source='external';
    if(row.state==='unknown')row.management='unknown';
    return row;
  }));
  return publicPluginInventory({observedAt:Date.now(),plugins:items});
}
