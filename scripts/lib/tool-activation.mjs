import {join} from 'node:path';
import {planImpact} from './release-impact.mjs';
import {qualifyCombination} from './release-combination.mjs';

// The trusted controller owns authorization and the release lock. No agent
// request or browser-supplied object can select an executable file.
export async function prepareToolActivation(releases,options){
 const {active,target}=options;
 const impact=planImpact(active,target);
 if(impact.status!=='eligible'||impact.changed.length!==1||impact.paths[0]!=='plugin')
  throw Error('Not a standalone plugin update');
 const [id]=impact.changed;
 const expected=active.parts[id].digest;
 if(releases.current(id)?.digest!==expected)throw Error('Running tool differs from baseline');
 const receipt=await qualifyCombination({...options,mode:'status'});
 if(receipt.status!=='READY')throw Error('Tool combination not READY');
 const source=receipt.scope.selection.target[id];
 if(source.role!=='host'||source.commit!==receipt.commit||source.files?.length!==1)
  throw Error('Unsupported tool package');
 const {version,digest}=receipt.scope.target.parts[id];
 const next=await releases.prepare({id,version,digest,entry:source.files[0],root:join(options.packages,source.commit+'-host')});
 releases.assertReady(next,expected);
 return {id,expected,digest,activate:()=>releases.activate(next,expected)};
}
