import {expect,it} from 'vitest';
import {closeout} from '../scripts/lib/release-closeout.mjs';
const active={version:'2.0.7',commit:'a'.repeat(40),parts:{ui:{kind:'browser',digest:'a'.repeat(64)}}};
const target={version:'2.0.8',commit:'b'.repeat(40),parts:{ui:{kind:'browser',digest:'b'.repeat(64)}}};
const plan={active,target,archive:'/prior',combination:'/joint',packages:'/prepared',candidate:'/staged',repo:'/source',records:'/receipts',forge:'https://fixture.invalid'};
it('allows only a frozen and independently verified release into the sealing step',async()=>{
 const observations:string[]=[];
 const observe=async({mode}:any)=>{
  observations.push(mode);
  return {status:mode==='seal'?'READY':'VERIFIED',commit:target.commit,version:target.version,
    recordSha256:'1'.repeat(64),combinationSha256:'2'.repeat(64)};
 };
 const verified=await closeout(plan,'verify',observe);
 expect(verified).toMatchObject({status:'VERIFIED',impact:{level:'L0'},deployment:'unchecked'});
 await expect(closeout(plan,'seal',observe)).rejects.toThrow('require_verified_identity');
 await expect(closeout({...plan,verified},'seal',observe)).resolves.toMatchObject({status:'READY'});
 expect(observations).toEqual(['verify','status','seal']);
 const changed={...target,parts:{ui:{...target.parts.ui,digest:'f'.repeat(64)}}};
 await expect(closeout({...plan,verified,target:changed},'seal',observe)).rejects.toThrow('require_verified_identity');
});
it('propagates failed candidate, archive and remote checks without claiming readiness',async()=>{
 const reject=async()=>{throw Error('missing_archive')};
 await expect(closeout(plan,'verify',reject)).rejects.toThrow('missing_archive');
 await expect(closeout({...plan,target:active},'verify',reject)).rejects.toThrow('scope_blocked');
});

it('reads sealed originals after reconnect and pinpoints changed evidence without a new verify',async()=>{
 const modes:string[]=[];
 const receipt={status:'READY',version:target.version,commit:target.commit,
  recordSha256:'a'.repeat(64),combinationSha256:'b'.repeat(64)};
 const read=async({mode}:any)=>{modes.push(mode);return receipt};
 const prior=await closeout(plan,'status',read);
 const resumed=await closeout({...plan,prior},'resume',read);
 expect(resumed).toMatchObject({status:'READY',reused:true,invalidated:[]});
 const bad=await closeout({...plan,prior},'resume',async()=>({...receipt,combinationSha256:'f'.repeat(64)}));
 expect(bad).toMatchObject({status:'BLOCKED',invalidated:['combination']});
 const missing=await closeout({...plan,prior},'resume',async()=>{throw Object.assign(Error(),{releaseCode:'role_files'})});
 expect(missing).toMatchObject({status:'BLOCKED',invalidated:['artifacts'],reason:'role_files'});
 expect(modes).toEqual(['status','status']);
});

it('does not seal, reinstall or re-verify when remote CI is no longer eligible',async()=>{
 const receipt={status:'VERIFIED',version:target.version,commit:target.commit,recordSha256:'a'.repeat(64),
  combinationSha256:'b'.repeat(64)};
 const verified=await closeout(plan,'verify',async()=>receipt);
 const modes:string[]=[];
 const fail=async({mode}:any)=>{
  modes.push(mode);
  throw Object.assign(Error('required_ci'),{releaseCode:'required_ci'});
 };
 await expect(closeout({...plan,verified},'seal',fail)).rejects.toThrow('required_ci');
 expect(await closeout({...plan,prior:verified},'resume',fail)).toMatchObject({
  status:'BLOCKED',invalidated:['remote'],deployment:'unchecked',reused:false});
 expect(modes).toEqual(['status','status']);
});

it('reports completed and reused checks and the next boundary without a write during status or resume',async()=>{
 const modes:string[]=[];
 const read=async({mode}:any)=>{
  modes.push(mode);
  return {status:'VERIFIED',commit:target.commit,version:target.version,
   recordSha256:'1'.repeat(64),combinationSha256:'2'.repeat(64),checks:[
    {name:'build',status:'passed',mode:'executed'},
    {name:'goalplus-workspace',status:'passed',mode:'reused'},
    {name:'stage-host',status:'passed'}
   ]};
 };
 const prior=await closeout(plan,'status',read);
 const same=await closeout({...plan,prior},'resume',read);
 expect(same).toMatchObject({status:'VERIFIED',reused:true,deployment:'unchecked',progress:{
  completed:['build','goalplus-workspace','stage-host'],reused:['goalplus-workspace'],next:'promotion_and_seal'}});
 expect(modes).toEqual(['status','status']);
});
