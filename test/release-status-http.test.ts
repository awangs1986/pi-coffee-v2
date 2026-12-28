import {it,expect} from 'vitest';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HostServer} from '../src/host/server.js';
import {WebServer} from '../src/web/server.js';
import {parseUserRoutes} from '../src/web/identity.js';
import {publicDesktopPlugin} from '../src/shared/plugin-release.js';

it('forwards only registered desktop delivery metadata without opening a device',async()=>{
 const factory={create:async()=>{throw Error('No native Agent needed');},list:async()=>[],delete:async()=>false};
 let opens=0;
 const delivery={release:'R14.1',windowsPackageVersion:'0.9.3',path:'/private/assets'};
 const desktopProvider={id:'desktop-runner' as const,version:'0.13.1',delivery,capabilities:[],
  async open(){opens++;throw Error('No desktop on version lookup');}};
 const host=new HostServer({port:0,token:'release-test',factory,desktopProvider});
 await host.start();
 const web=new WebServer({port:0,allowUnauthenticated:true,defaultUser:'alice',hostToken:'release-test',
  hostUrl:`ws://127.0.0.1:${host.address().port}/host`});
 try{
  await web.start();
  const response=await fetch(`http://127.0.0.1:${web.address().port}/api/release`);
  expect(response.status).toBe(200);
  expect((await response.json()).desktopPlugin).toEqual({
   availability:'registered',version:'0.13.1',release:'R14.1',windowsPackageVersion:'0.9.3'});
  expect(opens).toBe(0);
 }finally{await web.close();await host.close();}
});

it('drops stale or unsafe desktop metadata at the gateway',()=>{
 expect(publicDesktopPlugin({availability:'unavailable',version:'0.13.1',release:'R14.1'})).toEqual({availability:'unavailable'});
 expect(publicDesktopPlugin({availability:'registered',version:'0.13.0',release:'<img>',windowsPackageVersion:'C:/secret'}))
  .toEqual({availability:'registered',version:'0.13.0'});
 expect(publicDesktopPlugin({availability:'registered',version:'invalid'})).toBeUndefined();
 expect(publicDesktopPlugin(undefined)).toBeUndefined();
});

it('reports separate Web, Host and frontend commits through the authenticated forwarding seam',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-release-http-'));let host:HostServer|undefined,web:WebServer|undefined;
 try{
  const hostDir=join(root,'host'),webDir=join(root,'web'),publicDir=join(webDir,'dist','public');await mkdir(hostDir);await mkdir(publicDir,{recursive:true});
  await writeFile(join(hostDir,'release.json'),JSON.stringify({version:'0.11',sourceCommit:'b'.repeat(40),credential:'must not expose'}));
  await writeFile(join(webDir,'release.json'),JSON.stringify({version:'0.12',sourceCommit:'a'.repeat(40),path:'/private/store'}));
  await writeFile(join(publicDir,'release-manifest.json'),JSON.stringify({version:'0.13',sourceCommit:'c'.repeat(40)}));
  const factory={create:async()=>{throw Error('No native Agent needed');},list:async()=>[],delete:async()=>false};
  host=new HostServer({port:0,host:'127.0.0.1',token:'release-fixture',requireUser:true,factory,releaseDir:hostDir,scopeForUser:()=>({factory})});await host.start();
  expect((await fetch(`http://127.0.0.1:${host.address().port}/api/release`)).status).toBe(401);
  web=new WebServer({port:0,host:'127.0.0.1',hostUrl:`ws://127.0.0.1:${host.address().port}/host`,hostToken:'release-fixture',defaultUser:'alice',allowUnauthenticated:true,publicDir,releaseDir:webDir});await web.start();
  const r=await fetch(`http://127.0.0.1:${web.address().port}/api/release`);expect(r.status).toBe(200);
  expect(await r.json()).toEqual({webVersion:'0.12',frontendVersion:'0.13',hostVersion:'0.11',webBackendCommit:'a'.repeat(40),frontendCommit:'c'.repeat(40),hostBackendCommit:'b'.repeat(40)});
  await writeFile(join(hostDir,'release.json'),JSON.stringify({sourceCommit:'b'.repeat(40),version:'2.0.0'}));
  await writeFile(join(webDir,'release.json'),JSON.stringify({sourceCommit:'a'.repeat(40),version:'2.0.9'}));
  await writeFile(join(publicDir,'release-manifest.json'),JSON.stringify({sourceCommit:'c'.repeat(40),version:'2.0.10'}));
  expect(await (await fetch(`http://127.0.0.1:${web.address().port}/api/release`)).json()).toMatchObject({webVersion:'2.0.9',hostVersion:'2.0.0',frontendVersion:'2.0.10'});
  await writeFile(join(hostDir,'release.json'),JSON.stringify({sourceCommit:'b'.repeat(40),version:0.11}));await writeFile(join(webDir,'release.json'),JSON.stringify({sourceCommit:'a'.repeat(40),version:'<script>bad</script>'}));await writeFile(join(publicDir,'release-manifest.json'),JSON.stringify({sourceCommit:'c'.repeat(40)}));
  expect(await (await fetch(`http://127.0.0.1:${web.address().port}/api/release`)).json()).toMatchObject({webVersion:'unknown',hostVersion:'unknown',frontendVersion:'unknown'});
 }finally{await web?.close();await host?.close();await rm(root,{recursive:true,force:true});}
});

