// Trusted operator process only, after status/preview and role observations.
// Never import a plan, start a service or run a verification on a Web read.
import {dirname,isAbsolute} from 'node:path';
import {privateDir,durableJson} from '../../dist/src/host/restore-files.js';

const size=value=>Array.isArray(value)?value.length:null;
const identity=({version,commit,generation})=>({version,commit,generation});
const summary=({key,role,plugin,pluginTarget,receipt={},preview={},checks=[]})=>({
  key,role,plugin,memberVersion:pluginTarget?.version,
  receipt:{status:receipt.status,commit:receipt.commit,version:receipt.version,
    recordSha256:receipt.recordSha256,combinationSha256:receipt.combinationSha256},
  preview:{...identity(preview),webGeneration:preview.webGeneration,status:preview.status,combination:preview.combination,
    paths:preview.paths,reasons:preview.reasons,changed:plugin?[...(preview.changed??[])]:undefined},
  checks:checks.map(({name,status})=>({name,status})),
});
const roleSummary=roles=>Object.fromEntries(['browser','web','host','scheduler'].map(key=>[key,identity(roles[key]??{})]));
const result=({operationId,generation,status,side,combination,commit,rolledBackPlugins,actualRoles})=>
  ({operationId,generation,status,side,combination,commit,rolledBackPlugins,
   ...(actualRoles?{actualRoles:roleSummary(actualRoles)}:{})});

export function releaseObservation({owner,observedAt,status,roles,candidates=[],rollbacks=[],attempts=[]}){
  if(!Number.isSafeInteger(observedAt)||!Number.isSafeInteger(status.current.generation)||
    !/^(?:id:[1-9]\d*|login:[a-zA-Z0-9_.-]+)$/.test(owner)||candidates.length>16||rollbacks.length>16)
    throw Error('Invalid release observation');
  const history=attempts.map(result);
  if(status.current.pending)history.push({operationId:status.current.pending.operationId,
    generation:status.current.generation,status:'pending'});
  const snapshot={
    schemaVersion:1,owner,observedAt,generation:status.current.generation,
    roles:roleSummary(roles),
    draining:{web:size(status.webDraining),executors:size(status.executors),
      tools:Array.isArray(status.tools)?status.tools.length+(size(status.desktop)??0):null},
    candidates:candidates.map(summary),rollbacks:rollbacks.map(summary),attempts:history.slice(-16),
  };
  if(Buffer.byteLength(JSON.stringify(snapshot))>65536)throw Error('Oversized release observation');
  return snapshot;
}

export async function publishReleaseCenter(file,observation){
  if(!isAbsolute(file))throw Error('Invalid release observation');
  await privateDir(dirname(file));
  await durableJson(file,releaseObservation(observation));
}
