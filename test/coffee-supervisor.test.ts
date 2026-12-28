import {randomUUID} from 'node:crypto';
import {chmod,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {openSupervisor} from '../scripts/lib/supervisor.mjs';
import {supervisorCli,supervisorRequest} from '../scripts/lib/supervisor-client.mjs';

const uid=process.getuid?.()??0,commit='a'.repeat(40);
const linux=it.skipIf(process.platform!=='linux');
let root:string,daemon:{close:()=>Promise<void>}|undefined;
afterEach(async()=>{
 await daemon?.close();daemon=undefined;
 if(root)await rm(root,{recursive:true,force:true});
});

async function site(){
 root=await mkdtemp(join(tmpdir(),'sv-'));
 const configPath=join(root,'site.json'),socketPath=join(root,'control.sock'),stateDir=join(root,'jobs');
 await mkdir(stateDir,{mode:0o700});
 const operators=[{uid,actor:'id:42',permissions:['status','restart']}];
 const config={socketPath,stateDir,operators,agentUids:[uid+1],
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},deadlineMs:3000,
  roles:{host:{unit:'pi-coffee-host.service',port:8790,commit},web:{unit:'pi-coffee-web.service',port:3000,commit}}};
 const save=()=>writeFile(configPath,JSON.stringify(config),{mode:0o600});
 await save();
 const cli=(...args:string[])=>supervisorCli(args,socketPath,uid);
 const request=(input:unknown)=>supervisorRequest(socketPath,input,uid);
 return {config,save,configPath,cli,request};
}

linux('an OS operator can query the independent CLI while both application roles are down',async()=>{
 const {cli,configPath}=await site();
 const offline={state:'inactive',instanceId:null,commit:null,healthy:false};
 const service={inspect:async()=>({host:offline,web:offline})};
 daemon=await openSupervisor({configPath,service});
 expect(await cli('status')).toMatchObject({ok:true,busy:false,actualRoles:{host:offline,web:offline}});
 await expect(openSupervisor({configPath,service})).rejects.toThrow();
 expect((await cli('status')).ok).toBe(true);
 const unit=await readFile('deploy/supervisor/pi-coffee-supervisor.service','utf8');
 expect(unit).toContain('ExecStart=/usr/bin/node /opt/pi-coffee-supervisor/scripts/coffee-supervisor.mjs');
 expect(unit).not.toMatch(/(?:BindsTo|PartOf|Requires)=.*(?:host|web)/);
});

linux('a reconnect and lost reply recover one restart by ID, never by replaying the command',async()=>{
 const {cli,configPath,request}=await site();
 const changes:string[]=[];
 const roles:any={host:{state:'inactive',instanceId:null},web:{state:'inactive',instanceId:null}};
 const service={
  inspect:async()=>structuredClone(roles),
  change:async(role:string,verb:string)=>{
   changes.push(verb+'-'+role);
   roles[role]={state:'active',instanceId:randomUUID(),commit,healthy:true};
  },
  verify:async()=>({identity:true,workspace:true,release:true}),
 };
 daemon=await openSupervisor({configPath,service});
 const id=randomUUID();
 expect(await cli('restart','both',id,'--confirm')).toMatchObject({ok:true,operation:{operationId:id,phase:'accepted'}});
 await expect.poll(async()=>(await cli('result',id)).operation?.phase).toBe('succeeded');
 await daemon!.close();
 daemon=await openSupervisor({configPath,service});
 expect(await cli('restart','both',id,'--confirm')).toMatchObject({ok:true,operation:{phase:'succeeded',actualRoles:roles}});
 expect(await request({action:'restart',scope:'web',confirmed:true,operationId:id})).toMatchObject({ok:false,error:'conflict'});
 expect(changes).toEqual(['start-web','start-host']);
});

linux('operator policy is live, history is private and no request can select a unit or supply an identity',async()=>{
 const {cli,request,configPath,config,save}=await site();
 daemon=await openSupervisor({configPath,service:{inspect:async()=>({})}});
 const id=randomUUID();
 const restart={action:'restart',scope:'web',operationId:id,confirmed:true};
 for(const extra of [{actor:'id:42'},{unit:'other.service'},{scope:'other'},{confirmed:false},{url:'http://example.invalid'}])
  expect(await request({...restart,...extra})).toMatchObject({ok:false});
 config.operators[0].permissions=['status'];
 await save();
 expect(await request(restart)).toEqual({ok:false,error:'forbidden'});
 expect((await cli('status')).ok).toBe(true);
 config.agentUids.push(uid);
 await save();
 expect((await cli('status')).ok).toBe(false);
 config.agentUids.pop();
 await save();
 await chmod(configPath,0o644);
 expect((await cli('status')).ok).toBe(false);
});

