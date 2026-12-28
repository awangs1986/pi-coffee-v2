import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {prepareBrowser} from '../dist/src/web/browser-preview.js';

const root=process.argv[2];
if(!root)throw Error('usage: node scripts/probe-browser-generation.mjs staged-browser-directory');
const manifest=JSON.parse(await readFile(join(root,'release.json'),'utf8'));
const {id,commit,version,files}=await prepareBrowser(join(root,'public'),manifest);
console.log(JSON.stringify({status:'prepared',id,commit,version,files:files.length}));
