// A pair is proved by three independently sealed plans. The group is for
// compatibility only; neither owner may select bytes from the peer's plan.
import {isDeepStrictEqual} from 'node:util';
import {sha256} from './artifacts.mjs';

const contracts=new WeakMap();
const digest=value=>sha256(JSON.stringify(value));
const directions=['active','target'];
const key=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(value);
const check=ok=>{if(!ok)throw Error('Unverified split combination');};
const equals=(left,right)=>check(isDeepStrictEqual(left,right));
const roles=new Map([['browser','web'],['web-handler','web'],['business','host'],['plugin','host']]);

function sealed(receipt){
 const scope=receipt?.scope;
 check(receipt?.status==='READY'&&scope&&receipt.commit===scope.target?.commit&&
  receipt.combinationSha256===digest(scope));
 equals(Object.keys(scope).sort(),['active','activeSha256','releases','selection','target','targetSha256']);
 equals(Object.keys(scope.selection).sort(),directions);
 for(const dir of directions){
  const view=scope[dir],selection=scope.selection?.[dir];
  check(view?.parts&&selection&&scope[dir+'Sha256']===digest(view));
  equals(Object.keys(selection).sort(),Object.keys(view.parts).sort());
 }
 const sources=new Set(directions.flatMap(dir=>Object.values(scope.selection[dir]).map(row=>row.commit)));
 equals(Object.keys(scope.releases).sort(),[...sources].sort());
 return scope;
}

export function bindSplit(receipt,role,group){
 const local=sealed(receipt),joint=sealed(group);
 check(role==='host'||role==='web');
 for(const dir of directions){
  const {parts,...meta}=joint[dir];
  const entries=Object.entries(parts);
  const count=kind=>entries.filter(([,part])=>part.kind===kind).length;
  check(count('business')===1&&count('browser')===1&&count('web-handler')<=1);
  for(const [name,part] of entries){
   const owner=roles.get(part.kind),row=joint.selection[dir][name];
   check(owner&&row.role===(part.kind==='browser'?'browser':owner));
   if(owner==='web')check(part.dataWriteFormat===undefined&&part.dataReadRange===undefined);
  }
  const owned=entries.filter(([,part])=>roles.get(part.kind)===role);
  if(role==='web')delete meta.data;
  equals(local[dir],{...meta,parts:Object.fromEntries(owned)});
  equals(local.selection[dir],Object.fromEntries(owned.map(([name])=>[name,joint.selection[dir][name]])));
 }
 for(const [commit,source] of Object.entries(local.releases))equals(source,joint.releases[commit]);
 // Plain JSON from an operator cannot carry this association. Do not
 // mutate a cached receipt or add anything to either sealed scope.
 const bound={...receipt};
 contracts.set(bound,{group,pin:group.combinationSha256,local:receipt.combinationSha256});
 return bound;
}

export function splitGroup(receipt){
 const binding=contracts.get(receipt);
 if(!binding)return;
 const {group,pin,local}=binding;
 check(receipt.combinationSha256===local&&digest(receipt.scope)===local&&group.combinationSha256===pin&&
  group.status==='READY'&&digest(group.scope)===pin);
 return group;
}

export function groupIdentity(receipt,side){
 const group=splitGroup(receipt);
 if(!group)return {};
 const {scope}=group;
 return {group:group.combinationSha256,groupView:digest([scope[side],scope.selection[side]])};
}

// Resolve only the key in the owner's private local plan. A command must pin
// both receipts, including on preview. Boot has no operator command.
export async function resolveSplit(plan,role,resolve,input){
 const name=plan.options.group;
 if(input?.expectedCombination!==undefined)check(input.expectedCombination===plan.receipt.combinationSha256);
 if(name===undefined){
  check(input?.group===undefined&&input?.expectedGroup===undefined);
  return plan;
 }
 check(key(name)&&(role==='host'||role==='web'));
 if(input)check(input.group===name&&input.expectedCombination===plan.receipt.combinationSha256&&
  input.plugin===undefined&&input.action!=='upgrade-plugin');
 const group=await resolve(name,true);
 const receipt=bindSplit(plan.receipt,role,group.receipt);
 if(input)check(input.expectedGroup===group.receipt.combinationSha256);
 return {...plan,receipt};
}
