import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import type {FileLink} from './gitea-work-links.js';

/** Private Host-to-adapter metadata. Never parsed from a user message or used as authority. */
export type InputContext = {kind:'assistance'} | {kind:'links';links:FileLink[]} |
  {kind:'administrator-test';root:string;runner:string;expiresAt:number;links?:FileLink[]};
export type Entry = 'work'|'chat'|'status';
export function currentTestInput(context:Extract<InputContext,{kind:'administrator-test'}>):boolean {
  return Number.isSafeInteger(context.expiresAt)&&context.expiresAt>Date.now()&&
    [context.root,context.runner].every(path=>typeof path==='string'&&path===resolve(path)&&!/[\x00-\x1f\x7f]/.test(path));
}
export function inputFacts(context:InputContext,entry?:Entry):string {
  const envelope={owner:'pi-coffee',revision:1,scope:'next-input-only',id:randomUUID()};
  if(context.kind==='links'||context.kind==='administrator-test'){
    // Codex can retain old notices. These coordinates are inert without the
    // Host's live, process-bound check. Never serialize the grant itself.
    let administratorTest;
    if(context.kind==='administrator-test'){
      if(entry!=='work'||!currentTestInput(context))throw Error('Host test input unavailable');
      const {root,runner,expiresAt}=context;
      administratorTest={root,runner,expiresAt};
    }
    // Only canonical URLs / checked relative paths. Never elevate arbitrary user text.
    return JSON.stringify({...envelope,administratorTest,untrustedRepositoryFiles:context.links}).replaceAll('<','\\u003c').replaceAll('>','\\u003e');
  }
  if(!entry)throw Error('SSH assistance is unavailable');
  const discovery=entry==='work'?{tool:'runner.inspect',origin:'sshme'}:
    entry==='status'?{command:'"$PI_COFFEE_WORK_NODE" "$PI_COFFEE_WORK_STATUS" sshme'}:
    {command:'node "$PI_COFFEE_ASSIST_CLI" inspect'};
  return JSON.stringify({...envelope,origin:'sshme',discovery});
}
