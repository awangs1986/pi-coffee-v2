import {readdir} from 'node:fs/promises';
import {AGENT_ENGINES,CHAT_ENGINES,isExtensionId,type AgentEngine} from '../shared/protocol.js';
import type {AgentContext,AgentDefinition,AgentPlugin} from './agent-plugin.js';
import {PI_ONLY_ENGINES} from './agent-adapter.js';

function disabled(id:AgentEngine){
  return process.env.PI_COFFEE_DISABLED_AGENTS?.split(',').some(item=>item.trim()===id)===true;
}
const folder=new URL('../../plugin/agents/',import.meta.url);
const definitions=new Map<AgentEngine,AgentDefinition>();
const suffix=import.meta.url.endsWith('.ts')?'ts':'js';
// Filter before import: a module's top-level code may start resources.
export async function discoverAgents(allowed?:readonly AgentEngine[]){
  const entries=await readdir(folder,{withFileTypes:true}).catch((error:NodeJS.ErrnoException)=>{
    if(error.code==='ENOENT')return [];
    throw error;
  });
  for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))){
    const id=entry.name as AgentEngine;
    if((allowed&&!allowed.includes(id))||definitions.has(id)||disabled(id)||!entry.isDirectory()||(!AGENT_ENGINES.includes(id)&&!isExtensionId(id)))continue;
    try {
      const url=new URL(id+'/index.'+suffix,folder);
      const plugin:AgentDefinition=(await import(/* @vite-ignore */ url.href)).default;
      if(plugin.id!==id||typeof plugin.connect!=='function'||typeof plugin.name!=='string'||!plugin.name.trim()||plugin.name.length>64)throw Error();
      definitions.set(id,plugin);
      if(isExtensionId(id)){
        AGENT_ENGINES.push(id);
        if(plugin.chat)CHAT_ENGINES.push(id);
      }
    }catch{console.warn('[pi-coffee] Cannot load Agent',id);}
  }
}

export function agentEnabled(id:AgentEngine){
  return definitions.has(id)&&!disabled(id);
}
export class AgentRegistry {
  private readonly plugins=new Map<AgentEngine,AgentPlugin>();
  private readonly ids:readonly AgentEngine[];
  constructor(context:AgentContext){
    this.ids=context.options.agentIds??AGENT_ENGINES;
    for(const [id,definition] of definitions){
      if(!this.ids.includes(id)||!agentEnabled(id))continue;
      try {
        const plugin=definition.connect(context);
        if(!plugin.capabilities||typeof plugin.open!=='function'||typeof plugin.probe!=='function')throw Error();
        this.plugins.set(id,plugin);
      }catch{console.warn('[pi-coffee] Cannot initialize Agent',id);}
    }
  }
  name(id:AgentEngine){return definitions.get(id)?.name??PI_ONLY_ENGINES.find(row=>row.id===id)?.name??id;}
  get(id:AgentEngine){return this.plugins.get(id);}
  require(id:AgentEngine){
    const plugin=this.get(id);
    if(!plugin)throw Error(this.name(id)+' Agent plugin disabled or unavailable');
    return plugin;
  }
  directory(){
    return this.ids.map(id=>{
      const plugin=this.get(id);
      return {id,name:this.name(id),chat:!!plugin&&definitions.get(id)?.chat===true,
        capabilities:plugin?.capabilities,commandCatalog:!!plugin?.commands,enabled:!!plugin};
    });
  }
  async close(){await Promise.allSettled([...this.plugins.values()].map(async p=>p.close?.()));}
}
