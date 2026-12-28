// @vitest-environment jsdom
import {expect,it,vi} from 'vitest';
import {releaseCenterDialog} from '../public/release-center.js';

it('separates signed and switchable releases and discards late reports after identity changes',async()=>{
  let owner='gitea-1';
  const plan={key:'previous',status:'READY',eligibility:'switchable',eligible:true,version:'2.0.7',
    commit:'f'.repeat(40),planSha256:'a'.repeat(64),impact:['assets'],checks:[{name:'http',status:'passed'}]};
  const live={version:'2.0.6',commit:'b'.repeat(40),generation:8};
  const report={userScope:owner,rollbackEnabled:true,source:'current',observedAt:Date.now(),generation:8,aligned:true,mixed:true,
    roles:{browser:live,web:live,host:{...live,version:'2.0.5'},scheduler:live},
    maintenance:{progress:{phase:'complete',outcome:'success'}},draining:{web:1,tools:0,executors:1},
    candidates:[plan,{...plan,key:'untested',eligibility:'blocked',eligible:false,
      checks:[{name:'http',status:'failed'},{name:'network',status:'skipped'}]}],
    attempts:[{operationId:'last',outcome:'partial_rollback',rolledBackPlugins:['runner.inspect']},
      {operationId:'earlier',outcome:'review',rolledBackPlugins:[]}],rollbacks:[plan]};
  const selected:any[]=[];
  const panel=releaseCenterDialog({owner:()=>owner,onOpen:()=>{},request:async()=>report,
    onRollback:(value:any)=>selected.push(value)});
  await panel.open();
  const modal=document.querySelector('dialog')!;
  for(const label of ['混合版本','2.0.6','2.0.5','调度器','可切换','部分回退','runner.inspect','失败','跳过','待核实']){
    expect(modal.textContent).toContain(label);
  }
  expect(modal.textContent).not.toContain('已签收');
  expect(selected).toHaveLength(0);
  modal.querySelector<HTMLButtonElement>('[data-rollback]')!.click();
  expect(selected[0]).toMatchObject({target:plan,generation:8,userScope:owner});
  const pending=panel.open();
  owner='gitea-2';
  await pending;
  expect(selected[0].signal.aborted).toBe(true);
  expect(document.body.textContent).not.toContain('previous');
});

it('asks before rollback, submits at most once and checks a disconnected result under its original id',async()=>{
  const {rollbackControls}=await import('../public/release-rollback.js');
  const owner=()=> 'gitea-8';
  const target={key:'stable',eligible:true,status:'READY',eligibility:'switchable',checks:[],
    plugin:'runner.inspect',commit:'c'.repeat(40),version:'2.0.6',impact:['plugin'],planSha256:'d'.repeat(64)};
  const request=async()=>({rollbackEnabled:true,userScope:owner(),observedAt:Date.now(),generation:9,
    source:'current',aligned:true,mixed:false,roles:{browser:target,web:target,host:target,scheduler:target},
    draining:{},attempts:[],rollbacks:[target],candidates:[]});
  const posts:any[]=[],gets:string[]=[];
  const rollback=rollbackControls({owner,request:async(id:string,input?:unknown)=>{
    if(input){posts.push(input);throw Error('disconnected');}
    gets.push(id);return {operationId:id,userScope:owner(),state:'partial_rollback',generation:10};
  }});
  const panel=releaseCenterDialog({owner,onOpen:()=>{},request,...rollback});
  await panel.open();
  const click=(name:string)=>document.querySelector<HTMLButtonElement>('[data-'+name+']')!.click();
  click('rollback');click('rollback-cancel');
  expect(posts.length).toBe(0);
  click('rollback');
  const submit=document.querySelector<HTMLButtonElement>('[data-rollback-confirm]')!;
  submit.click();submit.click();
  await Promise.resolve();
  expect(posts).toEqual([{confirmed:true,operationId:expect.any(String),key:'stable',plugin:'runner.inspect',
    generation:9,commit:target.commit,version:'2.0.6',planSha256:target.planSha256}]);
  panel.close();await panel.open();
  await expect.poll(()=>document.body.textContent).toContain('部分回退已核验');
  expect(gets).toEqual([posts[0].operationId]);
  expect(posts).toHaveLength(1);
  panel.close();
});

