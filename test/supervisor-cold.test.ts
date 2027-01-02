import {tmpdir} from 'node:os';
import {afterEach,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {MaintenanceGate} from '../src/shared/maintenance.js';
import {supervisorIntent} from '../src/web/supervisor.js';
import {openSupervisor} from '../scripts/lib/supervisor.mjs';
import {supervisorCli,supervisorRequest} from '../scripts/lib/supervisor-client.mjs';
import {sha256} from '../scripts/lib/artifacts.mjs';
// One process exercises both clients. Substitute only the Web peer UID on
// this case's socket. The policy, actor check and on-disk operation are real.
vi.mock('../scripts/lib/supervisor-transport.mjs',async importOriginal=>{
 const {listen}=await importOriginal<any>();
 return {listen:(path:string,handle:Function,timeout:number)=>listen(path,
  (peerUid:number,input:any,peer:object)=>handle(path.endsWith('/cross.sock')&&input.action==='web'?
   peerUid+2:peerUid,input,peer),timeout)};
});
const uid=process.getuid?.()??0,old='1'.repeat(40),target='2'.repeat(40);
let root:string,daemon:any;
afterEach(async()=>{await daemon?.close();daemon=null;if(root)await rm(root,{recursive:true,force:true});});
async function setup(fault:string){
 root=await mkdtemp(join(tmpdir(),'sv-cold-'));
 const cross=fault==='force-ack-delayed';
 const configPath=join(root,'site.json'),socketPath=join(root,cross?'cross.sock':'control.sock'),file=join(root,'maintenance.json');
 const gate=new MaintenanceGate(file);
 gate.publish({scope:'host',operationId:'original',generation:1,phase:'ready',observedAt:1,deadline:2});
 const view=(commit:string,version:string)=>({commit,version,data:{write:1,read:[1,1]},
  parts:{core:{kind:'owner',digest:sha256(commit)}}});
 const scope={active:view(old,'2.0.7'),target:view(target,'2.0.8')};
 if(fault==='format')scope.target.data={write:2,read:[1,2]};
 const planSha256=sha256(JSON.stringify(scope));
 const host={unit:'pi-coffee-host.service',port:8788,commit:old};
 const config:any={socketPath,stateDir:root,agentUids:[uid+1],
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},deadlineMs:fault==='force-timeout'?600:4000,
  operators:[{uid,actor:'id:42',permissions:['status','maintenance','maintenance-preview','rollback']}],
  roles:{host,web:{unit:'pi-coffee-web.service',port:3000,commit:old}},
  maintenance:{file,plans:root,candidates:[{key:'core',unit:'pi-coffee-next.service',commit:target,planSha256,automaticRollback:true}]}};
 if(fault==='excluded')config.requiredPatch={host:{excluded:[old],approved:[{commit:target,combination:planSha256,side:'target'}]}};
 const interrupt=fault.startsWith('force');
 const delegated=fault==='web'||fault==='force-web';
 if(interrupt){
  config.operators[0].permissions.push('force');
  config.operators[0].forceScopes=['synthetic'];
 }
 if(delegated){
  config.webUid=config.roles.web.uid=uid;
  Object.assign(config.operators[0],{uid:uid+2,webPermissions:['maintenance-preview','maintenance',...(interrupt?['force']:[])]});
 }
 if(cross){
  config.webUid=config.roles.web.uid=uid+2;
  config.operators[0].webPermissions=['maintenance'];
  config.operators.push({uid:uid+3,actor:'id:43',permissions:['status','maintenance'],webPermissions:['maintenance']});
 }
 const save=()=>writeFile(configPath,JSON.stringify(config),{mode:0o600});
 await save();
 const live=(commit:string)=>({state:'active',instanceId:randomUUID(),pid:567,commit,healthy:true});
 const web=live(old),scheduler=live(old),hosts:any={[old]:live(old)};
 const changes:string[]=[];
 const work={busy:interrupt||['waiting','web'].includes(fault)?1:0,turns:sha256('initial'),queue:sha256('held'),
  pending:0,unknown:0,calls:[] as string[]};
 let frozenSamples=0,interruptReceipt:any;
 const service={
  coldReady:async()=>({status:'READY',commit:target,combinationSha256:planSha256,scope,recordSha256:sha256('ready')}),
  inspect:async(c:any)=>{
   if(fault==='force-revoked'&&gate.read()?.phase==='interrupting'&&++frozenSamples===2){
    config.operators[0].permissions=config.operators[0].permissions.filter((name:string)=>name!=='force');
    await save();
   }
   return {host:hosts[c.roles.host.commit]??{state:'inactive',instanceId:null},web,scheduler};
  },
  maintenance:async({action,operationId,expectedGeneration}:any)=>{
   work.calls.push(action);
   if(action==='interrupt-managed'){
    expect(gate.read()?.phase).toBe('interrupting');
    if(fault==='force-timeout')await new Promise(()=>{});
    if(fault==='force-lost')throw Error('acknowledgement lost');
    work.busy=0;
    if(fault.startsWith('force-ack')){
     interruptReceipt={operationId:fault==='force-ack-other'?randomUUID():operationId,generation:expectedGeneration,
      turns:work.turns,queues:sha256('held'),saved:sha256('durable'),phase:fault==='force-ack-issued'?'issued':'acknowledged'};
     throw Error('original reply lost');
    }
   }
   return {interruptReceipt:fault==='force-ack-delayed'&&gate.read()?.phase!=='blocked'?undefined:interruptReceipt,
    continuity:sha256(fault==='force-drift'&&hosts[target]?'changed task':'original binding'),operationId:gate.read()!.operationId,generation:gate.read()!.generation,turns:work.turns,tasks:1,scopes:1,
    busy:work.busy,managed:1,interruptible:interrupt,forceScopes:[sha256(fault==='force-other'?'other':'synthetic')],
    ...(action==='interrupt-managed'?{saved:sha256('durable')}:{ }),writes:false,devices:false,format:1,
    queues:{pending:work.pending,unknown:work.unknown,held:1,digest:work.queue}};
  },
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
   return {identity:true,release:true,workspace:!next||interrupt||['success','waiting','web'].includes(fault)};
  },
  assetsReady:async()=>true,
  monitoring:async()=>true,
 };
 daemon=await openSupervisor({configPath,service});
 const cli=(...argv:string[])=>supervisorCli(argv,socketPath,uid);
 const id=randomUUID();
 const activate=()=>cli('maintenance','core',planSha256,id,'--confirm');
 const result=async()=>(await cli('result',id)).operation;
 const webRequest=(request:object)=>supervisorRequest(socketPath,{action:'web',actor:'id:42',request},uid);
 return {cli,activate,result,changes,gate,work,webRequest,id,planSha256,config,save,reconnect:async()=>{await daemon.close();daemon=await openSupervisor({configPath,service});}};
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

