import {expect,it} from 'vitest';
import {requireBackupIdentity,requireBackupAccess} from './ordinary-backup-identity.js';

it('rejects a missing or inconsistent synthetic administrator before any broker or Host can start',()=>{
 const policy={administrator:'fixtureadmin',actors:{fixtureadmin:{role:'administrator'}}};
 const valid={policy,owner:{administrator:'fixtureadmin'},enrollment:{actor:'fixtureadmin'},client:{actor:'fixtureadmin'},request:'fixtureadmin'};
 expect(()=>requireBackupIdentity(valid)).not.toThrow();
 for(const change of [
  {policy:{...policy,administrator:''}},
  {policy:{...policy,actors:{fixtureadmin:{role:'reader'}}}},
  {owner:{administrator:'other'}},{enrollment:{actor:''}},
  {client:{actor:'other'}},{request:'other'}
 ])expect(()=>requireBackupIdentity({...valid,...change})).toThrow('backup fixture administrator');
});

it('stops on real authorization regressions even when the synthetic inputs are correct',async()=>{
 const allowed={status:200,body:{canManage:true}};
 const denied={status:403,body:{error:'Backup administration requires fixtureadmin'}};
 for(const [admin,reader] of [[denied,denied],[allowed,allowed],[allowed,{status:403,body:{error:'Bad token'}}]]){
  const actors:string[]=[];
  await expect(requireBackupAccess(async(_path,_body,actor)=>{
   actors.push(actor);return actor==='fixtureadmin'?admin:reader;
  },'synthetic')).rejects.toThrow('Host backup authorization');
  expect(actors).toEqual(['fixtureadmin','fixture-reader']);
 }
});
