import {describe,it,expect} from 'vitest';
import {rolloutReport} from '../scripts/lib/supervisor-handover.mjs';
import {randomUUID} from 'node:crypto';
import {sha256} from '../scripts/lib/artifacts.mjs';

describe('read-only first rollout report',()=>{
 const environment='a'.repeat(64),commit='b'.repeat(40);
 const sample=(name:string)=>({name,commit,environment,operationId:randomUUID(),status:'passed',
  durationMs:45,downtimeMs:2,modelCalls:0,modelTokens:0,duplicateWork:0,
  authorized:true,synthetic:true,noDeviceActions:true,ownerCount:1,
  probes:{process:true,egress:true,usage:true,workspace:true,membership:true,web:true,session:true,draft:true}});
 const collect=(...rows:any[])=>{
  const originals=new Map(rows.map(row=>[row.name,JSON.stringify(row)]));
  return rolloutReport({schema:1,environment,commit,observations:Object.fromEntries(
   rows.map(row=>[row.name,sha256(originals.get(row.name)!)]))},(name:string)=>originals.get(name));
 };
 it('does not promote a partial drill or leak raw observation details',()=>{
  const row={...sample('enter'),secret:'synthetic-private'};
  const report=collect(row);
  expect(report.status).toBe('PENDING');
  expect(report.cases.enter.status).toBe('passed');
  expect(report.cases.exit.status).toBe('unknown');
  expect(JSON.stringify(report)).not.toContain(row.secret);
 });
 it('distinguishes missing evidence, failed, and intentionally skipped observations',()=>{
  const report=collect({...sample('offline'),probes:{}},{...sample('exit'),ownerCount:2},
    {...sample('enter'),status:'skipped'},{...sample('release'),modelTokens:2});
  expect(report.cases.offline.status).toBe('unknown');
  expect(report.cases.exit.status).toBe('failed');
  expect(report.cases.enter.status).toBe('skipped');
  expect(report.cases.release.status).toBe('failed');
 });
 it('requires the original failure as well as the recovered previous build',()=>{
  const row=sample('rollback');
  expect(collect(row).cases.rollback.status).toBe('unknown');
  expect(collect({...row,probes:{...row.probes,activationFailed:true,oldBuildRestored:true,
    compatible:true,oneAttempt:true}}).cases.rollback.status).toBe('passed');
 });
});

it.each([{authorized:false},{synthetic:false},{noDeviceActions:false},{environment:'a'.repeat(64)},
 {commit:'b'.repeat(40)}])('rejects first rollout evidence from outside the approved environment (%j)',change=>{
 const scope={environment:'c'.repeat(64),commit:'d'.repeat(40)};
 const raw=JSON.stringify({...scope,operationId:randomUUID(),name:'enter',status:'passed',synthetic:true,
  noDeviceActions:true,authorized:true,ownerCount:1,durationMs:1,downtimeMs:0,duplicateWork:0,modelCalls:0,modelTokens:0,
  probes:{web:true,membership:true,workspace:true,session:true,draft:true,process:true,egress:true,usage:true},...change});
 const report=rolloutReport({...scope,schema:1,observations:{enter:sha256(raw)}},()=>raw);
 expect(report.cases.enter.status).toBe('unknown');
 expect(report.status).toBe('PENDING');
});