it.each(['turns','queue'] as const)('binds an ordinary CLI confirmation to the actual %s even when counts are unchanged',async field=>{
 const f=await setup('waiting');
 const {preview}=await f.cli('maintenance-preview','core');
 expect(preview).toMatchObject({level:'L4',role:'host',mode:'ordinary',busy:1,managed:1,scopeCount:1,tasks:1,held:1,
  waitingLimitMs:4000,fingerprint:expect.stringMatching(/^[a-f0-9]{64}$/),expiresAt:expect.any(Number)});
 expect(JSON.stringify(preview)).not.toContain(f.work.turns);
 f.work[field]=sha256('replacement');
 expect((await f.cli('maintenance','core',f.planSha256,f.id,preview.fingerprint,String(preview.expiresAt),'--confirm')).ok).toBe(true);
 await expect.poll(f.result).toMatchObject({phase:'failed',reason:'preview_changed'});
 expect((await f.result()).forceAuthorized).not.toBe(true);
 expect(f.changes).toEqual([]);
 expect(f.gate.read()?.phase).toBe('ready');
 expect(f.work.calls).not.toContain('interrupt-managed');
});

it.each(['ordinary','force','legacy','uncertain'])('refuses a non-drainable queue before freezing admission (%s)',async mode=>{
 const f=await setup('force');
 f.work.pending=1;
 if(mode==='uncertain')f.work.unknown=1;
 const reason=mode==='uncertain'?'unknown_delivery':'pending_queue';
 const {preview:p}=await f.cli('maintenance-preview','core');
 expect(p).toMatchObject({pending:1,reason,forceAvailable:false});
 const reply=mode==='legacy'?await f.activate():await f.cli('maintenance','core',f.planSha256,f.id,
  p.fingerprint,String(p.expiresAt),...(mode==='force'?['--interrupt']:[]),'--confirm');
 expect(reply.ok).toBe(true);
 await expect.poll(f.result).toMatchObject({operationId:f.id,phase:'failed',activation:'cancelled',reason});
 expect(f.gate.read()).toMatchObject({phase:'ready',generation:1});
 expect(f.work.calls).not.toContain('interrupt-managed');
 expect(f.changes).toEqual([]);
});

