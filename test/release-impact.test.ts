import {it,expect} from 'vitest';
import {planImpact} from '../scripts/lib/release-impact.mjs';
function pair(){
 const active={version:'2.0.4',commit:'1'.repeat(40),parts:{
  browser:{kind:'browser',digest:'a'.repeat(64),requires:{web:{http:['1']}}},
  web:{kind:'web',digest:'b'.repeat(64),provides:{http:'1'}},
  host:{kind:'host',digest:'c'.repeat(64),requires:{web:{http:['1']}}}
 }};
 return {active,candidate:{...structuredClone(active),version:'2.0.5',commit:'2'.repeat(40)}};
}
it('recognizes a browser-only update and reports an incompatible Web interface',()=>{
 const {active,candidate}=pair();
 candidate.parts.browser.digest='d'.repeat(64);
 expect(planImpact(active,candidate)).toMatchObject({status:'eligible',changed:['browser'],affected:['browser'],paths:['assets']});
 candidate.parts.web.provides.http='2';candidate.parts.web.digest='e'.repeat(64);
 const assessment=planImpact(active,candidate);
 expect(assessment.status).toBe('blocked');
 expect(assessment.affected).toContain('host');
 expect(assessment.reasons.join(' ')).toContain('web.http');
});
it('does not authorize a snapshot by name, ignore forbidden data, or mistake new metadata for bytes',()=>{
 const {active,candidate}=pair();
 expect(planImpact(active,candidate).status).toBe('unchanged');
 for(const [kind,path] of [['plugin','plugin'],['host','business'],['web-handler','web'],['business','business'],['executor','executor'],['prompt','new-session'],['config','snapshot']]){
  const old={kind,digest:'1'.repeat(64),reload:path,validated:true,readback:true};
  Object.assign(active.parts,{extra:old});
  Object.assign(candidate.parts,{extra:{...old,digest:'2'.repeat(64)}});
  expect(planImpact(active,candidate)).toMatchObject({changed:['extra'],paths:[path]});
 }
 Object.assign(candidate.parts.extra,{readback:false});
 expect(planImpact(active,candidate).status).toBe('maintenance');
 Object.assign(candidate.parts.web,{dataReadRange:[1,2],dataWriteFormat:2});
 Object.assign(active.parts.web,{dataReadRange:[1,1],dataWriteFormat:1});
 expect(planImpact(active,candidate).status).toBe('blocked');
});
it('rejects untrusted or incomplete combinations and exposes all affected SSHME layers',()=>{
 const {active,candidate}=pair();
 expect(planImpact({...active,commit:null},candidate).status).toBe('blocked');
 expect(planImpact(active,{...candidate,parts:{}}).status).toBe('blocked');
 for(const view of [active,candidate]){
  Object.assign(view.parts.host,{provides:{cli:'1'}});
  Object.assign(view.parts,{sshme:{kind:'plugin',digest:'e'.repeat(64),requires:{host:{cli:['1']}}}});
 }
 candidate.parts.web.digest='f'.repeat(64);
 expect(planImpact(active,candidate).affected).toEqual(['browser','host','sshme','web']);
 Object.assign(candidate.parts.web,{requires:{missing:{}}});
 expect(planImpact(active,candidate).status).toBe('blocked');
});
it('refuses malformed identities even when JS would convert them to valid strings',()=>{
 const {active,candidate}=pair();
 Object.assign(candidate.parts.web,{digest:[candidate.parts.web.digest]});
 expect(planImpact(active,candidate).status).toBe('blocked');
});

it.each(['old','new'])('blocks a rollout when only the %s browser cannot use the other Web generation',client=>{
 const {active,candidate}=pair();
 candidate.parts.web.provides.http='2';
 candidate.parts.web.digest='d'.repeat(64);
 candidate.parts.browser.digest='e'.repeat(64);
 for(const view of [active,candidate]){
  view.parts.host.requires.web.http=['1','2'];
  view.parts.browser.requires.web.http=['1','2'];
 }
 expect(planImpact(active,candidate).status).toBe('eligible');
 if(client==='old')active.parts.browser.requires.web.http=['1'];
 else candidate.parts.browser.requires.web.http=['2'];
 expect(planImpact(active,active).status).toBe('unchanged');
 expect(planImpact(candidate,candidate).status).toBe('unchanged');
 const result=planImpact(active,candidate);
 expect(result.status).toBe('blocked');
 expect(result.reasons).toEqual(['browser incompatible web.http']);
});
