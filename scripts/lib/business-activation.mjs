import {join} from 'node:path';
import {sha256} from './artifacts.mjs';
import {planImpact} from './release-impact.mjs';
import {qualifyCombination} from './release-combination.mjs';

// A trusted operator projects an already verified combination. No caller
// may supply replacement paths through a browser or Agent request.
export function qualifiedBusinessArtifact(receipt,key,directory,side='target'){
 const scope=receipt?.scope;
 if(receipt?.status!=='READY'||!scope||receipt.combinationSha256!==sha256(JSON.stringify(scope))||
    !['active','target'].includes(side))throw Error('Host business combination not READY');
 const part=scope[side]?.parts?.[key],source=scope.selection?.[side]?.[key];
 if(part?.kind!=='business'||source?.role!=='host'||!Array.isArray(source.files)||
    source.files.length!==1||source.files[0]!=='dist/src/host/business.js')throw Error('Invalid Host business selection');
 const commit=source.commit,manifestSha256=scope.releases?.[commit]?.manifests?.[commit+'-host/release.json'];
 const hash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
 if(typeof commit!=='string'||!/^[a-f0-9]{40}$/.test(commit)||!hash(manifestSha256)||!hash(part.digest))
  throw Error('Invalid Host business identity');
 return {directory,commit,digest:part.digest,manifestSha256};
}

export async function prepareBusinessActivation(controller,options){
 const {active,target}=options;
 const impact=planImpact(active,target);
 const [key]=impact.changed;
 if(impact.status!=='eligible'||impact.changed.length!==1||impact.paths[0]!=='business'||
    target.parts[key].kind!=='business')throw Error('Not a standalone Host business update');
 const expected=active.parts[key].digest;
 if(controller.observe().activeDigest!==expected)throw Error('Running Host business differs from baseline');
 const receipt=await qualifyCombination({...options,mode:'status'});
 const artifact=qualifiedBusinessArtifact(receipt,key,join(options.packages,target.commit+'-host'));
 if(artifact.commit!==target.commit||artifact.digest!==target.parts[key].digest)throw Error('Wrong Host business package');
 const prepared=await controller.prepare(artifact);
 try{
  prepared.assertReady(expected);
  return {id:prepared.digest,expected,assertReady:()=>prepared.assertReady(expected),
   activate:()=>prepared.activate(expected),discard:prepared.discard};
 }catch(error){await prepared.discard();throw error;}
}