linux('liveness alone cannot verify workspace recovery, and an active Host cannot be stopped without a drain',async()=>{
 const {cli,configPath}=await site(),changes:string[]=[];
 const live={state:'active',commit,healthy:true,instanceId:randomUUID()};
 const service={
  inspect:async()=>({host:live,web:{...live,instanceId:changes.length?'new':'old'}}),
  change:async(role:string)=>{changes.push(role);},
  verify:async()=>({identity:true,release:true,workspace:false}),
 };
 daemon=await openSupervisor({configPath,service});
 for(const [role,reason] of [['host','host_drain_required'],['web','workspace_unverified']]){
  const id=randomUUID();
  await cli('restart',role,id,'--confirm');
  await expect.poll(async()=>(await cli('result',id)).operation?.reason).toBe(reason);
  expect((await cli('result',id)).operation.phase).toBe('failed');
 }
 expect(changes).toEqual(['web']);
});

linux('uses the fixed system manager command and fails closed on stale package registration',async()=>{
 const {cli,configPath}=await site(),commands:string[][]=[];
 const {systemdRecovery}=await import('../scripts/lib/supervisor-systemd.mjs');
 await writeFile(join(root,'release.json'),JSON.stringify({sourceCommit:'b'.repeat(40)}));
 const service=systemdRecovery(async(args:string[])=>{
  commands.push(args);
  return 'Id='+args.at(-1)+'\nActiveState=inactive\nLoadState=loaded\nNeedDaemonReload=no\nMainPID=0\nWorkingDirectory='+root;
 });
 daemon=await openSupervisor({configPath,service});
 const id=randomUUID();
 await cli('restart','both',id,'--confirm');
 await expect.poll(async()=>(await cli('result',id)).operation.reason).toBe('role_unverified');
 expect(commands.length).toBeGreaterThan(0);
 expect(commands.every(args=>args.includes('show'))).toBe(true);
});

linux('changing operator between admission and mutation revokes the queued action and hides its receipt',async()=>{
 const {cli,configPath,config,save}=await site(),changes:string[]=[];
 const offline={state:'inactive',instanceId:null};
 let unlock:()=>void=()=>{};
 const gate=new Promise<void>(done=>{unlock=done;});
 const service={inspect:async()=>{await gate;return {host:offline,web:offline};},
  change:async(role:string)=>{changes.push(role);}};
 daemon=await openSupervisor({configPath,service});
 const id=randomUUID();
 expect((await cli('restart','web',id,'--confirm')).ok).toBe(true);
 config.operators[0].actor='id:43';
 await save();
 unlock();
 await expect.poll(async()=>(await cli('status')).busy).toBe(false);
 expect(await cli('result',id)).toEqual({ok:false,error:'not_found'});
 config.operators[0].actor='id:42';
 await save();
 expect((await cli('result',id)).operation).toMatchObject({phase:'failed',reason:'authorization_changed'});
 expect(changes).toEqual([]);
});

linux('an ambiguous manager timeout blocks another restart across a daemon restart',async()=>{
 const {cli,configPath}=await site(),changes:string[]=[];
 const service={inspect:async()=>({web:{state:'inactive',instanceId:null}}),
  change:async(role:string)=>{changes.push(role);throw Error('deadline');}};
 daemon=await openSupervisor({configPath,service});
 const id=randomUUID();
 await cli('restart','web',id,'--confirm');
 await expect.poll(async()=>(await cli('result',id)).operation.phase).toBe('unknown');
 await daemon!.close();
 daemon=await openSupervisor({configPath,service});
 expect((await cli('result',id)).operation).toMatchObject({phase:'unknown',reason:'deadline',step:'start-web'});
 expect(await cli('restart','web',randomUUID(),'--confirm')).toEqual({ok:false,error:'busy'});
 expect(changes).toEqual(['web']);
});

