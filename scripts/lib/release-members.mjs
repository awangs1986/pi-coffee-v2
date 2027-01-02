// Project an already qualified combination onto the live private controllers.
// No path or activation decision is taken from an agent or browser request.
import {join,resolve} from 'node:path';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {sha256} from './artifacts.mjs';
import {partDigest} from './release-combination.mjs';
import {desktopMemberSource,prepareDesktopMember} from './desktop-activation.mjs';
import {qualifiedWebArtifact} from './web-activation.mjs';
import {qualifiedBusinessArtifact} from './business-activation.mjs';

// Plugin controllers expose a per-instance identity, not a commit. Only a
// completed, qualified activation may associate that identity with an origin.
const pluginOrigins=new WeakMap();
const origin=source=>sha256(JSON.stringify([source.role,source.commit,source.files]));

function memberType(key,part){
 if(part?.kind==='browser')return 'browser';
 if(part?.kind==='web-handler')return 'web';
 if(part?.kind==='business')return 'host';
 if(part?.kind==='plugin'&&key==='runner.inspect')return 'tools';
 if(part?.kind==='plugin'&&key==='desktop-runner')return 'desktop';
}

export function readMember(controllers,key,part,source,allowFailed=false){
 const type=memberType(key,part);
 if(!type)return;
 const controller=controllers[type];
 if(type==='tools'||type==='desktop'){
  const installed=controller?.current(key);
  if(source&&(installed?.id!==key||installed.version!==part.version||pluginOrigins.get(installed)!==origin(source)))return;
  return installed?.digest;
 }
 const state=type==='browser'?controller?.current():controller?.observe();
 if(source&&(source.role!==type||!/^[a-f0-9]{40}$/.test(source.commit)||source.commit!==state?.commit))return;
 if(type==='browser')return state?.id;
 // A crashed worker can still identify the release it ran. This is evidence
 // for a recorded reversal only, never proof of availability.
 if(state?.ready===true||allowFailed&&source&&state?.ready===false)return state.activeDigest??undefined;
}

async function selection(receipt,options,key,side,type){
 const source=receipt.scope.selection?.[side]?.[key];
 const role=type==='web'||type==='browser'?type:'host';
 if(source?.role!==role||typeof source.commit!=='string'||!/^[a-f0-9]{40}$/.test(source.commit))
  throw Error('Invalid release member source');
 const incoming=source.commit===receipt.commit;
 if(incoming&&side==='active')throw Error('Invalid archive selection');
 const packages=incoming?options.packages:join(options.archive,source.commit,'packages');
 const base=source.commit+'-'+role;
 const root=resolve(packages,base);
 const release=receipt.scope.releases?.[source.commit];
 const hash=release?.manifests?.[base+'/release.json'];
 const path=join(root,'release.json');
 if(!(await lstat(path)).isFile()||await realpath(path)!==path)throw Error('Unsafe member manifest');
 const bytes=await readFile(path);
 if(sha256(bytes)!==hash)throw Error('Member manifest mismatch');
 const manifest=JSON.parse(bytes);
 if(manifest.sourceCommit!==source.commit||manifest.role!==role||
    (release.version!==undefined&&release.version!==manifest.version)||
    (release.tree!==undefined&&release.tree!==manifest.sourceTree)||
    partDigest(manifest,source.files)!==receipt.scope[side].parts[key].digest)
  throw Error('Member content mismatch');
 return {root,source,manifest};
}