it('releases the admission gate if a pending row appears during an ordinary wait',async()=>{
 const f=await setup('force-web');
 const {preview:p}=await f.webRequest({action:'maintenance-preview',key:'core'});
 const read=async()=>(await f.webRequest({action:'result',operationId:f.id})).operation;
 await f.webRequest({action:'maintenance',operationId:f.id,key:'core',planSha256:f.planSha256,
  fingerprint:p.fingerprint,expiresAt:p.expiresAt,confirmed:true});
 await expect.poll(read).toMatchObject({phase:'running',step:'task-wait',work:{busy:1,held:1}});
 await expect.poll(()=>f.gate.blocked()).toBe(true);
 f.work.pending=1;
 await expect.poll(read,{timeout:1800}).toMatchObject({phase:'failed',reason:'pending_queue',activation:'cancelled'});
 expect(f.gate.blocked()).toBe(false);
 expect(f.work.calls).not.toContain('interrupt-managed');
 expect(f.changes).toEqual([]);
});

it('keeps admission closed while a delegated ordinary job waits, then restores the original held queue',async()=>{
 const f=await setup('web');
 const {preview}=await f.webRequest({action:'maintenance-preview',key:'core'});
 expect(preview).toMatchObject({mode:'ordinary',busy:1,held:1});
 const request={action:'maintenance',key:'core',operationId:f.id,planSha256:f.planSha256,confirmed:true};
 expect((await f.webRequest(request)).ok).toBe(false);
 const pinned={...request,fingerprint:preview.fingerprint,expiresAt:preview.expiresAt};
 expect((await f.webRequest({...pinned,mode:'force'})).ok).toBe(false);
 expect((await f.webRequest(pinned)).ok).toBe(true);
 const result=async()=>(await f.webRequest({action:'result',operationId:f.id})).operation;
 await expect.poll(result).toMatchObject({phase:'running',channel:'web',step:'task-wait',work:{busy:1,held:1}});
 expect(f.gate.blocked()).toBe(true);
 expect(f.changes).toEqual([]);
 f.work.busy=0;
 f.work.turns=sha256('finished');
 await expect.poll(result).toMatchObject({phase:'succeeded',mode:'ordinary',work:{busy:0,held:1},waitMs:expect.any(Number),
  healthMs:expect.any(Number),downtimeMs:expect.any(Number),rollbackMs:null});
 expect((await f.webRequest(pinned)).operation.phase).toBe('succeeded');
 expect(f.changes).toEqual(['stop-1','start-2']);
 expect(f.work.calls).not.toContain('interrupt-managed');
});

it('confirms one bounded interruption in the initial CLI decision for the exact preview and scope',async()=>{
 const f=await setup('force');
 const {preview}=await f.cli('maintenance-preview','core');
 expect(preview.forceAvailable).toBe(true);
 const send=()=>f.cli('maintenance','core',f.planSha256,f.id,preview.fingerprint,String(preview.expiresAt),'--interrupt','--confirm');
 expect((await send()).ok).toBe(true);
 await expect.poll(f.result,{timeout:3500}).toMatchObject({phase:'succeeded',mode:'force',forceAuthorized:true,
  saved:sha256('durable'),cancelMs:expect.any(Number),exitMs:expect.any(Number),exitConfirmed:true});
 expect((await send()).operation.phase).toBe('succeeded');
 expect(f.work.calls.filter(x=>x==='interrupt-managed')).toHaveLength(1);
 expect(f.changes).toEqual(['stop-1','start-2']);
});

