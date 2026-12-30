import type {Release,Session} from './index.mjs';

export interface CliBindingOptions {
 /** The same cancellation signal passed to createComputerUse. */
 signal:AbortSignal;
 /** Retire this binding after inactivity. Defaults to five minutes. */
 idleMs?:number;
 /** Trusted previous operation to query on handoff. Never a CLI argument. */
 receiptId?:string;
}
export interface CliBinding {
 /** Private per-task capability. Only pass this to this task's CLI process. */
 env:{CU_CLI_PATH:string;CU_CLI_TOKEN:string};
 /** Close the local endpoint and return the session's actual release receipt. */
 close():Promise<Release>;
}
export function bindCli(session:Session,options:CliBindingOptions):Promise<CliBinding>;
