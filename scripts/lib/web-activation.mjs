import {join} from 'node:path';
import {sha256} from './artifacts.mjs';
import {planImpact} from './release-impact.mjs';
import {qualifyCombination} from './release-combination.mjs';

// Called by the trusted deployment owner with qualifyCombination's result.
// This is a scope projection. It must never accept browser-supplied receipts.
export function qualifiedWebArtifact(receipt,key,directory,side='target'){
 const scope=receipt?.scope;
 if(receipt?.status!=='READY'||!scope||receipt.combinationSha256!==sha256(JSON.stringify(scope))||
   !['active','target'].includes(side))throw Error('Web combination not READY');
 const part=scope[side]?.parts?.[key],source=scope.selection?.[side]?.[key];
 if(part?.kind!=='web-handler'||source?.role!=='web'||!Array.isArray(source.files)||
   source.files.length!==1||source.files[0]!=='dist/src/web/business.js')throw Error('Invalid Web selection');
 const commit=source.commit,manifestSha256=scope.releases?.[commit]?.manifests?.[commit+'-web/release.json'];
 const hash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
 if(typeof commit!=='string'||!/^[a-f0-9]{40}$/.test(commit)||!hash(manifestSha256)||!hash(part.digest))
  throw Error('Invalid Web identity');
 return {directory,commit,digest:part.digest,manifestSha256};
}

export async function prepareWebActivation(controller,options){
 const {active,target}=options;
 const impact=planImpact(active,target);
 const [key]=impact.changed;
 if(impact.status!=='eligible'||impact.changed.length!==1||impact.paths[0]!=='web'||
   target.parts[key].kind!=='web-handler')throw Error('Not a standalone Web handler update');
 const expected=active.parts[key].digest;
 if(controller.observe().activeDigest!==expected)throw Error('Running Web differs from baseline');
 const receipt=await qualifyCombination({...options,mode:'status'});
 const artifact=qualifiedWebArtifact(receipt,key,join(options.packages,target.commit+'-web'));
 if(artifact.commit!==target.commit||artifact.digest!==target.parts[key].digest)throw Error('Wrong Web package');
 const prepared=await controller.prepare(artifact);
 try{
  prepared.assertReady(expected);
  return {id:prepared.digest,expected,assertReady:()=>prepared.assertReady(expected),
   activate:()=>prepared.activate(expected),discard:prepared.discard};
 }catch(error){await prepared.discard();throw error;}
}