linux('SV-28 accepts only a live pair, restores both roles on boot, ignores planned stops and bounds crashes across controller restarts',async()=>{
 const {cli,configPath,config,save,request}=await site();
 const approval=join(root,'accepted.json');
 const policy={operatorUid:uid,approval,enabled:false,desired:{host:'running',web:'running'},intervalMs:250,maxCrashes:1};
 Object.assign(config,{bootstrap:policy});
 config.operators[0].permissions.push('accept-local','recover-local');
 await save();
 const active=()=>({state:'active',instanceId:randomUUID(),commit,healthy:true,registration:'f'.repeat(64)});
 const stopped=(state='inactive')=>({state,instanceId:null,healthy:false,registration:'f'.repeat(64)});
 const roles:any={host:active(),web:active()},changes:string[]=[];
 let workspace=false;
 const service={
  inspect:async()=>structuredClone(roles),
  change:async(role:string,verb:string)=>{changes.push(verb+'-'+role);roles[role]=active();},
  verify:async()=>({identity:true,workspace,release:true}),
  startup:async()=>({proof:'a'.repeat(64),combination:'c'.repeat(64),generation:3,commit,group:null,groupView:null}),
 };
 daemon=await openSupervisor({configPath,service});
 expect((await request({action:'recover-local',operationId:randomUUID()})).ok).toBe(false);
 for(const phase of ['failed','succeeded']){
  const id=randomUUID();
  expect((await cli('accept-local',id,'--confirm')).ok).toBe(true);
  await expect.poll(async()=>(await cli('result',id)).operation.phase).toBe(phase);
  workspace=true;
 }
 await daemon.close();policy.enabled=true;await save();
 roles.host=stopped();roles.web=stopped();
 daemon=await openSupervisor({configPath,service});
 await expect.poll(async()=>(await cli('status')).operation).toMatchObject({action:'recover-local',phase:'succeeded',trigger:'boot'});
 expect(changes).toEqual(['start-web','start-host']);
 await daemon.close();roles.host=stopped();roles.web=stopped('failed');
 daemon=await openSupervisor({configPath,service});
 await expect.poll(async()=>(await cli('status')).operation).toMatchObject({trigger:'crash',phase:'failed',reason:'partial_recovery'});
 expect(changes).toEqual(['start-web','start-host','start-web']);
 roles.web=stopped('failed');
 await expect.poll(async()=>(await cli('status')).operation.reason).toBe('crash_limit');
 expect(changes).toEqual(['start-web','start-host','start-web']);
});

linux('SV-32 missing acceptance blocks automatic boot and remains queryable after a restart',async()=>{
 const {cli,configPath,config,save}=await site();
 Object.assign(config,{bootstrap:{operatorUid:uid,approval:join(root,'absent.json'),enabled:true,
  desired:{host:'running',web:'running'},intervalMs:250,maxCrashes:2}});
 config.operators[0].permissions.push('recover-local');
 await save();
 const changes:string[]=[];
 const offline={state:'inactive',instanceId:null,healthy:false,registration:'f'.repeat(64)};
 const service={inspect:async()=>({web:offline,host:offline}),change:async(role:string)=>changes.push(role)};
 daemon=await openSupervisor({configPath,service});
 await expect.poll(async()=>(await cli('status')).operation).toMatchObject({reason:'startup_proof_missing',phase:'failed'});
 const {operationId}= (await cli('status')).operation;
 await daemon.close();
 daemon=await openSupervisor({configPath,service});
 expect((await cli('result',operationId)).operation.reason).toBe('startup_proof_missing');
 expect(changes).toEqual([]);
});

linux('SV-28 only the new systemd Host process can complete the crash handoff challenge',async()=>{
 const {systemdRecovery}=await import('../scripts/lib/supervisor-systemd.mjs');
 const {config}=await site();
 const instanceId='b'.repeat(32),role=config.roles.host;
 const service=systemdRecovery(async()=>
  'Id='+role.unit+'\nMainPID=345\nInvocationID='+instanceId+'\nActiveState=activating\nKillMode=control-group\nRestart=no');
 expect(await service.confirmStart(config,345,instanceId,Date.now()+2000)).toBe(true);
 expect(await service.confirmStart(config,456,instanceId,Date.now()+2000)).toBe(false);
 expect(await service.confirmStart(config,345,'c'.repeat(32),Date.now()+2000)).toBe(false);
});

linux('explains a failed operation by ID without exposing driver errors or inventing zeroes',async()=>{
 const {cli,configPath}=await site();
 daemon=await openSupervisor({configPath,service:{inspect:async()=>{throw Error('model-secret-test')}}});
 const id=randomUUID();
 await cli('restart','both',id,'--confirm');
 await expect.poll(async()=>(await cli('result',id)).operation?.phase).toBe('failed');
 const report=await cli('diagnose',id);
 expect(report.summary).toMatchObject({operationId:id,phase:'failed',reason:'observation_failed',
  lastStep:'inspect',modelCalls:null,downtimeMs:null,duplicateWork:null});
 expect(report.summary.durations.inspect).toBeGreaterThanOrEqual(0);
 expect(report.summary.next).toBeTruthy();
 expect(JSON.stringify(report)).not.toContain('model-secret-test');
 expect((await cli('diagnose',randomUUID())).ok).toBe(false);
});

linux('an unreadable site decision keeps status available and refuses changes without replacing the evidence',async()=>{
 const {cli,configPath,config}=await site();
 const path=join(config.stateDir,'active.json');
 await writeFile(path,'{incomplete', {mode:0o600});
 daemon=await openSupervisor({configPath,service:{inspect:async()=>({})}});
 expect(await cli('status')).toMatchObject({ok:true,busy:true,readOnly:true});
 expect(await cli('restart','web',randomUUID(),'--confirm')).toEqual({ok:false,error:'busy'});
 expect(await readFile(path,'utf8')).toBe('{incomplete');
});

