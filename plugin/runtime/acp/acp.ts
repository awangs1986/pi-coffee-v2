import {isDesktopTool,privateOutput} from '../../../src/host/history-redaction.js';
import {LiveRunEvidence} from '../../../src/host/native/live-run-evidence.js';
import {assertNativePrompt,nativeCommandAllowed} from '../../../src/host/native/commands.js';
import {randomUUID} from 'node:crypto';
import type {AgentHistory,AgentModels,AgentSession} from '../../../src/host/agent-adapter.js';
import type {AgentEngine,CommandInfo,HistoryEntry,ImageInput,UiResponse} from '../../../src/shared/protocol.js';
import type {NativeBinding} from '../../../src/host/workspaces.js';
import {NativeProcess,NativeRequestError,type NativeCommand} from '../../../src/host/native/process.js';
import {NativeQuestions} from '../../../src/host/native/questions.js';
import {NativeSettingsStore} from '../../../src/host/native/settings.js';
import type {CoffeeEndpoint} from '../../../src/host/tool-registry/client.js';

export type AcpEngine='cursor'|'grok'|'antigravity';
export function isAcpEngine(engine:AgentEngine):engine is AcpEngine {
  return engine==='cursor'||engine==='grok'||engine==='antigravity';
}
export const ANTIGRAVITY_LOGIN_REQUIRED='Antigravity login required; run agy acp --login as the Host service user';
export const antigravityAuthRequired=(error:unknown)=>error instanceof NativeRequestError&&error.rpcCode===-32000&&error.message==='Native request failed: Authentication required';
export const compatibleAntigravity=(initialized:any)=>initialized?.protocolVersion===1&&initialized.agentCapabilities?.loadSession===true&&
  initialized.agentCapabilities.sessionCapabilities?.list!=null;
type AcpSelection={id:string;currentValue:string;options:string[]};
export const acpArguments=(engine:AcpEngine)=>engine==='grok'?['--no-auto-update','agent','stdio']:['acp'];
export const initializeAcp=(process:NativeProcess,timeout=30000)=>process.call('initialize',{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false},clientInfo:{name:'pi-coffee',version:'0.1.0'}},timeout);
/** Never choose an interactive login method on behalf of a browser user. */
export function acpAuthentication(engine:Exclude<AcpEngine,'antigravity'>,initialized:any,command:NativeCommand):Record<string,unknown>|never {
  if(engine==='cursor')return {methodId:'cursor_login'};
  const methods=new Set((initialized.authMethods??[]).map((m:any)=>m.id));
  const methodId=(command.env?.XAI_API_KEY??process.env.XAI_API_KEY)&&methods.has('xai.api_key')?'xai.api_key':methods.has('cached_token')?'cached_token':null;
  if(!methodId)throw new Error('Grok native login required; run grok login --device-auth on the Host VM');
  return {methodId,_meta:{headless:true}};
}

