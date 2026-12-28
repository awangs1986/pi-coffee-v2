import {it,expect} from 'vitest';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

// Full process boundary: the probe first creates explicit authorization through
// public HTTP/native UI, restarts actual main, and makes no recovery-driving API call.
it('real main recovers default and user MISHU reports without Browser reconnect',async()=>{
 const {stdout}=await promisify(execFile)(process.execPath,['scripts/probe-mishu-startup.mjs'],{env:process.env,timeout:180000,maxBuffer:1024*1024});
 expect(JSON.parse(stdout.trim().split('\n').at(-1)!)).toMatchObject({mode:'roster',passed:true,noReconnect:true,targetReplays:0,scopes:2,disabledWakes:0,corruptPreserved:true,defaultDisabled:true,legacyIsolated:true});
},190000);

it('explicit legacy Host recovers authorized native reports and bounds saved-scope discovery',async()=>{
 const {stdout}=await promisify(execFile)(process.execPath,['scripts/probe-mishu-startup.mjs','--legacy'],{env:process.env,timeout:180000,maxBuffer:1024*1024});
 expect(JSON.parse(stdout.trim().split('\n').at(-1)!)).toMatchObject({mode:'legacy',passed:true,noReconnect:true,targetReplays:0,scopes:2,disabledWakes:0,corruptPreserved:true,pathSafety:true,boundedDiscovery:true});
},190000);
