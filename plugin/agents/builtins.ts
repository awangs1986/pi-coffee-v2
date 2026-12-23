import type {AgentCapabilities,AgentEngine} from '../../src/shared/protocol.js';

// Stable V1 identities are also needed by offline readers and older Pi-only Hosts.
// No imports from executable plugins: historical identities survive removal.
export const builtinNames={
  pi:'Pi',codex:'Codex',claude:'Claude Code',cursor:'Cursor',grok:'Grok Build',antigravity:'Antigravity'
} as const;
export const builtinIds=Object.keys(builtinNames) as Array<keyof typeof builtinNames>;
export const releaseAgentIds=['pi','codex'] as const;
export const resetIds:readonly AgentEngine[]=['pi','codex'];
export const chatIds:readonly AgentEngine[]=[...resetIds,'antigravity'];

const base:AgentCapabilities={
  models:true,stop:true,questions:true,tools:true,
  images:false,thinking:false,steer:false,followUp:false,stats:false,
  commands:false,extensions:false,compact:false,rename:false,cleanup:false
};
const acp={...base,followUp:true,commands:true};
const presets:Record<keyof typeof builtinNames,AgentCapabilities>={
  pi:{...acp,images:true,thinking:true,steer:true,stats:true,extensions:true,compact:true,rename:true,cleanup:true},
  codex:base,
  claude:{...acp,images:true,thinking:true,stats:true,rename:true},
  cursor:{...acp,images:true},
  grok:acp,
  antigravity:{...acp,images:true,thinking:true}
};
export function capabilitiesFor(engine:AgentEngine):AgentCapabilities{
  return {...(Object.hasOwn(presets,engine)?presets[engine as keyof typeof presets]:base)};
}
