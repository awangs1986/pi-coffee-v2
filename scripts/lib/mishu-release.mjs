// A narrowly scoped operator-only update. Both roots are pinned by the
// pre-approved private configuration. No browser-provided path is accepted.
import {join,isAbsolute} from 'node:path';
import {realpath,lstat,readFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {loadMishuPackage} from '../../dist/src/host/mishu-roster.js';
import {treeDigest,durableJson,readJson,exists} from '../../dist/src/host/restore-files.js';
import {sha256} from './artifacts.mjs';

const need=value=>{if(!value)throw Error('MISHU release refused');};
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const dependencies=p=>[p.dependencies,p.peerDependencies,p.optionalDependencies,p.type,p.pi,p.exports];
async function inspect(pin){
 need(digest(pin.digest)&&isAbsolute(pin.root)&&await realpath(pin.root)===pin.root&&
  typeof pin.version==='string'&&/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(pin.version));
 const manifest=join(pin.root,'package.json');
 for(const file of [pin.root,manifest,join(pin.root,'src/coffee.ts'),join(pin.root,'dist/core.js')]){
  const info=await lstat(file);
  need(await realpath(file)===file&&info.uid===process.getuid()&&!(info.mode&0o022));
 }
 need(await treeDigest(pin.root)===pin.digest);
 const pkg=JSON.parse(await readFile(manifest,'utf8'));
 need(pkg.name==='pi-coffee-mishu'&&pkg.version===pin.version);
 return {pkg,manifest,source:await treeDigest(join(pin.root,'src'))};
}

export async function mishuRelease({root,pair,host,control}){
 const file=join(root,'mishu-selection.json');
 const unavailable=async()=>{throw Error('MISHU release unavailable');};
 if(!pair||!host.mishuCoreOwner?.())return unavailable;
 const core=host.mishuCoreOwner();
 const signature=sha256(JSON.stringify(pair));
 const initial={signature,generation:0,side:'active',receipts:{}};
 const record=async()=>{
  const value=await exists(file)?await readJson(file):initial;
  need(value.signature===signature&&Number.isSafeInteger(value.generation)&&value.generation>=0&&
   ['active','target'].includes(value.side)&&!value.pending);
  return value;
 };
 async function prepare(side){
  const {active,target}=pair;
  need(active.root===core.baseline.root&&active.version===core.baseline.version&&
   active.root!==target.root&&active.version!==target.version&&pair.api===1&&pair.status==='READY');
  const [old,next]=await Promise.all([inspect(active),inspect(target)]);
  need(old.source===next.source&&isDeepStrictEqual(dependencies(old.pkg),dependencies(next.pkg)));
  if(side==='active')return core.baseline;
  const loaded=loadMishuPackage(next.manifest,target.version);
  need(loaded.plugin&&await treeDigest(target.root)===target.digest);
  return loaded.plugin;
 }
 // The durable selection survives a new Host without reopening any account.
 const startup=await record();
 if(startup.side==='target')core.select(await prepare('target'),core.status().generation);
 return async input=>control.lock(async lock=>{
  const state=await record();
  const {action,expectedGeneration,operationId}=input;
  const live=host.mishuCoreOwner();
  need(live&&live.status().version===pair[state.side].version);
  if(action==='mishu-status')return {side:state.side,generation:state.generation,version:live.status().version};
  need(typeof operationId==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(operationId));
  const key=sha256(operationId);
  const prior=state.receipts[key];
  if(action==='mishu-result')return prior?.result??{status:'not_found'};
  need(['mishu-activate','mishu-rollback'].includes(action));
  const side=action==='mishu-activate'?'target':'active';
  const binding=sha256(JSON.stringify([side,expectedGeneration,signature]));
  if(prior){need(prior.binding===binding);return prior.result;}
  need(expectedGeneration===state.generation&&state.side!==side&&state.generation<10000);
  const generation=live.status().generation;
  const candidate=await prepare(side);
  lock.assertHeld();
  await durableJson(file,{...state,pending:{key,binding}});
  let result;
  try{
   lock.assertHeld();
   const applied=live.select(candidate,generation);
   result={status:'active',version:applied.version,side,generation:state.generation+1};
  }catch(error){
   if(live.status().generation===generation)await durableJson(file,state);
   throw error;
  }
  lock.assertHeld();
  await durableJson(file,{signature,side,generation:result.generation,receipts:{...state.receipts,[key]:{binding,result}}});
  return result;
 });
}