it('binds the rollback POST to the account that opened its confirmation',async()=>{
  const {rollbackControls}=await import('../public/release-rollback.js');
  const userScope='operator+审核';
  const controls=rollbackControls({owner:()=>userScope});
  const container=document.createElement('div'),controller=new AbortController();
  const panel={container,userScope,signal:controller.signal};
  const target={eligible:true,key:'stable',version:'2.0.6',commit:'b'.repeat(40),planSha256:'c'.repeat(64)};
  const send=vi.fn(async(_url:string,_init:RequestInit)=>({ok:false,status:409}));
  vi.stubGlobal('fetch',send);
  try{
    controls.onReceipt(panel);
    controls.onRollback({...panel,target,generation:9});
    container.querySelector<HTMLButtonElement>('[data-rollback-confirm]')!.click();
    await expect.poll(()=>container.textContent).toContain('提交被拒绝');
    expect(send).toHaveBeenCalledTimes(1);
    const [url,init]=send.mock.calls[0];
    expect(url).toBe('/api/release-center/rollback');
    expect(init).toMatchObject({method:'POST',headers:{'x-coffee-expected-scope':encodeURIComponent(userScope)}});
    expect(JSON.parse(String(init.body))).not.toHaveProperty('userScope');
  }finally{controller.abort();vi.unstubAllGlobals();}
});

it('identifies offline package evidence and the reason a blocked preview cannot switch',async()=>{
 const owner=()=> 'gitea-2';
 const unknown={version:'unknown',commit:'unknown',generation:null};
 const panel=releaseCenterDialog({owner,onOpen:()=>{},request:async()=>({
  userScope:owner(),source:'current',remote:'unknown',roles:{browser:unknown,web:unknown,host:unknown,scheduler:unknown},
  attempts:[],draining:{},rollbacks:[],candidates:[{key:'public',impact:[],checks:[],eligibility:'blocked',
   reasons:['baseline_mismatch'],status:'READY'}],
 })});
 await panel.open();
 try{
  expect(document.body.textContent).toContain('当前组合已变更');
  expect(document.body.textContent).toContain('远端更新待核实');
  expect(document.body.textContent).not.toContain('已签收');
 }finally{panel.close();}
});

it('SV-36 shows a frozen source separately from scheduler liveness',async()=>{
 const owner=()=> 'gitea-2',live={version:'2.0.8',commit:'c'.repeat(40),generation:2};
 const panel=releaseCenterDialog({owner,onOpen:()=>{},request:async()=>({
  userScope:owner(),source:'current',roles:{browser:live,web:live,host:live,scheduler:live},
  backup:{scheduler:'active',source:'frozen',generation:4,changed:true},
  attempts:[],draining:{},rollbacks:[],candidates:[],
 })});
 await panel.open();
 try{
  expect(document.body.textContent).toContain('调度器运行中');
  expect(document.body.textContent).toContain('个人备份来源已冻结');
  expect(document.body.textContent).not.toContain('备份正常');
 }finally{panel.close();}
});

it('publishes only after confirmation and reopens an uncertain deployment by account and operation ID',async()=>{
 const {deploymentControls}=await import('../public/release-rollback.js');
 const owner=()=> 'gitea-19';
 const target={eligible:true,eligibility:'switchable',key:'app',status:'READY',version:'2.0.9',commit:'c'.repeat(40),
  impact:['assets'],checks:[{name:'http',status:'passed'}],planSha256:'d'.repeat(64)};
 const report=async()=>({deploymentEnabled:true,supervised:true,userScope:owner(),observedAt:Date.now(),
  source:'current',aligned:true,mixed:false,generation:4,roles:{browser:target,web:target,host:target,scheduler:target},
  draining:{},attempts:[],rollbacks:[],candidates:[target]});
 const posts:any[]=[],reads:string[]=[];
 const open=async()=>{
  const controls=deploymentControls({owner,request:async(id:string,input?:object)=>{
   if(input){posts.push(input);throw Error('connection lost');}
   reads.push(id);
   return {operationId:id,userScope:owner(),state:'published',generation:5};
  }});
  const modal=releaseCenterDialog({owner,onOpen:()=>{},request:report,...controls});
  await modal.open();return modal;
 };
 const panel=await open();
 const click=(name:string)=>document.querySelector<HTMLButtonElement>('[data-'+name+']')!.click();
 click('deploy');click('deploy-cancel');expect(posts).toEqual([]);
 click('deploy');click('deploy-confirm');
 panel.close();
 const second=await open();
 try{
  await expect.poll(()=>document.body.textContent).toContain('发布已核验');
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({key:'app',confirmed:true,generation:4,commit:target.commit,planSha256:target.planSha256});
  expect(reads).toEqual([posts[0].operationId]);
 }finally{second.close();}
});

