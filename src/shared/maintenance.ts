import {randomUUID} from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {dirname, isAbsolute} from 'node:path';

const phases = ['ready','preflight','draining','interrupting','stopping','switching',
  'verifying','rollback','blocked','complete'] as const;
const outcomes = ['success','rolled_back','cancelled','unknown','failed'] as const;

export interface MaintenanceRecord {
  operationId: string;
  /** Monotonically increasing across operations, including rollback. */
  generation: number;
  scope: 'host';
  phase: typeof phases[number];
  observedAt: number;
  deadline: number;
  old?: string;
  target?: string;
  actual?: string;
  reasonCode?: string;
  outcome?: typeof outcomes[number];
}

const fields=new Set(['operationId','generation','scope','phase','observedAt','deadline',
  'old','target','actual','reasonCode','outcome']);
const id=(s:unknown)=>typeof s==='string' && /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/.test(s);
const limit=4096;
function validate(row:MaintenanceRecord){
  if(!row || !id(row.operationId) || Object.keys(row).some(key=>!fields.has(key)) ||
    row.scope!=='host' || !phases.includes(row.phase) ||
    !Number.isSafeInteger(row.generation) || row.generation<1 ||
    !Number.isSafeInteger(row.observedAt) || row.observedAt<0 ||
    !Number.isSafeInteger(row.deadline) || row.deadline<row.observedAt ||
    (row.outcome!==undefined && !outcomes.includes(row.outcome)) ||
    [row.old,row.target,row.actual,row.reasonCode].some(s=>s!==undefined&&!id(s)))
    throw Error('Invalid maintenance record');
  return row;
}

export function maintenanceError(row?:MaintenanceRecord, now=Date.now()){
  if(!row)return;
  if(row.phase==='complete'){
    if(row.outcome==='success'||row.outcome==='cancelled'||row.outcome==='rolled_back')return;
    return 'maintenance_unknown';
  }
  if(row.outcome!==undefined || row.phase==='blocked')return 'maintenance_unknown';
  if(row.phase==='ready')return;
  if(row.deadline<=now)return 'maintenance_unknown';
  if(row.phase!=='preflight')return 'host_maintenance';
}

export function readPrivate(file:string,maxBytes:number){
  return readOwned(file,maxBytes,false);
}
function readOwned(file:string,maxBytes:number,shared:boolean){
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const info=fstatSync(fd);
    if(!info.isFile() || info.uid!==(shared?0:process.getuid?.()) || (info.mode&0o777)!==(shared?0o640:0o600) ||
      shared&&(info.nlink!==1||info.gid!==lstatSync(dirname(file)).gid) ||
      info.size<1 || info.size>maxBytes)throw Error('Unsafe maintenance file');
    const buffer=Buffer.alloc(info.size);
    if(readSync(fd,buffer,0,buffer.length,0)!==buffer.length)throw Error('Short maintenance read');
    return buffer.toString('utf8');
  }finally{closeSync(fd);}
}

export function replacePrivate(file:string,bytes:string){
  replaceOwned(file,bytes,false);
}
function replaceOwned(file:string,bytes:string,shared:boolean){
  if(shared&&process.getuid?.()!==0)throw Error('Only the manager publishes the shared maintenance gate');
  const pending=file+'.'+randomUUID()+'.tmp';
  const fd=openSync(pending,'wx',0o600);
  try{
    try{writeFileSync(fd,bytes);if(shared)fchmodSync(fd,0o640);fsyncSync(fd);}finally{closeSync(fd);}
    renameSync(pending,file);
    const directory=openSync(dirname(file),constants.O_RDONLY|constants.O_DIRECTORY);
    try{fsyncSync(directory);}finally{closeSync(directory);}
  }catch(error){
    try{unlinkSync(pending);}catch{/* Already renamed. Never delete the decision. */}
    throw error;
  }
}

const historyLimit=48;
const historyBytes=64*1024;

/** The operator owns the directory and serializes publication under the release
 * lock. Reads are synchronous and bounded so there is no async gap between a
 * final admission check and sending a frame to a previously opened transport. */
export class MaintenanceGate {
  private latest?:{generation:number; bytes:string};
  constructor(private readonly file?:string,private readonly shared=process.env.PI_COFFEE_SUPERVISOR_GATE==='1'){}

  private directory(){
    if(!this.file || !isAbsolute(this.file))throw Error('Missing maintenance file path');
    const dir=dirname(this.file), info=lstatSync(dir);
    if(!info.isDirectory()||realpathSync(dir)!==dir||
       (this.shared?info.uid!==0||(info.mode&0o2777)!==0o2750:info.uid!==process.getuid?.()||(info.mode&0o777)!==0o700))
      throw Error('Unsafe maintenance directory');
    return dir;
  }

  read():MaintenanceRecord|undefined{
    if(this.file===undefined)return;
    this.directory();
    const bytes=readOwned(this.file,limit,this.shared),row=validate(JSON.parse(bytes));
    if(this.latest && (row.generation<this.latest.generation ||
      (row.generation===this.latest.generation && bytes!==this.latest.bytes)))
      throw Error('Maintenance generation conflict');
    this.latest={generation:row.generation,bytes};
    return row;
  }

  /** This bounded sidecar is observational only. The active record alone
   * controls admission, even if publication stops between the two renames. */
  history():MaintenanceRecord[]{
    if(this.file===undefined)return [];
    this.directory();
    let rows;
    try{rows=JSON.parse(readOwned(this.file+'.history',historyBytes,this.shared));}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
    if(!Array.isArray(rows)||rows.length>historyLimit)throw Error('Invalid maintenance history');
    const result=rows.map(validate);
    for(let i=1;i<result.length;i++){
      if(result[i-1].generation>=result[i].generation)throw Error('Invalid maintenance order');
    }
    return result;
  }

  error(){
    try{return maintenanceError(this.read());}catch{return 'maintenance_unknown' as const;}
  }

  blocked(){return this.error()!==undefined;}

  /** No HTTP endpoint publishes or removes this record. Bootstrap once with a
   * ready record, then retain the last decision until the next publication. */
  publish(record:MaintenanceRecord){
    this.directory();
    const bytes=JSON.stringify(validate(record))+'\n';
    if(Buffer.byteLength(bytes)>limit)throw Error('Oversized maintenance record');
    let previous:MaintenanceRecord|undefined;
    try{previous=this.read();}
    catch(error){
      if(this.latest || (error as NodeJS.ErrnoException).code!=='ENOENT' || record.phase!=='ready')
        throw error;
    }
    if(previous && (record.phase==='ready' || record.generation<=previous.generation))
      throw Error('Invalid maintenance generation');
    if(previous&&previous.phase!=='ready'){
      const history=this.history().filter(row=>row.generation<previous!.generation);
      if(record.operationId!==previous.operationId&&history.some(row=>row.operationId===record.operationId))
        throw Error('Retired maintenance operation');
      const last=history.at(-1);
      if(last?.operationId!==previous.operationId || last.phase!==previous.phase ||
         last.reasonCode!==previous.reasonCode || last.outcome!==previous.outcome){
        const archive=JSON.stringify([...history,previous].slice(-historyLimit))+'\n';
        if(Buffer.byteLength(archive)>historyBytes)throw Error('Oversized maintenance history');
        replaceOwned(this.file+'.history',archive,this.shared);
      }
    }
    replaceOwned(this.file!,bytes,this.shared);
    this.latest={generation:record.generation,bytes};
  }
}
