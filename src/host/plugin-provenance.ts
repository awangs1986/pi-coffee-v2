import { createRequire } from 'node:module';
import { realpath, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PLUGIN_REPOSITORIES, pluginIntegrity, pluginVersion, type CoffeePluginName, type PluginRelease } from '../shared/plugin-release.js';

const require = createRequire(import.meta.url);
type LockEntry = { version?: unknown; resolved?: unknown; integrity?: unknown };
async function readManifest(path: string) {
  try {
    const root = dirname(await realpath(path));
    const { name, version } = JSON.parse(await readFile(path,'utf8'));
    if (typeof name === 'string') return { name, version:pluginVersion(version), root };
  } catch { /* Missing or invalid package. */ }
}
function bundledManifest(name: CoffeePluginName) {
  try { return require.resolve(name+'/package.json'); } catch { return; }
}
export async function readPluginProvenance({ releaseDir, selectedRoots, mishuEligible, resolvePackage = bundledManifest }: {
  releaseDir: string;
  selectedRoots: string[];
  mishuEligible: boolean;
  resolvePackage?: (name: CoffeePluginName) => string | undefined;
}): Promise<PluginRelease[]> {
  let lock: Record<string, LockEntry> = {};
  try { lock = JSON.parse(await readFile(join(releaseDir,'package-lock.json'),'utf8')).packages ?? {}; }
  catch { /* Read installed versions even in legacy checkouts without a lockfile. */ }
  const selected = await Promise.all(selectedRoots.slice(0,64).map(root=>readManifest(join(root,'package.json'))));
  const names = Object.keys(PLUGIN_REPOSITORIES) as CoffeePluginName[];
  return Promise.all(names.map(async name => {
    const packagePath = resolvePackage(name);
    const manifest = packagePath ? await readManifest(packagePath) : undefined;
    const bundled = manifest?.name===name ? manifest : undefined;
    const roots = selected.filter(item=>item?.name===name);
    const override = roots.some(item=>item?.root!==bundled?.root);
    const state = override ? 'override' : !bundled ? 'missing' : roots.length ? 'selected'
      : name==='pi-coffee-mishu' && mishuEligible ? 'conditional' : 'disabled';
    const entry = lock['node_modules/'+name];
    return {
      name, state, installedVersion:bundled?.version,
      effectiveVersion:state==='selected' || state==='conditional' ? bundled?.version
        : state==='override' && roots.length===1 ? roots[0]?.version : undefined,
      artifactVersion:pluginVersion(entry?.version), integrity:pluginIntegrity(entry?.integrity),
    };
  }));
}
