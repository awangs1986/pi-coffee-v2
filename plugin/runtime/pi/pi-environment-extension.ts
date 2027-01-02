import {inputFacts,type InputContext} from '../../../src/host/input-context.js';
import {fixedTools,registryEndpoint,requestTool,unavailableTool,projectModelReport} from '../../../src/host/tool-registry/client.js';
import {fileURLToPath} from 'node:url';
import {nativeGui,restrictProviderTools} from '../../../src/shared/desktop-policy.js';
import {createHash,randomUUID} from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {TSchema} from 'typebox';
import {parameters,callPeer} from '../../../src/host/peer-tool.js';
import {PEER_TOOL,PEER_DESCRIPTION} from '../../../src/shared/conversation-relay.js';
import { HOST_ENVIRONMENT_INSTRUCTION as instruction, WORK_TARGET_RULE, WORK_TOOLS_HINT, WORK_STATUS_HINT } from "../../../src/host/session-instructions.js";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue => value !== null && typeof value === "object" && !Array.isArray(value);
function contains(value: unknown,required=instruction): boolean {
  if (typeof value === "string") return value.includes(required);
  if (Array.isArray(value)) return value.some(item=>contains(item,required));
  return record(value) && ["text", "content", "parts"].some(key => contains(value[key],required));
}
const append = (value: unknown,required=instruction) => typeof value === "string" && value ? `${value}\n${required}` : required;

/** Zero-system boundary for Web Chat, including emergency mode without Harness. */
export function withoutSystemContext(payload: unknown): unknown {
  if (!record(payload)) return payload;
  const result = { ...payload };
  for (const key of ['system', 'instructions', 'systemInstruction', 'system_instruction']) delete result[key];
  for (const key of ['messages', 'input', 'contents']) {
    if (Array.isArray(result[key])) result[key] = result[key].filter((message: unknown) =>
      !record(message) || !['system', 'developer'].includes(String(message.role)));
  }
  if (record(result.config)) {
    result.config = { ...result.config };
    delete (result.config as RecordValue).systemInstruction;
    delete (result.config as RecordValue).system_instruction;
  }
  return result;
}

/** Work-only Host context; Web Chat is filtered again at the provider boundary. */
export function withHostEnvironment(payload: unknown, api?: string,required=instruction): unknown {
  if (!record(payload)) return payload;
  const systemMessages = ["messages", "input", "contents"].flatMap(key => Array.isArray(payload[key])
    ? payload[key].filter((message: unknown) => record(message) && ["system", "developer"].includes(String(message.role))) : []);
  if ([payload.system, payload.instructions, payload.systemInstruction, payload.system_instruction,
    record(payload.config) ? payload.config.systemInstruction : undefined, ...systemMessages].some(value=>contains(value,required))) return payload;
  if (api === "anthropic-messages" || api === "bedrock-converse-stream") {
    const block = api === "anthropic-messages" ? { type: "text", text: required } : { text: required };
    return { ...payload, system: Array.isArray(payload.system) ? [...payload.system, block]
      : typeof payload.system === "string" ? append(payload.system,required) : [block] };
  }
  if (Array.isArray(payload.contents)) {
    const config = record(payload.config) ? payload.config : {};
    const existing = config.systemInstruction;
    const systemInstruction = record(existing) && Array.isArray(existing.parts)
      ? { ...existing, parts: [...existing.parts, { text: required }] }
      : Array.isArray(existing) ? [...existing, { text: required }] : append(existing,required);
    return { ...payload, config: { ...config, systemInstruction } };
  }
  if (Array.isArray(payload.input)) return { ...payload, instructions: append(payload.instructions,required) };
  if (Array.isArray(payload.messages)) return { ...payload, messages: [{ role: "system", content: required }, ...payload.messages] };
  // Custom transports retain the native before_agent_start prompt; avoid guessing their schema.
  return payload;
}

type CoffeeResult=Awaited<ReturnType<typeof requestTool>>;
export function forPiModel(result:CoffeeResult,input?:readonly string[]){
  const hasImage=result.content.some(block=>block.type==='image');
  if(input?.includes('image')&&hasImage)return result;
  // The SDK may omit image blocks late in serialization. A model which never
  // saw a frame must not receive its click capability in the text block.
  const content=result.content.flatMap(block=>{
    if(block.type!=='text')return [];
    const report=JSON.parse(block.text);
    const safe=projectModelReport(hasImage?{...report,image:true}:report,false);
    return [{type:'text' as const,text:JSON.stringify(safe)}];
  });
  return {...result,content};
}

