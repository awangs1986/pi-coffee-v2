import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdtemp, rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';

function request(host:HostServer, body:object) {
  return fetch('http://127.0.0.1:' + host.address().port + '/api/mishu', {
    method:'POST', headers:{authorization:'Bearer fixture','content-type':'application/json'},
    body:JSON.stringify(body),
  });
}

const peerKeys = (env:Record<string,string>) => Object.keys(env).filter(key => key.startsWith('PI_COFFEE_PEER_')).sort();

it('drops inherited collaboration in a real Pi secretary while ordinary Chat keeps its tools', async () => {
  const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
  const {openWindow} = await import('./fixtures/mishu-survey.js');
  const {buildHostChildEnv} = await import('../src/host/pi-adapter.js');
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app = await setupRosterPi(root);
  const inherited = {PI_COFFEE_PEER_TOKEN:'synthetic-only',PI_COFFEE_PEER_CLI:'unused-fixture',
    PI_COFFEE_PEER_URL:'http://127.0.0.1:1/unused'};
  try {
    // Simulate a stale launcher environment. The local model only responds
    // with text; there is no peer endpoint or tool execution in this test.
    for (const [key,value] of Object.entries(inherited)) vi.stubEnv(key,value);
    const {rosterToken} = await (await request(app.host,{action:'openRoster'})).json();
    const confirmation = await request(app.host,{action:'commitRoster',operationId:'menu',expectedRevision:0,
      selectedIds:[app.targetId],rosterToken});
    expect(confirmation.status).toBe(200);
    const {secretaryId} = await confirmation.json();
    const runtime = await app.host.mishuRuntime(undefined,secretaryId);
    const overlay = buildHostChildEnv({...inherited,...runtime.env});
    const child:Record<string,string | undefined> = {...inherited,...overlay};
    expect.soft(peerKeys(inherited).filter(key => child[key] !== undefined)).toEqual([]);
    const tools = async (id:string) => {
      const window = await openWindow(app.host,id);
      try {
        // The r1 tool activates for a named progress request only.
        await window.ask('海港进展如何？');
        return app.requests.at(-1).tools.map((tool:any) => tool.function.name);
      } finally {window.socket.close();}
    };
    const ordinary = await tools(app.otherId);
    expect(ordinary).toContain('peer_conversation');
    expect(ordinary).not.toContain('mishu');
    const secretary = await tools(secretaryId);
    expect.soft(secretary).toContain('mishu');
    expect(secretary).not.toContain('peer_conversation');
  } finally {
    vi.unstubAllEnvs();
    await app.close();
    await cleanRosterTemp(root);
  }
},70000);

it.each(['menu','existing Chat'])('keeps paired collaboration out of the secretary confirmed from %s', async origin => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  let host:HostServer;
  const workspaces = new Workspaces(join(root,'projects'), {peerEnvironment:task => host.peerEnvironment(undefined,task)});
  const runtime:{mode:'normal'|'emergency'} = {mode:'normal'};
  const factory = {list:async()=>[],create:async()=>{throw Error('Unexpected native start');},delete:async()=>false};
  const partner = new Workspaces(join(root,'empty-fixture','projects'));
  let partnerLookups = 0;
  host = new HostServer({port:0,token:'fixture',workspaces,mishuEnabled:true,runtimeStatus:()=>runtime,
    // An empty fixture under the same temporary root. No external service.
    collaborationScopes:'default,gitea-9000000000000001',
    scopeForUser:user => {
      partnerLookups++;
      if (user !== 'gitea-9000000000000001') throw Error('Unknown fixture');
      return {factory,workspaces:partner};
    },
    factory,
  });
  const list = (env:Record<string,string>) => fetch(env.PI_COFFEE_PEER_URL,{method:'POST',redirect:'error',
    headers:{authorization:'Bearer '+env.PI_COFFEE_PEER_TOKEN,'content-type':'application/json'},
    body:JSON.stringify({action:'list'})});
  try {
    const fromId = origin === 'menu' ? undefined : (await workspaces.createChatConversation('original')).id;
    await workspaces.createChatConversation('ordinary');
    await host.start();
    const {rosterToken} = await (await request(host,{action:'openRoster',fromId})).json();
    const original = fromId && await workspaces.runtimeEnvironment(fromId);
    const saved = await request(host,{action:'commitRoster',fromId,operationId:'assign',expectedRevision:0,
      selectedIds:['ordinary'],rosterToken});
    expect(saved.status).toBe(200);
    const {secretaryId} = await saved.json();
    if (fromId) expect(secretaryId).toBe(fromId);
    const keys = ['PI_COFFEE_PEER_CLI','PI_COFFEE_PEER_TOKEN','PI_COFFEE_PEER_URL'];
    const ordinary = await workspaces.runtimeEnvironment('ordinary');
    expect(peerKeys(ordinary)).toEqual(keys);
    expect((await host.mishuRuntime(undefined,'ordinary')).extensions).toEqual([]);
    expect((await host.mishuRuntime(undefined,secretaryId)).env.PI_COFFEE_MISHU_PROTOCOL).toBe('1');
    for (const mode of ['normal','emergency'] as const) {
      runtime.mode = mode;
      expect.soft(peerKeys(await workspaces.runtimeEnvironment(secretaryId))).toEqual([]);
      if (original) {
        expect(peerKeys(original)).toEqual(keys);
        expect.soft((await list(original)).status).toBe(403);
        expect.soft(partnerLookups).toBe(0);
      }
    }
    runtime.mode = 'normal';
    const control = await list(ordinary);
    expect(control.status).toBe(200);
    expect(await control.json()).toEqual({conversations:[],truncated:false});
  } finally {
    await host.close();
    await cleanRosterTemp(root);
  }
});