export async function prepareMember(controllers,receipt,options,key,side='target',initial=false,allowFailed=false){
 const scope=receipt?.scope,pin=receipt?.combinationSha256;
 function qualified(){
  if(receipt?.status!=='READY'||!scope||receipt.scope!==scope||
     receipt.combinationSha256!==pin||pin!==sha256(JSON.stringify(scope)))
   throw Error('Release combination not READY');
  if(!/^[a-f0-9]{40}$/.test(receipt.commit)||receipt.commit!==scope.target?.commit)
   throw Error('Release identity mismatch');
 }
 qualified();
 if(!['active','target'].includes(side))throw Error('Invalid release side');
 const part=scope[side]?.parts?.[key];
 const type=memberType(key,part);
 if(!type)throw Error('Unsupported release member');
 const controller=controllers[type];
 if(!controller&&!(type==='browser'&&initial))throw Error('Missing release controller');
 const priorSide=side==='target'?'active':'target';
 const previous=scope[priorSide]?.parts?.[key];
 const previousSource=initial?undefined:scope.selection?.[priorSide]?.[key];
 const expected=initial?undefined:previous?.digest;
 function baseline(){
  if(!initial&&['browser','web','host'].includes(type)&&!previousSource)throw Error('Missing release member source');
  if(controllers[type]!==controller||(!initial&&(!expected||previous.kind!==part.kind))||
    readMember(controllers,key,initial?part:previous,previousSource,allowFailed&&side==='active')!==expected)throw Error('Release member baseline changed');
 }
 baseline();
 const {root,source,manifest}=await selection(receipt,options,key,side,type);
 let check,commit,dispose;
 if(type==='browser'){
  const {prepareBrowser}=await import('../../dist/src/web/browser-preview.js');
  const {BrowserRouter}=await import('../../dist/src/web/browser-router.js');
  const build=await prepareBrowser(join(root,'public'),manifest);
  if(build.id!==part.digest||build.commit!==source.commit)throw Error('Browser content mismatch');
  if(initial){
   const router=new BrowserRouter(build);
   check=()=>{
    const slot=Object.getOwnPropertyDescriptor(controllers,'browser');
    if(slot?!slot.writable:!Object.isExtensible(controllers))throw Error('Browser router cannot be installed');
   };
   commit=()=>{controllers.browser=router;};
  }else{
   check=()=>controller.assertReady(build,expected);
   commit=()=>controller.activate(build,expected);
  }
  dispose=()=>{};
 }else if(type==='desktop'){
  if(!source.files?.length)throw Error('Unsupported desktop package');
  const enabled=options.desktop?.root&&process.env.PI_COFFEE_DESKTOP_SSH!=='off'&&!process.env.PI_COFFEE_MANAGED_PROFILE_FILE;
  const member=desktopMemberSource(root,part,[...source.files],options.desktop);
  if(!initial&&side==='target'&&source.commit===receipt.commit){
   if(!enabled)throw Error('Desktop upgrade is not enabled');
   const next=await prepareDesktopMember(controller,receipt,options);
   check=next.assertReady;commit=next.activate;dispose=next.discard;
  }else{
   // Initial and rollback selections may refer to a different sealed Host
   // archive than the incoming candidate. Never rewrite the receipt to fit.
   try{
    if(!enabled)throw Error('Desktop upgrade is not enabled');
    const next=await controller.prepare(member);
    check=()=>controller.assertReady(next,expected);
    commit=()=>controller.activate(next,expected);
    dispose=()=>controller.discard(next);
   }catch(error){
    if(initial!=='restore'||!member.paired||member.coexist!==false)throw error;
    // Missing external pairs may disable CU. Damage to the READY member
    // itself is never a valid reason to relax the startup proof.
    const {rustIndexDigests}=await import('../../dist/src/host/desktop-rust.js');
    await rustIndexDigests({root,version:part.version,digest:part.digest,assets:part.assets,files:source.files});
    const offline=await controller.prepareUnavailable(member,options.desktop?.root);
    check=offline.assertReady;commit=offline.activate;dispose=offline.discard;
   }
  }
 }else if(type==='tools'){
  if(source.files?.length!==1)throw Error('Invalid tool selection');
  const next=await controller.prepare({id:key,root,entry:source.files[0],digest:part.digest,version:part.version});
  check=()=>controller.assertReady(next,expected);
  commit=()=>controller.activate(next,expected);
  dispose=()=>controller.discard(next);
 }else{
  const project=type==='web'?qualifiedWebArtifact:qualifiedBusinessArtifact;
  const next=await controller.prepare(project(receipt,key,root,side));
  check=()=>next.assertReady(expected??null);
  commit=()=>next.activate(expected??null);
  dispose=next.discard;
 }
 let prepared=true;
 const assertReady=()=>{
  if(!prepared)throw Error('Release member already consumed');
  qualified();baseline();check();
 };
 const discard=async()=>{
  if(!prepared)return;
  prepared=false;
  await dispose();
 };
 try{assertReady();}catch(error){await discard();throw error;}
 const selected=type==='tools'||type==='desktop'?origin(source):undefined;
 return {assertReady,activate(){
  assertReady();commit();prepared=false;
  if(selected)pluginOrigins.set(controller.current(key),selected);
 },discard};
}
