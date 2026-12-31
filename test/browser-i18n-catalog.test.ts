// @vitest-environment jsdom
// Browser-only contract: use the real shipped catalogs and real shell DOM.
// No mock Host, network, or conversation state is required.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { builtinXML } from '../public/i18n-catalog.js';

const read = (name: string) => readFileSync(name, 'utf8');
const xml = (locale: string) => new DOMParser().parseFromString(
  read(`languages/${locale}.xml`), 'application/xml',
);
const shell = () => new DOMParser().parseFromString(read('public/index.html'), 'text/html');
const locales = ['zh-CN', 'en', 'fr', 'ja', 'ko', 'es'] as const;
const names = {'zh-CN':'简体中文',en:'English',fr:'Français',ja:'日本語',ko:'한국어',es:'Español'} as const;

function catalog(locale: string) {
  const doc = xml(locale);
  expect(doc.querySelector('parsererror'), locale).toBeNull();
  const root = doc.documentElement;
  expect(root.localName, locale).toBe('language');
  expect(root.getAttribute('locale'), locale).toBe(locale);
  expect(root.getAttribute('version'), locale).toBe('1');
  expect(root.getAttribute('name'), locale).toBe(names[locale as keyof typeof names]);
  const entries = new Map<string, string>();
  for (const child of Array.from(root.children)) {
    const id = child.getAttribute('id') ?? '';
    expect(child.localName, locale).toBe('message');
    expect(id, locale).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
    expect(entries.has(id), `${locale}: duplicate ${id}`).toBe(false);
    expect(child.children.length, `${locale}: ${id} must contain plain text`).toBe(0);
    const value = child.textContent ?? '';
    expect(value.trim(), `${locale}: empty ${id}`).not.toBe('');
    entries.set(id, value);
  }
  expect(entries.size, locale).toBe(605);
  return entries;
}

const variables = (value: string) => [...new Set(
  Array.from(value.matchAll(/\{([a-zA-Z_][a-zA-Z0-9_.-]*)\}/g), m => m[1]),
)].sort();

describe('browser language-pack contract', () => {
  it('embeds exactly the six checked-in XML files', () => {
    expect(Object.keys(builtinXML)).toEqual([...locales]);
    for (const locale of locales) expect(builtinXML[locale]).toBe(read('languages/'+locale+'.xml'));
  });
  it.each(locales)('ships valid, nonempty, plain-text %s XML without duplicate IDs', locale => {
    catalog(locale);
  });

  it.each(locales.slice(1))('ships the same message IDs and interpolation variables in %s', (locale) => {
    const zh = catalog('zh-CN');
    const en = catalog(locale);
    expect([...en.keys()].sort()).toEqual([...zh.keys()].sort());
    const mismatches = [...zh.entries()].filter(([id, value]) =>
      JSON.stringify(variables(value)) !== JSON.stringify(variables(en.get(id)!)),
    ).map(([id]) => ({ id, zh: variables(zh.get(id)!), en: variables(en.get(id)!) }));
    expect(mismatches, 'missing or changed interpolation variable names').toEqual([]);
  });

  it('has a fallback and English translation for every explicit shell binding', () => {
    const zh = catalog('zh-CN');
    const en = catalog('en');
    const doc = shell();
    expect(doc.documentElement.lang).toBe('zh-CN');
    const bindings = [
      'data-i18n', 'data-i18n-text', 'data-i18n-title',
      'data-i18n-placeholder', 'data-i18n-aria-label',
    ];
    let count = 0;
    const missing: string[] = [];
    for (const attr of bindings) {
      for (const node of doc.querySelectorAll(`[${attr}]`)) {
        const id = node.getAttribute(attr)!;
        count++;
        if (!zh.has(id) || !en.has(id)) missing.push(`${attr}: ${id}`);
      }
    }
    expect(count).toBeGreaterThan(100);
    expect(missing).toEqual([]);
  });

  it('never binds whole nested elements and keeps the initial Chinese shell identical to its fallback catalog', () => {
    const zh = catalog('zh-CN');
    const doc = shell();
    const mismatches: { id: string; initial: string | null; fallback?: string }[] = [];
    const compare = (id: string, value: string | null) => {
      if (value?.trim() !== zh.get(id)?.trim()) mismatches.push({id, initial: value, fallback: zh.get(id)});
    };

    for (const node of doc.querySelectorAll('[data-i18n]')) {
      const id = node.getAttribute('data-i18n')!;
      expect(node.children.length, `${id}: whole-text binding would destroy children`).toBe(0);
      expect(node.hasAttribute('data-i18n-text'), `${id}: ambiguous text binding`).toBe(false);
      compare(id, node.textContent);
    }
    for (const node of doc.querySelectorAll('[data-i18n-text]')) {
      const id = node.getAttribute('data-i18n-text')!;
      const directText = [...node.childNodes].filter(child =>
        child.nodeType === Node.TEXT_NODE && Boolean(child.textContent?.trim()),
      );
      expect(directText.length, `${id}: mixed markup must have exactly one translatable direct text node`).toBe(1);
      compare(id, directText[0].textContent);
    }
    for (const attr of ['title', 'placeholder', 'aria-label']) {
      const binding = `data-i18n-${attr}`;
      for (const node of doc.querySelectorAll(`[${binding}]`)) {
        compare(node.getAttribute(binding)!, node.getAttribute(attr));
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('explicitly preserves the initial shell controls, SVG icons, and count spans inside mixed labels', () => {
    const doc = shell();
    const newTask = doc.querySelector('#new-task')!;
    expect(newTask.getAttribute('data-i18n-text')).toBeTruthy();
    expect(newTask.querySelector('svg')).not.toBeNull();
    const running = doc.querySelector('[data-session-filter="running"]')!;
    expect(running.getAttribute('data-i18n-text')).toBeTruthy();
    expect(running.querySelector('span')?.textContent?.trim()).toBe('0');
    const messageDensity = doc.querySelector('#message-density')!;
    expect(messageDensity.parentElement?.getAttribute('data-i18n-text')).toBeTruthy();
    expect([...messageDensity.querySelectorAll('option')].map(node => node.value)).toEqual(['cozy','compact']);
  });
});
