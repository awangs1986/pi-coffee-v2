// Test entry only. Its transport is a private file-backed echo agent.
import {randomUUID} from 'node:crypto';
import {appendFile,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {AgentDefinition} from '../../src/host/agent-plugin.js';
import type {HistoryEntry} from '../../src/shared/protocol.js';

const mode=process.argv[2];
const models=['small','large'].map(id=>({id,provider:'independent'}));
const catalog=(selected=0)=>({models,current:models[selected],thinkingLevel:'off',thinkingLevels:[]});
const unsupported=async()=>{throw Error('Unsupported');};
type State={cwd:string;selected:number;entries:HistoryEntry[]};
const history=({entries}:State)=>({entries,leafId:entries.at(-1)?.id??null});

export default {
  id:mode==='mismatch'?'x-different':'x-work-probe',name:'Independent',chat:mode!=='work-only',
  connect({options:{workspaces}}){
    const file=(id:string)=>join(workspaces.root,id+'.json');
    const read=async(id:string):Promise<State>=>JSON.parse(await readFile(file(id),'utf8'));
    const record=(event:string,id:string)=>appendFile(join(workspaces.root,'probe.log'),event+' '+id+'\n');
    const scope=mode==='scopes'?workspaces.root.split('/').at(-1):undefined;
    return {
      capabilities:{models:true,speed:true,contextPreset:false,modelSource:false,images:false,stop:false,questions:false,tools:false,thinking:false,
        steer:false,followUp:false,stats:false,commands:false,extensions:false,compact:false,rename:false,cleanup:false},
      async close(){if(scope)await record('close',scope);},
      async probe(){
        if(scope){
          await record('check',scope);
          await new Promise(resolve=>setTimeout(resolve,100));
        }
        return {available:true,status:'ready',modelCatalog:true,...(scope?{reason:'Readiness fixture '+scope}:{})};},
      async models(){return scope?{...catalog(),models:models.map(m=>({...m,id:scope+'-'+m.id}))}:catalog();},
      async readHistory(_task,id){
        const state=await read(id);
        return {history:history(state),binding:'x-work-probe:'+id,sourceGeneration:String(state.entries.length),
          sourceFreshness:'current',checkedAt:new Date().toISOString()};
      },
      async open({task,cwd,sessionId,env}){
        if(scope&&env.V2_SCOPE_MARKER!=='private-fixture-'+scope)throw Error('Wrong account runtime environment');
        const id=task.nativeBinding?.id??randomUUID();
        const state:State=task.nativeBinding?.id?await read(id):{cwd,selected:0,entries:[]};
        if(state.cwd!==cwd||task.id!==sessionId)throw Error('Wrong workspace');
        const save=()=>writeFile(file(id),JSON.stringify(state));
        if(!task.nativeBinding?.id){
          await save();
          await workspaces.setNativeBinding(sessionId,{state:'bound',id});
        }
        await record('open',id);
        let speed:'standard'|'fast'='standard';
        const listeners=new Set<(event:unknown)=>void>();
        const emit=(type:string)=>listeners.forEach(listener=>listener({type}));
        return {
          onEvent(listener){listeners.add(listener);return ()=>listeners.delete(listener);},
          async getState(){return {isStreaming:false,messageCount:state.entries.length};},
          async getHistory(){return history(state);},
          async getModels(){return {...catalog(state.selected),speed:{mode:speed,fastAvailable:true}};},
          async setSpeed(mode){speed=mode;},
          async setModel(provider,model){
            const index=models.findIndex(m=>m.id===model&&m.provider===provider);
            if(index<0)throw Error('Unknown model');
            state.selected=index;await save();
          },
          async prompt(text){
            emit('agent_start');
            state.entries.push({kind:'user',id:randomUUID(),text},
              {kind:'assistant',id:randomUUID(),text:models[state.selected].id+' reply '+text});
            await save();
            await record('prompt',id);
            emit('agent_settled');
          },
          async stop(){listeners.clear();await record('stop',id);},
          getCommands:async()=>[],getExtensions:async()=>[],steer:unsupported,followUp:unsupported,
          abort:unsupported,rename:unsupported,setThinkingLevel:unsupported,getStats:unsupported,
          compact:unsupported,respondUi:unsupported
        };
      }
    };
  }
} satisfies AgentDefinition;