async function maintainedSite(){
 const f=await site();
 const {MaintenanceGate}=await import('../src/shared/maintenance.js');
 const file=join(root,'maintenance.json'),gate=new MaintenanceGate(file);
 const now=Date.now();
 gate.publish({scope:'host',phase:'ready',operationId:'first',generation:1,observedAt:now,deadline:now});
 Object.assign(f.config,{maintenance:{file}});
 f.config.operators[0].permissions.push('force');
 await f.save();
 const live=()=>({state:'active',healthy:true,instanceId:randomUUID(),pid:44,commit});
 const roles:any={host:live(),web:live()};
 const changes:string[]=[];
 const state={devices:false,busy:1,writes:false,turns:'a'.repeat(64),scopes:2,tasks:3,
  queues:{pending:0,unknown:0,held:1,digest:'b'.repeat(64)}};
 const service={
  inspect:async()=>structuredClone(roles),
  maintenance:async(input:any)=>{
   const current=gate.read()!;
   if(input.action==='interrupt-managed'){
    expect(current.phase).toBe('interrupting');
    expect(input.expectedGeneration).toBe(current.generation);
    expect(input.expectedTurns).toBe(state.turns);
    changes.push('interrupt');state.busy=0;
   }
   return {...structuredClone(state),generation:current.generation,operationId:current.operationId};
  },
  retiredHost:async()=>roles.host.state==='inactive',
  change:async(name:string,verb:string)=>{
   changes.push(verb+'-'+name);
   roles[name]=verb==='stop'?{state:'inactive',instanceId:null}:live();
  },
  verify:async()=>({identity:true,release:true,workspace:true}),
 };
 daemon=await openSupervisor({configPath:f.configPath,service});
 return {...f,gate,service,changes,state,roles};
}
linux('SV-26 upgrades the original ordinary maintenance request only, and rechecks the frozen queues before stopping',async()=>{
 const {cli,gate,changes}=await maintainedSite(),id=randomUUID();
 await cli('restart','host',id,'--confirm');
 await expect.poll(()=>gate.read()?.phase).toBe('preflight');
 expect(changes).toEqual([]);
 expect((await cli('force',randomUUID(),'--confirm')).ok).toBe(false);
 expect((await cli('force',id,'--confirm')).ok).toBe(true);
 await expect.poll(async()=>(await cli('result',id)).operation.phase).toBe('succeeded');
 expect(changes).toEqual(['interrupt','stop-host','start-host']);
 expect(gate.read()).toMatchObject({operationId:id,phase:'complete',outcome:'success'});
 expect((await cli('force',id,'--confirm')).ok).toBe(false);
});
linux('SV-25 drains naturally without interrupting or replacing paused drafts',async()=>{
 const {cli,gate,changes,state}=await maintainedSite(),id=randomUUID();
 await cli('restart','host',id,'--confirm');
 await expect.poll(()=>gate.read()?.phase).toBe('preflight');
 state.busy=0;
 await expect.poll(async()=>(await cli('result',id)).operation.phase).toBe('succeeded');
 expect(changes).toEqual(['stop-host','start-host']);
 expect(state.queues.held).toBe(1);
});
linux.each(['devices','queues','writes','revoked'])('SV-15 never stops a live Host if %s changes under freeze',async fault=>{
 const {cli,gate,changes,state,service,config,save}=await maintainedSite(),id=randomUUID();
 const inspect=service.maintenance;
 service.maintenance=async input=>{
  if(gate.read()?.phase==='interrupting'){
   if(fault==='devices')state.devices=true;
   if(fault==='queues')state.queues.digest='c'.repeat(64);
   if(fault==='writes')state.writes=true;
   if(fault==='revoked'){config.operators[0].permissions=['status'];await save();}
  }
  return inspect(input);
 };
 await cli('restart','both',id,'--confirm');
 await expect.poll(async()=>(await cli('result',id)).operation.phase).toBe('failed');
 expect(changes).toEqual([]);
 expect(gate.read()?.outcome).toBe('cancelled');
});

linux('SV-42 confirmed two-role restart restores Web independently when Host startup fails',async()=>{
 const {cli,changes,roles,service}=await maintainedSite(),id=randomUUID();
 const change=service.change;
 service.change=async(name,verb)=>{
  await change(name,verb);
  if(name==='host'&&verb==='start')roles.host={state:'failed',instanceId:null,healthy:false};
 };
 await cli('restart','both',id,'--confirm');
 await expect.poll(async()=>(await cli('result',id)).operation.phase).toBe('unknown');
 expect(changes).toEqual(['interrupt','stop-host','restart-web','start-host']);
 expect((await cli('result',id)).operation.actualRoles).toMatchObject({web:{healthy:true},host:{state:'failed'}});
});

