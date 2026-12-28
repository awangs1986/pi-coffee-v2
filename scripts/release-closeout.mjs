#!/usr/bin/env node
import {readFile,lstat} from 'node:fs/promises';
import {closeout} from './lib/release-closeout.mjs';
import {requireMatch} from './lib/release-candidate.mjs';
process.umask(0o077);
try{
 const [mode,file,...rest]=process.argv.slice(2);
 requireMatch(file&&rest.length===0,'usage');
 const info=await lstat(file);
 requireMatch(info.isFile()&&info.nlink===1&&info.size<1024*1024&&info.uid===process.getuid()&&
  !(info.mode&0o077),'private_descriptor_required');
 const plan=JSON.parse(await readFile(file,'utf8'));
 const result=await closeout(plan,mode);
 console.log(JSON.stringify(result));
 if(result.status==='BLOCKED')process.exitCode=1;
}catch(error){
 console.error(JSON.stringify({status:'BLOCKED',reason:error.releaseCode??'invalid_or_missing_evidence'}));
 process.exitCode=1;
}
