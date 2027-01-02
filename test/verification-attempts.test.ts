import {expect,it} from 'vitest';
import {runTestUnit} from '../scripts/lib/verification-attempts.mjs';

it('retries only the single application launch that the kernel refused before dispatch',async()=>{
 const lines:string[]=[],calls:string[]=[];
 const retry={retry:true,emit:(line:string)=>lines.push(line)};
 const transient={unstarted:true,code:'EAGAIN',errno:-11};
 const run=async()=>{
  calls.push('application');
  if(calls.length===1)throw transient;
  return 0;
 };
 expect(await runTestUnit('application',run,retry)).toBe(0);
 expect(await runTestUnit('runtime-temp',async()=>{calls.push('runtime-temp');return 0;},retry)).toBe(0);
 expect(calls).toEqual(['application','application','runtime-temp']);
 expect(lines.map(line=>JSON.parse(line.slice('COFFEE_TEST_ATTEMPT '.length)))).toMatchObject([
  {unit:'application',attempt:1,ms:expect.any(Number),state:'unstarted',code:'EAGAIN',errno:-11,retry:true},
  {unit:'application',attempt:2,ms:expect.any(Number),state:'exited',exitCode:0},
  {unit:'runtime-temp',attempt:1,ms:expect.any(Number),state:'exited',exitCode:0}
 ]);
 lines.length=0;
 expect(await runTestUnit('application',async()=>{throw transient;},retry)).toBe(1);
 expect(lines).toHaveLength(2);
 for(const failure of [{...transient,unstarted:false},{...transient,code:'ETIMEDOUT'},{...transient,errno:-13}]){
  let launches=0;
  await expect(runTestUnit('application',async()=>{launches++;throw failure;},retry)).rejects.toBe(failure);
  expect(launches).toBe(1);
 }
 let launches=0;
 expect(await runTestUnit('application',async()=>{launches++;return 1;},retry)).toBe(1);
 expect(launches).toBe(1);
});

it('requires the backed first failure, successful launch and complete backup file before archiving',async()=>{
 const {applicationEvidence,backupCases}=await import('../scripts/lib/verification-attempts.mjs');
 const first='COFFEE_TEST_ATTEMPT {"unit":"application","attempt":1,"ms":1,"state":"unstarted","code":"EAGAIN","errno":-11,"retry":true}';
 const passed='COFFEE_TEST_ATTEMPT {"unit":"application","attempt":2,"ms":100,"state":"exited","exitCode":0}';
 const preflight='COFFEE_BACKUP_PREFLIGHT {"administrator":200,"reader":403,"ms":34}';
 const report={testResults:[{name:'/tmp/test/ordinary-backup-composition.test.ts',assertionResults:[
  {fullName:'admin access',status:'passed'},{fullName:'capture',status:'passed'},
  ...Array.from({length:18},(_,i)=>({fullName:'recovery '+i,status:'passed'}))
 ]}]};
 const cases='COFFEE_BACKUP_CASES '+JSON.stringify(backupCases(report,false));
 const full=Buffer.from([first,preflight,passed,cases].join('\n'));
 const original=applicationEvidence(full);
 expect(original).toMatchObject({preflight:{ms:34},cases:{passed:20,failed:0,skipped:0,unrun:0},attempts:[{attempt:1},{attempt:2}]});
 for(const changed of [
  full.toString().replace(first,''),full.toString().replace('EAGAIN','ETIMEDOUT'),
  full.toString().replace('"reader":403','"reader":200'),full.toString().replace('exitCode":0','exitCode":1'),
  full.toString().replace(cases,''),full.toString().replace('"skipped":0','"skipped":1'),
  full.toString().replace('"isolatedRuntime":false','"isolatedRuntime":true'),full+'\n'+passed
 ])expect(()=>applicationEvidence(Buffer.from(changed))).toThrow();
 const rejectIncomplete=(input:typeof report,passed:number,unrun:number)=>{
  const summary=backupCases(input,false);
  expect(summary).toMatchObject({passed,unrun,failed:0,skipped:0});
  const log=Buffer.from(full.toString().replace(cases,'COFFEE_BACKUP_CASES '+JSON.stringify(summary)));
  expect(()=>applicationEvidence(log)).toThrow(expect.objectContaining({releaseCode:'application_evidence'}));
 };
 const missing=structuredClone(report);
 missing.testResults[0].assertionResults.pop();
 rejectIncomplete(missing,19,0);
 const pending=structuredClone(report);
 pending.testResults[0].assertionResults[0].status='pending';
 rejectIncomplete(pending,19,1);
 // A new passing case cannot mask an unexecuted one even when twenty passed.
 pending.testResults[0].assertionResults.push({fullName:'additional case',status:'passed'});
 rejectIncomplete(pending,20,1);
});

it.skipIf(process.platform!=='linux')('does not give Vitest global retries even for the complete plan',async()=>{
 const {mkdtemp,mkdir,writeFile,readFile,rm}=await import('node:fs/promises');
 const {join,resolve}=await import('node:path');
 const {spawnSync}=await import('node:child_process');
 const {tmpdir}=await import('node:os');
 const dir=await mkdtemp(join(tmpdir(),'test-launch-'));
 try{
  for(const sub of ['node_modules/eslint/bin','node_modules/vitest'])await mkdir(join(dir,sub),{recursive:true});
  await writeFile(join(dir,'node_modules/eslint/bin/eslint.js'),'');
  await writeFile(join(dir,'package.json'),JSON.stringify({scripts:{build:'node -v'}}));
  await writeFile(join(dir,'node_modules/vitest/vitest.mjs'),
   'import {appendFileSync} from "node:fs";appendFileSync("calls",JSON.stringify(process.argv.slice(2))+"\\n");console.error("EAGAIN");process.exit(7);');
  const {argv}=JSON.parse(await readFile('scripts/verification-plan.json','utf8')).steps.find((step:{name:string})=>step.name==='check-without-mishu');
  const result=spawnSync(process.execPath,[resolve(argv[1]),...argv.slice(2)],{
   cwd:dir,encoding:'utf8',env:{PATH:process.env.PATH,HOME:dir,PI_COFFEE_CHECK_TMP_ROOT:dir}
  });
  expect(result.status,result.stderr).toBe(7);
  const args=JSON.parse(await readFile(join(dir,'calls'),'utf8'));
  expect(args).not.toContain('--retry');
  expect(result.stdout).toContain('"state":"exited","exitCode":7');
 }finally{await rm(dir,{recursive:true,force:true});}
},15000);
