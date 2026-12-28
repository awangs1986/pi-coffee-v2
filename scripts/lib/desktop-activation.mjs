import {join} from 'node:path';
import {sha256} from './artifacts.mjs';
import {planImpact} from './release-impact.mjs';
import {qualifyCombination} from './release-combination.mjs';

const id='desktop-runner';

// The group controller has already acquired the release lock and qualified
// the full selection. Keep the receipt and Host-only options off the wire.
export async function prepareDesktopMember(releases,receipt,{packages,desktop}){
 if(receipt?.status!=='READY'||!receipt.scope||receipt.combinationSha256!==sha256(JSON.stringify(receipt.scope)))throw Error('Desktop combination not READY');
 const {active,target,selection}=receipt.scope;
 const expected=active.parts[id].digest;
 if(releases.current()?.digest!==expected)throw Error('Running desktop differs from baseline');
 const source=selection.target[id];
 const {kind,version,digest,assets,coexist}=target.parts[id];
 if(kind!=='plugin'||source.role!=='host'||source.commit!==receipt.commit||!source.files?.length)
  throw Error('Unsupported desktop package');
 const files=[...source.files],commit=receipt.commit;
 const next=await releases.prepare({id,version,digest,assets,coexist,async load(){
  const {loadDesktopPackage}=await import('../../dist/src/host/desktop-r10.js');
  const {desktopRelease}=await import('../../dist/src/host/desktop-artifacts.js');
  if(assets!==desktopRelease.assets[0].sha256)throw Error('Desktop assets changed');
  const root=join(packages,commit+'-host');
  return loadDesktopPackage({root,version,digest,files},desktop);
 }});
 try{releases.assertReady(next,expected);}catch(error){releases.discard(next);throw error;}
 return {id,expected,digest,next,assertReady:()=>releases.assertReady(next,expected),
  activate:()=>releases.activate(next,expected),discard:()=>releases.discard(next)};
}

export async function prepareDesktopActivation(releases,options){
 const impact=planImpact(options.active,options.target);
 if(impact.status!=='eligible'||impact.changed.length!==1||impact.changed[0]!==id||impact.paths[0]!=='plugin')
  throw Error('Not a standalone desktop update');
 return prepareDesktopMember(releases,await qualifyCombination({...options,mode:'status'}),options);
}
