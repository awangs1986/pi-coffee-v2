import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {savedMishuScopes} from '../src/host/mishu-recovery.js';
import {begin, post} from './fixtures/mishu-wechat.js';

it('keeps the legacy coordinator closed after r1 withdrawal, including during rollback and rediscovery',async()=>{
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const starts:string[] = [];
  const other = new Workspaces(join(root,'bob','projects'));
  const factory = {list:async()=>[],delete:async()=>false,create:async({sessionId}:{sessionId:string})=>{
    starts.push(sessionId);
    throw Error('No native start expected');
  }};
  let host:HostServer;
  const launch = async(mode:'legacy'|'r1'|'off')=>{
    const workspaces = new Workspaces(join(root,'projects'));
    host = new HostServer({port:0,token:'fixture',workspaces,factory,
      scopeForUser:user=>{if(user!=='bob')throw Error('Unknown account');return {workspaces:other,factory};},
      mishuEnabled:mode!=='off',mishuLegacy:mode==='legacy',
      savedMishuScopes:()=>savedMishuScopes(root,workspaces.root,mode==='legacy'?'legacy':'roster')});
    await host.start();
    return workspaces;
  };
  try {
    const workspaces = await launch('legacy');
    for (const id of ['old','chosen','ordinary']) await workspaces.createChatConversation(id);
    await other.createChatConversation('old');
    const status = {action:'status',id:'old'};
    expect((await post(host!,{action:'select',id:'old',selected:true})).status).toBe(200);
    expect((await post(host!,{action:'select',id:'old',selected:true},'bob')).status).toBe(200);
    expect(await (await post(host!,status)).json()).toMatchObject({selected:true});
    expect((await host!.mishuRuntime(undefined,'old')).extensions).toHaveLength(1);
    await host!.close();

    await launch('r1');
    const menu = async()=> (await post(host,{action:'openRoster'})).json();
    expect(await menu()).toMatchObject({revision:0,selectedIds:[]});
    expect(await host!.mishuRuntime(undefined,'old')).toEqual({extensions:[],env:{}});
    const {secretaryId} = await begin(host!,'chosen');
    const {rosterToken,revision} = await menu();
    const removed = await post(host!,{action:'commitRoster',operationId:'remove',rosterToken,
      expectedRevision:revision,selectedIds:[]});
    expect(await removed.json()).toMatchObject({revision:2,selectedIds:[],watchedIds:[]});
    await host!.close();

    for (const mode of ['off','legacy'] as const) {
      const ordinary = await launch(mode);
      expect((await post(host!,status)).status).toBe(503);
      if (mode==='legacy') {
        expect(await (await post(host!,status,'bob')).json()).toMatchObject({selected:true});
        expect((await host!.mishuRuntime('bob','old')).extensions).toHaveLength(1);
      }
      for (const id of ['old',secretaryId,'ordinary'])
        expect(await host!.mishuRuntime(undefined,id)).toEqual({extensions:[],env:{}});
      expect(await ordinary.lookup('ordinary')).toMatchObject({id:'ordinary',workspaceKind:'chat'});
      await host!.close();
    }
    await launch('r1');
    expect(await menu()).toMatchObject({secretaryId,revision:2,selectedIds:[],watchedIds:[]});
    expect(starts).toEqual([]);
  } finally {await host!?.close();await cleanRosterTemp(root);}
},30_000);