it('forwards fresh disk-backup health and the last completed date only to the authenticated owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-release-backup-'));
  const factory = {
    create: async () => { throw Error('No native Agent needed'); },
    list: async () => [],
    delete: async () => false,
  };
  const lastBackupAt = '2025-11-22T06:10:52+08:00';
  await writeFile(join(root, 'receipt.json'), JSON.stringify({
    last_success: {result:'success', exit_status:'0', finished_at:lastBackupAt, id:'private-invocation'},
  }), {mode:0o600});
  const writeStatus = (at: string, status = 'verified') => writeFile(join(root,'status.json'), JSON.stringify({
    at, status, repository:'/private/restic/repository', verified_snapshot:'private-snapshot',
  }), {mode:0o600});
  await writeStatus(new Date().toISOString());
  const host = new HostServer({port:0, host:'127.0.0.1', token:'fixture', factory, diskBackupStatusDir:root});
  await host.start();
  const hostUrl = `ws://127.0.0.1:${host.address().port}/host`;
  const routes = parseUserRoutes(JSON.stringify({
    1:{hostUrl, hostToken:'fixture', legacyDefault:true},
    2:{hostUrl, hostToken:'fixture'},
  }));
  const web = new WebServer({port:0, host:'127.0.0.1', hostUrl, identity:{
    giteaUrl:'http://gitea.test',clientId:'fixture',clientSecret:'fixture',publicUrl:'http://coffee.test',
    sharedHost:true,routes:()=>routes,
    fetch:async (url, options) => {
      if (String(url).includes('access_token')) return Response.json({access_token:new URLSearchParams(String(options?.body)).get('code')});
      const id = Number(new Headers(options?.headers).get('authorization')?.replace('Bearer ', ''));
      return Response.json({id,login:id===1?'fixtureadmin':'visitor',active:true});
    },
  }});
  try {
    await web.start();
    const base = `http://127.0.0.1:${web.address().port}`;
    const cookie = (response: Response) => response.headers.get('set-cookie')!.split(';')[0];
    const signIn = async (id: number) => {
      const login = await fetch(base+'/auth/login',{redirect:'manual'});
      const state = new URL(login.headers.get('location')!).searchParams.get('state');
      const callback = await fetch(base+`/auth/callback?state=${state}&code=${id}`,{redirect:'manual',headers:{cookie:cookie(login)}});
      expect(callback.status).toBe(302);
      return cookie(callback);
    };
    expect((await fetch(base+'/api/release')).status).toBe(401);
    const owner = await signIn(1), visitor = await signIn(2);
    const read = async (session: string) => {
      const response = await fetch(base+'/api/release',{headers:{cookie:session,'x-pi-coffee-actor':'fixtureadmin'}});
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      return (await response.json()).diskBackup;
    };
    expect(await read(owner)).toEqual({state:'healthy',lastBackupAt:'2025-11-21T22:10:52.000Z'});
    expect(await read(visitor)).toBeUndefined();
    const withGitea = (status: string, at = new Date().toISOString()) =>
      writeFile(join(root, 'status.json'), JSON.stringify({at, status:'verified', gitea:{status, verified_snapshot:'private-gitea-snapshot', token:'private-token'}}));
    await withGitea('not_configured');
    expect(await read(owner)).toEqual({state:'healthy',lastBackupAt:'2025-11-21T22:10:52.000Z',gitea:{state:'not_configured',lastBackupAt:null}});
    await withGitea('verified');
    expect((await read(owner)).gitea).toEqual({state:'unavailable',lastBackupAt:null});
    await writeFile(join(root,'gitea-receipt.json'), JSON.stringify({
      last_success:{result:'success',exit_status:'0',finished_at:'2025-11-23T05:02:00+08:00'},
    }), {mode:0o600});
    expect((await read(owner)).gitea).toEqual({state:'healthy',lastBackupAt:'2025-11-22T21:02:00.000Z'});
    expect(await read(visitor)).toBeUndefined();
    await withGitea('daily_backup_missing');
    expect(await read(owner)).toEqual({state:'healthy',lastBackupAt:'2025-11-21T22:10:52.000Z',gitea:{state:'warning',lastBackupAt:'2025-11-22T21:02:00.000Z'}});
    await withGitea('verified', new Date(Date.now()-60*60_000).toISOString());
    expect((await read(owner)).gitea.state).toBe('stale');
    await writeStatus(new Date(Date.now()-60*60_000).toISOString());
    expect(await read(owner)).toEqual({state:'stale',lastBackupAt:'2025-11-21T22:10:52.000Z'});
    await writeStatus(new Date().toISOString(),'daily_backup_missing');
    expect(await read(owner)).toEqual({state:'warning',lastBackupAt:'2025-11-21T22:10:52.000Z'});
    await writeFile(join(root,'status.json'),'{');
    expect(await read(owner)).toEqual({state:'unavailable',lastBackupAt:'2025-11-21T22:10:52.000Z'});
  } finally {
    await web.close();
    await host.close();
    await rm(root,{recursive:true,force:true});
  }
});

