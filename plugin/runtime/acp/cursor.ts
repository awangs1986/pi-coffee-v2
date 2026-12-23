import {AcpSession} from './acp.js';
import type {NativeCommand} from '../../../src/host/native/process.js';
import type {NativeBinding} from '../../../src/host/workspaces.js';
import type {NativeSettingsStore} from '../../../src/host/native/settings.js';

/** Cursor-specific entry point; vendor methods remain gated inside the ACP adapter. */
export class CursorSession extends AcpSession {
  constructor(command:NativeCommand,cwd:string,binding:NativeBinding|undefined,save:(binding:NativeBinding)=>Promise<void>,settings?:NativeSettingsStore,instructions?:string){super('cursor',command,cwd,binding,save,settings,instructions);}
}