it('confirms a plugin on the actual Host generation and shows no browser publication control to the plugin operator',async()=>{
 const {deploymentControls}=await import('../public/release-rollback.js');
 const owner=()=> 'gitea-33';
 const plugin={eligible:true,eligibility:'switchable',key:'inspect',status:'READY',version:'2.0.9',commit:'e'.repeat(40),
  impact:['plugin'],plugin:'runner.inspect',checks:[],planSha256:'a'.repeat(64),generation:3};
 const posts:any[]=[];
 const controls=deploymentControls({owner,request:async(id:string,input:unknown)=>{
   posts.push(input);return {operationId:id,userScope:owner(),state:'published'};}});
 const panel=releaseCenterDialog({owner,onOpen:()=>{},request:async()=>({
  supervised:true,pluginDeploymentEnabled:true,userScope:owner(),observedAt:Date.now(),
  source:'current',aligned:true,generation:7,roles:{browser:plugin,web:plugin,host:plugin,scheduler:plugin},
  draining:{},attempts:[],rollbacks:[],candidates:[plugin,{...plugin,key:'app',plugin:undefined,impact:['assets']}],
 }),...controls});
 await panel.open();
 try{
  expect(document.querySelectorAll('[data-deploy]')).toHaveLength(1);
  document.querySelector<HTMLButtonElement>('[data-deploy]')!.click();
  expect(document.body.textContent).toContain('runner.inspect');
  document.querySelector<HTMLButtonElement>('[data-deploy-confirm]')!.click();
  await expect.poll(()=>posts.length).toBe(1);
  expect(posts[0]).toMatchObject({key:'inspect',plugin:'runner.inspect',generation:3,confirmed:true});
 }finally{panel.close();}
});

it('reports a mixed rollback with the loaded plugin version and preserves the other displayed role versions',async()=>{
 const owner=()=> 'gitea-34';
 const live={commit:'a'.repeat(40),version:'2.0.9',generation:3};
 const plan={...live,key:'prior',eligible:true,eligibility:'switchable',impact:['plugin'],checks:[],
  status:'READY',plugin:'runner.inspect',memberVersion:'1.0.1',planSha256:'e'.repeat(64)};
 const panel=releaseCenterDialog({owner,onOpen:()=>{},request:async()=>({
  supervised:true,rollbackEnabled:true,pluginRollbackEnabled:true,userScope:owner(),observedAt:Date.now(),
  source:'current',aligned:true,mixed:true,generation:3,roles:{browser:live,web:live,host:live,scheduler:live},
  members:[{id:'runner.inspect',version:'1.0.1',generation:3,rolledBack:true,ready:true}],
  draining:{},attempts:[],rollbacks:[plan],candidates:[],
 }),onRollback:()=>{}});
 await panel.open();
 try{
  expect(document.body.textContent).toContain('runner.inspect · v1.0.1 · 已单独回退');
  expect(document.body.textContent).toContain('v2.0.9');
  expect(document.querySelector('[data-rollback]')).not.toBeNull();
 }finally{panel.close();}
});

it('confirms both observed generations of a compatible Host and Web pair',async()=>{
 const {deploymentControls}=await import('../public/release-rollback.js');
 const owner=()=> 'gitea-36',posts:any[]=[];
 const role={version:'2.0.9',commit:'c'.repeat(40),generation:4};
 const plan={...role,key:'joint',generation:3,webGeneration:4,status:'READY',impact:['business','web'],
  eligibility:'switchable',eligible:true,checks:[],planSha256:'a'.repeat(64)};
 const controls=deploymentControls({owner,request:async(id:string,input:unknown)=>{
  posts.push(input);return {operationId:id,userScope:owner(),state:'published'};
 }});
 const panel=releaseCenterDialog({owner,onOpen:()=>{},...controls,request:async()=>({
  supervised:true,pairDeploymentEnabled:true,userScope:owner(),observedAt:Date.now(),source:'current',
  aligned:true,generation:4,roles:{host:role,web:role,browser:role,scheduler:role},draining:{},
  attempts:[],candidates:[plan],rollbacks:[],
 })});
 await panel.open();
 try{
  document.querySelector<HTMLButtonElement>('[data-deploy]')!.click();
  expect(document.body.textContent).toContain('Host 第 3 代和 Web 第 4 代');
  document.querySelector<HTMLButtonElement>('[data-deploy-confirm]')!.click();
  await expect.poll(()=>posts.length).toBe(1);
  expect(posts[0]).toMatchObject({generation:3,webGeneration:4,key:'joint',confirmed:true});
 }finally{panel.close();}
});
