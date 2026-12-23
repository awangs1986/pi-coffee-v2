import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,readFile,writeFile,rename,rm,lstat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {resolve,join,dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
const exec=promisify(execFile),args=process.argv.slice(2),take=name=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
process.umask(0o077);
let root;
try{
 const remote=take('--remote'),bundle=take('--bundle'),commit=take('--commit');
 const fixture=args.includes('--fixture');
 // The complete plan includes two native runtimes, crash recovery and browser
 // suites. The short installation and staging limits are independent.
 const valueMs=args.includes('--verification-timeout-ms')?take('--verification-timeout-ms'):'5400000';
 if(!/^\d+$/.test(valueMs??''))throw Error('Invalid verification timeout');
 const verificationTimeoutMs=Number(valueMs);
 if(!Number.isSafeInteger(verificationTimeoutMs)||verificationTimeoutMs<1000||verificationTimeoutMs>14400000)throw Error('Invalid verification timeout');
 if(!/^[a-f0-9]{40}$/.test(commit)||Boolean(remote)===Boolean(bundle))throw Error('Provide one source and an exact commit');
 const url=bundle?resolve(bundle):remote;
 if(bundle){
  // Private V2 checkouts can travel to a separate build machine without credentials.
  if(!(await lstat(url)).isFile())throw Error('Expected a Git bundle');
  const {stdout}=await exec('/usr/bin/git',['bundle','list-heads',url]);
  if(!stdout.split('\n').some(row=>row.startsWith(commit+' ')))throw Error('Unadvertised candidate');
 }else if(fixture){
  if(!url.startsWith('/'))throw Error('Fixture forge must be local');
 }else{
  const u=new URL(url);
  if(u.protocol!=='https:'||u.host!=='github.com'||u.username||u.password)throw Error('Public GitHub source required');
 }
 const base=join(homedir(),'.cache','pi-coffee','fresh-verification');await mkdir(base,{recursive:true,mode:0o700});root=await mkdtemp(join(base,'run-'));const repo=join(root,'repo'),receipt=resolve(take('--receipt')||'.coffee-verification/fresh.json');
 const env={...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',TMPDIR:root,TMP:root,TEMP:root};
 await exec('/usr/bin/git',['-c','credential.helper=','clone','--no-hardlinks',url,repo],{env,maxBuffer:8*1024*1024});await exec('/usr/bin/git',['checkout','--detach',commit],{cwd:repo,env});
 if(!fixture)await exec('npm',['ci'],{cwd:repo,env,maxBuffer:16*1024*1024,timeout:600000});
 const risk=take('--risk')||'complete';if(!['complete','low'].includes(risk)||risk==='low'&&take('--plan'))throw Error('Invalid verification risk profile');
 const plan=risk==='low'?undefined:fixture?take('--plan'):join(repo,'scripts/verification-plan.json');if(risk!=='low'&&!plan)throw Error('Fixture plan required');
 await exec(process.execPath,[fixture?resolve('scripts/verify.mjs'):join(repo,'scripts/verify.mjs'),'--repo',repo,...(plan?['--plan',plan]:[]),'--receipt',join(root,'receipt.json'),...(risk==='low'?['--risk','low','--base',take('--base')||'']:[])],{env,maxBuffer:32*1024*1024,timeout:verificationTimeoutMs});
 const stage=take('--stage-config');if(stage)await exec(process.execPath,[fixture?resolve('scripts/release.mjs'):join(repo,'scripts/release.mjs'),'stage',...(fixture?['--fixture']:[]),'--source',repo,'--commit',commit,'--verification',join(root,'receipt.json'),'--config',resolve(stage),'--role',take('--role')||'browser'],{env,maxBuffer:8*1024*1024,timeout:600000});
 const value={...JSON.parse(await readFile(join(root,'receipt.json'),'utf8')),freshClone:true,verificationTimeoutMs};if(value.commit!==commit||value.status!=='passed')throw Error('Fresh verification failed');
 await mkdir(dirname(receipt),{recursive:true,mode:0o700});const temp=receipt+'.'+randomUUID();await writeFile(temp,JSON.stringify(value,null,2)+'\n',{mode:0o600});await rename(temp,receipt);console.log(JSON.stringify({freshClone:true,commit,status:'passed'}));
}catch{console.error('Fresh-clone verification failed; source is not approved for release.');process.exitCode=1;}
finally{if(root)await rm(root,{recursive:true,force:true});}
