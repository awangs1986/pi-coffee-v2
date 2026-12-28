import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import type {CodexAppServer,Obj} from './rpc.js';

type Mode='default'|'plan';
interface Source {
  threadId:string;
  cwd:string;
  model:string;
  effort?:string;
  mode:Mode;
  config:Obj;
}
class MissingNotice extends Error {}

/**
 * settings/update acknowledges submission, not application. Notifications
 * describe changed snapshots and two adjacent updates can collapse to none.
 * Use an unpersisted, tool-free thread and wait for the exact first snapshot
 * before asking Codex to resolve its native instructions. No turn is started.
 */
async function resolveTemplate(server:CodexAppServer,source:Source):Promise<string>{
  const {cwd,model,mode,effort,config}=source;
  const result=await server.request('thread/start',{
    cwd,model,config,ephemeral:true,approvalPolicy:'never',sandbox:'read-only',
  },8000) as Obj;
  const thread=result?.thread as Obj|undefined;
  if(!thread||typeof thread.id!=='string'||!thread.id||thread.id===source.threadId)throw Error('Invalid temporary Codex thread');
  const id=thread.id;
  try{
    if(thread.ephemeral!==true||typeof thread.cwd!=='string'||resolve(thread.cwd)!==resolve(cwd)||result.model!==model)
      throw Error('Codex did not confirm an isolated mode lookup');
    const marker='coffee-mode-'+randomUUID();
    async function update(requested:string|null):Promise<string>{
      let accept!:(text:string)=>void,fail!:(error:Error)=>void;
      const notice=new Promise<string>((yes,no)=>{accept=yes;fail=no});
      const detach=server.subscribe(id,{
        notification(method,params){
          if(method!=='thread/settings/updated'||params.threadId!==id)return;
          const actual=(params.threadSettings as Obj|undefined)?.collaborationMode as Obj|undefined;
          const settings=actual?.settings as Obj|undefined;
          if(actual?.mode!==mode||settings?.model!==model)return;
          const text=settings.developer_instructions;
          if(typeof text!=='string'||!text.trim())return;
          if(requested!==null?text===marker:!text.includes(marker))accept(text);
        },
        request:()=>false,
        exit:()=>fail(Error('Codex closed during mode lookup')),
      });
      const timer=setTimeout(()=>fail(new MissingNotice('Native Codex mode instructions unavailable')),2500);
      try{
        const [,text]=await Promise.all([
          server.request('thread/settings/update',{threadId:id,collaborationMode:{mode,settings:{
            model,reasoning_effort:effort??null,developer_instructions:requested,
          }}},3000),
          notice,
        ]);
        return text;
      }finally{clearTimeout(timer);detach();}
    }
    await update(marker);
    return await update(null);
  }finally{
    if(server.alive)await server.request('thread/unsubscribe',{threadId:id},2500);
  }
}

export async function nativeModeTemplate(server:CodexAppServer,source:Source):Promise<string>{
  try{return await resolveTemplate(server,source)}
  catch(error){
    // Retry only a missed notification, on another throw-away thread. Delayed
    // events from the first lookup cannot complete the second. Never retry a turn.
    if(!(error instanceof MissingNotice)||!server.alive)throw error;
    return resolveTemplate(server,source);
  }
}