it('an authorized Web operator can upgrade only the original waiting job and cohort',async()=>{
 const f=await setup('force-web');
 const {preview:p}=await f.webRequest({action:'maintenance-preview',key:'core'});
 expect(p.forceAvailable).toBe(true);
 const request={action:'maintenance',operationId:f.id,key:p.key,planSha256:p.planSha256,
  fingerprint:p.fingerprint,expiresAt:p.expiresAt,confirmed:true};
 const get=async()=>(await f.webRequest({action:'result',operationId:f.id})).operation;
 expect((await f.webRequest(request)).ok).toBe(true);
 await expect.poll(get).toMatchObject({phase:'running',work:{busy:1},forceAvailable:true});
 const upgrade={action:'force',operationId:f.id,fingerprint:p.fingerprint,confirmed:true};
 expect((await f.webRequest({...upgrade,operationId:randomUUID()})).ok).toBe(false);
 expect((await f.webRequest({...upgrade,fingerprint:sha256('bad')})).ok).toBe(false);
 expect(f.work.calls).not.toContain('interrupt-managed');
 expect((await f.webRequest(upgrade)).ok).toBe(true);
 await expect.poll(get,{timeout:3200}).toMatchObject({phase:'succeeded',mode:'force',exitConfirmed:true});
 expect(f.work.calls.filter(x=>x==='interrupt-managed')).toHaveLength(1);
});

it('leaves an uncovered account untouched even with an explicit interrupt request',async()=>{
 const f=await setup('force-other');
 const {preview:p}=await f.cli('maintenance-preview','core');
 expect(p.forceAvailable).toBe(false);
 await f.cli('maintenance','core',f.planSha256,f.id,p.fingerprint,String(p.expiresAt),'--interrupt','--confirm');
 await expect.poll(f.result).toMatchObject({phase:'failed',reason:'preview_changed'});
 expect((await f.result()).forceAuthorized).not.toBe(true);
 expect(f.work.calls).not.toContain('interrupt-managed');
 expect(f.changes).toHaveLength(0);
});

it('keeps a lost cancellation acknowledgement fenced without stopping or replaying',async()=>{
 const f=await setup('force-lost');
 const {preview:p}=await f.cli('maintenance-preview','core');
 const post=()=>f.cli('maintenance','core',f.planSha256,f.id,p.fingerprint,String(p.expiresAt),'--interrupt','--confirm');
 expect((await post()).ok).toBe(true);
 await expect.poll(f.result).toMatchObject({phase:'unknown',operationId:f.id});
 expect(f.gate.blocked()).toBe(true);
 expect((await post()).operation.phase).toBe('unknown');
 expect(f.work.calls.filter(x=>x==='interrupt-managed')).toHaveLength(1);
 expect(f.changes).toHaveLength(0);
});

it('requires a current explicit Web force permission as well as a matching maintenance actor',async()=>{
 const f=await setup('force-web');
 const {preview:p}=await f.webRequest({action:'maintenance-preview',key:'core'});
 const req={action:'maintenance',key:'core',mode:'force',fingerprint:p.fingerprint,
  expiresAt:p.expiresAt,confirmed:true,operationId:f.id,planSha256:f.planSha256};
 f.config.operators[0].webPermissions=['maintenance','maintenance-preview'];
 await f.save();
 expect(await f.webRequest(req)).toMatchObject({ok:false,error:'forbidden'});
 expect(f.work.calls).not.toContain('interrupt-managed');
 expect(f.changes).toHaveLength(0);
});

