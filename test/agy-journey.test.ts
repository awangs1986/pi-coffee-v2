import {createHash, randomUUID} from 'node:crypto';
import {chromium, type Browser} from 'playwright';
import {expect, it} from 'vitest';
import {open, prepare} from './fixtures/v2-work.mjs';
import {withWorkbench, type Account} from './fixtures/agy/workbench.js';
import {SyntheticTarget} from './fixtures/agy/tools.js';
import {loopbackGo, reply, requestNonce} from './fixtures/agy/loopback.js';
import {testGoKey, type GoTarget} from './fixtures/agy/go.js';

const chat = 'nonce-chat', work = 'nonce-work';
const tag = (id:string) => createHash('sha256').update(id).digest('hex').slice(0,16);
const online = process.env.PI_COFFEE_AGY_ONLINE === 'A08';

async function send(browser:Browser, user:Account, task:string, text:string, expected:() => string,
                    target:SyntheticTarget, isLive:boolean) {
  const observer = await open(user, task);
  const context = await browser.newContext();
  try {
    const [name, value] = user.headers.cookie.split('=');
    await context.addCookies([{url:user.base, name, value, httpOnly:true}]);
    const page = await context.newPage();
    page.setDefaultTimeout(45000);
    const requests:string[] = [];
    let approvals = 0;
    page.on('websocket', socket => socket.on('framesent', ({payload}) => {
      const frame = JSON.parse(String(payload));
      if (frame.type === 'prompt') requests.push(frame.requestId);
      if (frame.type === 'ui_response' && frame.value === 'allow') approvals++;
    }));
    await page.goto(user.base + '/conversations/' + task);
    const origin = isLive ? '在线' : '回环';
    await page.locator('#agent-menu-btn[title*="AGY 模拟 · OpenCode Go / DeepSeek V4.1 Flash（' + origin + '）"]').waitFor();
    observer.frames.length = 0;
    await page.locator('#prompt:enabled').fill(text);
    await page.locator('#send:enabled').click();
    if (task === work) {
      const choice = page.getByRole('option', {name:'allow', exact:true});
      await choice.waitFor();
      expect(target.receipts.length).toBe(0);
      await expect.poll(() => observer.frames.some((f:any) => f.event?.type === 'native_request' &&
        f.event.title === 'coffee_read_nonce')).toBe(true);
      await choice.click();
    }
    await expect.poll(() => observer.frames.some((f:any) => f.event?.type === 'run_completed' || f.type === 'error'),
      {timeout:45000}).toBe(true);
    const events = observer.frames.map((f:any) => f.event).filter(Boolean);
    expect(events.filter((e:any) => e.type === 'run_completed').map((e:any) => e.status)).toEqual(['completed']);
    expect(requests.length).toBe(1);
    expect(approvals).toBe(task === work ? 1 : 0);
    const answer = expected();
    expect(events.filter((e:any) => e.type === 'message_delta').map((e:any) => e.delta).join('').includes(answer)).toBe(true);
    expect(events.filter((e:any) => e.type === 'message_completed').at(-1)?.text.trim() === answer).toBe(true);
    await expect.poll(async () => (await page.locator('#thread .assistant').last().innerText()).includes(answer),
      {timeout:10000}).toBe(true);
    const receipt = () => user.api('conversations/' + task + '/commands?requestId=' + encodeURIComponent(requests[0]));
    await expect.poll(async () => (await receipt()).commands.map((c:any) => c.state)).toEqual(['settled']);
    const row = (await user.api('workspace')).conversations.find((t:any) => t.id === task);
    expect(row.nativeBinding.state).toBe('bound');
    const tool = events.find((e:any) => e.type === 'tool_update' && e.status === 'completed');
    if (task === work) {
      expect(target.receipts.length).toBe(1);
      expect(JSON.parse(tool.result).operationId === target.receipts[0].operationId).toBe(true);
    } else expect(!!tool).toBe(false);
    return {request:tag(requests[0]), binding:tag(row.nativeBinding.id), approvals,
      ...(tool ? {call:tag(tool.id), operation:tag(target.receipts[0].operationId)} : {})};
  } finally { observer.socket.terminate(); await context.close(); }
}

