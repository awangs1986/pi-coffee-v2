// Redaction only. Historical tool arguments/results may contain private window data.
export const isDesktopTool=(name:unknown)=>typeof name==='string' && /coffee[_-](desktop|tools)/i.test(name);
export const privateOutput='[private tool output]';

// Allowlist both fields and values. Window text, command output, frame handles
// and provider-specific error strings are never display-safe by default.
const outcomes=new Set(['observed','verified','delivered','effect_unknown','refused','stopped','needs_decision','error']);
const causes=new Set(['view_only','desktop_permission_required','desktop_permission_changed','target_changed',
 'coffee_client_incomplete','model_image_unsupported','report_not_found','report_unavailable','invalid_report',
 'target_unavailable','desktop_busy','desktop_match_failed','desktop_profile_conflict','ambiguous_window',
 'window_not_found','desktop_background_unavailable','inspect_first','stale_view','stale_handle','wrong_capability',
 'visual_postcondition_required','readback_unavailable','pending_receipt','effect_unknown','pending_command',
 'remote_command_interrupted','transfer_failed','binding_changed','expired_session','desktop_transport_interrupted',
 'unsupported_environment','wsl_unavailable','runner_offline','provider_unavailable','invalid_arguments','no_match']);
export function coffeeSummary(content:unknown){
 const block=Array.isArray(content)?content[0]:undefined;
 if(block?.type!=='text'||typeof block.text!=='string'||block.text.length>512*1024)return;
 try{
  const r=JSON.parse(block.text);
  const status=outcomes.has(r.status)?r.status as string:Array.isArray(r.matches)?'completed':undefined;
  if(!status)return;
  const provider=['host','runner','desktop','desktop-runner','hcu','omp'].includes(r.provider)?r.provider as string:undefined;
  const reason=causes.has(r.reason)?r.reason as string:undefined;
  return {status,provider,reason,failed:!['completed','observed','verified','delivered'].includes(status)};
 }catch{return;}
}
export function privateSummary(content:unknown){
 const report=coffeeSummary(content);
 return report?JSON.stringify({status:report.status,provider:report.provider,reason:report.reason}):privateOutput;
}

/** Pi includes arguments and images in live events as well as durable tool results.
 * Transform the display copy only, never the model's input. */
export function projectDesktopEvent<T>(event:T):T{
  if(!event||typeof event!=='object')return event;
  const e=event as Record<string,any>;
  if(isDesktopTool(e.toolName)){
    return {type:e.type,toolName:e.toolName,toolCallId:e.toolCallId,args:{},isError:e.isError||e.result?.details?.isError===true||coffeeSummary(e.result?.content)?.failed,
      result:{content:[{type:'text',text:privateSummary(e.result?.content)}]}} as T;
  }
  const clean=(message:any)=>{
    if(!message||typeof message!=='object')return message;
    if(isDesktopTool(message.toolName))return {role:message.role,toolName:message.toolName,toolCallId:message.toolCallId,
      isError:message.isError||message.details?.isError===true||coffeeSummary(message.content)?.failed,content:[{type:'text',text:privateSummary(message.content)}]};
    if(!Array.isArray(message.content))return message;
    return {...message,content:message.content.map((part:any)=>isDesktopTool(part?.name??part?.toolName)
      ?{type:part.type,id:part.id,name:part.name??part.toolName,arguments:{}}:part)};
  };
  if(e.assistantMessageEvent?.type?.startsWith('toolcall')&&
     [e.message,e.assistantMessageEvent.partial].some(m=>Array.isArray(m?.content)&&m.content.some((b:any)=>isDesktopTool(b?.name))))
    return {type:e.type,message:clean(e.message)} as T;
  if(e.message||e.messages||e.toolResults||e.assistantMessageEvent?.partial){
    return {...e,...(e.message?{message:clean(e.message)}:{}),
      ...(Array.isArray(e.messages)?{messages:e.messages.map(clean)}:{}),
      ...(Array.isArray(e.toolResults)?{toolResults:e.toolResults.map(clean)}:{}),
      ...(e.assistantMessageEvent?.partial?{assistantMessageEvent:{...e.assistantMessageEvent,partial:clean(e.assistantMessageEvent.partial)}}:{})} as T;
  }
  return event;
}
