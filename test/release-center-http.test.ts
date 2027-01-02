import {expect,it} from 'vitest';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {HostServer} from '../src/host/server.js';
import {WebServer} from '../src/web/server.js';
import {MaintenanceGate} from '../src/shared/maintenance.js';
import {parseUserRoutes} from '../src/web/identity.js';

it('shows separately observed versions, receipt-bound plans and attempts only to the authenticated operator',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-center-'));
  const file=join(root,'summary.json'),jobs=join(root,'maintenance.json');
  const hostDir=join(root,'host'),publicDir=join(root,'public');
  const old={version:'2.0.6',commit:'a'.repeat(40)},next={version:'2.0.7',commit:'b'.repeat(40)};
  const release=(identity:typeof old)=>JSON.stringify({version:identity.version,sourceCommit:identity.commit});
  await mkdir(hostDir);await mkdir(publicDir);
  for(const sub of ['intents','receipts','claims'])await mkdir(join(root,sub),{mode:0o700});
  await writeFile(join(hostDir,'release.json'),release(next));
  await writeFile(join(root,'release.json'),release(old));
  await writeFile(join(publicDir,'release-manifest.json'),release(next));
  const gate=new MaintenanceGate(jobs),now=Date.now();
  gate.publish({operationId:'initial',generation:1,scope:'host',phase:'ready',observedAt:now,deadline:now+60000});
  const plan='c'.repeat(64);
  const ready={status:'READY',...next,recordSha256:'d'.repeat(64),combinationSha256:plan};
  const preview={status:'eligible',...next,generation:7,combination:plan,paths:['assets'],changed:['browser']};
  const entry={key:'frontend',receipt:ready,preview,checks:[{name:'http',status:'passed'}],path:'/private/candidate'};
  const roles={browser:{...next,generation:7},web:{...old,generation:5},host:{...next,generation:7},scheduler:{...old,generation:5}};
  const snapshot={schemaVersion:1,owner:'id:1',generation:7,observedAt:now,roles,
    draining:{web:1,tools:2,executors:0},secret:'must-not-leak',
    candidates:[entry,{...entry,key:'pending',receipt:{...ready,status:'VERIFIED'}},
      {...entry,key:'incomplete',checks:[{name:'http',status:'failed'},{name:'network',status:'skipped'}]}],
    rollbacks:[{...entry,key:'previous',preview:{...preview,...old}}],
    attempts:[{operationId:'first',generation:6,status:'review',commit:old.commit},
      {operationId:'second',generation:7,status:'active',side:'target',commit:next.commit,combination:plan,
        actualRoles:roles,rolledBackPlugins:['runner.inspect']}]};
  const save=(data:unknown)=>writeFile(file,JSON.stringify(data),{mode:0o600});
  await save(snapshot);
  let opened=0;
  const factory={create:async()=>{throw Error('unexpected');},list:async()=>[],delete:async()=>false};
  const hostOptions:ConstructorParameters<typeof HostServer>[0]={port:0,token:'fixture',factory,requireUser:true,releaseDir:hostDir,
    scopeForUser:()=>{opened++;throw Error('No task workspace should open');}};
  const host=new HostServer(hostOptions);
  await host.start();
  const hostUrl='ws://127.0.0.1:'+host.address().port+'/host';
  const routes=parseUserRoutes(JSON.stringify({1:{hostUrl,hostToken:'fixture'},2:{hostUrl,hostToken:'fixture'},3:{hostUrl,hostToken:'fixture'}}));
  const web=new WebServer({port:0,hostUrl,publicDir,releaseDir:root,releaseCenterFile:file,maintenanceFile:jobs,
    rollback:{directory:root,operators:['id:1']},
    maintenanceOperators:['id:1','id:3'],identity:{giteaUrl:'http://gitea.test',clientId:'fixture',clientSecret:'fixture',
      publicUrl:'http://example.test',sharedHost:true,routes:()=>routes,fetch:async(url,options)=>{
        if(String(url).includes('access_token'))return Response.json({access_token:new URLSearchParams(String(options?.body)).get('code')});
        const id=Number(new Headers(options?.headers).get('authorization')?.replace('Bearer ',''));
        return Response.json({id,login:'user'+id,active:true});
      }}});
  let online=true;
  try{
    await web.start();
    const base='http://127.0.0.1:'+web.address().port;
    const login=async(id:number)=>{
      const state=await fetch(base+'/auth/login',{redirect:'manual'});
      const code=new URL(state.headers.get('location')!).searchParams.get('state');
      const r=await fetch(base+'/auth/callback?state='+code+'&code='+id,{redirect:'manual',
        headers:{cookie:state.headers.get('set-cookie')!.split(';')[0]}});
      return r.headers.get('set-cookie')!.split(';')[0];
    };
    const owner=await login(1),visitor=await login(2),readOnly=await login(3);
    const read=(cookie=owner,path='',method='GET')=>fetch(base+'/api/release-center'+path,
      {headers:{cookie,'x-pi-coffee-user':'gitea-1'},method});
    expect((await read('')).status).toBe(401);
    expect((await read(visitor)).status).toBe(403);
    expect((await read(owner,'?plan=frontend')).status).toBe(400);
    expect((await read(owner,'','POST')).status).toBe(405);
    const response=await read();
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body=await response.json();
    expect(body).toMatchObject({userScope:'gitea-1',generation:7,source:'current',mixed:true,
      roles:snapshot.roles,draining:{web:1,tools:2},candidates:[
        {key:'frontend',status:'READY',eligibility:'switchable'},
        {key:'pending',status:'VERIFIED',eligibility:'unknown'},
        {key:'incomplete',eligibility:'blocked',checks:[{status:'failed'},{status:'skipped'}]},
      ],rollbacks:[{key:'previous',eligible:true,planSha256:plan,...old}],
      attempts:[{operationId:'second',outcome:'partial_rollback'},{operationId:'first',outcome:'review'}]});
    expect(body.plugins.plugins.some((p:any)=>p.id==='pi-coffee-mishu')).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/must-not-leak|private|fixture/);
    expect(await readFile(file,'utf8')).toBe(JSON.stringify(snapshot));
    expect(opened).toBe(0);
    // The rolling workers can switch while the resident manifests remain unchanged.
    let readyToServe=true;
    hostOptions.business={observe:()=>({...old,ready:readyToServe,private:'must-not-leak'})} as any;
    const resident=web.replaceBusiness({decide:()=>({forward:true}),
      observe:()=>({...next,ready:readyToServe,private:'must-not-leak'})});
    const changed=await (await read()).json();
    expect(changed).toMatchObject({aligned:false,roles:{web:{...next,generation:null},host:{...old,generation:null}},
      rollbacks:[{eligible:false}],attempts:[{outcome:'unknown',rolledBackPlugins:[]},{outcome:'review'}]});
    expect(JSON.stringify(changed)).not.toContain('must-not-leak');
    readyToServe=false;
    const unavailable={version:'unknown',commit:'unknown',generation:null};
    expect(await (await read()).json()).toMatchObject({aligned:false,roles:{web:unavailable,host:unavailable}});
    hostOptions.business=undefined;
    web.replaceBusiness(resident);
    expect(opened).toBe(0);
    const operationId=randomUUID();
    const endpoint=base+'/api/release-center/rollback';
    const request={operationId,confirmed:true,generation:7,key:'previous',plugin:null,planSha256:plan,...old};
    const post=(body:object,cookie=owner,origin='http://example.test',scope:string|null='gitea-1')=>fetch(endpoint,{
      method:'POST',headers:{cookie,origin,'content-type':'application/json',
        ...(scope===null?{}:{'x-coffee-expected-scope':encodeURIComponent(scope)})},body:JSON.stringify(body)});
    const status=(cookie=owner)=>fetch(endpoint+'?operationId='+operationId,{headers:{cookie}});
    expect(body.rollbackEnabled).toBe(true);
    expect(await (await read(readOnly)).json()).toMatchObject({rollbackEnabled:false,rollbacks:[],attempts:[]});
    expect((await post(request,readOnly)).status).toBe(409);
    expect((await post(request,readOnly,undefined,'gitea-3')).status).toBe(403);
    expect((await post(request,visitor,undefined,'gitea-2')).status).toBe(403);
    expect((await post(request,owner,'http://other.test')).status).toBe(403);
    expect((await post(request,owner,undefined,null)).status).toBe(409);
    expect((await post(request,owner,undefined,'gitea-3')).status).toBe(409);
    expect((await post({...request,command:'restart'})).status).toBe(400);
    expect((await post({...request,confirmed:false})).status).toBe(400);
    expect((await post({...request,generation:6})).status).toBe(409);
    expect((await post({...request,planSha256:'a'.repeat(64)})).status).toBe(409);
    expect((await post({...request,plugin:'runner.inspect'})).status).toBe(409);
    expect(await readdir(join(root,'intents'))).toEqual([]);
    const results=await Promise.all([post(request),post(request)]);
    for(const r of results)expect(await r.json()).toEqual({userScope:'gitea-1',operationId,state:'submitted'});
    expect(await readdir(join(root,'intents'))).toEqual([operationId+'.json']);
    expect((await post(request,owner,undefined,'gitea-3')).status).toBe(409);
    expect((await status(visitor)).status).toBe(403);
    expect((await post({...request,key:'changed'})).status).toBe(409);
    expect((await status()).headers.get('cache-control')).toBe('no-store');
    await save({...snapshot,attempts:[{operationId:'waiting',generation:7,status:'pending'}]});
    const pending=await (await read()).json();
    expect(pending.rollbacks[0].eligible).toBe(false);
    expect(pending.attempts[0].outcome).toBe('pending');
    for(const attempts of [
      [{operationId:'incomplete',generation:7,status:'unrecognized'}],
      [{operationId:'earlier',generation:6,status:'pending'},snapshot.attempts[1]],
      [{operationId:'newer',generation:8,status:'active'}],
      [snapshot.attempts[1],snapshot.attempts[1]],
    ]){
      await save({...snapshot,attempts});
      const view=await (await read()).json();
      expect(view.rollbacks[0].eligible).toBe(false);
      expect(view.candidates[0].eligible).toBe(false);
      expect((await post({...request,operationId:randomUUID()})).status).toBe(409);
    }
    const signed={operationId:'signed',generation:7,status:'active',commit:next.commit,combination:plan};
    await save({...snapshot,attempts:[signed]});
    expect((await (await read()).json()).attempts[0].outcome).toBe('unknown');
    await save({...snapshot,attempts:[{...signed,actualRoles:snapshot.roles}]});
    expect((await (await read()).json()).attempts[0].outcome).toBe('signed_off');
    // Browser and Host match, but this combined update also required the Web handler.
    await save({...snapshot,candidates:[{...entry,preview:{...preview,paths:['assets','web','business']}}],
      attempts:[{...signed,actualRoles:snapshot.roles}]});
    expect((await (await read()).json()).attempts[0].outcome).toBe('unknown');
    await save({...snapshot,candidates:[{...entry,preview:{...preview,paths:['assets','invalid']}}],
      attempts:[{...signed,actualRoles:snapshot.roles}]});
    expect((await (await read()).json()).attempts[0].outcome).toBe('unknown');
    await save({...snapshot,candidates:[{...entry,preview:{...preview,combination:'e'.repeat(64)}}],
      attempts:[{...signed,actualRoles:snapshot.roles}]});
    expect((await (await read()).json()).attempts[0].outcome).toBe('unknown');
    const partial=snapshot.attempts[1];
    for(const change of [{actualRoles:undefined},{generation:6},{combination:'e'.repeat(64)},{side:'active'},
      {rolledBackPlugins:['runner.inspect','runner.inspect']},{rolledBackPlugins:['runner.inspect','other']}]){
      await save({...snapshot,attempts:[{...partial,...change}]});
      expect((await (await read()).json()).attempts[0]).toMatchObject({outcome:'unknown',rolledBackPlugins:[]});
    }
    await save({...snapshot,candidates:[{...entry,receipt:{...ready,version:old.version}}]});
    expect((await (await read()).json()).attempts[0].outcome).toBe('unknown');
    gate.publish({operationId:'switch',generation:2,scope:'host',phase:'draining',observedAt:now,deadline:now+60000});
    expect((await post({...request,operationId:randomUUID()})).status).toBe(409);
    expect(await (await status()).json()).toMatchObject({operationId,state:'submitted'});
    expect(await (await read()).json()).toMatchObject({maintenance:{progress:{phase:'draining'}},rollbacks:[{eligible:false}]});
    await save({...snapshot,observedAt:now-600000});
    expect(await (await read()).json()).toMatchObject({source:'stale',rollbacks:[{eligible:false}],
      attempts:[{outcome:'unknown',rolledBackPlugins:[]},{outcome:'review'}]});
    await save({...snapshot,owner:'id:2'});
    expect(await (await read()).json()).toMatchObject({source:'unknown',candidates:[],attempts:[]});
    await save(snapshot);
    await host.close();online=false;
    expect(await (await status()).json()).toMatchObject({state:'submitted'});
    expect(await (await read()).json()).toMatchObject({roles:{host:{version:'unknown'},web:old},
      plugins:null,rollbacks:[{eligible:false}]});
  }finally{await web.close();if(online)await host.close();await rm(root,{recursive:true,force:true});}
},20000);

