import type {AgentEngine} from '../shared/protocol.js';
import type {EngineAvailability} from './agent-adapter.js';
import {SourceGroupLockError} from './source-group-lock.js';

// Only named launch failures may reach a browser. Never forward argv, stderr,
// provider error bodies, the native home directory or a supervisor exception.
const descriptions={
  native_executable_missing:'Native executable not found',
  native_executable_denied:'Native executable permission denied',
  native_probe_timeout:'Native CLI version check timed out',
  native_probe_failed:'Native CLI version check failed',
  native_version_unsupported:'Unsupported native CLI version; use the verified release',
  source_group_lock_changed:'Source group lock identity changed. Native writes are blocked until storage is verified.',
  native_prepare_failed:'Native command preparation failed. Check writer custody and storage.',
  native_not_configured:'Not configured on this Host',
  native_login_required:'Native authentication required; configure this CLI on the User VM',
  native_auth_unverified:'Native authentication status unavailable; inspect this CLI on the User VM',
  native_start_failed:'Native process could not start',
  native_process_exited:'Native process exited',
  native_input_closed:'Native process input closed',
  native_initialize_timeout:'Native initialization timed out',
  native_initialize_failed:'Native initialization failed',
  native_workspace_unavailable:'Native working directory unavailable',
  native_resource_exhausted:'Native launch resource limit reached',
} as const;
export type LaunchReason=keyof typeof descriptions;

export class NativeLaunchError extends Error {
  constructor(readonly engine:AgentEngine,readonly reasonCode:LaunchReason,detail?:number){
    const label=engine==='codex'?'codex app-server':engine==='pi'?'Pi RPC':'Agent';
    const runtime=['native_input_closed','native_process_exited','native_start_failed','native_initialize_failed','native_initialize_timeout'].includes(reasonCode);
    const status=reasonCode==='native_process_exited'?' not running':'';
    super((runtime?label+status+' · ':'')+descriptions[reasonCode]+(Number.isSafeInteger(detail)?' (exit '+detail+')':''));
    this.name='NativeLaunchError';
  }
}

export function launchFields(error:unknown){
  return error instanceof NativeLaunchError?{engine:error.engine,reasonCode:error.reasonCode}:{};
}
export function unavailableAgent(row:EngineAvailability|undefined){
  if(!row||!['pi','codex'].includes(row.id))return Error(row?.reason??'Agent unavailable');
  const reason=row.reasonCode??(row.status==='not_configured'?'native_not_configured':
    row.status==='login_required'?'native_login_required':
    row.status==='unsupported'?'native_version_unsupported':
    row.status==='unverified'?'native_auth_unverified':undefined);
  return new NativeLaunchError(row.id,reason&&Object.hasOwn(descriptions,reason)?reason:'native_prepare_failed');
}

export function spawnFailure(engine:AgentEngine,error:unknown){
  const code=(error as NodeJS.ErrnoException|undefined)?.code;
  return new NativeLaunchError(engine,code==='ENOENT'?'native_executable_missing':
    code==='EPERM'||code==='EACCES'?'native_executable_denied':
    ['EMFILE','ENFILE','EAGAIN','ENOMEM','ENOSPC'].includes(code??'')?'native_resource_exhausted':'native_start_failed');
}

export function preparationFailure(engine:AgentEngine,error:unknown){
  if(error instanceof NativeLaunchError)return error;
  if(error instanceof SourceGroupLockError)return new NativeLaunchError(engine,'source_group_lock_changed');
  const code=(error as NodeJS.ErrnoException|undefined)?.code;
  return new NativeLaunchError(engine,['ENOSPC','EMFILE','ENFILE','EAGAIN','ENOMEM'].includes(code??'')
    ?'native_resource_exhausted':'native_prepare_failed');
}

// Preserve application errors unrelated to launch (history, policy, binding).
export function classifyOpenFailure(engine:AgentEngine,error:unknown){
  if(error instanceof NativeLaunchError)return error;
  if(error instanceof SourceGroupLockError)return new NativeLaunchError(engine,'source_group_lock_changed');
  const syscall=(error as NodeJS.ErrnoException|undefined)?.syscall;
  if(typeof syscall==='string'&&/^spawn(?: |$)/.test(syscall))return spawnFailure(engine,error);
  return error;
}