async function journey(target:GoTarget) {
  const tools = new SyntheticTarget('alice', work, 'testing');
  const live = target.mode === 'online';
  const nonce = randomUUID();
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_PATH});
  let first:Awaited<ReturnType<typeof send>>;
  try {
    await withWorkbench({alice:{...target, tools}}, async ({alice}) => {
      await alice.api('workspace', {action:'conversation', workspaceKind:'chat', engine:'antigravity', id:chat});
      first = await send(browser, alice, chat, 'Repeat only this verification value: ' + nonce, () => nonce, tools, live);
      expect(alice.wire.length).toBe(1);
    }, async ({alice}) => {
      const again = await send(browser, alice, chat, 'Repeat only the verification value from my previous message.',
        () => nonce, tools, live);
      expect(again.binding).toBe(first.binding);
      expect(again.request).not.toBe(first.request);
      expect((await alice.evidence()).some(e => e.method === 'session/load' && e.binding === first.binding)).toBe(true);
      await prepare(alice, 'antigravity', work);
      expect(alice.wire.length).toBe(2);
      const result = await send(browser, alice, work,
        'Read the fresh random verification value for this isolated workspace. Return only the exact value. Do not guess.',
        () => tools.receipts[0].nonce, tools, live);
      const events = await alice.evidence();
      const model = events.filter(e => e.method === 'model/result');
      expect(model.map(e => e.binding)).toEqual([first.binding, first.binding, result.binding, result.binding]);
      expect(model.map(e => e.outcome)).toEqual(['stop', 'stop', 'tool_calls', 'stop']);
      for (const item of model) {
        expect(item).toMatchObject({mode:target.mode, provider:'opencode-go', requested:'deepseek-v4.1-flash',
          returned:'deepseek-v4.1-flash', inputTokens:expect.any(Number), outputTokens:expect.any(Number)});
        expect(item.inputTokens).toBeGreaterThan(0);
        expect(item.outputTokens).toBeGreaterThan(0);
        if (item.outcome === 'stop') expect(item.deltas).toBeGreaterThan(0);
      }
      expect(events.filter(e => e.method === 'session/permission')).toMatchObject([
        {choice:'allow', binding:result.binding, call:result.call},
      ]);
      expect(events.filter(e => e.method === 'coffee/result')).toMatchObject([
        {outcome:'observed', binding:result.binding, call:result.call, operation:result.operation},
      ]);
      const wire = alice.wire;
      expect(wire.map(r => r.tool)).toEqual(['none', 'none', 'offered', 'result']);
      expect(wire.every(r => r.origin === (live ? 'https://opencode.ai' : 'loopback') &&
        r.path === '/inference/go/openai/v1/chat/completions' && r.model === 'deepseek-v4.1-flash')).toBe(true);
      expect(wire[3].call).toBe(result.call);
      expect(wire[0].route).toBe(wire[1].route);
      expect(wire[2].route).toBe(wire[3].route);
      expect(wire[0].route).not.toBe(wire[2].route);
      console.info(JSON.stringify({acp:'simulated', google:'unverified', upstream:target.mode,
        chat:[first, again], work:result, model, wire, verificationValuesMatched:true}));
    });
  } finally { await browser.close(); }
}

// The online path has no fallback. A failed request consumes one of four slots.
it.runIf(online)('uses the designated Go model for Chat recall and an approved Work tool answer', async () => {
  await journey({mode:'online', requests:4, credential:testGoKey});
}, 240000);

it.runIf(!online && process.env.PI_COFFEE_AGY_BROWSER === '1')('exercises the same browser observations on synthetic SSE only', async () => {
  const upstream = await loopbackGo((res, {body}) => {
    if (body.tools) return requestNonce(res, body.model);
    const last = body.messages.at(-1);
    const answer = last.role === 'tool' ? JSON.parse(last.content).nonce : body.messages[0].content.split(' ').at(-1);
    reply(res, [answer]);
  });
  try { await journey({...upstream.target, requests:4}); }
  finally { await upstream.close(); }
}, 120000);
