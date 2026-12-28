import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {planImpact} from './release-impact.mjs';
import {qualifyCombination} from './release-combination.mjs';

// No browser-facing admin endpoint. Use only from the trusted release controller.
export async function prepareBrowserActivation(router,options){
 const {active,target}=options;
 const impact=planImpact(active,target);
 if(impact.status!=='eligible'||impact.changed.length!==1||impact.paths[0]!=='assets')throw Error('Not a standalone browser update');
 const [key]=impact.changed;
 const expected=active.parts[key].digest;
 if(router.current().id!==expected)throw Error('Running browser differs from baseline');
 const receipt=await qualifyCombination({...options,mode:'status'});
 if(receipt.status!=='READY')throw Error('Browser combination not READY');
 const {prepareBrowser}=await import('../../dist/src/web/browser-preview.js');
 const source=receipt.scope.selection.target[key];
 const root=join(options.packages,source.commit+'-browser');
 const build=await prepareBrowser(join(root,'public'),JSON.parse(await readFile(join(root,'release.json'),'utf8')));
 if(build.id!==target.parts[key].digest||build.commit!==source.commit)throw Error('Wrong browser package');
 router.assertReady(build,expected);
 return {id:build.id,expected,activate:()=>router.activate(build,expected)};
}