/** Engines own authentication, tools and durable sessions; ACP is a local stdio transport. */
export class AcpSession implements AgentSession {
  private readonly tracking:LiveRunEvidence;
  private trackingRun?:string;
  readRunEvidence(runId?:string){return this.tracking.read(runId);}
  private process:NativeProcess;
  private listeners=new Set<(event:unknown)=>void>();
  private questions=new NativeQuestions(event=>this.emit(event));
  private requests=new Map<string,{id:string|number;method:string;params:any}>();
  private entries:HistoryEntry[]=[];
  private message:Extract<HistoryEntry,{kind:'user'|'assistant'}>|undefined;
  private nativeId?:string;
  private streaming=false;
  private stopped=false;
  private loading=true;
  private canLoad=false;
  private model?:string;
  private models:Array<{modelId:string;name?:string}>=[];
  private modelOption?:string;
  private thought?:AcpSelection;
  private images=true;
  private commands:CommandInfo[]=[];
  constructor(private engine:AcpEngine,private command:NativeCommand,private cwd:string,private binding:NativeBinding|undefined,private save:(binding:NativeBinding)=>Promise<void>,private settings=new NativeSettingsStore(),private instructions?:string,private tools?:CoffeeEndpoint){
    this.tracking=new LiveRunEvidence(engine,()=>this.nativeId);
    this.process=new NativeProcess(command,acpArguments(engine),cwd,true);
    this.nativeId=binding?.id;
    this.process.onMessage=m=>this.handle(m);
    this.process.onExit=()=>{this.tools?.dispose?.();this.tools=undefined;this.stopped=true;this.streaming=false;this.requests.clear();this.questions.clear();this.emit({type:'run_interrupted'});};
  }
  async start(){
    const initialized=await initializeAcp(this.process).catch(error=>{
      if(this.engine!=='antigravity')throw error;
      if(antigravityAuthRequired(error))throw new Error(ANTIGRAVITY_LOGIN_REQUIRED);
      throw new Error('Antigravity could not initialize its native session');
    });
    this.configuration(initialized);
    this.canLoad=initialized.agentCapabilities?.loadSession===true;
    if(initialized.protocolVersion!==1)throw new Error('Unsupported native ACP version');
    if(this.engine==='antigravity'){
      if(!compatibleAntigravity(initialized))throw new Error('Antigravity CLI has incompatible ACP session capabilities');
      this.images=initialized.agentCapabilities.promptCapabilities?.image===true;
    }else await this.process.call('authenticate',acpAuthentication(this.engine,initialized,this.command));
    const mcpServers:unknown[]=[];
    if(this.tools){
      const {url,token}=this.tools;
      if(this.engine!=='antigravity'||initialized.agentCapabilities?.mcpCapabilities?.http!==true||
        !/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(url)||!/^[A-Za-z0-9_-]{32,128}$/.test(token))
        throw Error('Task MCP transport unavailable');
      mcpServers.push({type:'http',name:'coffee_tools',url,headers:[{name:'Authorization',value:'Bearer '+token}]});
    }
    let result:any;
    if(this.nativeId){
      if(!initialized.agentCapabilities?.loadSession)throw new Error('Native ACP cannot resume the bound session');
      result=await this.setup('session/load',{sessionId:this.nativeId,cwd:this.cwd,mcpServers});
    }else{
      await this.save({state:'starting',writers:'unknown'});
      result=await this.setup('session/new',{cwd:this.cwd,mcpServers});
      if(typeof result.sessionId!=='string'||!result.sessionId||result.sessionId.length>256)throw new Error('Native ACP did not return a valid native session');
      this.nativeId=result.sessionId;await this.save({state:'bound',id:this.nativeId,writers:'unknown'});
    }
    await this.process.drain();this.configuration(result);this.message=undefined;
    const settings=await this.settings.load();
    if(settings.model&&(this.engine!=='antigravity'||settings.model!==this.model&&this.models.some(m=>m.modelId===settings.model)))await this.setModel(this.engine,settings.model);
    if(settings.effort&&settings.effort!==this.thought?.currentValue&&this.thought?.options.includes(settings.effort))await this.setThinkingLevel(settings.effort);
    this.loading=false;
    return this;
  }
  private async setup(method:'session/new'|'session/load',params:Record<string,unknown>){
    try{return await this.process.call(method,params);}
    catch(error){
      if(this.engine!=='antigravity')throw error;
      if(antigravityAuthRequired(error)){
        // A definite pre-session rejection may be retried after login.
        if(method==='session/new')await this.save({state:'prepared',writers:'unknown'});
        throw new Error(ANTIGRAVITY_LOGIN_REQUIRED);
      }
      if(method==='session/load')throw new Error('Antigravity could not load the bound native session; its binding was retained');
      throw new Error('Antigravity could not start a native session');
    }
  }
  private configuration(value:any){
    const models=value.models??(this.engine==='grok'?value._meta?.modelState:undefined);
    if(models){this.models=models.availableModels??[];this.model=models.currentModelId;}
    if(this.engine==='grok'&&value._meta?.availableCommands)this.commands=value._meta.availableCommands.filter((c:any)=>nativeCommandAllowed(c.name)).map((c:any)=>({name:c.name,description:c.description,invocation:'/'+c.name,source:'extension'}));
    const option=(value.configOptions??[]).find((o:any)=>o.category==='model'||o.id==='model');
    if(option){this.modelOption=option.id;this.model=option.currentValue;this.models=(option.options??[]).flatMap((o:any)=>o.options??[o]).map((o:any)=>({modelId:o.value,name:o.name}));}
    if(this.engine==='antigravity'&&Array.isArray(value.configOptions)){
      const thought=value.configOptions.find((o:any)=>o.category==='thought_level'&&o.type==='select'&&typeof o.id==='string'&&typeof o.currentValue==='string');
      this.thought=thought?{id:thought.id,currentValue:thought.currentValue,options:(thought.options??[]).flatMap((o:any)=>o.options??[o]).map((o:any)=>o.value).filter((id:unknown)=>typeof id==='string')}:undefined;
    }
  }
  private emit(event:unknown){if(this.loading)return;const e=event as {type?:string;text?:string;status?:string};if(e.type==='message_completed')this.tracking.message(this.trackingRun,'host-live:'+randomUUID(),e.text??'');if(e.type==='run_completed')this.tracking.finish(this.trackingRun,e.status??'unknown');if(e.type==='run_interrupted')this.tracking.lost();for(const listener of this.listeners)listener(event);}
  private answer(id:string|number,result:unknown){this.process.send({id,result});}
  private async handle(m:any){
    const p=m.params??{};
    if(p.sessionId&&this.nativeId&&p.sessionId!==this.nativeId)throw new Error('Native ACP session identity changed');
    if(m.method==='session/update'){
      const u=p.update??{};
      if(u.sessionUpdate==='user_message_chunk'||u.sessionUpdate==='agent_message_chunk'){
        const kind=u.sessionUpdate==='user_message_chunk'?'user':'assistant';
        if(kind==='user'&&!this.loading&&this.streaming)return; // Native live echo of the submitted user message.
        if(!this.message||this.message.kind!==kind){this.completeMessage();const entry:Extract<HistoryEntry,{kind:'user'|'assistant'}>={kind,id:`${this.engine}:${this.nativeId}:${this.entries.length}`,text:''};this.message=entry;this.entries.push(entry);}
        const message=this.message!;
        if(u.content?.type==='text'){message.text+=u.content.text;if(kind==='assistant')this.emit({type:'message_delta',id:message.id,delta:u.content.text});}
        else if(message.kind==='user'&&u.content?.type==='image')message.imageCount=(message.imageCount??0)+1;
      }else if(u.sessionUpdate==='tool_call'||u.sessionUpdate==='tool_call_update'){
        this.completeMessage();let entry=this.entries.find(e=>e.kind==='tool'&&e.id===u.toolCallId);
        if(!entry){entry={kind:'tool',id:u.toolCallId,name:u.title??'Native tool',args:u.rawInput??{}};this.entries.push(entry);}
        if(entry.kind==='tool'){if(u.title)entry.name=u.title;if(u.rawInput)entry.args=u.rawInput;if(u.rawOutput!==undefined||u.content)entry.result=typeof u.rawOutput==='string'?u.rawOutput:JSON.stringify(u.rawOutput??u.content);if(isDesktopTool(entry.name)){entry.args={};entry.result=privateOutput;}entry.isError=u.status==='failed';this.emit({type:'tool_update',id:entry.id,name:entry.name,args:entry.args,result:entry.result,isError:entry.isError,status:u.status==='completed'?'completed':u.status==='failed'?'failed':'inProgress'});}
      }else if(u.sessionUpdate==='available_commands_update')this.commands=(u.availableCommands??[]).filter((c:any)=>nativeCommandAllowed(c.name)).map((c:any)=>({name:c.name,description:c.description,invocation:'/'+c.name,source:'extension' as const}));
      else if(u.sessionUpdate==='config_option_update')this.configuration(u);
      else if(u.sessionUpdate==='current_model_update')this.model=u.currentModelId;
      return;
    }
    if(m.id===undefined)return; // Unhandled vendor notifications do not execute anything.
    if(this.engine==='cursor'&&m.method==='cursor/ask_question'){
      const questions=p.questions??[];
      this.questions.ask(questions.map((q:any)=>({id:q.id,question:q.prompt,options:q.options,multiSelect:q.allowMultiple})),(answers,cancelled)=>{
        if(cancelled){this.answer(m.id,{outcome:{outcome:'cancelled'}});return;}
        const mapped=questions.map((q:any)=>{const labels=q.allowMultiple?answers[q.id].split(',').map((s:string)=>s.trim()):[answers[q.id]];const selected=labels.map((label:string)=>q.options.find((o:any)=>o.label===label||o.id===label)?.id);if(selected.some((id:any)=>!id))throw new Error('Cursor requires one of the listed options');return {questionId:q.id,selectedOptionIds:selected};});
        this.answer(m.id,{outcome:{outcome:'answered',answers:mapped}});
      });return;
    }
    if(m.method==='session/request_permission'||(this.engine==='cursor'&&m.method==='cursor/create_plan')){
      const id=randomUUID();this.requests.set(id,{id:m.id,method:m.method,params:p});
      this.emit({type:'native_request',id,method:'select',title:m.method==='cursor/create_plan'?(p.name??'Cursor plan'):(p.toolCall?.title??'Native permission'),message:m.method==='cursor/create_plan'?p.plan:JSON.stringify(p.toolCall??{}),options:m.method==='cursor/create_plan'?['accept','reject']:(p.options??[]).map((o:any)=>o.optionId)});return;
    }
    // No client filesystem or terminal capabilities were advertised.
    this.process.send({id:m.id,error:{code:-32601,message:'Unsupported client method'}});
  }
  private completeMessage(){if(this.message){const e=this.message;if(e.kind==='assistant')this.emit({type:'message_completed',id:e.id,text:e.text});else this.emit({type:'sync_entity',entry:e});this.message=undefined;}}
  async prompt(text:string,images?:ImageInput[]){
    assertNativePrompt(text);
    if(this.engine==='grok'&&images?.length)throw new Error('Grok does not advertise inline image support');
    if(!this.images&&images?.length)throw new Error('Antigravity does not advertise inline image support');
    if(this.streaming||this.stopped)throw new Error('Native ACP session is unavailable or busy');
    this.streaming=true;this.trackingRun=randomUUID();this.tracking.start(this.trackingRun);this.emit({type:'run_started',runId:this.trackingRun});
    const user:HistoryEntry={kind:'user',id:`${this.engine}:${this.nativeId}:${this.entries.length}`,text,...(images?.length?{imageCount:images.length}:{})};this.entries.push(user);this.emit({type:'sync_entity',entry:user});
    // ACP replies only when the turn ends. Keep Stop/questions responsive, with no arbitrary turn timeout.
    void this.process.call('session/prompt',{sessionId:this.nativeId,prompt:[{type:'text',text},...(this.entries.length===1&&this.instructions?[{type:'text',text:'[PI Coffee Host environment]\n'+this.instructions}]:[]),...(images??[]).map(i=>({type:'image',data:i.data,mimeType:i.mimeType}))]},0).then(async result=>{
      await this.process.drain();this.completeMessage();this.streaming=false;this.requests.clear();this.questions.clear();this.emit({type:'run_completed',status:result.stopReason==='cancelled'?'interrupted':result.stopReason==='end_turn'?'completed':'unknown'});
    },()=>{this.streaming=false;this.requests.clear();this.questions.clear();this.emit({type:'run_interrupted'});});
  }
  async getHistory():Promise<AgentHistory>{await this.process.drain();return {entries:structuredClone(this.entries),leafId:this.entries.at(-1)?.id??null};}
  async getState(){return {isStreaming:this.streaming,messageCount:this.entries.length};}
  // ACP does not prove that all detached writers have stopped. Destructive workspace operations remain guarded.
  async backgroundState(){return {known:false,active:this.streaming?1:0};}
  async abort(){if(this.streaming)this.process.send({method:'session/cancel',params:{sessionId:this.nativeId}});}
  async getModels():Promise<AgentModels>{
    return {models:this.models.map(m=>({provider:this.engine,id:m.modelId})),current:this.model?{provider:this.engine,id:this.model}:null,
      thinkingLevel:this.thought?.currentValue??'',thinkingLevels:this.thought?.options??[]};
  }
  private async setConfig(configId:string,value:string){
    try{this.configuration(await this.process.call('session/set_config_option',{sessionId:this.nativeId,configId,value}));}
    catch(error){if(this.engine!=='antigravity')throw error;throw new Error('Antigravity rejected the requested setting');}
  }
  async setModel(provider:string,id:string){
    if(this.streaming||provider!==this.engine||!this.models.some(m=>m.modelId===id))throw new Error('Native model is unavailable or session is busy');
    if(this.modelOption)await this.setConfig(this.modelOption,id);
    else if(this.engine==='antigravity')throw new Error('Antigravity does not expose a native model selector');
    else await this.process.call('session/set_model',{sessionId:this.nativeId,modelId:id});
    if(this.engine==='antigravity'&&this.model!==id)throw new Error('Antigravity did not confirm the requested model');
    await this.settings.save(this.engine==='antigravity'?{model:id,effort:this.thought?.currentValue}:{model:id});
    this.model=id;
  }
  async setThinkingLevel(level:string){
    if(this.streaming||!this.thought?.options.includes(level))throw new Error('Native thinking level is unavailable or session is busy');
    await this.setConfig(this.thought.id,level);
    if(this.thought?.currentValue!==level)throw new Error('Antigravity did not confirm the requested thinking level');
    await this.settings.save({effort:level});
  }
  async steer(_text:string){throw new Error('ACP does not support native steering');}
  async validateFollowUp(text:string){assertNativePrompt(text);}
  async followUp(_text:string){throw new Error('Follow-up messages must use the Host queue');}
  async rename(_name:string){throw new Error('ACP does not expose native rename');}
  async getCommands(){return this.commands;}
  async getExtensions(){return [];}
  async getStats():Promise<never>{throw new Error('ACP does not expose verified context statistics');}
  async compact(){throw new Error('ACP does not expose verified manual compaction');}
  async respondUi(response:UiResponse){
    if(await this.questions.answer(response))return;
    const r=this.requests.get(response.id);if(!r)throw new Error('Native request is no longer pending');
    let result:any;
    if(r.method==='cursor/create_plan'){
      if(!response.cancelled&&!['accept','reject'].includes(response.value??''))throw new Error('Choose accept or reject');
      result={outcome:{outcome:response.cancelled?'cancelled':response.value==='accept'?'accepted':'rejected'}};
    }else{
      if(!response.cancelled&&!r.params.options.some((o:any)=>o.optionId===response.value))throw new Error('Unknown Native permission option');
      result={outcome:response.cancelled?{outcome:'cancelled'}:{outcome:'selected',optionId:response.value}};
    }
    this.answer(r.id,result);this.requests.delete(response.id);
  }
  onEvent(listener:(event:unknown)=>void){this.listeners.add(listener);return ()=>this.listeners.delete(listener);}
  async stop(){
    this.stopped=true;
    this.tools?.dispose?.();this.tools=undefined;
    await this.process.stop();this.requests.clear();this.questions.clear();
  }
}
