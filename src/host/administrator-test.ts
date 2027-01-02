import {createHash,randomUUID} from 'node:crypto';
import {accessSync,closeSync,constants,mkdirSync,mkdtempSync,openSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {delimiter,dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DeliveryCancelledError} from './agent-adapter.js';

/** From the authenticated Web connection only. Never deserialized from a prompt or a queue. */
export interface AdministratorTestRequest {actor:string; scope:string; signal:AbortSignal}
export const ADMINISTRATOR_TEST_MS=30*60_000;

// The shell's PATH, arguments and project configuration must not select the
// executable that receives a model login. Bind only the enrolled native CLI.
export function testCodexRuntime(command:string,home?:string){
  const paths=isAbsolute(command)?[command]:command.includes('/')?[]:
    (process.env.PATH??'').split(delimiter).filter(isAbsolute).map(dir=>join(dir,command));
  for(const path of paths){
    try{
      const cli=realpathSync(path);
      accessSync(cli,constants.X_OK);
      return {cli,home:resolve(home??process.env.CODEX_HOME??join(homedir(),'.codex')),nodeDir:dirname(process.execPath)};
    }catch{/* Unavailable CLI does not block unrelated Host tests. */}
  }
}

function birth(pid:number) {
  const stat=readFileSync('/proc/'+pid+'/stat','utf8');
  const start=stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];
  if(!/^\d+$/.test(start))throw Error('Native process unavailable');
  return start;
}

// A locator, including a stale native developer message, cannot keep this directory
// descriptor open. The kernel drops it even on SIGKILL. No durable grant store.
export function openTestDirectory(nativePid:number,expiresAt:number,codex?:ReturnType<typeof testCodexRuntime>) {
  const runner=fileURLToPath(new URL('./administrator-test-run.py',import.meta.url));
  const nativeBirth=birth(nativePid),pid=process.pid;
  const base=realpathSync(tmpdir());
  const pending=mkdtempSync(join(base,'coffee-test-'));
  mkdirSync(join(pending,'work'),{mode:0o700});
  const fd=openSync(pending,constants.O_DIRECTORY|constants.O_NOFOLLOW|constants.O_RDONLY);
  let root:string;
  try{
    if(Date.now()>=expiresAt)throw new DeliveryCancelledError('Host 测试授权已过期。');
    const bytes=JSON.stringify({nonce:randomUUID(),pid,birth:birth(pid),fd,nativePid,nativeBirth,expiresAt,codex});
    // The system input pins the complete record, including the native ancestry
    // and CLI selection. Editing .live cannot retarget an issued location.
    root=join(base,'coffee-test-'+createHash('sha256').update(bytes).digest('hex'));
    writeFileSync(join(pending,'.live'),bytes,{mode:0o600,flag:'wx'});
    renameSync(pending,root);
  }catch(error){closeSync(fd);throw error;}
  return {
    context:{kind:'administrator-test' as const,root,runner,expiresAt},
    close(){
      // Revoke before any I/O that can fail. Never recursively remove user output.
      try{closeSync(fd);}finally{try{unlinkSync(join(root,'.live'));}catch{/* A marker alone is inert. */}}
    },
  };
}

export function bindTestRequest(request:AdministratorTestRequest,sessionId:string,requestId:string,
    epoch:string,nativePid:number,onCancel:()=>void) {
  const cancel=()=>{if(!test.revoked)onCancel();};
  const timer=setTimeout(cancel,ADMINISTRATOR_TEST_MS);
  timer.unref();
  const test={
    ...request,sessionId,requestId,epoch,nativePid,expiresAt:Date.now()+ADMINISTRATOR_TEST_MS,
    directory:undefined as ReturnType<typeof openTestDirectory>|undefined,
    cancel,revoked:false,revoke(){
      if(test.revoked)return;
      test.revoked=true;
      clearTimeout(timer);
      request.signal.removeEventListener('abort',cancel);
      test.directory?.close();
    },
  };
  request.signal.addEventListener('abort',cancel,{once:true});
  return test;
}
