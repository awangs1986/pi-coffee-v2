import {randomUUID} from 'node:crypto';
import {chromium,type BrowserContext,type Page} from 'playwright';
import {expect} from 'vitest';

type Account = 'alice'|'bob';
type Input = {url:string; cookies:Record<string,string>; build:string};

async function identity(page:Page) {
  return page.evaluate(async()=>{
    const response = await fetch('/auth/me',{cache:'no-store',redirect:'error'});
    if (!response.ok) return null;
    const {auth,user} = await response.json();
    return auth && (typeof user==='string'?user:user?.login);
  });
}

async function taskPage(context:BrowserContext, url:string, account:Account, digest:string, generation:'A'|'B') {
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  let documents = 0, engine:string|undefined, history = false;
  const errors:string[] = [];
  page.on('request',request=>{
    if (request.isNavigationRequest() && request.frame()===page.mainFrame()) documents++;
  });
  page.on('response',response=>{
    if(response.status()>=400)errors.push(String(response.status())+" "+new URL(response.url()).pathname);
  });
  page.on('pageerror',error=>errors.push(error.name));
  page.on('websocket',socket=>{
    socket.on('framereceived',({payload})=>{
      const frame = JSON.parse(String(payload));
      if (frame.type==='opened' && frame.sessionId==='task') engine = frame.engine;
      if (frame.type==='history' && frame.sessionId==='task' && Array.isArray(frame.entries)) history = true;
    });
    socket.on('framesent',({payload})=>{
      const {type} = JSON.parse(String(payload));
      if (type==='prompt' || type==='ui_response') errors.push(type);
    });
  });
  const response = await page.goto(new URL('/conversations/task',url).href,{waitUntil:'domcontentloaded'});
  expect(response?.status()).toBe(200);
  await expect.poll(()=>({engine,history}),{timeout:15000}).toEqual({engine:account==='alice'?'codex':'pi',history:true});
  await page.locator('.login-coffee').waitFor({state:'hidden'});
  await page.locator('#prompt').waitFor();
  const thread = await page.locator('#thread').elementHandle();
  const verify = async()=>{
    expect(documents).toBe(1);
    expect(errors).toEqual([]);
    expect(await identity(page)).toBe(account);
    expect(await thread.evaluate(node=>node.isConnected && node===document.querySelector('#thread'))).toBe(true);
    expect(await page.locator('meta[name="coffee-build"]').getAttribute('content')).toBe(digest);
    expect(await page.evaluate(()=>(globalThis as any).coffeeJourneyBuild)).toBe(generation);
    expect(await page.locator('script[src="/assets/'+digest+'/app.js"]').count()).toBe(1);
    if (account==='bob') expect(await page.locator('body').innerText()).not.toContain('alpha-first');
  };
  await verify();
  return {page,verify};
}

/** Real, independent browser profiles. The journey drives the turns over a
 * separate authenticated connection, so these tabs must never submit them. */
export async function openPages({url,cookies,build}:Input) {
  const base = new URL(url);
  if (base.protocol!=='http:' || base.hostname!=='127.0.0.1' || !base.port) throw Error('Expected a loopback workbench');
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH??process.env.BROWSER_EXECUTABLE});
  const open = async(account:Account)=>{
    const context = await browser.newContext({viewport:{width:1440,height:960}});
    const raw = cookies[account], split = raw.indexOf('=');
    if (split<1 || split===raw.length-1 || raw.includes(';')) throw Error('Invalid journey cookie');
    await context.addCookies([{name:raw.slice(0,split),value:raw.slice(split+1),url:base.origin,httpOnly:true}]);
    return taskPage(context,url,account,build,'A');
  };
  try {
    const [alice,bob] = await Promise.all([open('alice'),open('bob')]);
    const cdp = await alice.page.context().newCDPSession(alice.page);
    const draft = 'Unsent '+randomUUID();
    const prompt = alice.page.locator('#prompt');
    const text = (value:string)=>alice.page.locator('#thread').filter({hasText:value}).waitFor();
    let fresh:Awaited<ReturnType<typeof taskPage>>;
    const original = async()=>{
      await Promise.all([alice.verify(),bob.verify()]);
      expect(await prompt.inputValue()).toBe(draft);
      expect(await bob.page.locator('#prompt').inputValue()).not.toContain(draft);
      expect(await alice.page.evaluate(()=>(globalThis as any).journeyBlank)).toBe(false);
    };
    return {
      async hold(){
        await Promise.all([text('alpha-first'),bob.page.locator('#ui-modal:not(.hidden)').waitFor()]);
        await prompt.fill(draft);
        await alice.page.evaluate(()=>{
          const thread = document.querySelector<HTMLElement>('#thread')!;
          (globalThis as any).journeyBlank = false;
          requestAnimationFrame(function check(){
            if (!thread.isConnected || !thread.getBoundingClientRect().height ||
                !thread.innerText.includes('alpha-first') || document.querySelector('.login-coffee'))
              (globalThis as any).journeyBlank = true;
            requestAnimationFrame(check);
          });
        });
        await cdp.send('Page.setWebLifecycleState',{state:'frozen'});
      },
      async wake(nextBuild:string){
        expect(nextBuild).not.toBe(build);
        await cdp.send('Page.setWebLifecycleState',{state:'active'});
        await alice.page.bringToFront();
        await text('alpha-next');
        await original();
        fresh = await taskPage(alice.page.context(),url,'alice',nextBuild,'B');
      },
      async back(previousBuild:string){
        expect(previousBuild).toBe(build);
        await text('alpha-last');
        const visible=await alice.page.locator('#thread').innerText();
        expect(visible.match(/alpha-(?:first|next|last)/g)).toEqual(['alpha-first','alpha-next','alpha-last']);
        await original();
        await fresh.verify();
        await taskPage(bob.page.context(),url,'bob',previousBuild,'A');
        await original();
      },
      close:()=>browser.close(),
    };
  } catch(error) { await browser.close(); throw error; }
}
