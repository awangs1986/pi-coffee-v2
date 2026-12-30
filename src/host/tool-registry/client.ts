import {createHash} from 'node:crypto';
import {INDEPENDENT_SSH_RULE} from '../session-instructions.js';
export interface DesktopEndpoint {registry:true;url:string;token:string;access:'session'}
const object={type:'object',additionalProperties:false} as const;
export const fixedTools=[
 {name:'search',annotations:{readOnlyHint:true,openWorldHint:false},description:'Find tests, remote GUI or work.report. Search each resource separately. Use intent=test without origin for new tests including confirmed loans. Use origin=testing for an explicit dedicated target. For personal help or an active personal project use origin=sshme without intent. For continuation, set resume to its workRef or auto with only user-specified filters. Clarify ambiguous choices before acting. Never substitute a target.',
  inputSchema:{...object,properties:{query:{type:'string',minLength:1,maxLength:256},limit:{type:'integer',minimum:1,maximum:5},
    origin:{type:'string',enum:['testing','sshme']},intent:{type:'string',enum:['test','assist']},
    resume:{type:'string',minLength:1,maxLength:36}},required:['query']}},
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
export async function requestTool(endpoint:DesktopEndpoint,tool:string,args:unknown,signal?:AbortSignal,nativeId?:string|number,supportsImages?:boolean,modelKey?:string,clientInstance?:string){
 const deadline=AbortSignal.timeout(350000);
 const callId=nativeId===undefined?undefined:createHash('sha256').update(JSON.stringify(clientInstance?[clientInstance,nativeId]:nativeId)).digest('hex');
 const response=await fetch(endpoint.url,{method:'POST',redirect:'error',signal:signal?AbortSignal.any([deadline,signal]):deadline,
  headers:{authorization:'Bearer '+endpoint.token,'content-type':'application/json'},body:JSON.stringify({tool,args,callId,supportsImages,modelKey,clientInstance})});
 if(!response.ok)throw Error('Coffee tools unavailable. Do not repeat pending input.');
 const {image,...report}=await response.json();
 // A refused discovery is not an SSH login attempt. Preserve personal,
 // continuation and dispatch decisions while describing independent new work.
 const lookup=args as {origin?:string;intent?:string;resume?:string}|undefined;
 if(tool==='search'&&report.status==='refused'&&report.dispatch==='not_sent'&&
    (report.reason==='target_changed'||report.reason==='target_unavailable')&&
    lookup?.origin!=='sshme'&&lookup?.intent!=='assist'&&!lookup?.resume&&
    report.origin!=='sshme'&&!report.workRef&&!report.operationId){
  const prior=typeof report.next==='string'?report.next+' ':'';
  report.next=prior+'This managed lookup dispatched no operation. '+INDEPENDENT_SSH_RULE;
 }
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
 // Host-only notification after the adapter has persisted the native binding.
 codexBound?:(nativeId:string,emptyPredecessor?:string)=>Promise<void>;
 updateClient?:(status:{ready:boolean;images:boolean})=>void};
const previousWorkHint='Use Coffee Tools for remote tests and GUI. Never test on this Host. Check runner.inspect for current dedicated test policy, independent of personal access. Honor explicit SSH targets. Authorized SSH may use multiple servers concurrently.';
export const workHint='Use Coffee Tools for managed remote work and GUI. Never test on this Host. Run project tests remotely. Honor explicit SSH targets. '+INDEPENDENT_SSH_RULE;

// Codex approves by name. Each entry is restricted to one typed capability,
// unlike Pi's generic call. Parameters are still loaded through search.
export const operationNames={target:'runner.inspect',exec:'runner.exec',transfer:'runner.transfer',status:'desktop.status',
 inspect:'desktop.inspect',run:'desktop.run',report:'work.report'} as const;
export const codexTools=[fixedTools[0],...Object.entries(operationNames).map(([name,cap])=>({
 name,description:cap+' only. First search for its handle and arguments. Verify results. Never replay uncertain input.',
 inputSchema:fixedTools[1].inputSchema
}))];
// Retire previously owned instructions if they appear in a resumed native configuration.
const originalWorkHint='Use Coffee Tools for testing, files and remote GUI. Run tests only on the designated remote machine, never on this Host.';
const desktopHint='For authorized GUI work use desktop.inspect with window read-only first, then its returned ID with requestControl=true for edits. Use desktop.run with the latest control view. Verify results. Never use shell GUI input, switch machines or replay uncertain actions.';
const targetGuard='Verify purpose=sshme with inspect before acting. Never read runner configuration, use a test machine or substitute another connection. If unavailable, stop and request /sshme again.';
export const legacyAssistanceHints=[
 previousWorkHint,
 originalWorkHint,
 'Use Coffee Tools for remote tests and GUI. Never test on this Host. Ordinary authorized SSH administration may use multiple servers independently.',
 'This confirmed SSHME request targets the user computer only. Search Coffee Tools for runner.inspect, runner.exec or runner.transfer for commands and files. '+targetGuard+' '+desktopHint,
 'This confirmed SSHME request targets the user computer only. Use Coffee Tools runner.inspect, then runner.exec or runner.transfer. No GUI input or fallback to other machines.',
 'For this confirmed SSHME request only, use node "$PI_COFFEE_ASSIST_CLI" inspect, then exec windows|posix|wsl "<command>" or upload|download <workspace-relative> <remote-relative>. Only the selected remote machine. No GUI input via shell or replay.'
] as const;
export const workAssistanceHint='This confirmed SSHME grant applies to personal operations only. Verify purpose=sshme via Coffee Tools runner.inspect. If missing, request /sshme only for that operation. Do not redirect it. This does not restrict independent SSH administration or designated testing. '+desktopHint;
export const assistanceHint='For this confirmed SSHME request only, use node "$PI_COFFEE_ASSIST_CLI" inspect, exec windows|posix|wsl "<command>" or upload|download <workspace-relative> <remote-relative>. '+targetGuard+' '+desktopHint+' Pass one JSON object or --help to desktop commands. Screenshots are view-only. Use named controls or observed shortcuts.';