linux('a listening but excluded emergency build is not a usable restart selection',async()=>{
 const {configPath,config,save,cli}=await site(),changes:string[]=[];
 Object.assign(config,{requiredPatch:{host:{excluded:[commit],approved:[]}}});
 await save();
 const offline={state:'inactive',healthy:false,instanceId:null};
 daemon=await openSupervisor({configPath,service:{inspect:async()=>({host:offline,web:offline}),
  change:async(role:string)=>{changes.push(role);}}});
 const id=randomUUID();
 await cli('restart','host',id,'--confirm');
 await expect.poll(async()=>(await cli('result',id)).operation?.reason).toBe('patch_required');
 expect(changes).toEqual([]);
 expect((await cli('status')).patchRequired).toEqual(['host']);
});

linux('observation and exit preserve original receipts and prevent dual ownership including after daemon restart',async()=>{
 const {config,configPath,save,cli}=await site(),actions:string[]=[];
 const policy={mode:'observe',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true};
 Object.assign(config,{handover:policy});
 await save();
 const service={inspect:async()=>({host:{state:'inactive'},web:{state:'inactive'}}),
  change:async(role:string)=>{actions.push(role);throw Error('unavailable');}};
 daemon=await openSupervisor({configPath,service});
 const id=randomUUID();
 expect((await cli('status')).control).toBe('observe');
 expect(await cli('restart','both',id,'--confirm')).toMatchObject({ok:false,error:'handover_required'});
 policy.mode='managed';policy.legacyJobs=1;await save();
 expect((await cli('restart','both',id,'--confirm')).ok).toBe(false);
 policy.legacyJobs=0;policy.writerOwners=2;await save();
 expect((await cli('restart','both',id,'--confirm')).ok).toBe(false);
 policy.writerOwners=1;policy.legacyDisabled=false;await save();
 expect((await cli('restart','both',id,'--confirm')).ok).toBe(false);
 expect(actions).toEqual([]);
 policy.legacyDisabled=true;await save();
 expect((await cli('restart','both',id,'--confirm')).ok).toBe(true);
 await expect.poll(async()=>(await cli('result',id)).operation.phase).toBe('unknown');
 policy.mode='retiring';await save();
 await daemon!.close();daemon=await openSupervisor({configPath,service});
 expect(await cli('status')).toMatchObject({busy:true,control:'retiring',canRelease:false});
 expect((await cli('result',id)).operation.phase).toBe('unknown');
 expect((await cli('restart','both',randomUUID(),'--confirm')).ok).toBe(false);
 expect(actions).toEqual(['web']);
});

linux('recognizes full package inventories beyond 64 KiB without relaxing unit ownership',async()=>{
 const {config,configPath,cli}=await site();
 const {systemdRecovery}=await import('../scripts/lib/supervisor-systemd.mjs');
 const runtime=Object.fromEntries(Array.from({length:2048},(_,i)=>['src/entry-'+i+'.js','a'.repeat(64)]));
 await writeFile(join(root,'release.json'),JSON.stringify({version:'2.0.8',sourceCommit:commit,runtime}),{mode:0o600});
 const service=systemdRecovery(async(args:string[])=>'Id='+args.at(-1)+'\nActiveState=inactive\nLoadState=loaded\nNeedDaemonReload=no\nMainPID=0\nWorkingDirectory='+root);
 daemon=await openSupervisor({configPath,service});
 expect((await cli('status')).actualRoles.host.state).toBe('inactive');
 await chmod(join(root,'release.json'),0o620);
 expect((await cli('status')).actualRoles.host.state).toBe('unknown');
 expect(config.roles.host.commit).toBe(commit);
});
linux('refuses a shared systemd identity for Host and delegated Web operations',async()=>{
 const {config,save,configPath}=await site();
 Object.assign(config,{webUid:uid+2});
 for(const role of Object.values(config.roles))Object.assign(role,{uid:uid+2});
 await save();
 await expect(openSupervisor({configPath})).rejects.toThrow('unsafe_role_peer');
});

linux('SV-31 an interrupted inspection releases the operation without executing its restart',async()=>{
 const {config,configPath,cli}=await site(),id=randomUUID(),changes:string[]=[];
 const offline={state:'inactive',instanceId:null,commit:null,healthy:false};
 let release!:()=>void,entered!:()=>void;
 const inspecting=new Promise<void>(done=>{entered=done;}),wait=new Promise<void>(done=>{release=done;});
 const service={
  inspect:async()=>{entered();await wait;throw Error('controller stopped');},
  change:async(role:string)=>{changes.push(role);},
 };
 daemon=await openSupervisor({configPath,service});
 const journal=join(config.stateDir,'active.json');
 let interrupted:Buffer;
 try{
  expect((await cli('restart','both',id,'--confirm')).ok).toBe(true);
  await inspecting;
  interrupted=await readFile(journal);
 }finally{release();}
 await daemon.close();
 // Reopen the exact durable image at the simulated process boundary.
 await writeFile(journal,interrupted);
 daemon=await openSupervisor({configPath,service:{...service,inspect:async()=>({host:offline,web:offline})}});
 expect((await cli('result',id)).operation).toMatchObject({phase:'failed',reason:'interrupted_attempt'});
 expect((await cli('status')).busy).toBe(false);
 expect((await cli('restart','both',id,'--confirm')).operation.phase).toBe('failed');
 expect(changes).toEqual([]);
});

