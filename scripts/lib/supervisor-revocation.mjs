import {randomUUID} from 'node:crypto';
import {normalizeUsername} from '../../dist/src/shared/identity.js';
import {sha256} from './artifacts.mjs';
import {resident} from './supervisor-releases.mjs';

const hash=value=>sha256(JSON.stringify(value));
const check=ok=>{if(!ok)throw Error('invalid_revocation');};
const exact=(value,fields)=>Object.keys(value).sort().join(',')===fields;
const name=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(value);
const count=value=>Number.isSafeInteger(value)&&value>=0;

// Only a private site registration selects an account and task. Neither
// scope is accepted as CLI input or written into a Supervisor receipt.
export function revocationPlans(config){
 const plans=config.revocationPlans??[];
 check(Array.isArray(plans)&&plans.length<=128&&new Set(plans.map(p=>p.key)).size===plans.length);
 for(const plan of plans){
  const {key,user,taskId,actors}=plan;
  check(exact(plan,'actors,key,taskId,user')&&name(key)&&
   (user===null||typeof user==='string'&&normalizeUsername(user)===user)&&
   typeof taskId==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(taskId)&&
   Array.isArray(actors)&&actors.length&&actors.every(actor=>config.operators.some(op=>op.actor===actor)));
 }
 return plans;
}

function registration(config,actor,key){
 const plan=revocationPlans(config).find(p=>p.key===key&&p.actors.includes(actor));
 const op=config.operators.find(o=>o.actor===actor);
 if(!plan||!op?.permissions.includes('revocation-status'))return;
 const {uid,unit,socketPath}=config.roles.host;
 return {plan,planSha256:hash([actor,op.uid,plan,uid,unit,socketPath])};
}

export function visibleRevocation(config,operator,row){
 if(row?.operation.action!=='revoke-tools')return true;
 return row.source==='cli'&&row.uid===operator.uid&&row.actor===operator.actor&&
  typeof row.request.planSha256==='string'&&
  registration(config,operator.actor,row.request.key)?.planSha256===row.request.planSha256;
}

export function revocationActions(service){
 // Bind each private Host call to this exact request, peer and current
 // policy. A captured role message cannot grant a second lookup or write.
 const pending=new Map();
 function guard(config,uid,pid,input){
  const {challenge,stage,instanceId,commandHash}=input;
  const ticket=pending.get(challenge);
  if(!ticket||!exact(input,'action,challenge,commandHash,instanceId,stage')||
     uid!==config.roles.host.uid||pid!==ticket.pid||instanceId!==ticket.instanceId||
     commandHash!==ticket.commandHash||ticket.stage!==stage||Date.now()>=ticket.deadline||
     JSON.stringify(config)!==ticket.policy)return false;
  ticket.authorize?.();
  if(stage==='dispatch'&&ticket.write)ticket.stage='commit';
  else{
   // No mutation is possible until the Host has checked task ownership.
   // Make intent durable before releasing this final one-use decision.
   if(ticket.write)ticket.checkpoint({step:'revoke',intent:'host'});
   pending.delete(challenge);
  }
  return true;
 }
 async function invoke(ctx,write=false){
  const {request,config,actor,authorize,deadline,checkpoint}=ctx;
  const entry=registration(config,actor,request.key);
  check(entry&&entry.planSha256===request.planSha256);
  const {plan}=entry;
  const actual=(await service.inspect(config,deadline)).host;
  const host=await resident(config,'host',actual,deadline);
  check(host&&Date.now()<deadline&&pending.size<64&&
   (!write||!host.status.current.pending&&typeof host.status.writer==='string'&&/^[a-f0-9]{64}$/.test(host.status.writer)));
  const {pid,instanceId}=host.status;
  const challenge=randomUUID();
  const command={action:write?'revoke-tools':'revocation-status',challenge,plan:plan.key,
   user:plan.user,taskId:plan.taskId,...(write?{operationId:request.operationId}:{})};
  authorize?.();
  pending.set(challenge,{pid,instanceId,commandHash:hash(command),stage:'dispatch',
   policy:JSON.stringify(config),deadline,authorize,checkpoint,write});
  try{
   const response=await host.client.command(command);
   authorize?.();
   check(!pending.has(challenge)&&Date.now()<deadline);
   const {status,inFlight,unresolved}=response;
   check(['not_revoked','revoked','pending','unknown'].includes(status)&&count(inFlight)&&count(unresolved));
   check(status!=='revoked'||!inFlight&&!unresolved);
   return {status,inFlight,unresolved};
  }finally{pending.delete(challenge);}
 }
 const observe=async ctx=>{
  const revocation=await invoke(ctx);
  return revocation.status==='revoked'?
   {phase:'succeeded',step:'verified',intent:null,revocation}:
   {phase:'unknown',reason:'revocation_unconfirmed',revocation};
 };
 return {
  'revocation-status':{guard,parse(input,{config,actor}){
   check(exact(input,'action,key')&&name(input.key));
   const entry=registration(config,actor,input.key);
   check(entry);
   return {key:input.key,planSha256:entry.planSha256};
  },async read(ctx){
   return {planSha256:ctx.request.planSha256,revocation:await invoke({...ctx,deadline:Date.now()+7000})};
  }},
  'revoke-tools':{intentRequired:true,parse(input,{config,actor}){
   const {key,planSha256,confirmed}=input;
   check(exact(input,'action,confirmed,key,operationId,planSha256')&&confirmed===true&&name(key)&&
    typeof planSha256==='string'&&registration(config,actor,key)?.planSha256===planSha256);
   return {scope:'tools',key,planSha256};
  },async run(ctx){
   await invoke(ctx,true);
   return observe(ctx);
  },reconcile:observe}
 };
}
