import {expect, it} from 'vitest';
import {chromium} from 'playwright';
import {open, prepare, until} from './fixtures/v2-work.mjs';
import {loopbackGo, reply} from './fixtures/agy/loopback.js';
import {withWorkbench} from './fixtures/agy/workbench.js';

it('streams the first scoped AGY Chat and Work turns through authenticated Web, Host, ACP and SSE', async () => {
  const upstream = await loopbackGo((res, request) =>
    reply(res, ['answer ', request.body.messages[0].content.split('\n')[0]]));
  try {
    await withWorkbench({alice:upstream.target, bob:upstream.target}, async ({alice, bob}) => {
      const id = 'shared-id';
      const start=await fetch(alice.base+'/auth/login',{redirect:'manual'});
      const state=new URL(start.headers.get('location')!).searchParams.get('state')!;
      const guessed=await fetch(alice.base+'/auth/callback?'+new URLSearchParams({state,code:'alice'}),{
        redirect:'manual',headers:{cookie:start.headers.get('set-cookie')!.split(';')[0]},
      });
      expect(guessed.headers.get('location')).toContain('error=');
      const chat = await alice.api('workspace', {action:'conversation', workspaceKind:'chat', engine:'antigravity', id});
      const work = await prepare(bob, 'antigravity', id);
      expect(chat.workspaceKind).toBe('chat');
      expect(chat.projectId).toBeUndefined();
      expect(work.cwd).not.toBe(chat.cwd);
      expect(upstream.requests).toHaveLength(0);

      for (const [user, text, kind] of [[alice, 'alpha', 'chat'], [bob, 'beta', 'work']] as const) {
        const {engines, chatEngines} = await user.api('engines/directory');
        expect(engines).toMatchObject([{id:'antigravity', name:'AGY 模拟 · OpenCode Go / DeepSeek V4.1 Flash（回环）'}]);
        expect(chatEngines).toEqual(['antigravity']);
        const client = await open(user, id);
        expect(client.opened.engine).toBe('antigravity');
        client.send({type:'prompt', requestId:'same-request', text});
        await client.next((f:any) => f.type === 'ack' && f.requestId === 'same-request');
        const completed = await client.next((f:any) => f.event?.type === 'run_completed');
        expect(completed.event.status).toBe('completed');
        const events = client.frames.filter((f:any) => f.type === 'event').map((f:any) => f.event);
        expect(events.filter((e:any) => e.type === 'message_delta').map((e:any) => e.delta)).toEqual(['answer ', text]);
        expect(events).toContainEqual(expect.objectContaining({
          type:'tool_update', name:'inspect_workspace', result:kind, status:'completed',
        }));
        const page = await until(() => user.api('conversations/'+id+'/page'),
          (value:any) => value.entries.some((e:any) => e.kind === 'assistant'), 'AGY reply');
        expect(page.entries.filter((e:any) => e.kind === 'assistant')).toMatchObject([{text:'answer ' + text}]);
      }
      expect(upstream.requests.map(request => request.body.messages)).toEqual([
        [{role:'user', content:'alpha'}],
        [{role:'user', content:'beta\n[PI Coffee Host environment]\nSynthetic Work checkout shared-id'}],
      ]);
      expect(new Set(upstream.requests.map(request => request.route)).size).toBe(2);
    });
  } finally { await upstream.close(); }
}, 30000);

it.runIf(process.env.PI_COFFEE_AGY_BROWSER === '1')('shows simulated origin and first replies in two separate browser profiles', async () => {
  const upstream = await loopbackGo();
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_PATH});
  try {
    await withWorkbench({alice:upstream.target, bob:upstream.target}, async ({alice, bob}) => {
      const chat = await alice.api('workspace', {action:'conversation', workspaceKind:'chat', engine:'antigravity', id:'agy-chat'});
      const work = await prepare(bob, 'antigravity', 'agy-work');
      for (const [account, id] of [[alice, chat.id], [bob, work.id]] as const) {
        const page = await browser.newPage();
        const [name, value] = account.headers.cookie.split('=');
        await page.context().addCookies([{url:account.base, name, value, httpOnly:true}]);
        await page.goto(account.base + '/conversations/' + id);
        await page.locator('#agent-menu-btn[title*="AGY 模拟"]').waitFor();
        await page.locator('#prompt:enabled').fill('synthetic ' + id);
        await page.locator('#send:enabled').click();
        await page.locator('#thread .assistant').filter({hasText:'synthetic reply'}).first().waitFor();
        await page.locator('#stop').waitFor({state:'hidden'});
      }
      expect(upstream.requests).toHaveLength(2);
    });
  } finally { await browser.close(); await upstream.close(); }
}, 90000);

it('keeps an accepted turn running across browser detach and rejects a repeated request', async () => {
  let finish: (() => void) | undefined;
  const upstream = await loopbackGo(res => { finish = () => reply(res); });
  try {
    await withWorkbench({alice:upstream.target}, async ({alice}) => {
      const id = 'detach';
      await alice.api('workspace', {action:'conversation', workspaceKind:'chat', engine:'antigravity', id});
      const client = await open(alice, id);
      const request = {type:'prompt', requestId:'initial', text:'synthetic'};
      client.send(request);
      await client.next((f:any) => f.type === 'ack' && f.requestId === request.requestId);
      await until(() => !!finish, Boolean, 'in-flight ACP request');
      client.socket.terminate();
      finish!();
      const receipt = () => alice.api('conversations/' + id + '/commands?requestId=initial');
      const settled = await until(receipt, (r:any) => r.commands[0]?.state === 'settled', 'AGY settlement');
      const again = await open(alice, id);
      again.send(request);
      expect((await again.next((f:any) => f.requestId === 'initial' && ['ack','error'].includes(f.type))).type).toBe('error');
      expect((await receipt()).commands).toEqual(settled.commands);
      expect(upstream.requests).toHaveLength(1);
    });
  } finally { await upstream.close(); }
}, 30000);
