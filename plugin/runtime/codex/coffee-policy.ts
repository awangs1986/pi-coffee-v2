import type {CodexAppServer,Obj} from './rpc.js';
import {codexTools,operationNames} from '../../../src/host/tool-registry/client.js';
import {nativeGui} from '../../../src/shared/desktop-policy.js';

const object=(v:unknown):v is Obj=>!!v&&typeof v==='object'&&!Array.isArray(v);
// An MCP process may start after thread/start or thread/resume returns.
// Only poll read-only metadata. A missing tool must not cause a second turn.
export async function coffeeInventory(server:Pick<CodexAppServer,'request'|'alive'>,threadId:string,timeoutMs=5000):Promise<boolean>{
 const deadline=Date.now()+timeoutMs;
 while(server.alive&&Date.now()<deadline){
  try{
   const status=await server.request('mcpServerStatus/list',{threadId,serverName:'coffee_tools',detail:'toolsAndAuthOnly'},Math.max(1,deadline-Date.now()));
   if(object(status)&&Array.isArray(status.data)){
    const rows=status.data.filter(row=>object(row)&&row.name==='coffee_tools') as Obj[];
    const tools=rows[0]?.tools;
    if(rows.length===1&&!rows[0].toolsError&&object(tools)&&!Object.hasOwn(tools,'call')&&
       !Object.entries(tools).some(([name,tool])=>nativeGui(name)||object(tool)&&nativeGui(tool.name))&&
       codexTools.every(({name})=>Object.hasOwn(tools,name)&&object(tools[name])))return true;
   }
  }catch{/* Allow a transient metadata failure while this server is starting. */}
  if(!server.alive||Date.now()>=deadline)break;
  await new Promise(resolve=>setTimeout(resolve,Math.min(120,deadline-Date.now())));
 }
 return false;
}

export async function coffeeModelImages(server:Pick<CodexAppServer,'request'>,model?:string):Promise<boolean>{
 if(!model)return false;
 try{
  // A cold app-server can still be refreshing its catalog when MCP is
  // already ready. Retry only this read, within the preparation deadline.
  const list=await server.request('model/list',{},2000).catch(error=>{
   if(!(error instanceof Error)||error.message!=='Codex metadata request timed out: model/list')throw error;
   return server.request('model/list',{},5000);
  });
  if(!object(list)||!Array.isArray(list.data))return false;
  const rows=list.data.filter(row=>object(row)&&(row.model===model||row.id===model)) as Obj[];
  const inputs=rows[0]?.inputModalities;
  return rows.length===1&&Array.isArray(inputs)&&inputs.includes('image');
 }catch{return false;}
}
// Per-thread declarations for our private, pinned adapter only. The Host checks the
// matching handle, current remote target and applicable device grant on every call.
export function coffeeOperationPolicy(native:Obj,entry:string,configured:string|undefined,args:readonly string[]):Obj{
 if(configured!==undefined||!object(native.mcp_servers)||native.approvals_reviewer!=null||
    native.approval_policy!=null&&native.approval_policy!=='never'||
    args.some(arg=>/approval[_-]policy|approvals[_-]reviewer|mcp_servers\.coffee_tools|--ask-for-approval|^-a(?:=|$)/i.test(arg.replace(/['"]/g,''))))return {};
 const s=native.mcp_servers.coffee_tools;
 if(!object(s)||s.command!==process.execPath||!Array.isArray(s.args)||s.args.length!==1||s.args[0]!==entry||
    s.enabled===false||s.url!=null||s.env!=null||s.environment_id!=null&&s.environment_id!=='local'||
    !Array.isArray(s.env_vars)||s.env_vars.length!==2||!s.env_vars.includes('COFFEE_TOOLS_URL')||!s.env_vars.includes('COFFEE_TOOLS_TOKEN')||
    s.enabled_tools!=null||s.disabled_tools!=null||s.tools!=null||s.default_tools_approval_mode!=null)return {};
 return Object.fromEntries(Object.keys(operationNames).map(name=>['mcp_servers.coffee_tools.tools.'+name+'.approval_mode','approve']));
}
