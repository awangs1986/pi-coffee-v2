import {createHash} from 'node:crypto';
export interface DesktopEndpoint {registry:true;url:string;token:string;access:'session'}
const object={type:'object',additionalProperties:false} as const;
export const fixedTools=[
 {name:'search',annotations:{readOnlyHint:true,openWorldHint:false},description:'Find task capabilities, including tests, remote GUI and work.report for failures. Search before calling.',
  inputSchema:{...object,properties:{query:{type:'string',minLength:1,maxLength:256},limit:{type:'integer',minimum:1,maximum:5}},required:['query']}},
 {name:'call',description:'Use the returned handle and arguments. Check the result. Never replay uncertain input.',
  inputSchema:{...object,properties:{handle:{type:'string',maxLength:128},arguments:{type:'object',additionalProperties:true}},required:['handle','arguments']}}
];
export function registryEndpoint(env=process.env):DesktopEndpoint|undefined{
 const url=env.COFFEE_TOOLS_URL,token=env.COFFEE_TOOLS_TOKEN;
 if(url&&/^http:\/\/127\.0\.0\.1:\d+\/coffee-tools$/.test(url)&&token)
  return {registry:true,url,token,access:'session'};
}
// A view identifier still permits named controls. A frame authorizes pixel
// input and must travel only alongside an image the current model can see.
export function projectModelReport(report:Record<string,unknown>,supportsImages:boolean):Record<string,unknown>{
 const {image,frame,visual,guidance,...rest}=report;
 const picture=image as {mimeType?:string;data?:string}|undefined;
 if(supportsImages&&(picture?.mimeType==='image/png'||picture?.mimeType==='image/jpeg')&&
    typeof picture.data==='string'&&picture.data.length>0)return report;
 if(image===undefined&&frame===undefined&&visual===undefined)return report;
 const hint=guidance as {actions?:unknown[]}|undefined;
 const pixelHint=Array.isArray(hint?.actions)&&hint.actions.some(name=>['click','doubleClick','drag'].includes(String(name)));
 return {...rest,...(visual?{visual:{clickable:false,canWatch:false}}:{}),
  ...(!pixelHint&&guidance?{guidance}:{}),imageDelivered:false,
  visualGap:supportsImages?'image_unavailable':'model_image_unsupported',
  next:'Use named controls or OCR. Do not claim to see an image or replay an action.'};
}
export async function requestTool(endpoint:DesktopEndpoint,tool:string,args:unknown,signal?:AbortSignal,nativeId?:string|number,supportsImages?:boolean,modelKey?:string){
 const deadline=AbortSignal.timeout(350000);
 const callId=nativeId===undefined?undefined:createHash('sha256').update(JSON.stringify(nativeId)).digest('hex');
 const response=await fetch(endpoint.url,{method:'POST',redirect:'error',signal:signal?AbortSignal.any([deadline,signal]):deadline,
  headers:{authorization:'Bearer '+endpoint.token,'content-type':'application/json'},body:JSON.stringify({tool,args,callId,supportsImages,modelKey})});
 if(!response.ok)throw Error('Coffee tools unavailable. Do not repeat pending input.');
 const {image,...report}=await response.json();
 const content:({type:'text';text:string}|{type:'image';data:string;mimeType:string})[]=[{type:'text',text:JSON.stringify(report)}];
 if(image?.mimeType==='image/png'||image?.mimeType==='image/jpeg')content.push({type:'image',data:image.data,mimeType:image.mimeType});
 // The original lookup remains refused. Only a complete list with a Host
 // read-only continuation is a usable MCP answer. It grants no input.
 const {resolution,windows}=report;
 const choices=(tool==='call'||tool==='inspect')&&report.status==='refused'&&report.reason==='ambiguous_window'&&
  report.observationReceived===true&&report.dispatch==='not_sent'&&report.effect==='none'&&
  resolution?.mode==='read_only'&&resolution.state==='multiple'&&resolution.by==='window_id'&&
  Array.isArray(windows)&&windows.length>1&&windows.length<=24&&windows.length===resolution.count&&
  report.truncated===false&&report.nextOffset===undefined&&
  (report.windowCount===undefined||report.windowCount===windows.length)&&
  windows.every((row:any)=>typeof row?.id==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(row.id))&&
  new Set(windows.map((row:any)=>row.id.toLowerCase())).size===windows.length;
 return {isError:!choices&&['refused','error','effect_unknown','stopped','needs_decision'].includes(report.status),content};
}

export type CoffeeEndpoint={assistanceOnly?:boolean;url:string;token:string;dispose?:()=>void;
 updateClient?:(status:{ready:boolean;images:boolean})=>void};
export const workHint='Use Coffee Tools for testing, files and remote GUI. Run tests only on the designated remote machine, never on this Host.';

// Codex approves by name. Each entry is restricted to one typed capability,
// unlike Pi's generic call. Parameters are still loaded through search.
export const operationNames={target:'runner.inspect',exec:'runner.exec',transfer:'runner.transfer',status:'desktop.status',
 inspect:'desktop.inspect',run:'desktop.run',report:'work.report'} as const;
export const codexTools=[fixedTools[0],...Object.entries(operationNames).map(([name,cap])=>({
 name,description:cap+' only. First search for its handle and arguments. Verify results. Never replay uncertain input.',
 inputSchema:fixedTools[1].inputSchema
}))];
export const workAssistanceHint='This confirmed SSHME request targets the user computer only. Use Coffee Tools runner.inspect, then runner.exec or runner.transfer. No GUI input or fallback to other machines.';
export const assistanceHint='For this confirmed SSHME request only, use node "$PI_COFFEE_ASSIST_CLI" inspect, then exec windows|posix|wsl "<command>" or upload|download <workspace-relative> <remote-relative>. Only the selected remote machine. No GUI input via shell or replay.';
