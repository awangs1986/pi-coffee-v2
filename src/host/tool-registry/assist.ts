// Chat's existing shell may reach only a live, single-use SSHME task. No
// SSH credential, persistent endpoint or cross-task selector in the command.
import {projectModelReport,requestTool} from './client.js';
import {checkedTaskRoot} from '../task-storage.js';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';

type Params=Record<string,unknown>;
type Command={name:string;args:Params;help?:boolean};
const pixelFields=['frame','x','y','toX','toY'];
const pixelOps=['click','doubleClick','drag'];
function parse([op,...args]:string[]):Command|undefined{
 if(op==='inspect'&&!args.length)return {name:'runner.inspect',args:{}};
 if(op==='exec'&&args.length===2)return {name:'runner.exec',args:{environment:args[0],command:args[1]}};
 if((op==='upload'||op==='download')&&args.length===2)return {name:'runner.transfer',args:{direction:op,local:args[0],remote:args[1]}};
 if(!['desktop.status','desktop.inspect','desktop.run'].includes(op)||args.length>1)return;
 if(args[0]==='--help')return {name:op,args:{},help:true};
 if(!args.length&&op==='desktop.status')return {name:op,args:{}};
 if(!args[0]||Buffer.byteLength(args[0])>64000)return;
 let input;
 try{input=JSON.parse(args[0]);}catch{return;}
 if(!input||typeof input!=='object'||Array.isArray(input)||
    ['handle','target','runner','endpoint','token','url','modelKey','supportsImages'].some(k=>Object.hasOwn(input,k)))return;
 if(op==='desktop.run'&&Array.isArray(input.steps)&&input.steps.some((s:any)=>
    pixelOps.includes(s?.op)||pixelFields.some(k=>s?.[k]!==undefined)))return;
 return {name:op,args:input};
}

// The shell bridge cannot attest model image support. Keep the Host's current
// argument schema, excluding pixel input that only a visual Work client can use.
function usage({name,description,inputSchema}:any){
 const fields=inputSchema?.properties;
 if(fields?.region)fields.region.description='Window-relative crop for a read-only visual check.';
 if(fields?.since)fields.since.description='Previous view for deltas. Omit when requesting an entire new image.';
 if(name==='desktop.run'){
  const props=fields?.steps?.items?.properties;
  if(props){
   for(const key of pixelFields)delete props[key];
   if(Array.isArray(props.op?.enum))props.op.enum=props.op.enum.filter((op:string)=>!pixelOps.includes(op));
  }
  description='Use the latest control view as base and observed controls or shortcuts in steps. Verify by inspecting again. Never replay uncertain input.';
 }
 return {name,description,inputSchema};
}

async function saveStill(root:string|undefined,image:{mimeType:string;data:string}){
 if(!root||!isAbsolute(root)||typeof image.data!=='string'||!image.data.length)return;
 const directory=await checkedTaskRoot(join(root,'images'));
 const bytes=Buffer.from(image.data,'base64'),png=image.mimeType==='image/png';
 if(!bytes.subarray(0,png?8:3).equals(Buffer.from(png?'89504e470d0a1a0a':'ffd8ff','hex')))return;
 const path=join(directory,'sshme-'+randomUUID()+(png?'.png':'.jpg'));
 await writeFile(path,bytes,{flag:'wx',mode:0o600});
 return path;
}

export async function executeAssistance(argv:string[],env:NodeJS.ProcessEnv):Promise<{ok:boolean;report:Params}>{
 const url=env.PI_COFFEE_ASSIST_URL,token=env.PI_COFFEE_ASSIST_TOKEN;
 if(!url||!token||!/^http:\/\/127\.0\.0\.1:\d+\/coffee-tools$/.test(url))throw Error();
 const endpoint={url,token,access:'session' as const,registry:true as const};
 const command=parse(argv);
 if(!command)return {ok:false,report:{status:'refused',reason:'invalid_arguments',dispatch:'not_sent',canReplay:false,
  next:'Use inspect, exec, upload, download or desktop.inspect, desktop.status, desktop.run with one JSON object or --help. No pixel input.'}};
 const {name,args,help}=command;
 const send=async(tool:string,parameters:unknown)=>{
  const result=await requestTool(endpoint,tool,parameters,undefined,randomUUID());
  if(result.content[0]?.type!=='text')throw Error();
  return {...result,report:JSON.parse(result.content[0].text)};
 };
 const {report:search}=await send('search',{query:name});
 // This Chat-only CLI has no Work recovery channel. An unavailable
 // lookup is not proof that the user's SSH login needs renewal.
 if(search.reason==='coffee_entry_unavailable'||search.reason==='expired_session')
  throw Error('Assistance unavailable. Do not replay input.');
 const match=search.matches?.find((row:any)=>row.name===name);
 if(!match?.handle)return {ok:false,report:{status:'refused',reason:search.reason??'capability_unavailable',
  dispatch:'not_sent',canReplay:false,next:'This tool is unavailable for the confirmed target. Do not switch machines or use shell GUI input.'}};
 if(help)return {ok:true,report:usage(match)};
 const result=await send('call',{handle:match.handle,arguments:args});
 const report=projectModelReport(result.report,false);
 if(name==='runner.inspect'&&!result.isError&&report.purpose==='sshme'&&report.status==='observed'){
  report.commands=['exec windows|posix|wsl "<command>"','upload|download <workspace-relative> <remote-relative>',
    'desktop.inspect --help','desktop.status --help','desktop.run --help'];
 }
 if(name==='desktop.inspect'&&args.image===true&&report.status==='observed'){
  const image=result.content.find(c=>c.type==='image');
  const path=image&&await saveStill(env.PI_COFFEE_DATA_ROOT,image).catch(()=>undefined);
  // A file path is not proof that the model saw the image.
  report.imageDelivered=false;
  report.visualGap=path?'static_image_only':'image_unavailable';
  if(path)report.imagePath=path;
  report.next=path?'View the saved file before describing it. Use named controls only.':'Image unavailable. Use named controls or OCR.';
 }
 const ok=['verified','observed','delivered','ok'].includes(String(report.status))||
  (name==='desktop.inspect'&&report.reason==='ambiguous_window'&&!result.isError);
 return {ok,report};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 executeAssistance(process.argv.slice(2),process.env).then(({report,ok})=>{
  console.log(JSON.stringify(report));
  if(!ok)process.exitCode=1;
 }).catch(()=>{console.error('Assistance unavailable or expired. Do not replay the command.');process.exitCode=1;});
}
