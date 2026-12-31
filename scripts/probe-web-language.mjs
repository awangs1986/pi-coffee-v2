#!/usr/bin/env node
// Browser-only integration: real entry and browser modules, loopback fixture for identity/status only.
// Run from repository root: node scripts/probe-web-language.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { chromium } from 'playwright';

const base = resolve('public');
const types = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.webp':'image/webp','.gif':'image/gif'};
const calls = [];
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  if (pathname.startsWith('/api/')) {
    calls.push(req.method + ' ' + pathname);
    const data = pathname === '/api/auth/status' ? {auth:false, user:null} :
      { conversations:[], projects:[], sessions:[], repositories:[], groups:[], engines:[] };
    res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify(data)); return;
  }
  const path = resolve(base, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!path.startsWith(base + sep)) {res.writeHead(404);res.end();return;}
  try { const body=await readFile(path); res.writeHead(200, {'content-type':types[extname(path)] || 'application/octet-stream'});res.end(body); }
  catch {res.writeHead(404);res.end();}
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH || undefined, headless:true});
  const page = await browser.newPage({locale:'en-US',viewport:{width:1440,height:960}});
  const errors = [];
  page.on('pageerror', err => errors.push(err.stack || String(err)));
  await page.goto('http://127.0.0.1:' + server.address().port);
  const open = async () => {
    await page.locator('#brand-menu-btn').click();
    await page.locator('#preferences').click();
    await page.locator('#web-language').waitFor({state:'visible'});
  };
  await open();
  const locale = page.locator('#web-language');
  assert.equal(await locale.inputValue(),'zh-CN','fresh browsers retain historical Chinese default');
  const originalTitle = await page.locator('#settings-title').textContent();
  assert.match(originalTitle,/工作台设置/);
  // Sentinel copies are scoped to a rendered message, editor and dynamically owned title.
  await page.evaluate(() => {
    const n=document.createElement('div'); n.id='language-test-original'; n.className='msg assistant';
    const b=document.createElement('code');b.dataset.i18n='ui.project';b.textContent='设置 / const x = "搜索";';n.append(b);
    document.querySelector('#thread').append(n);
    const prompt=document.querySelector('#prompt'); prompt.value='尚未提交的中文草稿';
  });
  await locale.selectOption('en');
  assert.equal(await page.locator('html').getAttribute('lang'),'en');
  assert.doesNotMatch(await page.locator('#settings-title').textContent(),/[\u4e00-\u9fff]/);
  assert.equal(await page.locator('#language-test-original').textContent(),'设置 / const x = "搜索";');
  assert.equal(await page.locator('#prompt').inputValue(),'尚未提交的中文草稿');
  assert.ok(await page.locator('#new-task svg').count());
  await page.reload();
  await open();
  assert.equal(await locale.inputValue(),'en');
  for (const [code,name] of [['fr','Français'],['ja','日本語'],['ko','한국어'],['es','Español']]) {
    assert.equal(await locale.locator('option[value="'+code+'"]').textContent(),name);
    const sentinel='Original user draft 中文';
    await page.evaluate(text=>{
      document.querySelector('#prompt').value=text;
      const msg=document.createElement('div');msg.id='language-test-original';msg.className='msg assistant';
      const source=document.createElement('code');source.dataset.i18n='ui.project';source.textContent=text;
      msg.append(source);document.querySelector('#thread').append(msg);
    },sentinel);
    await locale.selectOption(code);
    assert.equal(await page.locator('html').getAttribute('lang'),code);
    const label=await page.locator('#settings-title').textContent();
    assert.notEqual(label,originalTitle);
    assert.notEqual(label,'Workbench settings');
    assert.equal(await page.locator('#prompt').inputValue(),sentinel);
    assert.equal(await page.locator('#language-test-original').textContent(),sentinel);
    await page.reload();
    await open();
    assert.equal(await locale.inputValue(),code);
    assert.equal(await page.locator('#settings-title').textContent(),label);
    console.log('PASS: '+name+' live switch and reload');
  }
  const upload = async xml => page.locator('#web-language-import').setInputFiles({
    name:'fr.xml',mimeType:'application/xml',buffer:Buffer.from(xml)
  });
  const key=await page.locator('#settings-title').getAttribute('data-i18n');
  await upload('<language locale="fr" name="Replacement" version="1"><message id="'+key+'">Invalid overwrite</message></language>');
  await page.waitForFunction(()=>document.getElementById('web-language-status').textContent.length>0);
  assert.equal(await locale.inputValue(),'es');
  await locale.selectOption('fr');
  assert.notEqual(await page.locator('#settings-title').textContent(),'Invalid overwrite');
  const wrap = (id,body) => '<language locale="fr-CA" name="Français (Canada)" version="1"><message id="'+id+'">'+body+'</message></language>';
  await upload(wrap(key,'Options &lt;img src=x&gt;'));
  await page.waitForFunction(()=>document.documentElement.lang==='fr-CA');
  assert.equal(await page.locator('#settings-title').textContent(),'Options <img src=x>');
  assert.equal(await page.locator('#settings-title img').count(),0);
  assert.match(await page.locator('#web-language-import').locator('..').textContent(),/导入 XML 语言包/,'missing keys fall back to Chinese');
  await upload('<!DOCTYPE language SYSTEM "https://invalid.example/unsafe.dtd">'+wrap(key,'no'));
  await page.waitForFunction(()=>document.getElementById('web-language-status').textContent.length>0);
  assert.equal(await locale.inputValue(),'fr-CA','bad pack does not change selection');
  assert.equal(await page.locator('#settings-title').textContent(),'Options <img src=x>');
  await page.reload(); await open();
  assert.equal(await locale.inputValue(),'fr-CA');
  assert.equal(await page.locator('#settings-title').textContent(),'Options <img src=x>');
  await locale.selectOption('zh-CN');
  assert.equal(await page.locator('#settings-title').textContent(),originalTitle);
  assert.ok(!calls.some(call=>/language|locale/.test(call)), 'language selection and import stay local');
  assert.deepEqual(errors,[], [...new Set(errors)].join('\n'));
  console.log('PASS: real Browser entry; default, English switch, drafts/content, persistence, XML import, text safety, missing key, invalid pack, Chinese restore.');
} finally {
  await browser?.close(); server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
}
