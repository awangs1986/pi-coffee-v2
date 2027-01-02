import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {WORK_TARGET_RULE} from '../../../src/host/session-instructions.js';
import {withHostEnvironment} from './pi-environment-extension.js';

// This mandatory Work child extension grants no additional tools.
export default function childPolicy(pi:ExtensionAPI) {
  pi.on('before_agent_start',event=>{
    if(!event.systemPrompt.includes(WORK_TARGET_RULE))
      return {systemPrompt:[event.systemPrompt,WORK_TARGET_RULE].filter(Boolean).join('\n')};
  });
  pi.on('before_provider_request',(event,ctx)=>withHostEnvironment(event.payload,ctx.model?.api,WORK_TARGET_RULE));
}
