import {expect, it} from 'vitest';
import {chromium} from 'playwright';
import {open, until} from './fixtures/v2-work.mjs';
import {loopbackGo} from './fixtures/agy/loopback.js';
import {withWorkbench, type Account} from './fixtures/agy/workbench.js';

const id = 'controls';
async function chat(account:Account) {
  await account.api('workspace', {action:'conversation', id, engine:'antigravity', workspaceKind:'chat'});
  return open(account, id);
}

it.each(['allow','deny'])('accepts one %s decision across detach before draining a queued follow-up', async choice => {
  const upstream = await loopbackGo();
  try {
    await withWorkbench({alice:{...upstream.target, approval:true}}, async ({alice}) => {
      const client = await chat(alice);
      client.send({type:'prompt', text:'first', requestId:'first'});
      const pending = (await client.next((f:any) => f.event?.type === 'native_request')).event;
      expect(pending.options).toEqual(['allow','deny']);
      client.send({type:'prompt', mode:'follow_up', text:'second', requestId:'second'});
      await client.next((f:any) => f.type === 'ack' && f.requestId === 'second');
      client.socket.terminate();
      const next = await open(alice, id);
      expect((await next.next((f:any) => f.event?.type === 'native_request')).event.id).toBe(pending.id);
      expect(upstream.requests).toHaveLength(0);
      next.send({type:'ui_response', requestId:'decision', id:pending.id, value:choice});
      await until(() => next.frames.filter((f:any) => f.event?.type === 'run_completed').length,
        (count:number) => count === 2, 'two separate terminal events');
      expect(upstream.requests.map(r => r.body.messages.at(-1).content)).toEqual(
        choice === 'allow' ? ['first','second'] : ['second']);
      const events = await alice.evidence();
      expect(events.filter(e => e.method === 'session/permission')).toMatchObject([{choice}]);
      expect(events.filter(e => e.method === 'workspace/inspect')).toHaveLength(choice === 'allow' ? 2 : 1);
      next.send({type:'ui_response', requestId:'late', id:pending.id, value:'allow'});
      expect(await next.next((f:any) => f.type === 'error' && f.requestId === 'late')).toMatchObject({
        code:'unknown_ui_request',
      });
      expect((await alice.evidence()).filter(e => e.method === 'session/permission')).toHaveLength(1);
    });
  } finally { await upstream.close(); }
}, 30000);

it('cancels a live upstream connection once, keeps the partial reply and does not replay the request', async () => {
  let disconnected = false;
  const upstream = await loopbackGo(res => {
    res.on('close', () => { disconnected = true; });
    res.writeHead(200, {'content-type':'text/event-stream'});
    res.write('data: {"model":"deepseek-v4.1-flash","choices":[{"delta":{"content":"partial"}}]}\n\n');
  });
  try {
    await withWorkbench({alice:upstream.target}, async ({alice}) => {
      const client = await chat(alice);
      client.send({type:'prompt', requestId:'slow', text:'first'});
      await client.next((f:any) => f.event?.delta === 'partial');
      client.send({type:'abort', requestId:'stop'});
      const done = await client.next((f:any) => f.event?.type === 'run_completed');
      expect(done.event.status).toBe('interrupted');
      await until(() => disconnected, Boolean, 'upstream closed');
      expect((await alice.evidence()).filter(e => e.method === 'session/terminal')).toMatchObject([{outcome:'cancelled'}]);
    }, async ({alice}) => {
      const reopened = await open(alice, id);
      const history = await reopened.next((f:any) => f.type === 'history');
      expect(history.entries).toContainEqual(expect.objectContaining({kind:'assistant', text:'partial'}));
      expect(upstream.requests).toHaveLength(1);
    });
  } finally { await upstream.close(); }
}, 30000);

