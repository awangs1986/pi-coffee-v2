// Wrap only this disposable factory's app-server. End the RPC transport after
// a test signal, without enumerating or signalling any system process.
import {spawn} from 'node:child_process';
import {existsSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const [cli,dir,...args]=process.argv.slice(2);
const app=spawn(cli,args,{stdio:['pipe','inherit','inherit']});
process.stdin.pipe(app.stdin);
app.stdin.on('error',()=>{});
const flag=join(dir,'close-request');
let closing=false;
const poll=setInterval(()=>{
  if(!existsSync(flag))return;
  try{renameSync(flag,join(dir,'closing'));}catch{return;}
  closing=true;
  clearInterval(poll);
  process.stdin.unpipe(app.stdin);
  app.stdin.end();
},25);
app.on('exit',code=>{
  if(closing)writeFileSync(join(dir,'closed'),'done');
  process.exit(code??1);
});
