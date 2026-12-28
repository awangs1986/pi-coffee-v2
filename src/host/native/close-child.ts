import type {ChildProcess} from 'node:child_process';

/** A plain CLI wrapper can exit before its native child. Reap the detached
 * group at that event, never by signalling a stale pid during a later stop. */
export function watchNativeWrapper(child:ChildProcess,supervised:boolean){
 const pid=child.pid;
 if(!supervised&&pid&&process.platform!=='win32')child.once('exit',()=>{
  try{process.kill(-pid,'SIGKILL');}catch{/* no remaining group */}
 });
}

// An owned supervisor publishes the final writer receipt after all descendants
// exit. Killing the whole group too early irreversibly loses that evidence.
// Still fail closed if the child hangs. Only the supervisor can certify a cut.
export function closeNativeChild(child:ChildProcess,supervised:boolean,defaultGraceMs:number){
 const pid=child.pid;
 if(!pid||child.exitCode!==null||child.signalCode!==null)return Promise.resolve();
 return new Promise<void>((resolve,reject)=>{
  const signal=(value:NodeJS.Signals)=>{
   try{if(process.platform==='win32')child.kill(value);else process.kill(-pid,value);}
   catch{/* The child may have exited between the state check and signal. */}
  };
  let watchdog:ReturnType<typeof setTimeout>|undefined;
  const deadline=setTimeout(()=>{
   signal('SIGKILL');
   watchdog=setTimeout(()=>reject(Error('Native process exit could not be confirmed')),1000);
  },supervised?8000:defaultGraceMs);
  child.once('exit',()=>{
   clearTimeout(deadline);
   clearTimeout(watchdog);
   resolve();
  });
  child.stdin?.end();
  signal('SIGTERM');
 });
}