linux('SV-31 reconciles a lost final restart acknowledgement only for the original verified pair',async()=>{
 const {config,configPath,cli,save}=await site(),id=randomUUID(),changes:string[]=[];
 const live=()=>({state:'active',instanceId:randomUUID(),healthy:true,commit});
 const old=live(),roles:any={web:old,host:{state:'inactive',instanceId:null,healthy:false,commit:null}};
 let workspace=false,unstable=false;
 const service={
  inspect:async()=>structuredClone(roles),
  change:async(role:string,verb:string)=>{
   changes.push(verb+'-'+role);roles[role]=live();
   if(role==='host')throw Error('deadline');
  },
  verify:async()=>{
   if(unstable)roles.host=live();
   return {identity:true,release:true,workspace};
  },
 };
 daemon=await openSupervisor({configPath,service});
 await cli('restart','both',id,'--confirm');
 await expect.poll(async()=>(await cli('status')).operation.phase).toBe('unknown');
 await daemon.close();
 daemon=await openSupervisor({configPath,service});
 const pending=async()=>{
  expect((await cli('result',id)).operation.phase).toBe('unknown');
  expect((await cli('status')).busy).toBe(true);
 };
 await pending(); // liveness alone
 workspace=true;
 const fresh=roles.web;roles.web=old;
 await pending(); // the original Web was not replaced
 const startedHost=roles.host;
 roles.web=fresh;unstable=true;
 await pending(); // Host changed during the workspace probe
 unstable=false;roles.host=startedHost;
 config.roles.host.port++;await save();
 await pending(); // a new site registration cannot attest to this operation
 config.roles.host.port--;await save();
 const result=(await cli('result',id)).operation;
 expect(result).toMatchObject({phase:'succeeded',operationId:id,reconciled:true,actualRoles:roles,
  signals:{identity:true,release:true,workspace:true}});
 expect((await cli('status')).busy).toBe(false);
 expect((await cli('restart','both',id,'--confirm')).operation).toEqual(result);
 expect(changes).toEqual(['restart-web','start-host']);
});

linux('SV-28 reads back a boot with a lost final start receipt without reissuing either start',async()=>{
 const {config,configPath,save,cli}=await site();
 const policy={operatorUid:uid,approval:join(root,'accepted.json'),enabled:false,
  desired:{host:'running',web:'running'},intervalMs:250,maxCrashes:2};
 Object.assign(config,{bootstrap:policy});
 config.operators[0].permissions.push('accept-local','recover-local');
 await save();
 const registration='f'.repeat(64);
 const live=()=>({state:'active',registration,commit,healthy:true,instanceId:randomUUID()});
 const roles:any={host:live(),web:live()},changes:string[]=[];
 let generation=1;
 const service={
  inspect:async()=>structuredClone(roles),
  startup:async()=>({generation,proof:'a'.repeat(64),combination:'c'.repeat(64),commit,group:null,groupView:null}),
  verify:async()=>({identity:true,workspace:true,release:true}),
  change:async(role:string,verb:string)=>{
   changes.push(verb+'-'+role);roles[role]=live();
   if(role==='host')throw Error('deadline');
  },
 };
 daemon=await openSupervisor({configPath,service});
 const accept=randomUUID();
 await cli('accept-local',accept,'--confirm');
 await expect.poll(async()=>(await cli('result',accept)).operation.phase).toBe('succeeded');
 await daemon.close();
 policy.enabled=true;
 await save();
 roles.host=roles.web={state:'inactive',registration,instanceId:null,healthy:false,commit:null};
 daemon=await openSupervisor({configPath,service});
 await expect.poll(async()=>(await cli('status')).operation).toMatchObject({action:'recover-local',phase:'unknown'});
 const id=(await cli('status')).operation.operationId;
 await daemon.close();
 daemon=await openSupervisor({configPath,service});
 generation=2;
 expect((await cli('result',id)).operation.phase).toBe('unknown');
 generation=1;roles.web.registration='e'.repeat(64);
 expect((await cli('result',id)).operation.phase).toBe('unknown');
 expect((await cli('status')).busy).toBe(true);
 roles.web.registration=registration;
 expect((await cli('result',id)).operation).toMatchObject({phase:'succeeded',operationId:id,
  reconciled:true,generations:{host:1,web:1},actualRoles:roles});
 expect((await cli('status')).busy).toBe(false);
 await daemon.close();
 daemon=await openSupervisor({configPath,service});
 expect((await cli('result',id)).operation.phase).toBe('succeeded');
 expect(changes).toEqual(['start-web','start-host']);
});