it('publishes a bounded private summary from controller observations without forwarding original plan data',async()=>{
  const {publishReleaseCenter}=await import('../scripts/lib/release-center.mjs');
  const root=await mkdtemp(join(tmpdir(),'coffee-center-publication-')),file=join(root,'report.json');
  try{
    const role={version:'2.0.7',commit:'a'.repeat(40),generation:9,private:'private-value'};
    const plan={key:'first',receipt:{...role,status:'READY',recordSha256:'b'.repeat(64),
      combinationSha256:'c'.repeat(64),scope:{private:'private-value'}},
      preview:{...role,status:'eligible',paths:['assets'],combination:'c'.repeat(64)},
      checks:[{name:'http',status:'passed',log:'private-value'}]};
    await publishReleaseCenter(file,{owner:'id:1',observedAt:Date.now(),roles:{
      browser:role,web:role,host:role,scheduler:role},status:{current:{generation:9,pending:{operationId:'waiting'}},
      webDraining:[{pid:'private-value'}],tools:[],desktop:[],executors:[]},
      candidates:[plan],rollbacks:[],attempts:[{operationId:'finished',generation:9,status:'active',commit:role.commit}]});
    const bytes=await readFile(file,'utf8');
    expect(bytes).not.toContain('private-value');
    expect(JSON.parse(bytes)).toMatchObject({generation:9,draining:{web:1,tools:0,executors:0},
      attempts:[{operationId:'finished'},{operationId:'waiting',status:'pending'}]});
  }finally{await rm(root,{recursive:true,force:true});}
});

