import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {WebServer} from '../src/web/server.js';

it('binds the local dynamic Host port exactly once before the Web listener opens',async()=>{
  const create=(hostUrl='ws://127.0.0.1:0/host')=>new WebServer({port:0,hostUrl});
  const web=create();
  for(const port of [0,-1,1.1,65536])expect(()=>web.bindLocalHost(port)).toThrow();
  expect(()=>create('ws://127.0.0.1:7100/host').bindLocalHost(7101)).toThrow();
  web.bindLocalHost(7101);
  expect(()=>web.bindLocalHost(7102)).toThrow();
  const started=create();
  try {
    await started.start();
    expect(()=>started.bindLocalHost(7103)).toThrow();
  }finally{await started.close();}
});

async function launch(args:string[],exercise?:(base:string)=>Promise<void>){
  const home=await mkdtemp(join(tmpdir(),'coffee-rolling-main-'));
  const child=spawn(process.execPath,args,{
    env:{
      PATH:process.env.PATH,HOME:home,PI_OFFLINE:'1',PI_COFFEE_EXTENSIONS:'off',
      PI_COFFEE_WORKDIR:join(home,'work'),PI_COFFEE_SESSION_DIR:join(home,'sessions'),
      PI_COFFEE_AGENT_DIR:join(home,'agent'),PI_COFFEE_TMP_ROOT:join(home,'tmp'),
      PI_COFFEE_HOST_BIND:'127.0.0.1',PI_COFFEE_HOST_PORT:'0',PI_COFFEE_HOST_TOKEN:'fixture',
      PI_COFFEE_WEB_BIND:'127.0.0.1',PI_COFFEE_WEB_PORT:'0',PI_COFFEE_TRANSFER_BIND:'off',
      PI_COFFEE_BACKUP_ROOT:join(home,'backup'),
    },stdio:['ignore','pipe','pipe'],
  });
  let output='';
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{output+=chunk;});
  const exited=once(child,'close');
  try{
    if(exercise){
      const url=()=>output.match(/Web (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      await expect.poll(()=>Boolean(url()||child.exitCode!==null),{timeout:20000}).toBe(true);
      expect(url(),output).toBeTruthy();
      await exercise(url()!);
      child.kill('SIGTERM');
    }
    const [code]=await exited;
    expect(code,output).toBe(0);
    return output;
  }finally{
    if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
    await exited;
    await rm(home,{recursive:true,force:true});
  }
}

it('imports main without starting a service or interpreting the caller arguments and refuses controllers on individual roles',async()=>{
  const result=await launch(['--input-type=module','-e',`
    import assert from 'node:assert/strict';
    process.argv[2]='unrelated-command';
    const {run}=await import('./dist/src/main.js');
    assert.equal(typeof run,'function');
    for(const role of ['host','web','relay'])await assert.rejects(run(role,{}),/all/);
  `]);
  expect(result).not.toMatch(/Usage:|Host ws:|Web http:/);
},30000);

it('starts the regular all role with no command-line role or rolling controller',async()=>{
  const output=await launch(['dist/src/main.js'],async base=>{
    expect((await fetch(base+'/api/runtime')).status).toBe(200);
  });
  expect(output).toContain('Host ws://127.0.0.1:');
},30000);

it('hands the incumbent owner to the trusted controller before listening and closes it before releasing ownership',async()=>{
  const output=await launch(['--input-type=module','-e',`
    import {run} from './dist/src/main.js';
    import {WebBusinessController} from './dist/src/web/business-controller.js';
    import {HostBusinessController} from './dist/src/host/business-controller.js';
    import {ToolReleases} from './dist/src/host/tool-registry/releases.js';
    import {BrowserRouter} from './dist/src/web/browser-router.js';
    import {prepareBrowser} from './dist/src/web/browser-preview.js';
    import {artifacts,sha256} from './scripts/lib/artifacts.mjs';
    import {partDigest} from './scripts/lib/release-combination.mjs';
    import {releaseDataWindow} from './dist/src/host/release-data.js';
    import {join} from 'node:path';
    import {mkdir,readFile,stat,writeFile} from 'node:fs/promises';
    import assert from 'node:assert/strict';

    const directory=join(process.env.HOME,'release'),commit='b'.repeat(40);
    const marker=join(process.env.HOME,commit,'rollback','used');
    process.env.PI_COFFEE_REPOSITORY_ROLLBACK_FENCE=marker;
    await mkdir(join(process.env.HOME,commit,'rollback'),{recursive:true,mode:0o700});
    await writeFile(join(process.env.HOME,commit,'rollback','armed'),commit,{mode:0o600});
    await mkdir(join(directory,'dist/src/web'),{recursive:true});
    const file='dist/src/web/business.js';
    await writeFile(join(directory,file),await readFile(file));
    const manifest={formatVersion:1,sourceCommit:commit,role:'web',version:'2.0.5',runtime:await artifacts(join(directory,'dist')),dependencies:{}};
    await writeFile(join(directory,'release.json'),JSON.stringify(manifest));
    const web=new WebBusinessController(['pi','codex']),host=new HostBusinessController(),tools=new ToolReleases();
    const digest=partDigest(manifest,[file]);
    (await web.prepare({directory,commit,digest,manifestSha256:sha256(JSON.stringify(manifest))})).activate(null);
    const assets=join(directory,'public');
    await mkdir(assets);
    await writeFile(join(assets,'index.html'),'<head><script type="module" src="/app.js"></script></head>rolling-browser');
    await writeFile(join(assets,'app.js'),'export const id=1;');
    await writeFile(join(assets,'release-manifest.json'),JSON.stringify({sourceCommit:commit,version:manifest.version}));
    const browser=new BrowserRouter(await prepareBrowser(assets,{...manifest,role:'browser',assets:await artifacts(assets)}));
    let runtime;
    await run('all',{web,host,tools,browser,
      async ready(value){
        runtime=value;
        assert.throws(()=>value.host.address());
        assert.throws(()=>value.web.address());
        const {data}=value;
        data.assertHeld();
        const before=data.observe();
        assert.equal(before.writer,'held');
        assert.equal(before.format,1);
        assert.ok(before.ownerEpoch);
        const root=await stat(process.env.PI_COFFEE_WORKDIR,{bigint:true});
        assert.equal(before.mount,root.dev+':'+root.ino);
        assert.equal(before.rollbackProtected,false);
        assert.ok(data.checkpoints&&data.restore);
        const current={read:[1,2],write:1,repositoryGuard:true};
        await assert.rejects(releaseDataWindow(data,{from:current,to:{...current,write:2},rollback:current}),/custody/);
        const guard=await releaseDataWindow(data,{from:current,to:current,rollback:{...current,repositoryGuard:false}});
        await writeFile(marker,'used\\n',{mode:0o600});
        assert.throws(()=>guard.assertHeld(),/protection/);
        guard.release();
        console.log('rolling-ready');
      },
      async close(){
        runtime.data.assertHeld();
        await Promise.all([host.close(),web.close(),tools.close()]);
        console.log('rolling-closed');
      }
    });
    assert.ok(runtime);
    const base='http://127.0.0.1:'+runtime.web.address().port;
    const response=await fetch(base+'/api/runtime');
    assert.equal(response.status,200);
    assert.equal(response.headers.get('x-pi-coffee-web-handler'),digest);
    assert.match(await (await fetch(base+'/')).text(),/rolling-browser/);
    console.log('rolling-serving');
    process.kill(process.pid,'SIGTERM');
  `]);
  expect(output).toMatch(/rolling-ready[\s\S]+Host ws:[\s\S]+rolling-serving[\s\S]+rolling-closed/);
},35000);

it('refuses another Host before ownership and pins reloaded shared accounts to the local port and bearer',async()=>{
 const output=await launch(['--input-type=module','-e',`
   import assert from 'node:assert/strict';
   import * as main from './dist/src/main.js';const {run,residentRoutes}=main;
   process.env.PI_COFFEE_HOST_URL='ws://other.invalid:8788/host';
   await assert.rejects(run('all',{}),/resident Host/);
   const here={hostUrl:'ws://127.0.0.1:7101/host',hostToken:'local'};
   const routes={'1':here,'2':here};
   const pinned=residentRoutes(()=>routes,7101,'local',true);
   assert.deepEqual(pinned(),routes);
   for(const wrong of [{hostUrl:'ws://127.0.0.1:7102/host'},{hostToken:'other'},{user:'gitea-1'}]){
     routes['2']={...here,...wrong};
     assert.throws(pinned,/resident Host/);
   }
   routes['2']=here;
   assert.throws(()=>residentRoutes(()=>routes,7101,'local',false)(),/resident Host/);
   assert.throws(()=>residentRoutes(()=>routes,0,'local',true)(),/resident Host/);
   assert.deepEqual(pinned(),routes);
 `]);
 expect(output).not.toMatch(/Host ws:|Web http:/);
},30000);
