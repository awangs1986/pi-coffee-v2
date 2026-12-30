// Create only the isolated routing fixture. Nothing from an account, home or
// live workspace is copied. The output directory must not already exist.
import {build} from 'esbuild';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
const out=resolve(process.argv[2]??'.scratch/runner-probe');
await mkdir(out,{mode:0o700});
for(const [entry,name] of Object.entries({
 'scripts/probe-runner-model.mjs':'probe',
 'plugin/runtime/pi/pi-environment-extension.ts':'extension',
 'src/host/tool-registry/mcp.ts':'bridge'
})){
 const r=await build({entryPoints:[entry],bundle:true,platform:'node',target:'node22',format:'esm',minify:true,write:false,
  banner:{js:"import{createRequire as __req}from'node:module';const require=__req(import.meta.url);"},
  external:['pi-coffee-harness','@pi-coffee/desktop-provider','@computer-use/provider']});
 await writeFile(join(out,name+'.mjs'),r.outputFiles[0].contents,{flag:'wx',mode:0o600});
}
