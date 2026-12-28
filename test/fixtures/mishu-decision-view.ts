import {mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {chromium,type Browser} from 'playwright';
import {expect} from 'vitest';
import {WebServer} from '../../src/web/server.js';
import type {HostServer} from '../../src/host/server.js';

// The first two views are real Coffee history. The last is explicitly
// a line-wrap check on emitted plain text, never a WeChat device receipt.
export async function checkDecisionView(host:HostServer,defaultUser:string,secretaryId:string,
  reports:string[],replies:string[]) {
  const evidence=resolve(process.env.EVIDENCE_DIR||'.coffee-verification/mishu-wechat-decisions');
  await mkdir(evidence,{recursive:true});
  const web=new WebServer({host:'127.0.0.1',port:0,hostToken:'fixture',publicDir:resolve('public'),defaultUser,
    hostUrl:'ws://127.0.0.1:'+host.address().port+'/host'});
  let browser:Browser|undefined;
  try {
    await web.start();
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
    const tab=await browser.newPage({viewport:{width:1360,height:920}});
    const errors:string[]=[];
    tab.on('pageerror',error=>errors.push(error.message));
    tab.setDefaultTimeout(22_000);
    await tab.goto('http://127.0.0.1:'+web.address().port+'/conversations/'+secretaryId);
    const thread=tab.locator('#thread .assistant');
    const direct='本轮微信答复以核对结果为准。';
    const first=thread.filter({hasText:/海港.*连接超时.*等待您的指令/su,hasNotText:direct});
    const last=thread.filter({hasText:/海港.*响应超时.*决定.*不再自动重试/su,hasNotText:direct});
    const verified=thread.filter({hasText:/本轮微信答复.*海港.*响应超时.*决定.*不再自动重试/su});
    await first.waitFor();
    await tab.locator('.login-coffee').waitFor({state:'hidden'});
    await first.scrollIntoViewIfNeeded();
    await tab.screenshot({path:join(evidence,'decision-coffee-desktop.png')});
    await tab.setViewportSize({width:390,height:760});
    await tab.reload();
    await last.waitFor();
    await tab.locator('.login-coffee').waitFor({state:'hidden'});
    expect(await first.count()).toBe(1);
    expect(await last.count()).toBe(1);
    await verified.waitFor();
    expect(await verified.count()).toBe(1);
    expect(await thread.filter({hasText:direct}).count()).toBe(3);
    await verified.scrollIntoViewIfNeeded();
    await tab.screenshot({path:join(evidence,'decision-coffee-mobile.png')});
    expect(errors).toEqual([]);
    const preview=await browser.newPage({viewport:{width:390,height:760}});
    await preview.setContent('<meta charset="utf-8"><style>body{margin:20px;background:#f4f5f6;color:#191d25;font:16px/1.6 sans-serif}'+
      'header{font-size:14px;color:#41556b}p{white-space:pre-wrap;overflow-wrap:anywhere;background:white;padding:14px;border-radius:10px}'+
      '</style><header>合成 iLink · 文本排版预览 · 未验证真机送达</header><main></main>');
    await preview.locator('main').evaluate((el,answers)=>{
      for (const text of answers) {
        const p=document.createElement('p');
        p.textContent=text;
        el.appendChild(p);
      }
    },replies);
    expect(await preview.locator('p').allTextContents()).toEqual(replies);
    expect(await preview.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
      document.documentElement.scrollHeight<=innerHeight)).toBe(true);
    await preview.screenshot({path:join(evidence,'decision-synthetic-text-preview.png')});
    await writeFile(join(evidence,'decision.json'),JSON.stringify({reports,replies,widths:[1360,390],
      browser:browser.version(),syntheticIlink:true,syntheticProvider:true,deviceDeliveryVerified:false},null,2));
  } finally {
    await browser?.close();
    await web.close();
  }
}