linux.each(['inactive','failed','changed-registration','changed-host','wrong-startup'])(
 'SV-27 restores a signed offline Web before retiring the live Host (%s)',async fault=>{
 const {config,configPath,cli,save,service,changes,roles,gate}=await maintainedSite();
 await daemon!.close();
 const policy={operatorUid:uid,approval:join(root,'accepted.json'),enabled:false,
  desired:{host:'running',web:'running'},intervalMs:250,maxCrashes:2};
 Object.assign(config,{bootstrap:policy});
 config.operators[0].permissions.push('accept-local','recover-local');
 await save();
 const registration='f'.repeat(64),originalHost=roles.host.instanceId;
 roles.host.registration=roles.web.registration=registration;
 const local={
  ...service,
  startup:async(_:unknown,role:string)=>({
   generation:fault==='changed-host'&&role==='host'&&roles.web.state!=='active'||
    fault==='wrong-startup'&&role==='web'&&changes.length?2:1,
   proof:'a'.repeat(64),combination:'c'.repeat(64),commit,group:null,groupView:null}),
  change:async(role:string,verb:string)=>{
   await service.change(role,verb);
   roles[role].registration=registration;
  },
 };
 daemon=await openSupervisor({configPath,service:local});
 const accept=randomUUID(),id=randomUUID();
 await cli('accept-local',accept,'--confirm');
 await expect.poll(async()=>(await cli('result',accept)).operation.phase).toBe('succeeded');
 roles.web={state:fault==='failed'?'failed':'inactive',healthy:false,instanceId:null,commit:null,
  registration:fault==='changed-registration'?'e'.repeat(64):registration};
 await cli('restart','both',id,'--confirm');
 if(['inactive','failed'].includes(fault)){
  await expect.poll(async()=>(await cli('result',id)).operation.phase).toBe('succeeded');
  expect(changes).toEqual(['start-web','interrupt','stop-host','start-host']);
  expect(gate.read()).toMatchObject({phase:'complete',operationId:id,outcome:'success'});
  expect((await cli('result',id)).operation.actualRoles).toMatchObject(roles);
 }else{
  await expect.poll(async()=>(await cli('result',id)).operation.phase).toBe('failed');
  expect(changes).toEqual(fault==='wrong-startup'?['start-web']:[]);
  expect(roles.host.instanceId).toBe(originalHost);
  expect(gate.read()?.phase).toBe('ready');
 }
});

linux('SV-31 reads the original completed maintenance gate after losing the final restart receipt',async()=>{
 const {config,configPath,cli,changes,service,gate}=await maintainedSite(),id=randomUUID();
 const journal=join(config.stateDir,'active.json'),verify=service.verify;
 let interrupted:Buffer|undefined;
 service.verify=async()=>{
  interrupted=await readFile(journal);
  return verify();
 };
 await cli('restart','both',id,'--confirm');
 await expect.poll(async()=>(await cli('result',id)).operation.phase).toBe('succeeded');
 const completed=gate.read();
 expect(completed).toMatchObject({operationId:id,phase:'complete',outcome:'success'});
 await daemon!.close();
 await writeFile(journal,interrupted!);
 daemon=await openSupervisor({configPath,service});
 expect((await cli('result',id)).operation).toMatchObject({operationId:id,reconciled:true,phase:'succeeded'});
 expect((await cli('status')).busy).toBe(false);
 expect(gate.read()).toEqual(completed);
 expect(changes).toEqual(['interrupt','stop-host','restart-web','start-host']);
});

linux('SV-31 even two healthy roles cannot settle a restart interrupted before its second start',async()=>{
 const {configPath,cli}=await site(),id=randomUUID(),changes:string[]=[];
 const live=()=>({state:'active',instanceId:randomUUID(),healthy:true,commit});
 const offline={state:'inactive',instanceId:null,healthy:false,commit:null};
 const roles:any={host:offline,web:offline};
 const service={
  inspect:async()=>structuredClone(roles),
  change:async(role:string)=>{changes.push(role);roles[role]=live();throw Error('deadline');},
  verify:async()=>({identity:true,workspace:true,release:true}),
 };
 daemon=await openSupervisor({configPath,service});
 await cli('restart','both',id,'--confirm');
 await expect.poll(async()=>(await cli('status')).operation.phase).toBe('unknown');
 await daemon.close();
 roles.host=live(); // another owner started it
 daemon=await openSupervisor({configPath,service});
 expect((await cli('result',id)).operation.phase).toBe('unknown');
 expect((await cli('status')).busy).toBe(true);
 expect(changes).toEqual(['web']);
});

