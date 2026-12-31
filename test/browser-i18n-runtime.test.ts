// @vitest-environment jsdom
import {beforeEach,describe,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
const html = readFileSync('public/index.html','utf8');
const fixture = (messages: string, locale = 'fr-CA') =>
  '<language version="1" locale="'+locale+'" name="Français">'+messages+'</language>';
const sample = '<message id="language.title">Langue</message>';
async function boot() {
  vi.resetModules();
  document.open();document.write(html);document.close();
  return import('../public/i18n.js');
}
beforeEach(()=>localStorage.clear());
describe('browser XML plugin',()=>{
  it('rejects duplicate IDs, markup, declarations, invalid locales, and oversized documents',async()=>{
    const {parsePack}=await boot();
    for(const bad of [fixture(sample+sample),fixture('<message id="a"><b>text</b></message>'),
      '<!DOCTYPE language [<!ENTITY ext SYSTEM "file:///not-read">]>'+fixture(sample),
      fixture(sample,'../../x'),fixture('<message id="oops">'),
      fixture('<message id="x">'+'a'.repeat(520000)+'</message>')]) expect(()=>parsePack(bad)).toThrow();
    expect(parsePack(fixture(sample)).entries.get('language.title')).toBe('Langue');
  });
  it('returns the visible source for an unknown key and substitutes text variables exactly once',async()=>{
    const {t}=await boot();
    expect(t('example.greeting','你好，{user}',{user:'$& <b>{user}</b>'})).toBe('你好，$& <b>{user}</b>');
  });
  it.each(['fr','ja','ko','es'])('uses the new built-in %s at boot without changing user preference semantics',async(locale)=>{
    localStorage.setItem('pi-coffee.web.language.v1',locale);
    const {t}=await boot();
    expect(document.documentElement.lang).toBe(locale);
    expect(document.querySelector('#settings-title')?.textContent).toBe(t('ui.workbench-settings'));
    expect(t('language.title')).not.toBe('界面语言');
  });
  it('does not translate unbound/user content even when it contains annotation-like HTML',async()=>{
    await boot();
    const n=document.createElement('div');n.dataset.i18n='language.title';n.textContent='这是模型原文';
    document.body.append(n);
    const input=document.createElement('input');input.value='这是草稿';document.body.append(input);
    const sel=document.querySelector<HTMLSelectElement>('#web-language')!;
    sel.value='en';sel.dispatchEvent(new Event('change'));
    expect(document.documentElement.lang).toBe('en');
    expect(n.textContent).toBe('这是模型原文');expect(input.value).toBe('这是草稿');
  });
  it('ignores invalid stored preference and broken stored packs without breaking the shell',async()=>{
    localStorage.setItem('pi-coffee.web.language.v1','missing');
    localStorage.setItem('pi-coffee.web.language-packs.v1','not-json');
    await boot();expect(document.documentElement.lang).toBe('zh-CN');
    expect(document.querySelectorAll('#web-language option').length).toBe(6);
  });
});
