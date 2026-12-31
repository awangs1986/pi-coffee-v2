import {randomUUID} from 'node:crypto';
import type {FileLink} from './gitea-work-links.js';

/** Private Host-to-adapter metadata. Never parsed from a user message or used as authority. */
export type InputContext = {kind:'assistance'} | {kind:'links';links:FileLink[]};
export type Entry = 'work'|'chat'|'status';
export function inputFacts(context:InputContext,entry?:Entry):string {
  const envelope={owner:'pi-coffee',revision:1,scope:'next-input-only',id:randomUUID()};
  if(context.kind==='links'){
    // Only canonical URLs / checked relative paths. Never elevate arbitrary user text.
    return JSON.stringify({...envelope,untrustedRepositoryFiles:context.links}).replaceAll('<','\\u003c').replaceAll('>','\\u003e');
  }
  if(!entry)throw Error('SSH assistance is unavailable');
  const discovery=entry==='work'?{tool:'runner.inspect',origin:'sshme'}:
    entry==='status'?{command:'"$PI_COFFEE_WORK_NODE" "$PI_COFFEE_WORK_STATUS" sshme'}:
    {command:'node "$PI_COFFEE_ASSIST_CLI" inspect'};
  return JSON.stringify({...envelope,origin:'sshme',discovery});
}