linux.each(['unchanged','published','replaced'])(
 'SV-31 distinguishes a restart before the first maintenance publication from an active freeze (%s)',async scenario=>{
 const {config,configPath,cli,service,roles,changes}=await maintainedSite(),id=randomUUID();
 const journal=join(config.stateDir,'active.json'),gate=join(root,'maintenance.json');
 const initial=await readFile(gate);
 let interrupted:Buffer|undefined,published:Buffer|undefined;
 service.maintenance=async()=>{
  // The initial wait checkpoint is identical just before and after the
  // first publication. Preserve both possible durable gate images.
  interrupted=await readFile(journal);
  published=await readFile(gate);
  throw Error('controller stopped');
 };
 await cli('restart','both',id,'--confirm');
 await expect.poll(async()=>(await cli('status')).operation.phase).toBe('failed');
 await daemon!.close();
 const snapshot=scenario==='published'?published!:initial;
 await writeFile(journal,interrupted!);
 await writeFile(gate,snapshot);
 if(scenario==='replaced')roles.host.instanceId=randomUUID();
 daemon=await openSupervisor({configPath,service});
 const expected=scenario==='unchanged'?'failed':'unknown';
 expect((await cli('result',id)).operation).toMatchObject({operationId:id,phase:expected,step:'task-wait'});
 expect((await cli('status')).busy).toBe(scenario!=='unchanged');
 expect((await cli('restart','both',id,'--confirm')).operation.phase).toBe(expected);
 expect(await readFile(gate)).toEqual(snapshot);
 expect(changes).toEqual([]);
});

linux.each(['unissued','issued'])(
 'SV-28 retains a boot opportunity only before the first start intent (%s)',async scenario=>{
 const {config,configPath,save,cli}=await site();
 const policy={operatorUid:uid,approval:join(root,'accepted.json'),enabled:false,
  desired:{host:'running',web:'running'},intervalMs:250,maxCrashes:1};
 Object.assign(config,{bootstrap:policy});
 config.operators[0].permissions.push('accept-local','recover-local');
 await save();
 const registration='f'.repeat(64),offline={state:'inactive',commit:null,instanceId:null,healthy:false,registration};
 const live=()=>({state:'active',commit,registration,instanceId:randomUUID(),healthy:true});
 const roles:any={host:live(),web:live()},changes:string[]=[];
 const service={
  inspect:async()=>structuredClone(roles),
  change:async(role:string,verb:string)=>{changes.push(verb+'-'+role);roles[role]=live();},
  startup:async()=>({generation:1,commit,proof:'d'.repeat(64),combination:'c'.repeat(64),group:null,groupView:null}),
  verify:async()=>({identity:true,release:true,workspace:true}),
 };
 daemon=await openSupervisor({configPath,service});
 const accept=randomUUID();
 await cli('accept-local',accept,'--confirm');
 await expect.poll(async()=>(await cli('result',accept)).operation.phase).toBe('succeeded');
 await daemon.close();
 policy.enabled=true;
 await save();
 roles.host=roles.web=offline;
 const journal=join(config.stateDir,'active.json'),boot=join(config.stateDir,'boot-attempts.json');
 await writeFile(boot,JSON.stringify({boot:randomUUID(),crashes:0,blocked:false}),{mode:0o600});
 let capture!:(bytes:Buffer[])=>void,reads=0;
 const snapshot=new Promise<Buffer[]>(resolve=>{capture=resolve;});
 const interrupt=async()=>{
  capture(await Promise.all([readFile(journal),readFile(boot)]));
  throw Error('controller stopped');
 };
 daemon=await openSupervisor({configPath,service:{...service,
  inspect:async()=>++reads===2&&scenario==='unissued'?interrupt():service.inspect(),
  change:async(role:string,verb:string)=>{changes.push(verb+'-'+role);await interrupt();},
 }});
 const [operation,attempts]=await snapshot;
 await daemon.close();
 const id=JSON.parse(operation.toString()).operation.operationId;
 await writeFile(journal,operation);
 await writeFile(boot,attempts);
 daemon=await openSupervisor({configPath,service});
 if(scenario==='issued'){
  expect((await cli('result',id)).operation.phase).toBe('unknown');
  expect((await cli('status')).busy).toBe(true);
  expect(changes).toEqual(['start-web']);
 }else{
  await expect.poll(async()=>(await cli('status')).operation).toMatchObject({trigger:'boot',phase:'succeeded'});
  expect((await cli('result',id)).operation).toMatchObject({phase:'failed',reason:'interrupted_attempt'});
  expect(changes).toEqual(['start-web','start-host']);
  await daemon.close();
  roles.host=roles.web=offline;
  daemon=await openSupervisor({configPath,service});
  expect((await cli('status')).busy).toBe(false);
  expect(changes).toEqual(['start-web','start-host']);
 }
});
