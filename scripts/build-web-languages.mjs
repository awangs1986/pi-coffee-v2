#!/usr/bin/env node
// The stable Web listener accepts flat JS assets; transport XML as strings, without a server or deploy change.
import { readFile, writeFile } from 'node:fs/promises';
const root = new URL('../', import.meta.url);
const languages = ['zh-CN', 'en', 'fr', 'ja', 'ko', 'es'];
const xml = Object.fromEntries(await Promise.all(languages.map(async locale => [locale,
  await readFile(new URL('languages/' + locale + '.xml', root), 'utf8')])));
const output = '// Generated from languages/*.xml by scripts/build-web-languages.mjs. Do not edit here.\n' +
  'export const builtinXML = ' + JSON.stringify(xml, null, 2) + ';\n';
const target = new URL('public/i18n-catalog.js', root);
if (process.argv.includes('--check')) {
  if (await readFile(target, 'utf8') !== output) { console.error('Regenerate public/i18n-catalog.js'); process.exitCode = 1; }
} else { await writeFile(target, output); }
