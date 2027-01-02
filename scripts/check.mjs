import {backupCases,runTestUnit} from './lib/verification-attempts.mjs';
import {existsSync} from 'node:fs';
import {remoteResult,remoteSuites,integrationResult,integrationSuites} from './lib/remote-p0.mjs';
import {mkdtemp,mkdir,rm,readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
// All test fixtures (including tests that omit their own cleanup) belong to this run.
// Match the Host and verify:fresh. Restore fixtures require private directories.
// Keep room for the fixture name and endpoint in Linux's 108-byte sun_path.
process.umask(0o077);
const focused=process.argv.includes('--remote');
const remote=focused||process.env.PI_COFFEE_REMOTE_P0==='1';
if(remote){
 if(process.platform!=='linux'||!process.env.PI_COFFEE_MODE_TEST_CLI)
  throw Error('Remote integration requires an isolated Linux runner and PI_COFFEE_MODE_TEST_CLI');
 process.env.PI_COFFEE_TEST_SSH_RECEIVERS='1';
}
const configured=process.env.PI_COFFEE_CHECK_TMP_ROOT;
const homeBase=join(homedir(),'.cache','pi-coffee','checks');
const shortRoot=!configured && process.platform==='linux' && Buffer.byteLength(homeBase)>36;
const base=configured || homeBase;
if(!shortRoot)await mkdir(base,{recursive:true,mode:0o700});
const root=await mkdtemp(shortRoot?'/tmp/coffee-check-':join(base,'run-'));
let child,interrupted=false;
const stop=signal=>{if(child?.pid){try{process.kill(process.platform==='win32'?child.pid:-child.pid,signal);}catch{}}};
const interrupt=signal=>{interrupted=true;stop(signal);};
process.on('SIGINT',interrupt);process.on('SIGTERM',interrupt);
const run=(args,program=process.execPath,overrides={})=>new Promise((resolve,reject)=>{
 child=spawn(program,args,{stdio:'inherit',detached:process.platform!=='win32',env:{...process.env,...overrides,TMPDIR:root,TMP:root,TEMP:root}});
 let spawned=false;
 child.once('spawn',()=>{spawned=true;});
 child.once('error',error=>{
  error.unstarted=process.platform==='linux'&&!spawned&&child.pid===undefined&&error.syscall==='spawn '+program;
  reject(error);
 });
 child.on('exit',(code)=>{stop('SIGKILL');child=undefined;resolve(code??1);});
});
try {
 let code=await run(['node_modules/eslint/bin/eslint.js','public','scripts','eslint.config.mjs']);
 // On Windows npm is a .cmd shim. Invoke the current npm CLI with Node,
 // without relying on a shell or changing the system PATH.
 if(!code)code=process.platform==='win32'&&process.env.npm_execpath
   ?await run([process.env.npm_execpath,'run','build'])
   :await run(['run','build'],'npm');
 if(process.argv.includes('--r10-windows')){
  if(process.platform!=='win32')throw Error('R10 acceptance requires native Windows');
  console.log('R10 native Windows integration only. The full release matrix remains separate.');
  const cases=['coffee-tools','desktop-r10','r10-delivery','runner-native','runner-only','runner-desktop-permission',
    'coffee-projections','runners-ui','sshme-ui','composer-diff','sshme-desktop-grant',
    'sshme-assist-cli','sshme-desktop-integration','desktop-sshme-provider','desktop-artifacts','codex-sshme-mode'];
  // Node 26 provides storage globals without a backing store. Use jsdom's
  // storage inside the browser tests, without touching the system settings.
  const env=Number(process.versions.node.split('.')[0])>=26
    ?{NODE_OPTIONS:[process.env.NODE_OPTIONS,'--no-experimental-webstorage'].filter(Boolean).join(' ')}:{};
  if(!code)code=await run(['node_modules/vitest/vitest.mjs','run','--maxWorkers','1',...cases.map(n=>'test/'+n+'.test.ts')],process.execPath,env);
 }else{
  // /proc-based reclamation fixtures need their own process inventory. Other
  // fixture/native processes in a shared VM legitimately make cleanup conservative.
  const isolation=['--user','--map-root-user','--pid','--fork','--mount-proc'];
  const isolatedTemp=process.platform==='linux'&&existsSync('/usr/bin/unshare')&&await promisify(execFile)('/usr/bin/unshare',[...isolation,'/bin/true']).then(()=>true,()=>false);
  const excludedTests=[];
  if(isolatedTemp)excludedTests.push('--exclude','test/runtime-temp.test.ts');
  if(process.argv.includes('--without-mishu')){
   console.log('Release scope: omit dedicated MISHU tests');
   excludedTests.push('--exclude','test/**/*mishu*.test.ts');
  }
  const attempts={retry:process.argv.includes('--retry-unstarted-tests')||process.argv.includes('--retry-transient-tests'),interrupted:()=>interrupted};
  const receipt=join(root,'suite.json');
  const cases=focused?[...remoteSuites,...integrationSuites].map(name=>'test/'+name+'.test.ts'):[];
  const report=remote?
    ['--reporter=default','--reporter=json','--outputFile.json='+receipt]:[];
  if(!code)code=await runTestUnit('application',()=>run(['node_modules/vitest/vitest.mjs','run',...excludedTests,...report,...cases]),attempts);
  if(remote&&(!code||existsSync(receipt))){
   const data=JSON.parse(await readFile(receipt,'utf8'));
   if(!focused)console.log('COFFEE_BACKUP_CASES '+JSON.stringify(backupCases(data,isolatedTemp)));
   if(!code){
    const base=remoteResult(data),integration=integrationResult(data);
    console.log('COFFEE_REMOTE_P0 '+JSON.stringify(base));
    console.log('COFFEE_REMOTE_INTEGRATION '+JSON.stringify(integration));
   }
  }
  if(!code&&!focused&&isolatedTemp)code=await runTestUnit('runtime-temp',()=>run([...isolation,process.execPath,'node_modules/vitest/vitest.mjs','run','test/runtime-temp.test.ts','--maxWorkers','1'],'/usr/bin/unshare'),attempts);
  if(!code&&remote)code=await run(['scripts/acceptance/decisions.mjs','--scripted'],process.execPath,{PI_COFFEE_DESKTOP_SSH:'off'});
  if(!code)code=await run(['scripts/check-browser.mjs',...(focused?['--remote']:[])]);
 }
 process.exitCode=code;
} finally {stop('SIGKILL');await rm(root,{recursive:true,force:true});}
