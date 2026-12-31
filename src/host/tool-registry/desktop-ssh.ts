// Native SSH credentials stay out of MCP arguments, task settings and receipts.
// This process can prepare a turn-local login only. GUI operations still go
// through the provider's ordinary observation, control and dispatch checks.
import {registryEndpoint,requestTool} from './client.js';

const handoffReasons=new Set([
 'expired_session','binding_changed','ambiguous_work','desktop_not_authorized','desktop_unavailable',
 'invalid_temporary_target','temporary_target_limit','testing_paused','testing_policy_unknown',
 'permission_revoked','coffee_client_incomplete','coffee_entry_unavailable',
]);
function fail(reason:string,dispatch:'not_sent'|'unknown'='not_sent'){
 console.error(JSON.stringify({status:'refused',reason,dispatch,canReplay:false}));
 process.exitCode=1;
}

async function handoff(){
 const endpoint=registryEndpoint();
 if(!endpoint)return fail('expired_session');
 const [host,username,port,...flags]=process.argv.slice(2);
 if(!host||!username||!port||flags.some(flag=>flag!=='--password-stdin'&&flag!=='--test')||
    new Set(flags).size!==flags.length)return fail('invalid_temporary_target');
 let password:string|undefined;
 if(flags.includes('--password-stdin')){
  let input='';
  process.stdin.setEncoding('utf8');
  for await(const chunk of process.stdin){
   input+=chunk;
   if(input.length>4098)return fail('invalid_temporary_target');
  }
  password=input.replace(/\r?\n$/,'');
  if(!password||/[\r\n\0]/.test(password))return fail('invalid_temporary_target');
 }
 const intent=flags.includes('--test')?'test':'assist';
 const result=await requestTool(endpoint,'desktop.ssh',{host,username,port:Number(port),password,intent});
 const first=result.content[0];
 if(first.type!=='text')throw Error();
 const reply=JSON.parse(first.text);
 if(reply.status!=='prepared'||!/^T[1-8]$/.test(reply.target))
  return fail(handoffReasons.has(reply.reason)?reply.reason:'desktop_login_unavailable',
   reply.dispatch==='not_sent'?'not_sent':'unknown');
 console.log(JSON.stringify({target:reply.target,dispatch:'not_sent',
  search:{query:'desktop.inspect',target:reply.target},
  next:'Use this exact search object. Keep target separate from query on every desktop search.'}));
}
handoff().catch(()=>fail('desktop_login_unavailable','unknown'));