export default async function hostEnvironment(pi: ExtensionAPI): Promise<void> {
  const names:string[]=[];
  // The r1 plugin consumes its runtime token privately. Its protocol marker
  // remains available regardless of the order Pi loads the extensions in.
  if (process.env.PI_COFFEE_MISHU_PROTOCOL === undefined && process.env.PI_COFFEE_PEER_TOKEN && process.env.PI_COFFEE_PEER_URL) {
    names.push(PEER_TOOL);
    pi.registerTool({name:PEER_TOOL,label:'协作对话',description:PEER_DESCRIPTION,parameters,
      async execute(_id,args,signal) {
        return {content:[{type:'text',text:JSON.stringify(await callPeer(args,signal))}],details:{}};
      },
    });
  }
  const work=process.env.PI_COFFEE_INITIAL_MODE==='work';
  const registry=work?registryEndpoint():undefined;
  const reader=work&&!!process.env.PI_COFFEE_WORK_STATUS;
  const workPolicy=work?[registry?WORK_TOOLS_HINT:WORK_TARGET_RULE,reader?WORK_STATUS_HINT:undefined].filter(Boolean).join('\n'):undefined;
  const coffeeNames=fixedTools.map(tool=>'coffee_tools_'+tool.name);
  const ready=()=>{const active=pi.getActiveTools();return coffeeNames.every(name=>active.includes(name));};
  if(registry&&process.env.PI_COFFEE_INITIAL_MODE!=='chat')for(const tool of fixedTools){
    const name='coffee_tools_'+tool.name;
    names.push(name);
    pi.registerTool({name,label:'Coffee Tools · '+tool.name,description:tool.description,parameters:tool.inputSchema as TSchema,
      async execute(_id,args,signal,_update,ctx){
        if(!ready())return {...unavailableTool('registration'),details:{isError:true}};
        const input=ctx?.model?.input;
        const modelKey=ctx?.model&&createHash('sha256').update(JSON.stringify([ctx.model.provider,ctx.model.id])).digest('hex');
        const result=forPiModel(await requestTool(registry,tool.name,args,signal,_id,input?.includes('image')===true,modelKey),input);
        return {content:result.content,details:{isError:result.isError}};
      }});
  }

  const accountGuidance=process.env.PI_COFFEE_ACCOUNT_GUIDANCE?.trim();
  let speechInstructions:string|undefined;
  pi.registerCommand('coffee-speech-control',{description:'Host private speech instruction slot',handler:async(args,ctx)=>{
    const [token,version,...extra]=args.trim().split(/\s+/);
    if(!process.env.PI_COFFEE_DISPATCH_CONTROL||token!==process.env.PI_COFFEE_DISPATCH_CONTROL||extra.length||!ctx.isIdle())throw Error('Invalid speech instruction control');
    const instructions=version==='off'?undefined:(await import('../../../packages/completion-speech/profile.js')).resolveSpeechProfile(version);
    if(version!=='off'&&instructions===undefined)throw Error('Unsupported speech instruction profile');
    speechInstructions=instructions;
  }});
  type Facts={hash:string;value:string;expiresAt?:number};
  let pendingFacts:Facts|undefined;
  let activeFacts:Facts|undefined;
  function clearTestFacts(){
    if(pendingFacts?.expiresAt!==undefined)pendingFacts=undefined;
    if(activeFacts?.expiresAt!==undefined)activeFacts=undefined;
  }
  let runId:string|undefined,nextDispatch:{id:string;hash:string}|undefined;
  pi.registerCommand("coffee-dispatch-control",{description:"Host private dispatch correlation",handler:async(args,ctx)=>{
    const [token,id,hash,...extra]=args.trim().split(/\s+/);
    if(!process.env.PI_COFFEE_DISPATCH_CONTROL||token!==process.env.PI_COFFEE_DISPATCH_CONTROL)throw Error('Invalid Host dispatch control');
    if(id==='clear'&&!hash&&!extra.length){nextDispatch=undefined;pendingFacts=undefined;clearTestFacts();return;}
    if(id==='input'&&extra.length===1&&/^[a-f0-9]{64}$/.test(hash??'')&&ctx.isIdle()){
      pendingFacts=undefined;
      const context=JSON.parse(Buffer.from(extra[0],'base64url').toString('utf8')) as InputContext;
      if(context.kind==='administrator-test'){
        if(!work)throw Error('Host test input unavailable');
        pendingFacts={hash,expiresAt:context.expiresAt,value:'<pi_coffee_input>'+inputFacts(context,'work')+'</pi_coffee_input>'};
        return;
      }
      const entry=registry?'work':reader?'status':!work&&process.env.PI_COFFEE_ASSIST_TOKEN?'chat':undefined;
      pendingFacts={hash,value:inputFacts(context,entry)};
      return;
    }
    if(extra.length||!/^mishu-dispatch-[A-Za-z0-9-]+$/.test(id??"")||!/^([a-f0-9]{64})$/.test(hash??'')||!ctx.isIdle())throw Error("Invalid Host dispatch correlation");
    nextDispatch={id,hash};
  }});
  let reportOnly=false;
  async function reportRequest(body:RecordValue):Promise<RecordValue>{
    const endpoint=process.env.PI_COFFEE_MISHU_URL,token=process.env.PI_COFFEE_MISHU_TOKEN;
    if(!endpoint||!token)throw Error('MISHU report capability unavailable');
    const response=await fetch(endpoint,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({action:'report',...body}),signal:AbortSignal.timeout(15000)});
    if(!response.ok)throw Error('MISHU report admission rejected');return await response.json() as RecordValue;
  }
  // This final platform hook intercepts ALL registered/native/nested tool calls,
  // independent of declarations, Harness activation, or a model-supplied name.
  pi.on('tool_call',event=>{
    if(coffeeNames.includes(event.toolName)&&(!registry||!ready()))return {block:true,reason:'coffee_client_incomplete'};
    if(nativeGui(event.toolName))return {block:true,reason:'native_desktop_denied: only Desktop Runner may operate the GUI'};
    if(reportOnly)return {block:true,reason:'Host report-only run: tools and new execution are forbidden'};
  });
  if(process.env.PI_COFFEE_MISHU_TOKEN)pi.registerCommand('mishu-report',{description:'整理已登记任务的结果并可靠记录汇报',handler:async(args,ctx)=>{
    try{
      if(reportOnly)throw Error('A report is already processing');
      let taskId=args.trim();
      if(!taskId){
        const response=await reportRequest({operation:'list'}),tasks=Array.isArray(response.tasks)?response.tasks.filter(record):[];
        if(!tasks.length){ctx.ui.notify('暂无可汇报的原生结果。','info');return;}
        const choices=new Map(tasks.map((t,index)=>[String(t.purpose)+' · '+String(t.targetTitle)+' ['+(index+1)+']',String(t.taskId)]));
        const selected=await ctx.ui.select('MISHU：选择要汇报的任务',[...choices.keys(),'取消']);
        if(!selected||selected==='取消')return;taskId=choices.get(selected)!;
      }
      const result=await reportRequest({operation:'prepare',taskId});
      if(!record(result.report)||typeof result.report.processingId!=='string')throw Error('Invalid Host report identity');
      if(typeof result.content!=='string'){ctx.ui.notify(result.report.state==='committed'?'这一版结果已经汇报，请查看当前对话历史。':'已有报告处理记录，结果尚无法核实；未重新生成。','info');return;}
      reportOnly=true;runId=result.report.processingId;
      pi.appendEntry('coffee-native-run',{version:1,runId,origin:'task-report',baselineId:ctx.sessionManager.getLeafId()});
      pi.sendMessage({customType:'coffee-task-report',content:result.content,display:false,details:{processingId:runId}},{triggerTurn:true});
    }catch{reportOnly=false;runId=undefined;ctx.ui.notify('汇报未能开始或结果不确定；请查看任务记录，未自动重试。','error');}
  }});
  if(process.env.PI_COFFEE_MISHU_TOKEN)pi.registerCommand('mishu-answer',{description:'Host 普通问题回答的只读续行',handler:async(args,ctx)=>{
    try{
      if(reportOnly||!/^mishu-answer-[A-Za-z0-9-]+$/.test(args.trim()))throw Error('Invalid answer continuation');
      const result=await reportRequest({action:'clarification-continuation',eventId:args.trim()});
      if(typeof result.processingId!=='string'||typeof result.content!=='string')throw Error('Answer admission unavailable');
      reportOnly=true;runId=result.processingId;
      pi.appendEntry('coffee-native-run',{version:1,runId,origin:'task-report',baselineId:ctx.sessionManager.getLeafId()});
      pi.sendMessage({customType:'coffee-clarification-answer',content:result.content,display:false,details:{processingId:runId}},{triggerTurn:true});
    }catch{reportOnly=false;runId=undefined;ctx.ui.notify('回答已保存，续行未能核实；未自动重放。','error');}
  }});
  pi.on("before_agent_start",(event,ctx)=>{
    // Pi >=1.2 also invokes this hook for custom-message runs. Preserve their
    // report-only guard and dispatch identity; only real user turns reset them.
    if(event.messageType === "custom"){clearTestFacts();return;}
    // The private command is set only by Host after the final receipt check.
    // Remain tool-free even if an input extension transformed the prompt.
    activeFacts=pendingFacts&&pendingFacts.hash===createHash('sha256').update(event.prompt).digest('hex')?pendingFacts:undefined;
    pendingFacts=undefined;
    reportOnly=nextDispatch?.id.startsWith("mishu-dispatch-inquiry-") === true;
    runId=nextDispatch?.hash===createHash('sha256').update(event.prompt).digest('hex')?nextDispatch.id:randomUUID();nextDispatch=undefined;
    try{pi.appendEntry('coffee-native-run',{version:1,runId,baselineId:ctx.sessionManager.getLeafId()});}catch{runId=undefined;}
  });
  pi.on("agent_settled",event=>{
    clearTestFacts();
    activeFacts=undefined;
    if(runId){try{pi.appendEntry('coffee-native-settled',{version:1,runId,...(typeof event.aborted==='boolean'?{aborted:event.aborted}:{})});}catch{/* Missing audit remains uncertain; observation never interrupts native work. */}runId=undefined;}reportOnly=false;
  });
  pi.on("before_agent_start", event => {
    if(process.env.PI_COFFEE_INITIAL_MODE==='chat')return {systemPrompt:speechInstructions??''};
    let prompt=event.systemPrompt;
    for(const required of [instruction,accountGuidance,!reportOnly?workPolicy:undefined,speechInstructions])if(required&&!contains(prompt,required))prompt=append(prompt,required);
    return {systemPrompt:prompt};
  });
  pi.on("before_provider_request", (event, ctx) => {
    // Provider-only metadata. Never append the entry to the Pi session.
    if(activeFacts?.expiresAt!==undefined&&Date.now()>=activeFacts.expiresAt)activeFacts=undefined;
    const scopedPrompt=[speechInstructions,activeFacts?.value].filter(Boolean).join('\n');
    const safe=restrictProviderTools(event.payload,registry&&ready()?[]:coffeeNames);
    if(reportOnly && record(safe)) {
      const payload={...safe};
      for(const key of ["tools","tool_choice","toolConfig","tool_config"])delete payload[key];
      if(record(payload.config)){const config={...payload.config};delete config.tools;delete config.toolConfig;payload.config=config;}
      return process.env.PI_COFFEE_INITIAL_MODE==="chat"?withoutSystemContext(payload):withHostEnvironment(payload,ctx.model?.api);
    }
    if(process.env.PI_COFFEE_INITIAL_MODE==='chat'){const payload=withoutSystemContext(safe);return scopedPrompt?withHostEnvironment(payload,ctx.model?.api,scopedPrompt):payload;}
    const base=withHostEnvironment(safe,ctx.model?.api);
    const payload=workPolicy?withHostEnvironment(base,ctx.model?.api,workPolicy):base;
    const scoped=accountGuidance?withHostEnvironment(payload,ctx.model?.api,accountGuidance):payload;const voice=speechInstructions?withHostEnvironment(scoped,ctx.model?.api,speechInstructions):scoped;
    return activeFacts?withHostEnvironment(voice,ctx.model?.api,activeFacts.value):voice;
  });
  if(names.length){
    // Register with the optional Harness before it selects the Chat tool table.
    const harness = await import('pi-coffee-harness').catch(error => {
      if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
      return undefined;
    });
    harness?.registerChatTools(pi,names.filter(name=>!name.startsWith('coffee_tools_')));
  }
  const selectHostTools = () => {
    const active = pi.getActiveTools();
    const safe = active.filter(name=>!nativeGui(name)&&(registry||!coffeeNames.includes(name)));
    if (!reportOnly && active.length) for (const name of names) if (!safe.includes(name)) safe.push(name);
    if (safe.length!==active.length || safe.some((name,i)=>name!==active[i])) pi.setActiveTools(safe);
    // Extensions may refuse activation or change the set on resume. Never
    // leave the generic call available without its paired discovery tool.
    if(registry&&!ready()){
      const actual=pi.getActiveTools();
      if(actual.some(name=>coffeeNames.includes(name)))pi.setActiveTools(actual.filter(name=>!coffeeNames.includes(name)));
    }
  };
  // A child with its own system prompt (even extensions: []) must still
  // know where tests may run. Never pass the parent tool grants to it.
  if(work){
    let registration:{dispose():void}|undefined;
    pi.on('session_start',async(_,ctx)=>{
      registration?.dispose();
      if(!(pi.getAllTools?.().some(tool=>tool.name==='subagent')??pi.getActiveTools().includes('subagent')))return;
      const {registerRequiredChildExtensions}=await import('pi-subagents/required-child-extensions');
      const suffix=import.meta.url.endsWith('.ts')?'ts':'js';
      registration=registerRequiredChildExtensions({sessionId:ctx.sessionManager.getSessionId(),
        extensions:[{id:'coffee-work-target',path:fileURLToPath(new URL('./pi-child-policy.'+suffix,import.meta.url))}]});
    });
    pi.on('session_shutdown',()=>{registration?.dispose();registration=undefined});
  }
  pi.on('session_start',selectHostTools);
  pi.on('before_agent_start',selectHostTools);
}
