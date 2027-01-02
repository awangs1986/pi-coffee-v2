import {sha256} from './artifacts.mjs';
import {isDeepStrictEqual} from 'node:util';

// Vitest failures, assertion messages and timeouts are never launch evidence.
// On Linux spawn(2) EAGAIN with no child means no tests could have run.
const marker='COFFEE_TEST_ATTEMPT ';
export async function runTestUnit(unit,run,{retry=false,interrupted=()=>false,emit=console.log}={}){
 for(let attempt=1;attempt<=2;attempt++){
  if(interrupted())return 1;
  const started=performance.now();
  let outcome;
  try{
   outcome={state:'exited',exitCode:await run()};
  }catch(error){
   if(!error.unstarted||error.code!=='EAGAIN'||error.errno!==-11)throw error;
   outcome={state:'unstarted',code:error.code,errno:error.errno,retry:retry&&attempt===1&&!interrupted()};
  }
  emit(marker+JSON.stringify({unit,attempt,ms:Math.round(performance.now()-started),...outcome}));
  if(!outcome.retry)return outcome.exitCode??1;
 }
}

function check(ok){
 if(!ok)throw Object.assign(Error('Missing or inconsistent application evidence'),{releaseCode:'application_evidence'});
}

// The production command supplies both synthetic dependencies. A focused
// check may omit these cases, but cannot qualify for the complete plan.
export function backupCases(report,isolatedRuntime){
 const files=report.testResults.filter(row=>row.name.endsWith('/test/ordinary-backup-composition.test.ts'));
 check(files.length===1&&Array.isArray(files[0].assertionResults));
 const tests=files[0].assertionResults;
 const count=status=>tests.filter(test=>test.status===status).length;
 const passed=count('passed'),failed=count('failed'),skipped=count('skipped');
 const names=tests.map(test=>test.fullName);
 check(names.every(name=>typeof name==='string'&&name)&&new Set(names).size===names.length);
 return {passed,failed,skipped,unrun:tests.length-passed-failed-skipped,isolatedRuntime,
  namesSha256:sha256(JSON.stringify(names.sort()))};
}

// Re-read the same original lines for both archive creation and READY.
// A second success can never stand on its own or hide a prior test failure.
export function applicationEvidence(full){
 const lines=full.toString().split('\n');
 const rows=prefix=>lines.filter(line=>line.startsWith(prefix)).map(line=>JSON.parse(line.slice(prefix.length)));
 const single=prefix=>{const entries=rows(prefix);check(entries.length===1);return entries[0];};
 const preflight=single('COFFEE_BACKUP_PREFLIGHT '),cases=single('COFFEE_BACKUP_CASES ');
 const duration=ms=>Number.isSafeInteger(ms)&&ms>=0;
 check(preflight.administrator===200&&preflight.reader===403&&duration(preflight.ms));
 // The approved composition suite has twenty cases, including the four
 // neighbor variants. A smaller green report is incomplete evidence.
 check(Number.isSafeInteger(cases.passed)&&cases.passed>=20&&cases.failed===0&&cases.skipped===0&&cases.unrun===0&&
  typeof cases.isolatedRuntime==='boolean'&&/^[a-f0-9]{64}$/.test(cases.namesSha256));
 const attempts=rows(marker);
 let index=0;
 for(const unit of cases.isolatedRuntime?['application','runtime-temp']:['application']){
  const first=attempts[index++];
  check(first?.unit===unit&&first.attempt===1&&duration(first.ms));
  let last=first;
  if(first.state==='unstarted'){
   check(isDeepStrictEqual(first,{unit,attempt:1,ms:first.ms,state:'unstarted',code:'EAGAIN',errno:-11,retry:true}));
   last=attempts[index++];
   check(last?.unit===unit&&last.attempt===2&&duration(last.ms));
  }
  check(isDeepStrictEqual(last,{unit,attempt:last.attempt,ms:last.ms,state:'exited',exitCode:0}));
 }
 check(index===attempts.length);
 return {preflight,cases,attempts};
}
