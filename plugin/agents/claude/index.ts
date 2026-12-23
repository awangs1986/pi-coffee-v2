import {executeForkPreparation} from '../../runtime/fork-preparation.js';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {AgentDefinition} from '../../../src/host/agent-plugin.js';
import {capabilitiesFor} from '../../../src/shared/protocol.js';
import {NativeSettingsStore} from '../../../src/host/native/settings.js';
import {ClaudeSession,readClaudeHistory} from '../../runtime/claude/claude.js';
import {cliProbe,loginStatus} from '../cli.js';

export default {
  id:'claude',name:'Claude Code',
  connect(context){
    const {options:{claude,workspaces,instructions}}=context;
    async function discover(){
      if(!claude)throw Error('Claude Code is not configured');
      const release=await context.admit(false);
      try{
        const cwd=await mkdtemp(join(tmpdir(),'coffee-claude-catalog-'));
        const session=new ClaudeSession(claude,cwd,{state:'prepared',requestedId:randomUUID()},async()=>{},[],undefined,false,new NativeSettingsStore(),true);
        try{await session.start();return {models:await session.getModels(),commands:await session.getCommands()};}
        finally{await session.stop();await rm(cwd,{recursive:true,force:true});}
      }finally{release?.();}
    }
    let pending:ReturnType<typeof discover>|undefined;
    const catalog=()=>pending??=discover().finally(()=>{pending=undefined;});
    return {
      configured:!!claude,
      capabilities:capabilitiesFor('claude'),prepareFork:executeForkPreparation,
      forkModes:claude?['handoff']:[],
      probe:cliProbe(context,'claude',claude,/\b2\.1\.280\b/,config=>loginStatus(config,['auth','status','--json'],'loggedIn'),true),
      async models(){return (await catalog()).models;},
      async commands(){return (await catalog()).commands;},
      async readHistory(task,nativeId){if(claude)return readClaudeHistory(claude,task.cwd,nativeId);},
      async open({task,sessionId,cwd,env}){
        if(!claude)throw Error('Claude Code is not configured');
        const binding=task.nativeBinding??{state:'prepared',requestedId:randomUUID()};
        if(!task.nativeBinding)await workspaces.setNativeBinding(sessionId,binding);
        const root=await workspaces.dataRoot(sessionId);
        const session=new ClaudeSession({...claude,env:{...claude.env,...env}},cwd,binding,
          value=>workspaces.setNativeBinding(sessionId,value),task.taskRoot?[root]:[],
          [await instructions?.(),await workspaces.forkInstructionForCwd(cwd)].filter(Boolean).join('\n'),
          false,new NativeSettingsStore(join(root,'claude-settings.json')));
        try{return await session.start();}catch(error){await session.stop();throw error;}
      }
    };
  }
} satisfies AgentDefinition;
