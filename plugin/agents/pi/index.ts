import {executeForkPreparation} from '../../runtime/fork-preparation.js';
import type {AgentDefinition} from '../../../src/host/agent-plugin.js';
import {capabilitiesFor} from '../../../src/shared/protocol.js';

export default {
  id:'pi',name:'Pi',chat:true,
  connect({options:{pi},withFactory}){
    return {
      capabilities:{...capabilitiesFor('pi'),modelSource:true,contextPreset:true,speed:false},
      prepareFork:executeForkPreparation,
      forkModes:pi.forkNative?['native','handoff']:[],
      contextReset:!!pi.resetNative,
      async probe(){return {available:true,status:'ready',modelCatalog:!!pi.modelCatalog};},
      models:pi.modelCatalog?()=>withFactory(pi,()=>pi.modelCatalog!('pi')):undefined,
      commands:pi.commandCatalog?()=>withFactory(pi,()=>pi.commandCatalog!('pi')):undefined,
      open({task,sessionId,selectedPi}){
        return (selectedPi??pi).create({sessionId:task.nativeBinding?.id??sessionId,workspaceSessionId:sessionId,
          requireExisting:Boolean(task.lastRunStatus==='interrupted'||task.takeoverSegments?.length||task.contextReset||task.recoveryReceipt)});
      },
      async readHistory(_task,nativeId){return pi.readHistory?.(nativeId);},
      async close(){await pi.close?.();}
    };
  }
} satisfies AgentDefinition;
