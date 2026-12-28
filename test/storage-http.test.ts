import {mkdtemp,mkdir,writeFile,link,symlink,rm,stat,readFile,utimes} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {expect,it} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {WebServer} from '../src/web/server.js';
import {Workspaces} from '../src/host/workspaces.js';

it.each(['storage','storage/preview'])('Web owns the %s scope and rejects session rotation during a read',async path=>{
  let session='original',slow=false;
  const upstream=createServer((req,res)=>{
    if(slow)session='replacement';
    res.end(JSON.stringify({userScope:'forged',tasks:[{id:'private-result'}]}));
  });
  upstream.listen(0,'127.0.0.1');
  await once(upstream,'listening');
  const web=new WebServer({port:0,hostToken:'fixture',
    hostUrl:'ws://127.0.0.1:'+(upstream.address() as {port:number}).port+'/host',
    auth:{principalOf:()=>({user:'alice',session}),handle:async()=>false,originAllowed:()=>true} as any});
  try{
    await web.start();
    const url='http://127.0.0.1:'+web.address().port+'/api/'+path;
    expect(await (await fetch(url)).json()).toMatchObject({userScope:'alice'});
    slow=true;
    const expired=await fetch(url);
    expect(expired.status).toBe(401);
    expect(await expired.text()).not.toContain('private-result');
  }finally{await web.close();upstream.closeAllConnections();upstream.close();}
});

it('counts only the authenticated task tree and both repository slots, deduplicating blocks and skipping symlinks',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-storage-'));
 const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('no native operations');}};
 const scope=(user:string)=>new Workspaces(join(root,user,'projects'),{taskRoot:join(root,user,'tasks')});
 const stores={alice:scope('alice'),bob:scope('bob')};
 const host=new HostServer({port:0,token:'fixture',requireUser:true,factory,
  scopeForUser:user=>({factory,workspaces:stores[user as keyof typeof stores]})});
 let user='alice';
 const web=new WebServer({port:0,hostToken:'fixture',hostUrl:'ws://127.0.0.1:0/host',
  auth:{principalOf:()=>({user}),handle:async()=>false,originAllowed:()=>true} as any});
 try{
  const task=await stores.alice.createChatConversation('one');
  const b=await stores.bob.createChatConversation('other');
  const input=join(task.taskRoot!,'attachments','input');
  await writeFile(input,'abc');
  await link(input,join(task.taskRoot!,'artifacts','copy'));
  await writeFile(join(b.cwd,'private-name'),'other account content');
  await symlink(b.cwd,join(task.cwd,'outside'));
  const work=join(root,'alice/tasks/work'),key='22222222-2222-4222-8222-222222222222';
  const registry=join(stores.alice.root,'.coffee/state.json');
  const state=JSON.parse(await readFile(registry,'utf8'));
  await mkdir(join(work,'workspace'),{recursive:true,mode:0o700});
  await mkdir(join(work,'repositories',key),{recursive:true,mode:0o700});
  await writeFile(join(work,'workspace','main'),'1234');
  await writeFile(join(work,'repositories',key,'parked'),'abcde');
  state.projects=[{id:'a',name:'primary'},{id:'b',name:'second'}];
  state.conversations.push({id:'work',taskRoot:work,cwd:join(work,'workspace'),workspaceKind:'project',projectId:'a',branch:'main',
    repositories:{activeKey:'primary',slots:[{key:'primary',projectId:'a',branch:'main'},{key,projectId:'b',branch:'fix'}]}});
  await writeFile(registry,JSON.stringify(state));
  stores.alice=scope('alice');
  await host.start();
  web.bindLocalHost(host.address().port);
  await web.start();
  const get=(path:string)=>fetch('http://127.0.0.1:'+web.address().port+'/api/'+path);
  expect((await get('workspace')).status).toBe(200);
  const before=await readFile(registry,'utf8');
  const response=await get('storage');
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  const report=await response.json();
  expect(report).toMatchObject({complete:false,issues:{links:1},measuredAt:expect.any(String)});
  const chat=report.tasks.find((row:any)=>row.id==='one');
  const attached=chat.rows.filter((r:any)=>['attachments','artifacts'].includes(r.kind));
  expect(attached.map((r:any)=>r.logicalBytes)).toEqual([3,3]);
  expect(attached.reduce((sum:number,r:any)=>sum+r.allocatedBytes,0)).toBe((await stat(input)).blocks*512);
  expect(report.tasks.find((row:any)=>row.id==='work').rows).toEqual(expect.arrayContaining([
   expect.objectContaining({kind:'repository',name:'primary',active:true,logicalBytes:4}),
   expect.objectContaining({kind:'repository',name:'second',active:false,logicalBytes:5}),
  ]));
  expect(JSON.stringify(report)).not.toMatch(/private-name|other account|\/tasks\//);
  expect(await readFile(registry,'utf8')).toBe(before);
  user='bob';
  expect((await get('workspace')).status).toBe(200);
  expect((await get('storage?scope=alice')).status).toBe(400);
  expect((await (await get('storage')).json()).tasks.map((row:any)=>row.id)).toEqual(['other']);
 }finally{await web.close();await host.close();await rm(root,{recursive:true,force:true});}
},25000);

it('only estimates duplicate old artifacts for settled archives, rechecking the retained copy each time',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-preview-'));
  const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('No native operations');}};
  const workspaces=new Workspaces(join(root,'projects'),{taskRoot:join(root,'tasks')});
  const host=new HostServer({port:0,token:'fixture',factory,workspaces});
  try{
    const task=await workspaces.createChatConversation('archived');
    const files=['a','b','only'].map(name=>join(task.taskRoot!,'artifacts',name));
    for(const [index,path] of files.entries()){
      await writeFile(path,index===2?'unique':'shared');
      await utimes(path,1000,1000);
    }
    await workspaces.archive(task.id,true,true);
    await host.start();
    const url='http://127.0.0.1:'+host.address().port+'/api/';
    const call=(path:string,method='GET')=>fetch(url+path,{method,headers:{authorization:'Bearer fixture'}});
    expect((await call('workspace')).status).toBe(200);
    const preview=async()=> (await (await call('storage/preview')).json()).preview;
    const before=await Promise.all(files.map(file=>stat(file,{bigint:true})));
    const rows=await preview();
    expect(rows).toContainEqual(expect.objectContaining({id:task.id,kind:'artifacts',reason:'duplicate',ageDays:90,files:1,
      allocatedBytes:Number(before[0].blocks)*512}));
    expect(rows).toContainEqual(expect.objectContaining({kind:'artifacts',reason:'keep',files:2}));
    expect(await Promise.all(files.map(file=>stat(file,{bigint:true})))).toEqual(before);
    expect((await call('storage/preview','DELETE')).status).toBe(405);
    await writeFile(files[1],'modified');
    expect((await preview()).some((row:any)=>row.reason==='duplicate')).toBe(false);
    await workspaces.archive(task.id,false);
    expect(await preview()).toContainEqual(expect.objectContaining({kind:'artifacts',reason:'unsettled'}));
  }finally{await host.close();await rm(root,{recursive:true,force:true});}
},20000);
