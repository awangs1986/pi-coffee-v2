import {codexPreparation} from '../../runtime/codex/preparation.js';
import {executeForkPreparation} from '../../runtime/fork-preparation.js';
import type {AgentDefinition} from '../../../src/host/agent-plugin.js';
import {capabilitiesFor} from '../../../src/shared/protocol.js';
import {NativeProcess} from '../../../src/host/native/process.js';
import {CodexSession} from '../../runtime/codex/codex.js';
import {readCodexHistory} from '../../runtime/codex/history.js';
import {cliProbe,exec} from '../cli.js';

export default {
  id:'codex',name:'Codex',chat:true,
  connect(context){
    const {options,withFactory,codexFactory}=context;
    const {codex,legacyCodex:catalog,workspaces}=options;
    const advanced=!!(options.codexSessionOptions||options.codexSessionFactory);
    return {
      configured:!!codex,
      capabilities:{...(advanced?{...capabilitiesFor('pi'),commands:true,extensions:false,cleanup:false}:capabilitiesFor('codex')),
        modelSource:false,contextPreset:advanced,speed:advanced},
      contextReset:!!codex&&advanced,
      prepareFork:executeForkPreparation,
      async configureTakeover(candidate){
        const {model,thinkingLevel}=codexPreparation;
        await candidate.setModel(model.provider,model.id);
        await candidate.setThinkingLevel(thinkingLevel);
      },
      forkModes:advanced?['native','handoff']:[],
      probe:cliProbe(context,'codex',codex,/^codex-cli 0\.(154\.0|156\.1|159\.1|163\.0|170\.0|177\.3)$/,async config=>{
      // Readiness is local credential configuration, not remote account hydration.
      // account/read can time out while this login and model/list remain usable.
      const prepared=await context.command(config,['login','status'],undefined,'codex');const loggedIn=await exec(prepared.command,prepared.args,{env:prepared.env,timeout:5000,maxBuffer:8192})
        .then(()=>true,error=>{if(error.code===1)return false;throw error;});
      if(loggedIn)return true;
      // A custom provider can intentionally require no OpenAI credentials.
      const command=await context.command(config,["app-server"],undefined,'codex'),probe=new NativeProcess({command:command.command,env:Object.fromEntries(Object.entries(command.env).filter((entry):entry is [string,string]=>entry[1]!==undefined))},command.args,context.options.managedCustody?.profile.cwd??process.cwd());
      try {
        await probe.call("initialize",{clientInfo:{name:"pi_coffee_readiness",version:"0.1.0"}},5000);
        probe.send({method:"initialized"});
        const result=await probe.call("account/read",{refreshToken:false},5000);
        return result.requiresOpenaiAuth===false || Boolean(result.account);
      } finally {await probe.stop();}
      },!!catalog?.modelCatalog),
      models:codex&&catalog?.modelCatalog?()=>withFactory(catalog,()=>catalog.modelCatalog!('codex')):undefined,
      commands:codex&&catalog?.commandCatalog?()=>withFactory(catalog,()=>catalog.commandCatalog!('codex')):undefined,
      async readHistory(task,nativeId){
        const factory=await codexFactory(task,task.cwd);
        if(factory?.readHistory)return factory.readHistory(nativeId);
        if(codex)return readCodexHistory({cwd:task.cwd,env:codex.env},nativeId);
      },
      async open({task,sessionId,cwd,env}){
        if(!codex)throw Error('Codex not configured');
        const nativeId=task.nativeBinding?.id;
        if(!nativeId)await workspaces.setNativeBinding(sessionId,{state:'starting'});
        const factory=await codexFactory(task,cwd);
        if(factory)return factory.create({sessionId:nativeId??sessionId,requireExisting:!!nativeId});
        const session=new CodexSession({...codex,env:{...codex.env,...env}},cwd,
          options.instructions&&task.workspaceKind!=='chat'?()=>options.instructions!(sessionId):undefined);
        try{return await session.start(nativeId,id=>workspaces.setNativeBinding(sessionId,{state:'bound',id}));}
        catch(error){await session.stop();throw error;}
      }
    };
  }
} satisfies AgentDefinition;
