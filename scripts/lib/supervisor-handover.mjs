import {sha256} from './artifacts.mjs';

const scenarios={
 enter:['web','membership','workspace','session','draft'],
 release:['web','membership','workspace','sameOriginal','cli','browser','reusedBuild'],
 refusal:['legacyBlocked','noMutation','authorization','unknownOwnerBlocked'],
 offline:['unattended','noForge','workspace','web','membership','noModel','plannedStopRespected'],
 webOnly:['web','hostFailureVisible','draft','session','noReplay'],
 rollback:['activationFailed','oldBuildRestored','compatible','oneAttempt'],
 irreversible:['noMutation','originalFailure','incompatible','noRestore'],
 volume:['sameVolume','backupIndependent','noNewFullBackup','ledgerReadable'],
 exit:['legacyRestored','controllerReleased','ledgerReadable','web','workspace','draft','session','noReplay'],
};
const number=value=>Number.isSafeInteger(value)&&value>=0;
const id=value=>typeof value==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const hash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);

// An evidence index, never an authority to run a command or install a role.
// Read only fixed filenames. No value from a log becomes a path or UI label.
export function rolloutReport(index,read){
 const {environment,commit,observations}=index;
 if(index.schema!==1||!hash(environment)||typeof commit!=='string'||!/^[a-f0-9]{40}$/.test(commit))
  throw Error('invalid_drill');
 const cases={},seen=new Set();
 for(const [name,probes] of Object.entries(scenarios)){
  cases[name]={status:'unknown'};
  try{
   const pin=observations?.[name];
   if(!hash(pin))continue;
   const raw=read(name);
   if(sha256(raw)!==pin)continue;
   const row=JSON.parse(raw);
   if(row.environment!==environment||row.commit!==commit||!id(row.operationId)||
      row.name!==name||row.authorized!==true||row.synthetic!==true||row.noDeviceActions!==true)continue;
   if(seen.has(row.operationId))continue;
   seen.add(row.operationId);
   if(['failed','skipped'].includes(row.status)){cases[name]={status:row.status};continue;}
   if(row.status!=='passed')continue;
   const metrics={};
   for(const key of ['durationMs','downtimeMs','modelCalls','modelTokens','duplicateWork'])
    metrics[key]=number(row[key])?row[key]:null;
   const checks=['process','egress','usage',...probes].map(key=>row.probes?.[key]);
   const failed=checks.includes(false)||number(row.ownerCount)&&row.ownerCount!==1||
     metrics.modelCalls>0||metrics.modelTokens>0||metrics.duplicateWork>0;
   const complete=checks.every(value=>value===true)&&number(row.ownerCount)&&Object.values(metrics).every(number);
   cases[name]={status:failed?'failed':complete?'passed':'unknown',operationId:row.operationId,...metrics};
  }catch{/* Missing and corrupt observations stay unknown. */}
 }
 return {environment,commit,cases,status:Object.values(cases).every(c=>c.status==='passed')?'REVIEW_REQUIRED':'PENDING'};
}
