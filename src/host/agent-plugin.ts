import type {AgentCapabilities, AgentEngine, CommandInfo} from '../shared/protocol.js';
import type {AgentHistoryRead, AgentModels, AgentSession, AgentSessionFactory, EngineAvailability} from './agent-adapter.js';
import type {NativeAgentOptions} from './native/factory.js';
import type {NativeCommand} from './native/process.js';
import type {Conversation} from './workspaces.js';
import type {ForkMode} from './fork.js';

/** One instance per authenticated Host scope. Only trusted, installed code is loaded. */
export interface AgentContext {
  options: NativeAgentOptions;
  withFactory<T>(factory:AgentSessionFactory, work:()=>Promise<T>):Promise<T>;
  admit(covered:false):Promise<(()=>void)|undefined>;
  command(config:NativeCommand,args:string[],cwd?:string,engine?:AgentEngine):Promise<{
    command:string;args:string[];env:NodeJS.ProcessEnv;
  }>;
  codexFactory(task:Conversation,cwd:string):Promise<AgentSessionFactory|undefined>;
}
export interface AgentOpen {
  selectedPi?:AgentSessionFactory;
  task:Conversation;
  sessionId:string;
  cwd:string;
  env:Record<string,string>;
}
export interface AgentPlugin {
  /** Missing command configuration must not launch probes or invalidate backup coverage. */
  configured?:boolean;
  capabilities:AgentCapabilities;
  probe():Promise<Omit<EngineAvailability,'id'|'name'>>;
  /** Resume only the durable native binding in task. Session owns prompt, abort and stop. */
  open(input:AgentOpen):Promise<AgentSession>;
  readHistory?(task:Conversation,nativeId:string):Promise<AgentHistoryRead|undefined>;
  models?():Promise<AgentModels>;
  commands?():Promise<CommandInfo[]>;
  forkModes?:ForkMode[];
  prepareFork?:typeof import('../../plugin/runtime/fork-preparation.js').executeForkPreparation;
  /** Apply native preparation defaults before reconstructing a takeover target. */
  configureTakeover?(candidate:AgentSession):Promise<void>;
  contextReset?:boolean;
  close?():Promise<void>;
}
export interface AgentDefinition {
  id:AgentEngine;
  name:string;
  chat?:boolean;
  connect(context:AgentContext):AgentPlugin;
}
