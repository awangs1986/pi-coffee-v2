import {it,expect} from 'vitest';
import {freezeImpact} from '../scripts/lib/release-impact.mjs';
const active={commit:'a'.repeat(40),version:'2.0.7',parts:{
 ui:{kind:'browser',digest:'a'.repeat(64),requires:{gateway:{api:['1']}}},
 gateway:{kind:'web-handler',digest:'a'.repeat(64),provides:{api:'1'}}
}};
const next={...active,commit:'b'.repeat(40),version:'2.0.8',parts:{
 ...active.parts,ui:{...active.parts.ui,digest:'b'.repeat(64)}
}};
it('narrows a frozen release to static assets and binds the previous generation',()=>{
 const decision=freezeImpact(active,next);
 expect(decision).toMatchObject({level:'L0',changed:['ui'],affected:['ui'],rollback:{commit:active.commit,compatible:true}});
 expect(freezeImpact(active,{...next,version:active.version}).status).toBe('blocked');
 expect(freezeImpact(active,{...next,commit:active.commit}).status).toBe('blocked');
 expect(freezeImpact(active,{...next,parts:active.parts}).fingerprint).not.toBe(decision.fingerprint);
});
it('keeps full roles out of the business-only update path, including removed privilege flags',()=>{
 for(const extra of [{kind:'host'},{kind:'dependency'},{kind:'protocol'},{kind:'plugin',privileged:true}]){
  const member={...extra,digest:'a'.repeat(64)};
  const result=freezeImpact({...active,parts:{core:member}},{...next,parts:{core:{kind:extra.kind,digest:'c'.repeat(64)}}});
  expect(result).toMatchObject({level:'L4',status:'maintenance',rollback:{compatible:false}});
 }
});
it('reports affected readers and blocks an incompatible provider',()=>{
 const target=structuredClone(next);
 target.parts.gateway.provides.api='2';
 expect(freezeImpact(active,target)).toMatchObject({status:'blocked',affected:['gateway','ui'],rollback:{compatible:false}});
});
