import { afterEach, expect, it, vi } from 'vitest';
import { HostServer } from '../src/host/server.js';
import { WebServer } from '../src/web/server.js';
import {releaseAgentIds} from '../plugin/agents/builtins.js';

const shutdown: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of shutdown.splice(0).reverse()) await close();
});

it('lists the supported engines without a native probe and forwards one readiness read without waiting for Grok', async () => {
  const grok = Promise.withResolvers<{ id: 'grok'; name: string; available: boolean }>();
  const probe = vi.fn(async (id: string) => id === 'grok' ? grok.promise : { id: 'codex' as const, name: 'Codex', available: true });
  const factory = {
    list: async () => [], delete: async () => false,
    create: async () => { throw Error('No native thread'); },
    engineAvailability: probe,
  };
  const host = new HostServer({ port: 0, token: 'fixture', requireUser: true, factory, scopeForUser: () => ({ factory }) });
  await host.start();
  shutdown.push(() => host.close());
  const web = new WebServer({ port: 0, allowUnauthenticated: true, defaultUser: 'alice', hostToken: 'fixture', hostUrl: `ws://127.0.0.1:${host.address().port}/host` });
  await web.start();
  shutdown.push(() => web.close());
  const base = `http://127.0.0.1:${web.address().port}`;
  try {
    const catalog = await fetch(base + '/api/engines/directory');
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toMatchObject({ desktop:{policy:'runner-only',availability:'unavailable',reason:'desktop_provider_unavailable'}, mishuEnabled:false, engines: expect.arrayContaining([{ id: 'codex', name: 'Codex' }]), chatEngines: ['pi', 'codex', 'antigravity'] });
    expect(probe).not.toHaveBeenCalled();
    const disabled = await fetch(base + '/api/mishu', {
      method:'POST', headers:{origin:base,'content-type':'application/json'},
      body:JSON.stringify({action:'select',id:'task',selected:true}),
    });
    expect(disabled.status).toBe(503);
    expect(await host.mishuRuntime('alice','task')).toEqual({extensions:[],env:{}});
    const pending = fetch(base + '/api/engines/grok');
    await vi.waitFor(() => expect(probe).toHaveBeenCalledWith('grok'));
    const codex = await fetch(base + '/api/engines/codex', { signal: AbortSignal.timeout(2000) });
    expect(await codex.json()).toMatchObject({ engine: { id: 'codex', available: true } });
    grok.resolve({ id: 'grok', name: 'Grok Build', available: false });
    expect(await (await pending).json()).toMatchObject({ engine: { id: 'grok', available: false } });
    expect((await fetch(`http://127.0.0.1:${host.address().port}/api/engines/codex`)).status).toBe(401);
  } finally {
    grok.resolve({ id: 'grok', name: 'Grok Build', available: false });
  }
});

it('advertises only the release Agents even when the routed Host has a broader directory',async()=>{
  const directory=['pi','codex','antigravity'] as const;
  const probe=vi.fn(async()=>({id:'codex' as const,name:'Codex',available:true}));
  const factory={
    list:async()=>[],delete:async()=>false,create:async()=>{throw Error('A directory request cannot open a session');},
    engineAvailability:probe,
    engineDirectory:()=>directory.map(id=>({id,name:id,enabled:true,chat:true,commandCatalog:true})),
    engines:async()=>directory.map(id=>({id,name:id,available:true})),
    forkModes:()=>['native' as const],
  };
  const host=new HostServer({port:0,token:'fixture',requireUser:true,factory,scopeForUser:()=>({factory})});
  await host.start();
  shutdown.push(()=>host.close());
  const web=new WebServer({port:0,agentIds:releaseAgentIds,allowUnauthenticated:true,defaultUser:'alice',
    hostToken:'fixture',hostUrl:`ws://127.0.0.1:${host.address().port}/host`});
  await web.start();
  shutdown.push(()=>web.close());
  const base=`http://127.0.0.1:${web.address().port}/api/engines`;
  for(const url of [base,base+'/directory']){
    const response=await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body=await response.json();
    expect(body.engines.map((row:{id:string})=>row.id)).toEqual(['pi','codex']);
    expect(body.chatEngines).toEqual(['pi','codex']);
    expect(Object.keys(body.forkModes)).toEqual(['pi','codex']);
  }
  expect((await fetch(base+'/antigravity/retry')).status).toBe(404);
  expect(probe).not.toHaveBeenCalled();
  expect((await (await fetch(base+'/codex/retry')).json()).engine).toMatchObject({id:'codex',available:true});
  expect(probe).toHaveBeenCalledExactlyOnceWith('codex',true);
});