it('cancels while waiting for approval and ignores a late allow', async () => {
  const upstream = await loopbackGo();
  try {
    await withWorkbench({alice:{...upstream.target, approval:true}}, async ({alice}) => {
      const client = await chat(alice);
      client.send({type:'prompt', requestId:'waiting', text:'first'});
      const pending = (await client.next((f:any) => f.event?.type === 'native_request')).event;
      client.send({type:'abort', requestId:'stop'});
      await client.next((f:any) => f.event?.status === 'interrupted');
      client.send({type:'ui_response', requestId:'stale', id:pending.id, value:'allow'});
      await client.next((f:any) => f.type === 'error' && f.requestId === 'stale');
      const events = await alice.evidence();
      expect(events.filter(e => e.method === 'session/permission')).toMatchObject([{choice:'cancelled'}]);
      expect(events.some(e => e.method === 'workspace/inspect')).toBe(false);
      expect(upstream.requests).toHaveLength(0);
    });
  } finally { await upstream.close(); }
}, 20000);

it.each(['timeout','rate_limited','stream_failed'])('shows %s once and leaves a failed request for inspection', async outcome => {
  const upstream = await loopbackGo(res => {
    if (outcome === 'rate_limited') res.writeHead(429).end('private diagnostic');
    if (outcome === 'stream_failed') {
      res.writeHead(200, {'content-type':'text/event-stream'});
      res.end('data: {"model":"deepseek-v4.1-flash","choices":[{"delta":{"content":"unfinished"}}]}\n\n');
    }
  });
  try {
    await withWorkbench({alice:{...upstream.target, timeoutMs:1000}}, async ({alice}) => {
      const client = await chat(alice);
      client.send({type:'prompt', requestId:'failure', text:'synthetic'});
      await client.next((f:any) => f.type === 'error' && f.code === 'agent_interrupted');
      expect(client.frames.some((f:any) => f.event?.status === 'failed' && f.event.result === outcome)).toBe(true);
      expect(JSON.stringify(client.frames)).not.toContain('private diagnostic');
      const terminal = (await alice.evidence()).filter(e => e.method === 'session/terminal');
      expect(terminal).toMatchObject([{outcome}]);
      const receipt = await until(() => alice.api('conversations/' + id + '/commands?requestId=failure'),
        (r:any) => r.commands[0]?.state === 'uncertain', 'failed request receipt');
      expect(receipt.commands).toHaveLength(1);
    }, async ({alice}) => {
      const client = await open(alice, id);
      const history = await client.next((f:any) => f.type === 'history');
      expect(history.entries).toContainEqual(expect.objectContaining({kind:'tool', isError:true, result:outcome}));
      expect(upstream.requests).toHaveLength(1);
    });
  } finally { await upstream.close(); }
}, 30000);

it.runIf(process.env.PI_COFFEE_AGY_BROWSER === '1')('approves and stops an in-flight generation with the browser controls', async () => {
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_PATH});
  let disconnected = false;
  const upstream = await loopbackGo(res => {
    res.on('close', () => { disconnected = true; });
    res.writeHead(200, {'content-type':'text/event-stream'});
    res.write('data: {"model":"deepseek-v4.1-flash","choices":[{"delta":{"content":"partial"}}]}\n\n');
  });
  try {
    await withWorkbench({alice:{...upstream.target, approval:true}}, async ({alice}) => {
      await alice.api('workspace', {action:'conversation', id, engine:'antigravity', workspaceKind:'chat'});
      const page = await browser.newPage();
      const [name, value] = alice.headers.cookie.split('=');
      await page.context().addCookies([{url:alice.base, name, value, httpOnly:true}]);
      await page.goto(alice.base + '/conversations/' + id);
      await page.locator('#agent-menu-btn[title*="AGY 模拟"]').waitFor();
      await page.locator('#prompt:enabled').fill('synthetic slow turn');
      await page.locator('#send:enabled').click();
      await page.getByRole('option', {name:'allow', exact:true}).click();
      await page.locator('#thread .assistant').filter({hasText:'partial'}).first().waitFor();
      await page.locator('#stop').click();
      await until(() => disconnected, Boolean, 'browser cancellation');
      await page.locator('#stop').waitFor({state:'hidden'});
      expect(upstream.requests).toHaveLength(1);
    });
  } finally { await browser.close(); await upstream.close(); }
}, 90000);
