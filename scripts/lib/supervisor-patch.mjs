import {readAcceptance} from './resident-startup.mjs';

const digest=(value,length=64)=>typeof value==='string'&&value.length===length&&/^[a-f0-9]+$/.test(value);
const list=(items,check)=>Array.isArray(items)&&items.length<=64&&items.every(check);
const exact=(obj,fields)=>obj&&Object.keys(obj).every(key=>fields.includes(key));
export function patchRoles(config){
 const policy=config.requiredPatch;
 if(policy===undefined)return [];
 if(!policy||typeof policy!=='object'||Array.isArray(policy)||!exact(policy,['host','web']))throw Error('invalid_patch');
 for(const rule of Object.values(policy)){
  if(!exact(rule,['excluded','approved'])||!list(rule.excluded,c=>digest(c,40))||
    !list(rule.approved,p=>exact(p,['commit','combination','side','proof','plugin'])&&
      digest(p.commit,40)&&digest(p.combination)&&(
        p.side==='local'?digest(p.proof)&&!p.plugin:
        ['active','target'].includes(p.side)&&p.proof===undefined&&
        (p.plugin===undefined||['runner.inspect','desktop-runner'].includes(p.plugin)))))
   throw Error('invalid_patch');
 }
 return Object.keys(policy);
}

// The same READY combination describes two directions. A selected member
// is a separate decision, even if the artifact or version label is shared.
export function patchAllowed(config,role,target){
 const rule=config.requiredPatch?.[role];
 if(!rule)return true;
 return !!target&&!rule.excluded.includes(target.commit)&&
   (!target.backend||!rule.excluded.includes(target.backend))&&
   rule.approved.some(item=>item.commit===target.commit&&item.combination===target.combination&&
    item.side===target.side&&(item.plugin??null)===(target.plugin??null)&&
    (item.side!=='local'||item.proof===target.proof));
}
export function planAllowed(config,plan,commit){
 if(plan.role==='pair')return ['host','web'].every(role=>patchAllowed(config,role,
  {commit,combination:plan[role].combinationSha256,side:plan.side}));
 return patchAllowed(config,plan.role,{commit,combination:plan.combinationSha256,side:plan.side,plugin:plan.plugin});
}
export async function localPatchAllowed(config,role){
 if(!config.requiredPatch?.[role])return true;
 try{
  const acceptance=await readAcceptance({approval:config.bootstrap.approval,uid:process.getuid()});
  return patchAllowed(config,role,{...acceptance.pins[role],side:'local'});
 }catch{return false;}
}