it('keeps an existing secretary isolated on an emergency cold start without recovering any accounts', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  let host:HostServer;
  const workspaces = new Workspaces(join(root,'projects'), {peerEnvironment:task => host.peerEnvironment(undefined,task)});
  let recoveries = 0;
  let partnerLookups = 0;
  const create = (mode:'normal'|'emergency') => new HostServer({
    port:0, token:'fixture', workspaces, mishuEnabled:true, runtimeStatus:()=>({mode}),
    collaborationScopes:'default,gitea-9000000000000001',
    scopeForUser:() => {partnerLookups++; throw Error('Unexpected partner lookup');},
    factory:{list:async()=>[],create:async()=>{throw Error('Unexpected native start');},delete:async()=>false},
    savedMishuScopes:async function* () {recoveries++; yield undefined;},
  });
  host = create('normal');
  try {
    for (const id of ['original','ordinary']) await workspaces.createChatConversation(id);
    await host.start();
    const fromId = 'original';
    const {rosterToken} = await (await request(host,{action:'openRoster',fromId})).json();
    const saved = await request(host,{action:'commitRoster',fromId,operationId:'assign',expectedRevision:0,
      selectedIds:['ordinary'],rosterToken});
    expect(await saved.json()).toMatchObject({secretaryId:fromId});
    await host.close();
    recoveries = 0;
    host = create('emergency');
    await host.start();
    expect(await (await request(host,{action:'capabilities'})).json()).toMatchObject({enabled:false,reason:'emergency'});
    await host.prepareRestoreScope(undefined);
    expect(await host.mishuRuntime(undefined,fromId)).toEqual({extensions:[],env:{}});
    expect(recoveries).toBe(0);
    expect(peerKeys(await workspaces.runtimeEnvironment('ordinary'))).toContain('PI_COFFEE_PEER_TOKEN');
    expect(peerKeys(await workspaces.runtimeEnvironment(fromId))).toEqual([]);
    // Simulate a saved roster appearing after a Chat capability was issued.
    // Both directories live under this test's isolated account.
    const ledger = join(workspaces.root,'.coffee','mishu','r1'), staged = join(root,'staged');
    await rename(ledger,staged);
    const prior = await workspaces.runtimeEnvironment(fromId);
    await rename(staged,ledger);
    expect(peerKeys(prior)).toContain('PI_COFFEE_PEER_TOKEN');
    const denied = await fetch(prior.PI_COFFEE_PEER_URL,{method:'POST',redirect:'error',
      headers:{authorization:'Bearer '+prior.PI_COFFEE_PEER_TOKEN,'content-type':'application/json'},
      body:JSON.stringify({action:'list'})});
    expect(denied.status).toBe(403);
    expect(partnerLookups).toBe(0);
  } finally {
    await host.close();
    await cleanRosterTemp(root);
  }
});

it('preserves the original window and roster when the Host enters emergency mode during confirmation', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const workspaces = new Workspaces(join(root,'projects'));
  const runtime:{mode:'normal'|'emergency'} = {mode:'normal'};
  const reading = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let pause = false;
  const host = new HostServer({port:0,token:'fixture',workspaces,mishuEnabled:true,runtimeStatus:()=>runtime,
    factory:{create:async()=>{throw Error('Unexpected native start');},delete:async()=>false,
      list:async()=>{
        if (pause) {reading.resolve(); await resume.promise;}
        return [];
      }},
  });
  try {
    for (const id of ['original','first','replacement']) await workspaces.createChatConversation(id);
    await host.start();
    const fromId = 'original';
    const open = async (operationId?:string) => (await request(host,{action:'openRoster',fromId,operationId})).json();
    const save = (menu:{revision:number;rosterToken:string},operationId:string,target:string) =>
      request(host,{action:'commitRoster',fromId,operationId,expectedRevision:menu.revision,
        selectedIds:[target],rosterToken:menu.rosterToken});
    const initial = await (await save(await open(),'first-save','first')).json();
    const original = {secretaryId:fromId,revision:1,selectedIds:['first']};
    expect(initial).toMatchObject(original);
    const menu = await open();
    pause = true;
    const pending = save(menu,'edit','replacement');
    await reading.promise;
    runtime.mode = 'emergency';
    pause = false;
    resume.resolve();
    expect((await pending).status).toBe(409);
    expect((await request(host,{action:'openRoster'})).status).toBe(503);
    runtime.mode = 'normal';
    const recovered = await open('edit');
    expect(recovered).toMatchObject(original);
    expect(recovered.committedRevision).toBeUndefined();
    expect((await workspaces.list()).conversations).toHaveLength(3);
    expect(await (await save(recovered,'confirm-again','replacement')).json()).toMatchObject({
      secretaryId:fromId,revision:2,selectedIds:['replacement'],
    });
  } finally {
    resume.resolve();
    await host.close();
    await cleanRosterTemp(root);
  }
});