it('persists new files under the native answer identity and hides attachments, old files and other accounts', async () => {
  const { mkdtemp, writeFile, mkdir, symlink, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { once } = await import('node:events');
  const { Workspaces } = await import('../src/host/workspaces.js');
  const { WebSocket } = await import('ws');
  const root = await mkdtemp(join(tmpdir(), 'coffee-answer-file-'));
  shutdown.push(() => rm(root, { recursive: true, force: true }));
  const stores = {
    alice: new Workspaces(join(root, 'alice'), {taskRoot: join(root, 'alice-bundles')}),
    bob: new Workspaces(join(root, 'bob'), {taskRoot: join(root, 'bob-bundles')}),
  };
  const task = await stores.alice.createChatConversation('sample');
  const {TransferServer} = await import('../src/host/transfer.js');
  const transfer = new TransferServer({port:0, host:'127.0.0.1', workdir:root});
  await transfer.start();
  shutdown.push(() => transfer.close());
  const token = transfer.issueToken('alice-fixture',root,task.id,stores.alice);
  await writeFile(join(task.cwd, 'old.html'), '<p>old</p>');
  await writeFile(join(root, 'unrelated.html'), '<p>other</p>');
  const standalone = '<!doctype html>\n<html lang="zh"><title>Fixture</title><p>Download fixture</p></html>';
  let emit = (_event: unknown) => {};
  const factory = { list: async () => [], delete: async () => false, create: async () => ({
    onEvent: (listener: (value: unknown) => void) => { emit = listener; return () => {}; },
    getState: async () => ({isStreaming: false, messageCount: 0}),
    getHistory: async () => ({entries: [], leafId: null}),
    stop: async () => {},
    prompt: async (text: string) => {
      emit({type:'agent_start'});
      if (text !== 'create result') {
        const existing = text === '给我下载已有网页';
        const answer = existing ? '文件在 old.html，另外两个路径是 other.html 和 ../attachments/input.pdf。'
          : '网页如下。\n\n```html\n'+standalone+'\n```';
        emit({type:'message_end',message:{role:'assistant',timestamp:existing?124:125,content:[{type:'text',text:answer}]}});
        emit({type:'agent_settled'});
        return;
      }
      await mkdir(join(task.cwd, 'output'));
      await writeFile(join(task.cwd, 'output', 'report.html'), '<p>report</p>');
      await writeFile(join(task.taskRoot!, 'artifacts', 'report.docx'), 'doc fixture');
      await writeFile(join(task.taskRoot!, 'artifacts', 'summary.md'), '# Summary');
      await writeFile(join(task.taskRoot!, 'attachments', 'input.pdf'), 'input');
      await symlink(join(root, 'unrelated.html'), join(task.cwd, 'other.html'));
      emit({type:'message_end',message:{role:'assistant',timestamp:123,content:[{type:'text',text:'Finished'}]}});
      emit({type:'agent_settled'});
    },
  }) };
  const start = async () => {
    const host = new HostServer({ port: 0, token: 'answer-fixture', requireUser: true, factory,
      scopeForUser: user => ({factory, workspaces: user==='alice' ? stores.alice : stores.bob}) });
    await host.start();
    shutdown.push(() => host.close());
    return host;
  };
  const get = (host: InstanceType<typeof HostServer>, user='alice', key='pi-message:123') => fetch(
    `http://127.0.0.1:${host.address().port}/api/conversations/${task.id}/deliveries?` + new URLSearchParams({key}),
    {headers:{ authorization:'Bearer answer-fixture', 'x-pi-coffee-user':user }},
  );
  let host = await start();
  expect((await get(host)).status).toBe(200);
  const ws = new WebSocket(`ws://127.0.0.1:${host.address().port}/host`, {headers:{authorization:'Bearer answer-fixture','x-pi-coffee-user':'alice'}});
  shutdown.push(async () => ws.terminate());
  const frames: Array<{type: string}> = [];
  ws.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
  await once(ws,'open');
  ws.send(JSON.stringify({v:1,type:'open',sessionId:task.id}));
  await vi.waitFor(() => expect(frames.some(frame => frame.type==='opened')).toBe(true));
  ws.send(JSON.stringify({v:1,type:'prompt',requestId:'example',text:'create result'}));
  // The opt-in slow-VM budget also covers durable file indexing before notification.
  // vi.waitFor otherwise uses its own one-second default, independent of testTimeout.
  const deliveryWait={timeout:Math.min(10000,Math.max(1000,Number(process.env.PI_COFFEE_TEST_TIMEOUT_MS)||1000))};
  await vi.waitFor(() => expect(frames.some(frame => frame.type==='answer_deliveries_changed')).toBe(true),deliveryWait);
  const first = await (await get(host)).json();
  expect(first.deliveries).toEqual([{
    key:'pi-message:123', files:[
      {path:'../artifacts/report.docx', available:true, version:expect.stringMatching(/^[a-f0-9]{64}$/)},
      {path:'../artifacts/summary.md', available:true, version:expect.stringMatching(/^[a-f0-9]{64}$/)},
      {path:'output/report.html', available:true, version:expect.stringMatching(/^[a-f0-9]{64}$/)},
    ],
  }]);
  const delivered = first.deliveries[0].files[0];
  const download = new URL('/api/localsend/v2/workspace-download',transfer.publicUrl());
  download.search = new URLSearchParams({scope:'alice-fixture',token,path:delivered.path,version:delivered.version}).toString();
  expect(await (await fetch(download)).text()).toBe('doc fixture');
  download.searchParams.set('path',join(task.taskRoot!,'artifacts','report.docx'));
  expect(await (await fetch(download)).text()).toBe('doc fixture');
  await writeFile(join(task.taskRoot!,'artifacts','report.docx'),'replaced document');
  expect((await fetch(download)).status).toBe(409);
  expect(await (await get(host,'alice','pi-message:456')).json()).toEqual({deliveries:[]});
  expect((await get(host,'bob')).status).toBe(404);
  ws.send(JSON.stringify({v:1,type:'prompt',requestId:'download-existing',text:'给我下载已有网页'}));
  await vi.waitFor(async () => expect((await (await get(host,'alice','pi-message:124')).json()).deliveries[0]?.files)
    .toEqual([{path:'old.html', available:true, version:expect.stringMatching(/^[a-f0-9]{64}$/)}]),deliveryWait);
  ws.send(JSON.stringify({v:1,type:'prompt',requestId:'download-standalone',text:'把页面给我下载'}));
  const saved = await vi.waitFor(async () => {
    const [row] = (await (await get(host,'alice','pi-message:125')).json()).deliveries;
    expect(row?.files).toEqual([{
      path:expect.stringMatching(/^\.\.\/artifacts\/answer-[a-f0-9]+\.html$/), available:true, version:expect.stringMatching(/^[a-f0-9]{64}$/),
    }]);
    return row.files[0];
  },deliveryWait);
  download.searchParams.set('path',saved.path);
  download.searchParams.set('version',saved.version);
  expect(await (await fetch(download)).text()).toBe(standalone+'\n');
  ws.terminate();
  await host.close();
  await rm(join(task.cwd,'output','report.html'));
  host = await start();
  expect((await (await get(host)).json()).deliveries[0].files).toContainEqual({path:'output/report.html',available:false});
});

it('reports installed versions without trusting arbitrary sources or exposing paths', async () => {
  const { mkdtemp, writeFile, mkdir, copyFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { readPluginProvenance } = await import('../src/host/plugin-provenance.js');
  const root = await mkdtemp(join(tmpdir(),'coffee-plugin-status-'));
  shutdown.push(() => rm(root,{recursive:true,force:true}));
  // Exercise the historical tarball path independently of the V2 workspace lock.
  await writeFile(join(root,'package-lock.json'),JSON.stringify({packages:{
    'node_modules/pi-coffee-lsp':{version:'0.4.8',
      resolved:'https://fixture.invalid/owner/pi-coffee/releases/download/candidates%2Fpi-1.4.0-abcdef01/pi-coffee-lsp-0.4.8.tgz',
      integrity:'sha512-BGEMamwEgmYNOSwHp9ZLGqs5/A1RRh/aH7e4/1ls/45v7QP2vZqe962b+2Ltmhd8mrVEG5PgzDX1U3RxpVAtQw=='}
  }}));
  const manifests = new Map<string,string>();
  async function packageRoot(folder: string, name: string, version: string, bundled = true) {
    const dir = join(root,folder);
    await mkdir(dir);
    const path = join(dir,'package.json');
    await writeFile(path,JSON.stringify({name,version,privatePath:'/never-public'}));
    if (bundled) manifests.set(name,path);
    return dir;
  }
  const lsp = await packageRoot('stock-lsp','pi-coffee-lsp','0.4.8');
  await packageRoot('stock-harness','pi-coffee-harness','0.3.5');
  const overridden = await packageRoot('custom-root','pi-coffee-harness','9.0.0',false);
  await packageRoot('stock-handoff','context-handoff','0.2.0-experimental.8');
  await packageRoot('stock-mishu','pi-coffee-mishu','0.4.0-experience.3');
  const factory = {list:async()=>[],delete:async()=>false,create:async()=>{throw Error('No native thread');}};
  const host = new HostServer({port:0,token:'plugin-fixture',factory,requireUser:true,
    pluginProvenance: mishuEligible => readPluginProvenance({releaseDir:root,selectedRoots:[lsp,overridden],mishuEligible,resolvePackage:name=>manifests.get(name)}),
  });
  await host.start();
  shutdown.push(() => host.close());
  const web = new WebServer({port:0,allowUnauthenticated:true,defaultUser:'alice',hostToken:'plugin-fixture',
    hostUrl:`ws://127.0.0.1:${host.address().port}/host`});
  await web.start();
  shutdown.push(() => web.close());
  const endpoint = `http://127.0.0.1:${web.address().port}/api/release`;
  const response = await fetch(endpoint);
  expect(response.status).toBe(200);
  const data = await response.json();
  expect(data.hostPlugins).toEqual(expect.arrayContaining([
    expect.objectContaining({name:'pi-coffee-lsp', state:'selected', installedVersion:'0.4.8', effectiveVersion:'0.4.8',
      artifactVersion:'0.4.8', integrity:expect.stringMatching(/^sha512-/)}),
    expect.objectContaining({name:'pi-coffee-harness',state:'override',installedVersion:'0.3.5',effectiveVersion:'9.0.0'}),
    expect.objectContaining({name:'context-handoff',state:'disabled'}),
    expect.objectContaining({name:'pi-coffee-mishu',state:'disabled',installedVersion:'0.4.0-experience.3'}),
  ]));
  expect(data.desktopPlugin).toEqual({availability:'unavailable'});
  expect(data.hostPlugins.find((p:{name:string})=>p.name==='pi-coffee-lsp')).not.toHaveProperty('source');
  expect(JSON.stringify(data)).not.toContain(root);
  expect(JSON.stringify(data)).not.toContain('never-public');
  const { readFile } = await import('node:fs/promises');
  const lockPath = join(root,'package-lock.json');
  const lock = JSON.parse(await readFile(lockPath,'utf8'));
  delete lock.packages['node_modules/pi-coffee-lsp'].integrity;
  await writeFile(lockPath,JSON.stringify(lock));
  const unknown = await (await fetch(endpoint)).json();
  expect(unknown.hostPlugins.find((plugin:{name:string})=>plugin.name==='pi-coffee-lsp')).not.toHaveProperty('source');
});
