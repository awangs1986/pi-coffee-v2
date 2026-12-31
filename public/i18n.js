// Browser presentation plugin. There is no language setting in the Host, RPCs or Agent context.
import { builtinXML } from './i18n-catalog.js';

export const DEFAULT_LANGUAGE = 'zh-CN';
const preferenceKey = 'pi-coffee.web.language.v1';
const packsKey = 'pi-coffee.web.language-packs.v1';
const maxBytes = 512 * 1024;
const indexes = new Map();
let current = DEFAULT_LANGUAGE;

function localGet(key) { try { return globalThis.localStorage?.getItem(key); } catch { return null; } }
function localSet(key, value) { try { globalThis.localStorage.setItem(key, value); return true; } catch { return false; } }
const slots = text => [...new Set(Array.from(text.matchAll(/\{([a-zA-Z][\w]*)\}/g), hit => hit[1]))].sort().join(',');
const keyPattern = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/;
const plainChildren = el => [...el.childNodes].every(n => n.nodeType === 3 || n.nodeType === 4);

export function parsePack(xml, Parser = globalThis.DOMParser) {
  if (typeof xml !== 'string' || xml.length > maxBytes || new TextEncoder().encode(xml).length > maxBytes ||
      /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw Error('Invalid XML language pack');
  const doc = new Parser().parseFromString(xml, 'application/xml');
  const root = doc.documentElement;
  if (doc.doctype || doc.querySelector('parsererror') || !root || root.tagName !== 'language' ||
      root.namespaceURI || root.getAttribute('version') !== '1') throw Error('Invalid language document');
  const name = (root.getAttribute('name') || '').trim();
  const rawLocale = root.getAttribute('locale') || '';
  const locale = Intl.getCanonicalLocales(rawLocale)[0];
  if (locale !== rawLocale || !name || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) throw Error('Invalid language metadata');
  const entries = new Map();
  for (const el of root.childNodes) {
    if (el.nodeType === 8 || (el.nodeType === 3 && !el.textContent.trim())) continue;
    if (el.nodeType !== 1 || el.tagName !== 'message' || el.namespaceURI || !plainChildren(el)) throw Error('Invalid message');
    const id = el.getAttribute('id');
    if (!keyPattern.test(id || '') || entries.has(id) || entries.size >= 4096 ||
        !el.textContent.trim() || el.textContent.length > 8192) throw Error('Invalid message entry');
    entries.set(id, el.textContent);
  }
  if (!entries.size) throw Error('Empty language pack');
  return { locale, name, entries };
}

// Consume pack entries as plain text only. Renderers supply the original text as the final fallback.
export function t(key, original = key, args = {}) {
  const base = indexes.get(DEFAULT_LANGUAGE)?.entries.get(key) ?? original;
  const candidate = indexes.get(current)?.entries.get(key);
  const message = candidate && slots(candidate) === slots(base) ? candidate : base;
  return message.replace(/\{([a-zA-Z][\w]*)\}/g, (token, name) =>
    Object.hasOwn(args, name) ? String(args[name]) : token);
}

function readCustom() {
  try {
    const value = JSON.parse(localGet(packsKey) || '[]');
    return Array.isArray(value) ? value.filter(x => typeof x === 'string').slice(0, 6) : [];
  } catch { return []; }
}

function customPack(xml) {
  const pack = parsePack(xml);
  if (Object.hasOwn(builtinXML, pack.locale)) throw Error('A built-in language cannot be replaced');
  const baseline = indexes.get(DEFAULT_LANGUAGE);
  if (!baseline || ![...pack.entries.keys()].some(key => baseline.entries.has(key))) throw Error('No recognized entries');
  for (const [key, text] of pack.entries) {
    const original = baseline.entries.get(key);
    if (original !== undefined && slots(text) !== slots(original)) throw Error('Mismatched placeholders: ' + key);
  }
  return pack;
}

function collectBindings(doc) {
  // Only capture the initial shell. No DOM observer, no traversal of later transcript/code/plugin output.
  const bind = [];
  const attrs = ['title', 'placeholder', 'aria-label'];
  for (const node of doc.querySelectorAll('[data-i18n],[data-i18n-text],[data-i18n-title],[data-i18n-placeholder],[data-i18n-aria-label]')) {
    const record = (key, get, set, once = false) => {
      const initial = get(); if (initial == null) return;
      let last = initial, first = true;
      bind.push(() => {
        // An application renderer that replaced the original shell text owns the new state.
        if ((!first && once) || get() !== last) return;
        first = false; last = t(key, initial.trim()); set(last);
      });
    };
    const key = node.getAttribute('data-i18n') || node.getAttribute('data-i18n-text');
    if (key) {
      const target = [...node.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
      if (target) {
        const prefix = target.data.match(/^\s*/)[0], suffix = target.data.match(/\s*$/)[0];
        record(key, () => target.data.trim(), v => { target.data = prefix + v + suffix; }, node.id === 'title');
      }
    }
    for (const attr of attrs) {
      const key = node.getAttribute('data-i18n-' + attr);
      if (key) record(key, () => node.getAttribute(attr), v => node.setAttribute(attr, v));
    }
  }
  return () => bind.forEach(apply => apply());
}

/** Idempotent, synchronous initialization: app renderers see the saved locale on their first call. */
const initialized = new WeakSet();
export function initWebLanguage(doc = globalThis.document) {
  if (!doc || initialized.has(doc)) return;
  const selector = doc.getElementById('web-language');
  if (!selector) return;
  initialized.add(doc);
  for (const xml of Object.values(builtinXML)) {
    try { const pack = parsePack(xml); indexes.set(pack.locale, pack); } catch { /* original shell works without a catalog */ }
  }
  let stored = new Map();
  for (const xml of readCustom()) {
    try { const pack = customPack(xml); indexes.set(pack.locale, pack); stored.set(pack.locale, xml); } catch { /* discard corrupt stored file only */ }
  }
  const preferred = localGet(preferenceKey);
  current = indexes.has(preferred) ? preferred : DEFAULT_LANGUAGE;
  const apply = collectBindings(doc);
  const status = doc.getElementById('web-language-status');
  const notice = (id, fallback) => { if (status) status.textContent = t(id, fallback); };
  const options = () => {
    selector.replaceChildren();
    for (const pack of indexes.values()) {
      const option = doc.createElement('option');
      option.value = pack.locale; option.textContent = pack.name; selector.append(option);
    }
    selector.value = current;
  };
  function activate(locale, save = true) {
    if (!indexes.has(locale)) return;
    current = locale; selector.value = locale; doc.documentElement.lang = locale; apply();
    if (save) {
      const saved = localSet(preferenceKey, locale);
      if (!saved) notice('language.sessionOnly', '已切换；浏览器未保存此偏好。');
      else if (status) status.textContent = '';
      doc.dispatchEvent(new doc.defaultView.CustomEvent('pi-coffee:languagechange', { detail: { locale } }));
    }
  }
  options(); activate(current, false);
  selector.addEventListener('change', () => activate(selector.value));
  const fileInput = doc.getElementById('web-language-import');
  let importSerial = 0;
  fileInput?.addEventListener('change', async () => {
    const file = fileInput.files?.[0]; const serial = ++importSerial;
    fileInput.value = '';
    if (!file) return;
    try {
      if (file.size > maxBytes) throw Error('Language pack too large');
      const xml = await file.text();
      if (serial !== importSerial) return;
      const pack = customPack(xml);
      const next = new Map(stored); next.set(pack.locale, xml);
      if (next.size > 6 || !localSet(packsKey, JSON.stringify([...next.values()]))) throw Error('Cannot store pack');
      stored = next; indexes.set(pack.locale, pack); options(); activate(pack.locale);
    } catch { if (serial === importSerial) notice('language.invalid', '无法导入语言包。请检查 XML 格式、语言代码、占位符和大小，或检查浏览器存储空间。'); }
  });
}
if (typeof document !== 'undefined') initWebLanguage();