it.skipIf(process.platform!=='linux')('accepts a same-origin deploy for the authenticated account and reads only its sanitized receipt',async()=>{
 const {listen}=await import('../scripts/lib/supervisor-transport.mjs');
 const directory=await mkdtemp(join(tmpdir(),'sv-post-'));
 const socketPath=join(directory,'sv.sock'),jobs=join(directory,'gate.json');
 const old={version:'2.0.7',commit:'a'.repeat(40),generation:0};
 const next={version:'2.0.8',commit:'b'.repeat(40)},planSha256='c'.repeat(64);
 for(const file of ['release.json','release-manifest.json'])
  await writeFile(join(directory,file),JSON.stringify({version:old.version,sourceCommit:old.commit}));
 const gate=new MaintenanceGate(jobs);
 gate.publish({operationId:'initial',generation:1,scope:'host',phase:'ready',observedAt:Date.now(),deadline:Date.now()+60000});
 const operationId=randomUUID(),reverseId=randomUUID(),maintenanceId=randomUUID(),actions:string[]=[];
 const expiresAt=Date.now()+90000,fingerprint='d'.repeat(64);
 let canForce=false;
 const forceId=randomUUID(),waitingId=randomUUID();
 const bridge=await listen(socketPath,async(_uid:number,envelope:any)=>{
  expect(envelope.actor).toBe('id:1');
  const {action}=envelope.request;
  if(action==='releases')return {ok:true,webPermissions:['deploy','rollback','maintenance-preview','maintenance'],observation:{maintenanceKeys:['core'],lastMaintenance:maintenanceId,
   schemaVersion:1,owner:'id:1',observedAt:Date.now(),generation:0,attempts:[],roles:{host:old,web:old,browser:old,scheduler:old},
   rollbacks:[{key:'prior',receipt:{...next,status:'READY',recordSha256:'d'.repeat(64),combinationSha256:planSha256},
    preview:{...old,generation:0,combination:planSha256,status:'eligible',paths:['assets']},
    checks:[{name:'http',status:'passed'}]}],
   candidates:[{key:'site',receipt:{...next,status:'READY',recordSha256:'d'.repeat(64),combinationSha256:planSha256},
    preview:{...next,generation:0,combination:planSha256,status:'eligible',paths:['assets']},
    checks:[{name:'http',status:'passed'}]}]}};
  actions.push(action);
  if(action==='maintenance-preview')return {ok:true,preview:{role:'host',level:'L4',mode:'ordinary',key:'core',
   before:old.commit,target:next.commit,scopeCount:2,busy:1,managed:3,held:1,pending:0,tasks:4,waitingLimitMs:5000,
   rollback:false,protection:'compatible',changed:1,forceAvailable:canForce,fingerprint,expiresAt,planSha256,private:'do-not-serialize'}};
  if(action==='maintenance'&&envelope.request.mode==='force'){
   if(!canForce)return {ok:false,error:'forbidden'};
   return {ok:true,operation:{operationId:forceId,action:'maintenance',mode:'force',phase:'accepted',forceAuthorized:true}};
  }
  if(envelope.request.operationId===waitingId){
   const confirm=action==='force';
   if(confirm)expect(envelope.request).toEqual({action:'force',confirmed:true,operationId:waitingId,fingerprint});
   return {ok:true,operation:{operationId:waitingId,action:'maintenance',phase:'running',step:'task-wait',channel:'cli',
    mode:confirm?'force':'ordinary',forceAvailable:true,forceAuthorized:confirm,fingerprint,
    cancelMs:confirm?12:null,exitMs:confirm?19:null,rawScopes:['secret'],work:{scopes:1,busy:2}}};
  }
  if(envelope.request.operationId===maintenanceId)return {ok:true,operation:{operationId:maintenanceId,action:'maintenance',
   phase:action==='maintenance'?'accepted':'succeeded',actualRoles:{host:{commit:next.commit,pid:100}},channel:'cli',
   work:{tasks:4,busy:0,held:1,scopes:2,secret:'do-not-serialize'},waitMs:21,downtimeMs:11}};
  if(envelope.request.operationId===reverseId)return {ok:true,operation:{operationId:reverseId,action:'rollback',
   phase:action==='rollback'?'accepted':'succeeded',version:old.version,commit:old.commit,generation:1,originalOperationId:operationId,secret:'hidden'}};
  return {ok:true,operation:{operationId,action:'deploy',phase:action==='deploy'?'accepted':'succeeded',
    commit:next.commit,generation:1,channel:'cli',member:{id:'browser',digest:planSha256,version:next.version},rolePid:302,secret:'do-not-serialize'}};
 });
 const host=new HostServer({port:0,requireUser:true,releaseDir:directory,token:'fixture',
   factory:{create:async()=>{throw Error('unexpected');},list:async()=>[],delete:async()=>false}});
 await host.start();
 const hostUrl='ws://127.0.0.1:'+host.address().port+'/host';
 const routes=parseUserRoutes(JSON.stringify({1:{hostUrl,hostToken:'fixture'}}));
 const web=new WebServer({port:0,hostUrl,publicDir:directory,releaseDir:directory,maintenanceFile:jobs,
  supervisor:{socketPath,serviceUid:process.getuid?.()},maintenanceOperators:['id:1'],rollbackOperators:['id:1'],
  identity:{giteaUrl:'http://gitea.test',clientId:'fixture',clientSecret:'fixture',publicUrl:'http://example.test',
   sharedHost:true,routes:()=>routes,fetch:async url=>String(url).includes('access_token')?
    Response.json({access_token:'fixture'}):Response.json({id:1,login:'owner',active:true})}});
 try{
  await web.start();
  const base='http://127.0.0.1:'+web.address().port;
  const start=await fetch(base+'/auth/login',{redirect:'manual'});
  const state=new URL(start.headers.get('location')!).searchParams.get('state');
  const auth=await fetch(base+'/auth/callback?state='+state+'&code=1',{redirect:'manual',
    headers:{cookie:start.headers.get('set-cookie')!.split(';')[0]}});
  const cookie=auth.headers.get('set-cookie')!.split(';')[0];
  const endpoint=base+'/api/release-center/deploy';
  const body={operationId,key:'site',planSha256,plugin:null,generation:0,confirmed:true,...next};
  const post=(change:object={},scope='gitea-1',origin='http://example.test')=>fetch(endpoint,{
    method:'POST',headers:{cookie,origin,'x-coffee-expected-scope':scope,'content-type':'application/json'},
    body:JSON.stringify({...body,...change})});
  expect((await post({},undefined,'http://other.test')).status).toBe(403);
  expect((await post({},'gitea-2')).status).toBe(409);
  expect((await post({confirmed:false})).status).toBe(400);
  expect((await post({generation:1})).status).toBe(409);
  expect((await post({command:'run'})).status).toBe(400);
  expect(actions).toEqual([]);
  const reply=await post();
  expect(reply.status).toBe(202);
  expect(await reply.json()).toEqual({userScope:'gitea-1',operationId,state:'submitted'});
  const read=await fetch(endpoint+'?operationId='+operationId,{headers:{cookie,'x-coffee-expected-scope':'gitea-1'}});
  expect(await read.json()).toEqual({userScope:'gitea-1',operationId,state:'published',generation:1,commit:next.commit,channel:'cli',memberDigest:planSha256});
  expect(actions).toEqual(['deploy','result']);
  const rollback=base+'/api/release-center/rollback';
  const headers={cookie,origin:'http://example.test','x-coffee-expected-scope':'gitea-1','content-type':'application/json'};
  const reverse={...body,key:'prior',operationId:reverseId,...old};
  const submit=(changes:object)=>fetch(rollback,{method:'POST',headers,body:JSON.stringify({...reverse,...changes})});
  expect((await submit({confirmed:false})).status).toBe(400);
  expect((await submit({key:'unregistered'})).status).toBe(409);
  expect((await submit({})).status).toBe(202);
  const receipt=await fetch(rollback+'?operationId='+reverseId,{headers});
  expect(await receipt.json()).toEqual({userScope:'gitea-1',operationId:reverseId,state:'rolled_back',
    generation:1,version:old.version,commit:old.commit,originalOperationId:operationId});
  expect(actions).toEqual(['deploy','result','rollback','result']);
  const maintenance=base+'/api/release-center/maintenance';
  const center=await fetch(base+'/api/release-center',{headers});
  expect(await center.json()).toMatchObject({maintenanceKeys:['core'],lastMaintenance:maintenanceId});
  const review=await (await fetch(maintenance+'?key=core',{headers})).json();
  expect(review).toMatchObject({preview:{mode:'ordinary',busy:1,held:1,managed:3,scopeCount:2,fingerprint,expiresAt}});
  expect(JSON.stringify(review)).not.toContain('do-not-serialize');
  const confirm=(change:object={},origin='http://example.test')=>fetch(maintenance,{method:'POST',headers:{...headers,origin},
   body:JSON.stringify({operationId:maintenanceId,key:'core',planSha256,fingerprint,expiresAt,confirmed:true,...change})});
  expect((await confirm({mode:'cancel-all'})).status).toBe(400);
  expect((await confirm({mode:'force',scope:'all'})).status).toBe(400);
  expect((await confirm({fingerprint:undefined})).status).toBe(400);
  expect((await confirm({},'http://other.test')).status).toBe(403);
  expect((await confirm()).status).toBe(202);
  const detail=await (await fetch(maintenance+'?operationId='+maintenanceId,{headers})).json();
  expect(detail).toMatchObject({state:'published',commit:next.commit,channel:'cli',waitMs:21,downtimeMs:11});
  expect(JSON.stringify(detail)).not.toMatch(/pid|do-not-serialize/);
  expect(actions.slice(4)).toEqual(['maintenance-preview','maintenance','result']);
  expect(review.preview.forceAvailable).toBe(false);
  expect((await confirm({mode:'force',operationId:forceId})).status).toBe(403);
  canForce=true;
  expect((await (await fetch(maintenance+'?key=core',{headers})).json()).preview.forceAvailable).toBe(true);
  expect(await (await confirm({mode:'force',operationId:forceId})).json()).toMatchObject({operationId:forceId,mode:'force',forceAuthorized:true});
  gate.publish({operationId:waitingId,generation:2,scope:'host',phase:'draining',observedAt:Date.now(),deadline:Date.now()+60000});
  const waiting=await (await fetch(maintenance+'?operationId='+waitingId,{headers})).json();
  expect(waiting).toMatchObject({operationId:waitingId,mode:'ordinary',forceAvailable:true,fingerprint});
  expect(JSON.stringify(waiting)).not.toContain('secret');
  const escalate=(change:object={},overrides:object={})=>fetch(maintenance,{method:'POST',headers:{...headers,...overrides},
   body:JSON.stringify({action:'force',operationId:waitingId,fingerprint,confirmed:true,...change})});
  expect((await confirm({mode:'force'})).status).toBe(403);
  expect((await escalate({confirmed:false})).status).toBe(400);
  expect((await escalate({fingerprint:'invalid'})).status).toBe(400);
  expect((await escalate({command:'stop'})).status).toBe(400);
  expect((await escalate({}, {origin:'http://other.test'})).status).toBe(403);
  expect((await escalate({}, {'x-coffee-expected-scope':'gitea-2'})).status).toBe(409);
  const forced=await (await escalate()).json();
  expect(forced).toMatchObject({operationId:waitingId,forceAuthorized:true,mode:'force',cancelMs:12,exitMs:19});
  expect(forced).not.toHaveProperty('fingerprint');
  expect(forced.forceAvailable).not.toBe(true);
  expect(actions.filter(name=>name==='force')).toHaveLength(1);
 }finally{await web.close();await host.close();await new Promise<void>(done=>bridge.close(done));await rm(directory,{recursive:true,force:true});}
});
