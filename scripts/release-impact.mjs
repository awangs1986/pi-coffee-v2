import {readFile} from 'node:fs/promises';
import {planImpact,freezeImpact} from './lib/release-impact.mjs';

const args=process.argv.slice(2);
const select=args[0]==='--freeze'?(args.shift(),freezeImpact):planImpact;
const [before,after,...rest]=args;
if(!before||!after||rest.length)throw Error('usage: node scripts/release-impact.mjs active.json candidate.json');
const result=select(...await Promise.all([before,after].map(async path=>JSON.parse(await readFile(path,'utf8')))));
console.log(JSON.stringify(result,null,2));
if(!['eligible','unchanged'].includes(result.status))process.exitCode=2;
