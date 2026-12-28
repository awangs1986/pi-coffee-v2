import {afterEach,expect,it} from 'vitest';
import {randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {MaintenanceGate} from '../src/shared/maintenance.js';
import {openSupervisor} from '../scripts/lib/supervisor.mjs';
import {supervisorCli} from '../scripts/lib/supervisor-client.mjs';
import {sha256} from '../scripts/lib/artifacts.mjs';
const uid=process.getuid?.()??0,old='1'.repeat(40),target='2'.repeat(40);
let root:string,daemon:any;
afterEach(async()=>{await daemon?.close();daemon=null;if(root)await rm(root,{recursive:true,force:true});});
async function setup(fault:string){
 root=await mkdtemp('/tmp/sv-cold-');
 const configPath=join(root,'site.json'),socketPath=join(root,'control.sock'),file=join(root,'maintenance.json');
 const gate=new MaintenanceGate(file);
 gate.publish({scope:'host',operationId:'original',generation:1,phase:'ready',observedAt:1,deadline:2});
 const view=(commit:string,version:string)=>({commit,version,data:{write:1,read:[1,1]},
  parts:{core:{kind:'owner',digest:sha256(commit)}}});
 const scope={active:view(old,'2.0.7'),target:view(target,'2.0.8')};
 if(fault==='format')scope.target.data={write:2,read:[1,2]};
 const planSha256=sha256(JSON.stringify(scope));
 const host={unit:'pi-coffee-host.service',port:8788,commit:old};
 const config:any={socketPath,stateDir:root,agentUids:[uid+1],
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},deadlineMs:4000,
  operators:[{uid,actor:'id:42',permissions:['status','maintenance','maintenance-preview','rollback']}],
  roles:{host,web:{unit:'pi-coffee-web.service',port:3000,commit:old}},
  maintenance:{file,plans:root,candidates:[{key:'core',unit:'pi-coffee-next.service',commit:target,planSha256,automaticRollback:true}]}};
 if(fault==='excluded')config.requiredPatch={host:{excluded:[old],approved:[{commit:target,combination:planSha256,side:'target'}]}};
 const save=()=>writeFile(configPath,JSON.stringify(config),{mode:0o600});
 await save();
 const live=(commit:string)=>({state:'active',instanceId:randomUUID(),pid:567,commit,healthy:true});
 const web=live(old),scheduler=live(old),hosts:any={[old]:live(old)};
 const changes:string[]=[];
 const service={
  coldReady:async()=>({status:'READY',commit:target,combinationSha256:planSha256,scope,recordSha256:sha256('ready')}),
  inspect:async(c:any)=>({host:hosts[c.roles.host.commit]??{state:'inactive',instanceId:null},web,scheduler}),
  maintenance:async()=>({operationId:gate.read()!.operationId,generation:gate.read()!.generation,turns:sha256('idle'),tasks:1,scopes:1,
    busy:0,writes:false,devices:false,format:1,queues:{pending:0,unknown:0,held:1,digest:sha256('held')}}),
  change:async(_role:string,verb:string,c:any)=>{
   const id=c.roles.host.commit;
   changes.push(verb+'-'+id[0]);
   if(verb==='stop')delete hosts[id];else hosts[id]=live(id);
   if(fault==='lost'&&verb==='start'&&id===target)throw Error('lost reply');
  },
  retiredHost:async(c:any)=>!hosts[c.roles.host.commit],
  verify:async(c:any)=>{
   const next=c.roles.host.commit===target;
   if(next&&fault==='revoked'){config.operators[0].permissions=['status'];await save();}
   return {identity:true,release:true,workspace:!next||fault==='success'};
  },
  assetsReady:async()=>true,
  monitoring:async()=>true,
 };
 daemon=await openSupervisor({configPath,service});
 const cli=(...argv:string[])=>supervisorCli(argv,socketPath,uid);
 const id=randomUUID();
 const activate=()=>cli('maintenance','core',planSha256,id,'--confirm');
 const result=async()=>(await cli('result',id)).operation;
 return {cli,activate,result,changes,gate};
}
it('SV-29 preserves the failed activation alongside a separate verified recovery and never repeats either',async()=>{
 const f=await setup('workspace');
 expect(await f.cli('maintenance-preview','core')).toMatchObject({ok:true,preview:{level:'L4',rollback:true}});
 expect(f.changes).toEqual([]);
 expect((await f.activate()).ok).toBe(true);
 await expect.poll(f.result).toMatchObject({phase:'failed',activation:'failed',rollback:'succeeded',actualRoles:{host:{commit:old}}});
 expect(f.gate.read()).toMatchObject({outcome:'rolled_back',actual:old});
 await f.activate();
 expect(f.changes).toEqual(['stop-1','start-2','stop-2','start-1']);
});
it.each(['excluded','revoked','format','lost'])('SV-30/32/37 refuses an unproved recovery after %s',async fault=>{
 const f=await setup(fault);
 await f.activate();
 await expect.poll(async()=>['unknown','failed'].includes((await f.result()).phase)).toBe(true);
 expect(f.changes).not.toContain('start-1');
 if(fault==='format')expect(f.changes).toEqual([]);
 else expect(f.changes.filter(step=>step==='start-2')).toHaveLength(1);
 if(fault==='lost'){
  expect((await f.result()).phase).toBe('unknown');
  expect(f.changes).not.toContain('stop-2');
 }
});
it('firmly switches the registered Host only after real role and business probes',async()=>{
 const f=await setup('success');
 await f.activate();
 await expect.poll(f.result).toMatchObject({phase:'succeeded',activation:'succeeded',rollback:'not_needed'});
 expect((await f.cli('status')).actualRoles.host.commit).toBe(target);
 expect(f.changes).toEqual(['stop-1','start-2']);
});
