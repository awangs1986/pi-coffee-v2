import {fileURLToPath,pathToFileURL} from 'node:url';

// The reader has no access to the registry listener or its bearer. A native
// shell may query one route, never invoke an action or request a credential.
export type WorkStatus={url:string;token:string;toolsRestored?:()=>boolean;dispose?:()=>void;
 codexBound?:(nativeId:string,emptyPredecessor?:string)=>Promise<void>};
export function statusEnvironment(reader:WorkStatus|undefined):Record<string,string> {
 if(!reader)return {};
 return {PI_COFFEE_WORK_STATUS:fileURLToPath(import.meta.url),
  PI_COFFEE_WORK_STATUS_URL:reader.url,PI_COFFEE_WORK_STATUS_TOKEN:reader.token};
}

async function status(){
 const [origin,action,platform,job,...rest]=process.argv.slice(2);
 const input=action==='test'?{origin,intent:action,platform,job}:{origin,operationId:action};
 const {PI_COFFEE_WORK_STATUS_URL:url,PI_COFFEE_WORK_STATUS_TOKEN:token}=process.env;
 if(!url||!token||!/^http:\/\/127\.0\.0\.1:\d+\/work-status$/.test(url)||rest.length||
    action!=='test'&&platform!==undefined)throw Error();
 const response=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
  headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(input)});
 if(!response.ok)throw Error();
 return response.json();
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 status().then(value=>console.log(JSON.stringify(value))).catch(()=>{
  console.error(process.argv[3]&&process.argv[3]!=='test'
   ?'Original receipt unavailable. Never replay uncertain actions.'
   :'Lookup unavailable. No remote operation sent. Use native SSH only with an independently authorized login for the requested host. Never assume the Host username.');
  process.exitCode=1;
 });
}
