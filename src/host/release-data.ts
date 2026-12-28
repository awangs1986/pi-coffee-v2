import {join} from 'node:path';
import {acquireFileLease,type FileLease} from './linux-file-lease.js';
import type {BackupCoordinator,CaptureLease,WriterAdmissionFence} from './backup.js';
import type {RestoreCoordinator} from './restore.js';

export interface DataReader {
 write:number; read:readonly number[]; repositoryGuard:boolean;
}
export interface DataTransition {from:DataReader;to:DataReader;rollback:DataReader}
export interface ReleaseDataSource {
 // Provided by the incumbent owner. Never deserialize callbacks or writer
 // observations from a proposed release, maintenance ticket, or the browser.
 assertHeld():void;
 observe():{ownerEpoch:string;mount:string;format:number;writer:string;checkpoint:string;recovery:string;rollbackProtected:boolean};
 schedule?:string;
 fences?:readonly WriterAdmissionFence[];
 checkpoints?:Pick<BackupCoordinator,'captureInFlight'>;
 restore?:Pick<RestoreCoordinator,'pendingPublications'>;
}
function check(source:ReleaseDataSource,request:DataTransition){
 source.assertHeld();
 const now=source.observe();
 if(now.writer!=='held'||!now.ownerEpoch||!now.mount)throw Error('Unknown release writer');
 if(now.recovery!=='idle')throw Error('Pending recovery');
 if(now.checkpoint!=='idle'||source.checkpoints?.captureInFlight)throw Error('Pending checkpoint');
 const readers=[request.from,request.to,request.rollback];
 for(const reader of readers){
  if(!Array.isArray(reader.read)||reader.read.length!==2||!reader.read.every(Number.isSafeInteger)||
     [now.format,...readers.map(r=>r.write)].some(value=>!Number.isSafeInteger(value)||value<1||value<reader.read[0]||value>reader.read[1]))
   throw Error('Incompatible data format or rollback');
  if(typeof now.rollbackProtected!=='boolean'||(now.rollbackProtected&&reader.repositoryGuard!==true))
   throw Error('Repository rollback protection');
 }
 return JSON.stringify([now.ownerEpoch,now.mount,now.format]);
}

/** A short switch window, not a snapshot restore. For a data-neutral route
 * change the current owner continues writing. A format expansion must also
 * acquire the actual scheduler lock and writer publication leases. */
export async function releaseDataWindow(source:ReleaseDataSource,transition:DataTransition){
 const request=structuredClone(transition);
 const original=check(source,request);
 const formatChange=request.from.write!==request.to.write;
 const cuts:CaptureLease[]=[];
 let schedule:FileLease|undefined,closed=false;
 function release(){
  if(closed)return;
  closed=true;
  try{for(const cut of cuts.reverse())cut.release();}finally{schedule?.release();}
 }
 function assertHeld(){
  if(closed||check(source,request)!==original)throw Error('Changed release data authority');
  schedule?.assertHeld();
  for(const cut of cuts)cut.assertValid();
 }
 try{
  if(formatChange){
   if(!source.fences?.length||source.schedule===undefined)throw Error('Unknown format change custody');
   schedule=acquireFileLease(join(source.schedule,'runner.lock'),'exclusive');
   if(!schedule)throw Error('Backup schedule is active');
   for(const fence of source.fences)cuts.push(await fence.publicationLease());
  }
  if(source.restore&&(await source.restore.pendingPublications()).length)throw Error('Pending recovery publication');
  assertHeld();
  return {release,assertHeld};
 }catch(error){release();throw error;}
}
