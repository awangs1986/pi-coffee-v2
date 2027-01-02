#!/usr/bin/env node
// Read-only forge access. The operator owns push, cutover and rollback.
import {readFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {join,resolve} from 'node:path';
import {homedir} from 'node:os';
import {inspectCandidate,requireMatch} from './lib/release-candidate.mjs';
import {qualifyCombination} from './lib/release-combination.mjs';
import {recordRelease} from './lib/release-record.mjs';

process.umask(0o077);
async function main(){
 const extra=['combination','archive','active','target'];
 const names=['candidate','packages','records','forge',...extra];
 const options=Object.fromEntries(names.map(name=>[name,{type:'string'}]));
 const {values,positionals}=parseArgs({allowPositionals:true,options});
 const [mode]=positionals;
 requireMatch(positionals.length===1&&['verify','seal','status','scope'].includes(mode)&&values.candidate&&values.packages,'usage');
 if(mode==='scope'||extra.some(key=>Object.hasOwn(values,key))){
  requireMatch(extra.every(key=>values[key]),'combination_usage');
  const json=async path=>JSON.parse(await readFile(path,'utf8'));
  const result=await qualifyCombination({...values,mode,active:await json(values.active),target:await json(values.target)});
  // Only the explicit scope export includes the complete compatibility matrix.
  if(mode!=='scope')delete result.scope;
  console.log(JSON.stringify(result));
  return;
 }
 const repo=process.cwd(),root=resolve(values.candidate);
 const records=resolve(values.records??join(homedir(),'.local/state/pi-coffee/release-ready'));
 const candidate=await inspectCandidate(repo,root,resolve(values.packages),{records});
 console.log(JSON.stringify(await recordRelease({mode,repo,candidate,records,root,forge:values.forge})));
}
main().catch(error=>{
 const message=error.releaseCode??(error.code==='EEXIST'?'record_locked':'invalid_or_missing_evidence');
 console.error(JSON.stringify({status:'BLOCKED',reason:message}));
 process.exitCode=1;
});
