// Native SSH credentials stay out of MCP arguments, task settings and receipts.
// This process can prepare a turn-local login only. GUI operations still go
// through the provider's ordinary observation, control and dispatch checks.
import {registryEndpoint,requestTool} from './client.js';

async function handoff(){
 const endpoint=registryEndpoint();
 const [host,username,port,mode,...rest]=process.argv.slice(2);
 if(!endpoint||!host||!username||!port||mode&&mode!=='--password-stdin'||rest.length)throw Error();
 let password:string|undefined;
 if(mode==='--password-stdin'){
  let input='';
  process.stdin.setEncoding('utf8');
  for await(const chunk of process.stdin){
   input+=chunk;
   if(input.length>4098)throw Error();
  }
  password=input.replace(/\r?\n$/,'');
  if(!password||/[\r\n\0]/.test(password))throw Error();
 }
 const result=await requestTool(endpoint,'desktop.ssh',{host,username,port:Number(port),password});
 const first=result.content[0];
 if(first.type!=='text')throw Error();
 const reply=JSON.parse(first.text);
 if(reply.status!=='prepared'||!/^T[1-8]$/.test(reply.target))throw Error();
 console.log(JSON.stringify({target:reply.target,dispatch:'not_sent'}));
}
handoff().catch(()=>{
 console.error('Desktop login was not prepared. Check the current Work and authorized endpoint. No GUI input sent.');
 process.exitCode=1;
});
