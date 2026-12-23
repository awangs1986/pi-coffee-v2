import { createRequire, findPackageJSON } from "node:module";
import { dirname, delimiter, join } from "node:path";

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const warned = new Set<string>();
function optionalExtra(roots:string[],name:string,flag:string|undefined) {
  if(disabled(flag))return;
  const root=fileURLToPath(new URL(import.meta.url.includes('/dist/')?'../../../../':'../../../',import.meta.url));
  const path=join(root,'.coffee-extras',name,'node_modules',name);
  if(existsSync(join(path,'package.json'))){roots.push(path);return;}
  const message=name+' unavailable. Install the authorized archive with npm run extras:install -- <file.tgz>';
  if(flag?.trim())throw new Error(message);
  if(!warned.has(name)){warned.add(name);console.warn('[pi-coffee] '+message);}
}

const require = createRequire(import.meta.url);
const disabled=(value:string|undefined)=>["off","false","0","no"].includes(value?.trim().toLowerCase() ?? "");

/** Package roots, not private extension files: Pi discovers extensions, Skills and prompts. */
export function resolveHostPiExtensions(env: NodeJS.ProcessEnv = process.env): string[] {
  const explicit=env.PI_COFFEE_EXTENSIONS?.trim();
  if(explicit)return disabled(explicit)?[]:[...new Set(explicit.split(delimiter).map(p=>p.trim()).filter(Boolean))];
  const packages:string[]=[];
  optionalExtra(packages,'pi-xai-oauth',env.PI_COFFEE_XAI_OAUTH);
  const needsAntigravity=env.PI_COFFEE_PROVIDER?.trim()==='antigravity' || (env.PI_COFFEE_PI_ALLOWED_MODELS??'').split(',').some(id=>id.trim().startsWith('antigravity/'));
  if(needsAntigravity&&!disabled(env.PI_COFFEE_ANTIGRAVITY))packages.push(dirname(require.resolve('pi-antigravity/package.json')));
  if(!disabled(env.PI_COFFEE_SUBAGENTS))packages.push(dirname(findPackageJSON('pi-subagents', import.meta.url)!));
  if(!disabled(env.PI_COFFEE_WEB) && !disabled(env.PI_COFFEE_WEB_ACCESS))packages.push(dirname(require.resolve('pi-web-access/package.json')));
  packages.push(dirname(require.resolve('pi-coffee-harness/package.json')));
  if(!disabled(env.PI_COFFEE_LSP))packages.push(dirname(require.resolve('pi-coffee-lsp/package.json')));
  if(!disabled(env.PI_COFFEE_HANDOFF) && !disabled(env.PI_COFFEE_CONTEXT_FOLD))packages.push(dirname(require.resolve('context-handoff/package.json')));
  if(!disabled(env.PI_COFFEE_GOALPLUS))packages.push(dirname(require.resolve('pi-goalplus/package.json')));
  return packages;
}