it('closes a stalled cancellation at the original deadline and keeps its saved intent',async()=>{
 const f=await setup('force-timeout');
 const {preview:p}=await f.cli('maintenance-preview','core');
 const reply=await f.cli('maintenance','core',f.planSha256,f.id,p.fingerprint,String(p.expiresAt),'--interrupt','--confirm');
 expect(reply.ok).toBe(true);
 await expect.poll(f.result,{timeout:2300}).toMatchObject({operationId:f.id,phase:'unknown',reason:'deadline',
  cancelMs:expect.any(Number),forceAuthorized:true,interruptGeneration:expect.any(Number)});
 expect(f.changes).toHaveLength(0);
 expect(f.gate.blocked()).toBe(true);
});

it('rechecks force authorization after polling the pinned role immediately before cancellation',async()=>{
 const f=await setup('force-revoked');
 const {preview:p}=await f.cli('maintenance-preview','core');
 await f.cli('maintenance','core',f.planSha256,f.id,p.fingerprint,String(p.expiresAt),'--interrupt','--confirm');
 await expect.poll(async()=>['failed','unknown'].includes((await f.result()).phase)).toBe(true);
 expect(f.work.calls).not.toContain('interrupt-managed');
 expect(f.changes).toHaveLength(0);
});

it.each(['force-ack','force-ack-other','force-ack-issued'])('uses only the pinned live owner to resolve a lost abort reply (%s)',async fault=>{
 const f=await setup(fault);
 const {preview:p}=await f.cli('maintenance-preview','core');
 const send=()=>f.cli('maintenance','core',f.planSha256,f.id,p.fingerprint,String(p.expiresAt),'--interrupt','--confirm');
 expect((await send()).ok).toBe(true);
 const succeeded=fault==='force-ack';
 await expect.poll(f.result,{timeout:2500}).toMatchObject(succeeded?
  {phase:'succeeded',continuity:'verified',saved:sha256('durable'),cancelStatus:'reconciled',exitConfirmed:true}:
  {phase:'unknown',operationId:f.id});
 expect((await send()).operation.phase).toBe(succeeded?'succeeded':'unknown');
 expect(f.work.calls.filter(call=>call==='interrupt-managed')).toHaveLength(1);
 expect(f.changes).toEqual(succeeded?['stop-1','start-2']:[]);
});

it('recovers a CLI interruption through Web after controller restart without revealing or replaying the operation',async()=>{
 const f=await setup('force-ack-delayed');
 const {preview:p}=await f.cli('maintenance-preview','core');
 await f.cli('maintenance','core',f.planSha256,f.id,p.fingerprint,String(p.expiresAt),'--interrupt','--confirm');
 await expect.poll(()=>f.gate.read()?.phase).toBe('blocked');
 await f.reconnect();
 const read=(actor:string)=>supervisorIntent({socketPath:f.config.socketPath,serviceUid:uid},actor,
  {action:'result',operationId:f.id});
 const before=f.work.calls.length;
 expect(await read('id:43')).toEqual({ok:false,error:'not_found'});
 expect(f.work.calls).toHaveLength(before);
 const receipt={channel:'cli',phase:'unknown',cancelStatus:'reconciled',exitConfirmed:false,
  saved:sha256('durable'),operationId:f.id};
 expect(await read('id:42')).toMatchObject({ok:true,operation:receipt});
 expect(await f.result()).toMatchObject(receipt);
 expect(await read('id:43')).toEqual({ok:false,error:'not_found'});
 expect(f.work.calls.filter(call=>call==='interrupt-managed')).toHaveLength(1);
 expect(f.changes).toHaveLength(0);
 expect(f.gate.blocked()).toBe(true);
});

it('never signs off the new writer if the persisted task or native binding changed',async()=>{
 const f=await setup('force-drift');
 const {preview:p}=await f.cli('maintenance-preview','core');
 await f.cli('maintenance','core',f.planSha256,f.id,p.fingerprint,String(p.expiresAt),'--interrupt','--confirm');
 await expect.poll(f.result).toMatchObject({phase:'unknown',operationId:f.id,exitConfirmed:true});
 expect((await f.result()).continuity).not.toBe('verified');
 expect(f.work.calls.filter(action=>action==='interrupt-managed')).toHaveLength(1);
 expect(f.gate.blocked()).toBe(true);
});