it('lists installed and selected plugins on Web without loading a user slot, model or device',async()=>{
 let starts=0;
 const factory={list:async()=>[],delete:async()=>false,create:async()=>{starts++;throw Error('No model');}};
 const host=new HostServer({port:0,token:'fixture',factory,requireUser:true,
  scopeForUser:()=>{starts++;throw Error('No task scope');},
  pluginProvenance:async()=>[
    {name:'pi-coffee-lsp',state:'override',installedVersion:'1.0.0',effectiveVersion:'2.0.0',privatePath:'/private/root'},
    {name:'pi-coffee-mishu',state:'conditional',installedVersion:'0.4.0-experience.3',effectiveVersion:'0.4.0-experience.3'},
  ],desktopProvider:{id:'desktop-runner',version:'0.13.2',capabilities:[],open:async()=>{starts++;throw Error('No device');}}});
 await host.start();
 const web=new WebServer({port:0,hostUrl:'ws://127.0.0.1:'+host.address().port+'/host',
   hostToken:'fixture',allowUnauthenticated:true,defaultUser:'alice'});
 try{
  await web.start();
  const url='http://127.0.0.1:'+web.address().port+'/api/plugins';
  const response=await fetch(url,{headers:{'x-pi-coffee-user':'someone-else'}});
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body=await response.json();
  expect(body.userScope).toBe('alice');
  expect(body.plugins).toEqual(expect.arrayContaining([
    expect.objectContaining({id:'pi-coffee-lsp',source:'override',scope:'host',installedVersion:'1.0.0',effectiveVersion:'2.0.0',dependencies:['pi']}),
    expect.objectContaining({id:'desktop-runner',state:'selected',effectiveVersion:'0.13.2',management:'maintenance'}),
    expect.objectContaining({id:'runner.inspect',source:'builtin'}),
    expect.objectContaining({id:'context-handoff',state:'unknown'}),
  ]));
  const mishu=body.plugins.find((item:{id:string})=>item.id==='pi-coffee-mishu');
  expect(mishu.state).toBe('disabled');
  expect(mishu).not.toHaveProperty('effectiveVersion');
  expect(JSON.stringify(body)).not.toContain('/private/');
  expect((await fetch(url,{method:'POST'})).status).toBe(405);
  expect(starts).toBe(0);
 }finally{await web.close();await host.close();}
});
