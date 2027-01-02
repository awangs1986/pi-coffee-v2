import {createHash} from 'node:crypto';
import {INDEPENDENT_SSH_RULE,PREVIOUS_HOST_ENVIRONMENT,PREVIOUS_WORK_POLICY,PREVIOUS_WORK_TARGET_RULE,PREVIOUS_WORK_TOOLS_HINT,revision3WorkHints,revision4WorkHints} from '../session-instructions.js';
export interface DesktopEndpoint {registry:true;url:string;token:string;access:'session'}
const object={type:'object',additionalProperties:false} as const;
export const fixedTools=[
 {name:'search',annotations:{readOnlyHint:true,openWorldHint:false},description:'Use exact queries, one name per query. GUI after native Windows SSH: {"query":"desktop.ssh"}. Save future test choice: {"query":"runner.select"} (native for unregistered SSH). Defaults: runner.inspect, intent=test and platform. Dedicated managed login: origin=testing. Personal: origin=sshme. Named logins only: query=connections then target. Put target in its own field. Commands: runner.exec. Files: runner.transfer. Logs/status/files: target + intent=maintain. Continue: resume=auto or workRef. Never redirect pending work.',
  inputSchema:{...object,properties:{query:{type:'string',minLength:1,maxLength:256},limit:{type:'integer',minimum:1,maximum:5},
    origin:{type:'string',enum:['testing','sshme']},intent:{type:'string',enum:['test','assist','maintain']},
    job:{type:'string',pattern:'^[a-zA-Z0-9_.-]{1,48}$',description:'Stable non-secret work label for the same suite across turns.'},
    platform:{type:'string',enum:['windows','linux']},
    equivalent:{type:'string',pattern:'^S[a-f0-9]{16}$',description:'Explicit verified spare for a busy unlocked runner.exec test. Supply job, platform and staged inputs.'},
    target:{type:'string',pattern:'^(T[1-8]|S[a-f0-9]{16})$'},resume:{type:'string',minLength:1,maxLength:36}},required:['query']}},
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
const noDispatch='No remote operation was dispatched by this request. '+INDEPENDENT_SSH_RULE;
const recoverySteps={
 expired_session:['session','Wait for the current turn and search again. Never resend a pending action.'],
 stale_handle:['discovery','Search for a fresh handle in the current turn. Never replay the action.'],
 wrong_capability:['discovery','Check the capability and search again. Never replay the action.'],
 turn_preparation_failed:['preparation','Check that the original Work and target are ready. Do not substitute a machine.'],
 sshme_preparation_failed:['preparation','The personal connection could not be checked. Do not replace its login.'],
 sshme_attachment_changed:['attachment','The attachment changed. Ask for the original file again.'],
 sshme_reconfirmation_required:['authorization','Confirm /sshme only for this personal operation.'],
 ssh_host_key_unverified:['authorization','Verify the original SSH host key with the same native SSH login before continuing.'],
 ssh_authentication_failed:['authorization','Check the current login for the original machine. Do not repeat the failed password.'],
 desktop_login_probe_failed:['preparation','Check SSH availability on the same machine. No GUI input was sent.'],
 selection_changed:['selection','Read the current test preference before applying the requested change.'],
 selection_storage_failed:['selection','The test preference store could not be read or updated. Do not claim the preference was saved.'],
 permission_revoked:['authorization','Access was revoked. Do not bypass this restriction.'],
 coffee_client_incomplete:['registration',noDispatch],
} as const;
export function unavailableTool(phase:'transport'|'gateway'|'registration',tool?:string,args?:unknown){
 // Pi calls share one name. Only Host-issued read handles can match this
 // prefix. A lost response to an opaque or mutating call stays uncertain.
 const handle=(args as {handle?:unknown}|null)?.handle;
 const unsent=phase==='registration'||tool==='search'||tool==='target'||tool==='status'||tool==='desktop.ssh'||
  tool==='call'&&typeof handle==='string'&&handle.startsWith('read.');

 const report={status:'refused',phase,reason:phase==='registration'?'coffee_client_incomplete':'coffee_entry_unavailable',
  dispatch:unsent?'not_sent':'unknown',canReplay:false,matches:[],
  next:unsent?noDispatch:
   'Check the original receipt. Do not replay a command, transfer or GUI action or change machines.'};
 return {isError:true,content:[{type:'text' as const,text:JSON.stringify(report)}]};
}
export async function requestTool(endpoint:DesktopEndpoint,tool:string,args:unknown,signal?:AbortSignal,nativeId?:string|number,supportsImages?:boolean,modelKey?:string,clientInstance?:string){
 const deadline=AbortSignal.timeout(350000);
 const callId=nativeId===undefined?undefined:createHash('sha256').update(JSON.stringify(clientInstance?[clientInstance,nativeId]:nativeId)).digest('hex');
 let response:Response,body;
 try{
  response=await fetch(endpoint.url,{method:'POST',redirect:'error',signal:signal?AbortSignal.any([deadline,signal]):deadline,
   headers:{authorization:'Bearer '+endpoint.token,'content-type':'application/json'},body:JSON.stringify({tool,args,callId,supportsImages,modelKey,clientInstance})});
  if(!response.ok&&response.status!==403){await response.body?.cancel();return unavailableTool('gateway',tool,args);}
  body=await response.json();
 }catch{return unavailableTool('transport',tool,args);}
 if(!body||typeof body!=='object'||Array.isArray(body))return unavailableTool('gateway',tool,args);
 if(!response.ok){
  // Only the Host's pre-dispatch refusal is conclusive. Never forward a
  // proxy error page, diagnostics, auth advice or an unverified operation ID.
  if(body.status!=='refused'||body.reason!=='expired_session'||body.dispatch!=='not_sent'||body.canReplay!==false)
   return unavailableTool('gateway',tool,args);
  body={status:'refused',reason:'expired_session',dispatch:'not_sent',canReplay:false,matches:[]};
 }
 const {image,...report}=body;
 // Both adapters receive the same Host evidence. Never infer business
 // startup from localized command output, the SSH exit code or testStarted.
 if((tool==='call'||tool==='exec')&&report.provider==='runner'&&(report.status==='error'||report.status==='effect_unknown')){
  if(report.status==='effect_unknown'||report.dispatch==='unknown'||report.businessStarted==='unknown')
   report.next??='Check the original operation on the same machine. Never replay an uncertain command.';
  else if(report.businessStarted==='not_started'&&(report.phase==='workdir'||report.phase==='wsl')){
   if(report.directoryPolicy==='explicit')
    report.next??='The command did not start in the requested directory. Report the directory error. Ask the user before running it in a different directory.';
   else if(report.directoryPolicy==='configured')
    report.next??='The command did not start. Keep the same target and login. If the user did not specify a directory, use workdir=login to locate and verify a suitable remote test directory before running. Do not change defaults or run on the production Host.';
   else report.next??='The command did not start. Report the directory or WSL error and keep the same target and login.';
  }
  else if(report.businessStarted==='started')
   report.next??='The command started. Check its result. Do not repeat it as a login or directory fix.';
 }
 if(report.status==='refused'&&report.dispatch==='not_sent'&&typeof report.reason==='string'&&Object.hasOwn(recoverySteps,report.reason)){
  const [phase,next]=recoverySteps[report.reason as keyof typeof recoverySteps];
  report.phase??=phase;report.next??=next;
 }
 // A refused discovery is not an SSH login attempt. Preserve personal,
 // continuation and dispatch decisions while describing independent new work.
 const lookup=args as {origin?:string;intent?:string;resume?:string}|undefined;
 if(tool==='search'&&report.status==='refused'&&report.dispatch==='not_sent'&&
    ['target_changed','target_unavailable','selection_unavailable','selection_storage_failed','testing_config_invalid','provider_unavailable'].includes(report.reason)&&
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
 workStatus?:import('../work-status.js').WorkStatus;
 // Host-only notification after the adapter has persisted the native binding.
 codexBound?:(nativeId:string,emptyPredecessor?:string)=>Promise<void>;
 updateClient?:(status:{ready:boolean;images:boolean})=>void};
export {WORK_TOOLS_HINT as workHint} from '../session-instructions.js';

// Codex approves by name. Each entry is restricted to one typed capability,
// unlike Pi's generic call. Parameters are still loaded through search.
export const operationNames={target:'runner.inspect',exec:'runner.exec',transfer:'runner.transfer',status:'desktop.status',
 inspect:'desktop.inspect',run:'desktop.run',report:'work.report',select:'runner.select'} as const;
// Reuse the exact approval map for discovery, correction and the MCP list.
export function invocation(engine:'pi'|'codex',capability:string,required:unknown){
 const tool=engine==='pi'?'call':Object.entries(operationNames).find(([,cap])=>cap===capability)?.[0];
 if(!tool)return;
 return {tool,name:(engine==='pi'?'coffee_tools_':'mcp__coffee_tools__')+tool,
  required:Array.isArray(required)?required:[]};
}
export const codexTools=[fixedTools[0],...Object.entries(operationNames).map(([name,cap])=>({
 name,description:cap+' only. Use its search handle.',
 inputSchema:fixedTools[1].inputSchema
}))];
// Retire previously owned instructions if they appear in a resumed native configuration.
const originalWorkHint='Use Coffee Tools for testing, files and remote GUI. Run tests only on the designated remote machine, never on this Host.';
const desktopHint='For authorized GUI work use desktop.inspect with window read-only first, then its returned ID with requestControl=true for edits. Use desktop.run with the latest control view. Verify results. Never use shell GUI input, switch machines or replay uncertain actions.';
const targetGuard='Verify purpose=sshme with inspect before acting. Never read runner configuration, use a test machine or substitute another connection. If unavailable, stop and request /sshme again.';
export const legacyAssistanceHints=[
 ...revision3WorkHints,
 ...revision4WorkHints,
 revision3WorkHints[0]+' Use Coffee Tools for managed remote work and GUI. Check runner.inspect for managed target status. Use runner.select for explicit future test choices only.',
 'Within PI Coffee Work only, if tools fail check the same target with node "$PI_COFFEE_WORK_STATUS" ORIGIN [operationId] or ORIGIN test [linux|windows] [job]. Never replay uncertain actions or use shell GUI input.',
 PREVIOUS_HOST_ENVIRONMENT,PREVIOUS_WORK_TARGET_RULE,PREVIOUS_WORK_TOOLS_HINT,PREVIOUS_WORK_POLICY,
 PREVIOUS_WORK_POLICY+' Use Coffee Tools for managed remote work and GUI. Check runner.inspect for managed target status.',
 "Use Coffee Tools for remote tests and GUI. Never test on this Host. Run project tests remotely. Honor the user's selected machine and scope across turns.",
 "Never test on this Host. Run project tests remotely. Honor the user's selected machine and scope across turns.",
 'Use Coffee Tools for remote tests and GUI. Never test on this Host.',
 'If the tool entry fails, run node "$PI_COFFEE_WORK_STATUS" ORIGIN [operationId] for the original testing, sshme or saved target. For tests use ORIGIN test [linux|windows] [job]. Never replay uncertain actions or use shell GUI input.',
 'SSHME authorization ended. Never use a previous target or saved config. For personal access ask for /sshme again. Testing remains paused for this task.',
 originalWorkHint,
 'This confirmed SSHME grant applies to personal operations only. Check Coffee Tools runner.inspect with origin=sshme and verify purpose=sshme. Ask for /sshme only on sshme_reconfirmation_required. A stale handle needs a fresh search. Never redirect the operation. This does not restrict independent SSH administration or designated testing. '+desktopHint,
 'For this confirmed SSHME request only, use node "$PI_COFFEE_ASSIST_CLI" inspect, exec windows|posix|wsl "<command>" or upload|download <workspace-relative> <remote-relative>. '+targetGuard+' '+desktopHint+' Pass one JSON object or --help to desktop commands. Screenshots are view-only. Use named controls or observed shortcuts.',
 'Use Coffee Tools for remote tests and GUI. Never test on this Host. Check runner.inspect for current dedicated test policy, independent of personal access. Honor explicit SSH targets. Authorized SSH may use multiple servers concurrently.',
 'This confirmed SSHME grant applies to personal operations only. Verify purpose=sshme via Coffee Tools runner.inspect. If missing, request /sshme only for that operation. Do not redirect it. This does not restrict independent SSH administration or designated testing. '+desktopHint,
 'Use Coffee Tools for remote tests and GUI. Never test on this Host. Ordinary authorized SSH administration may use multiple servers independently.',
 'This confirmed SSHME request targets the user computer only. Search Coffee Tools for runner.inspect, runner.exec or runner.transfer for commands and files. '+targetGuard+' '+desktopHint,
 'This confirmed SSHME request targets the user computer only. Use Coffee Tools runner.inspect, then runner.exec or runner.transfer. No GUI input or fallback to other machines.',
 'For this confirmed SSHME request only, use node "$PI_COFFEE_ASSIST_CLI" inspect, then exec windows|posix|wsl "<command>" or upload|download <workspace-relative> <remote-relative>. Only the selected remote machine. No GUI input via shell or replay.'
] as const;
// The Host owns authorization. Work learns desktop steps through search;
// Chat has no registry and uses the assistance CLI's per-command help.
export const workAssistanceHint='This confirmed SSHME request uses Coffee Tools runner.inspect with origin=sshme. Verify purpose=sshme. Ask for /sshme only on sshme_reconfirmation_required.';
export const assistanceHint='For this confirmed SSHME request only, use node "$PI_COFFEE_ASSIST_CLI" inspect and verify purpose=sshme. Use exec windows|posix|wsl "<command>", upload|download <workspace-relative> <remote-relative>, or desktop.inspect and desktop.run with --help for arguments. Never switch machines, inject GUI input via shell or replay uncertain actions.';
