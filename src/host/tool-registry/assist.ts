// Chat's existing shell may reach only a live, single-use SSHME task. No
// SSH credential, persistent endpoint or cross-task selector in the command.
import {requestTool} from './client.js';
import {randomUUID} from 'node:crypto';
async function main(){
 const [operation,...argv]=process.argv.slice(2);
 const url=process.env.PI_COFFEE_ASSIST_URL,token=process.env.PI_COFFEE_ASSIST_TOKEN;
 if(!url||!token||!/^http:\/\/127\.0\.0\.1:\d+\/coffee-tools$/.test(url))throw Error();
 const endpoint={url,token,access:'session' as const,registry:true as const};
 const action=operation==='inspect'?'inspect':operation==='exec'?'exec':['upload','download'].includes(operation)?'transfer':undefined;
 if(!action)throw Error();
 const args=action==='inspect'?{}:action==='exec'?{environment:argv[0],command:argv[1]}:{direction:operation,local:argv[0],remote:argv[1]};
 const send=async(tool:string,parameters:unknown)=>{
  const result=await requestTool(endpoint,tool,parameters,undefined,randomUUID());
  if(result.content[0]?.type!=='text')throw Error();
  return JSON.parse(result.content[0].text);
 };
 const {matches}=await send('search',{query:'runner.'+action});
 const handle=matches?.[0]?.handle;
 if(!handle)throw Error();
 const result=await send('call',{handle,arguments:args});
 console.log(JSON.stringify(result));
 if(!['verified','observed'].includes(result.status))process.exitCode=1;
}
main().catch(()=>{console.error('Assistance unavailable or expired. Do not replay the command.');process.exitCode=1;});
