import {join} from 'node:path';
import type {AgentContext,AgentDefinition,AgentPlugin} from '../../src/host/agent-plugin.js';
import {NativeSettingsStore} from '../../src/host/native/settings.js';
import {capabilitiesFor} from '../../src/shared/protocol.js';
import {AcpSession,type AcpEngine} from '../runtime/acp/acp.js';

export function acpAgent(id:AcpEngine,name:string,probe:(ctx:AgentContext)=>AgentPlugin['probe']):AgentDefinition{
  return {id,name,chat:id==='antigravity',connect(context){
    const {options}=context;
    return {
      configured:!!options[id],
      capabilities:capabilitiesFor(id),probe:probe(context),
      // No verified passive ACP history. Leave the Host index untouched.
      async open({task,sessionId,cwd,env}){
        const command=options[id];
        if(!command)throw Error(name+' not configured');
        const settings=new NativeSettingsStore(join(await options.workspaces.dataRoot(sessionId),id+'-settings.json'));
        const instructions=task.workspaceKind==='chat'?undefined:await options.instructions?.(id==='antigravity'?sessionId:undefined);
        const session=new AcpSession(id,{...command,env:{...command.env,...env}},cwd,task.nativeBinding,
          binding=>options.workspaces.setNativeBinding(sessionId,binding),settings,instructions);
        try{return await session.start();}catch(error){await session.stop();throw error;}
      }
    };
  }};
}
