import { subagentThinkingLevel, type SubagentDetail } from '../../../src/shared/protocol.js';

type Data = Record<string, unknown>;
type Call = Map<number|string, SubagentDetail>;
const limit = 64;
const record = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v);
const counter = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function label(v:unknown, model=false) {
  if(typeof v!=='string'||!v.trim()||v.length>(model?128:64))return;
  // Neither the agent's sessionName (a task excerpt) nor a filesystem path is a display name.
  const pattern=model?/^[a-z0-9][a-z0-9._:+@-]*(?:\/[a-z0-9][a-z0-9._:+@-]*)*$/i:/^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u;
  if(pattern.test(v))return v.trim();
}
function total(input:unknown,output:unknown){
  return counter(input)&&counter(output)&&counter(input+output)?input+output:undefined;
}

function state(value:unknown):SubagentDetail['status']|undefined{
  switch(value){
    case 'running':case 'completed':case 'failed':return value;
    case 'paused':case 'stopped':return 'stopped';
    case 'rejected':return 'failed';
  }
}

/** One Pi session. Follow only the foreground tool's structured progress and
 * its own child receipts. Never parse prompts, output or private transcripts. */
export class PiSubagents {
  private readonly calls=new Map<string,Call>();
  private readonly finished=new Map<string,SubagentDetail>();
  private sequence=0;
  count=0;
  private snapshot:SubagentDetail[]=[];

  constructor(private readonly changed:(count:number,rows:SubagentDetail[])=>void,private readonly now=()=>Date.now()){}

  get details(){return this.snapshot.map(row=>({...row}));}

  private publish(){
    let count=0;
    const rows:SubagentDetail[]=[];
    for(const call of this.calls.values())for(const row of call.values()){
      if(row.status!=='running')continue;
      count++;
      if(rows.length<limit)rows.push(row);
    }
    if(rows.length<limit)rows.push(...Array.from(this.finished.values()).slice(rows.length-limit));
    if(count===this.count&&JSON.stringify(rows)===JSON.stringify(this.snapshot))return;
    this.snapshot=rows;
    this.count=count;
    this.changed(count,this.details);
  }

  private write(call:Call,key:number|string,status:SubagentDetail['status'],metadata:Data={},metrics:Data={}){
    const prior=call.get(key);
    if(prior&&prior.status!=='running'&&status==='running')return;
    const now=this.now();
    const duration=counter(metrics.durationMs)&&metrics.durationMs<now?metrics.durationMs:undefined;
    // pi-subagents 0.89.2 progress.tokens counts input + output, excluding cache.
    const usage=record(metadata.usage)?metadata.usage:undefined;
    const tokens=total(usage?.input,usage?.output)??(counter(metrics.tokens)?metrics.tokens:
      total(metrics.inputTokens,metrics.outputTokens))??prior?.tokens;
    // Ignore preflight errors with no launch or accounting evidence.
    if(!prior&&status!=='running'&&!duration&&!tokens)return;
    // A batched final frame can carry a duration longer than the time since
    // our first observation. Preserve native timing without a future end.
    const startedAt=duration!==undefined?Math.min(prior?.startedAt??now,now-duration):
      prior?.startedAt??(status==='running'?now:undefined);
    const endedAt=status==='running'?undefined:duration!==undefined&&startedAt!==undefined?
      Math.min(now,startedAt+duration):prior?.endedAt??now;
    // pi-subagents can report a more precise provider-qualified model in
    // progress than in its launch result. Keep unrelated colon tags intact.
    const progress=record(metadata.progress)?metadata.progress:undefined;
    const reported=label(progress?.model,true)??label(metadata.model,true)??label(metrics.model,true);
    const suffix=reported?.match(/:([a-z]+)$/i);
    const embedded=subagentThinkingLevel(suffix?.[1]);
    const model=reported&&embedded&&suffix?reported.slice(0,-suffix[0].length):reported??prior?.model;
    const thinkingLevel=subagentThinkingLevel(metadata.thinking)??subagentThinkingLevel(progress?.thinking)??
      subagentThinkingLevel(metrics.thinking)??embedded??(model===prior?.model?prior?.thinkingLevel:undefined);
    const row:SubagentDetail={
      id:prior?.id??'pi-'+(++this.sequence),status,startedAt,endedAt,tokens,
      name:label(metadata.agent)??label(metrics.agent)??prior?.name,
      model,...(thinkingLevel?{thinkingLevel}:{}),
    };
    call.set(key,row);
    if(status==='running')return;
    if(prior?.status==='running'||!prior||this.finished.has(row.id))this.finished.set(row.id,row);
    if(this.finished.size>limit)this.finished.delete(this.finished.keys().next().value!);
  }

  private progress(call:Call,details:Data,id:string,terminal:boolean){
    const workflow=record(details.workflowChildren)?details.workflowChildren:undefined;
    const workflowRows=workflow?.version===1&&workflow.parentToolCallId===id&&Array.isArray(workflow.children)?
      workflow.children:undefined;
    const items=workflowRows??details.progress;
    if(!Array.isArray(items))return;
    const visible=new Set<string|number>();
    for(const row of items){
      if(!record(row))continue;
      const key=workflowRows?row.childId:row.index;
      if(!counter(key)&&!(workflowRows&&typeof key==='string'&&key.length>0&&key.length<=128))continue;
      const status=state(workflowRows?row.state:row.status);
      // Workflow trace includes scheduled and background children too. Only
      // a synchronous foreground child has an activity projection.
      if(!status||status==='running'&&(terminal||workflowRows&&!record(row.activity))){
        visible.delete(key);
        continue;
      }
      visible.add(key);
      this.write(call,key,status,row,workflowRows?record(row.activity)?row.activity:{}:row);
    }
    if(!terminal)for(const [key,row] of call)if(row.status==='running'&&!visible.has(key))call.delete(key);
  }

  private results(call:Call,details:Data){
    if(!Array.isArray(details.results))return;
    for(const result of details.results){
      if(!record(result))continue;
      const key=result.workflowKey??result.index;
      if(!counter(key)&&!(typeof key==='string'&&key.length>0&&key.length<=128))continue;
      if(result.detached===true){call.delete(key);continue;}
      if(!Number.isInteger(result.exitCode))continue;
      const metrics=record(result.progressSummary)?result.progressSummary:record(result.progress)?result.progress:{};
      const status=result.stopped||result.interrupted?'stopped':result.exitCode===0?'completed':'failed';
      this.write(call,key,status,result,metrics);
    }
  }

  private finish(call:Call,status:SubagentDetail['status']){
    for(const [key,row] of call)if(row.status==='running')this.write(call,key,status);
  }

  reset(){
    for(const call of this.calls.values())this.finish(call,'stopped');
    this.calls.clear();
    this.publish();
  }

  observe(event:unknown){
    if(!record(event))return;
    if(event.type==='agent_start'){
      this.calls.clear();
      this.finished.clear();
      return this.publish();
    }
    if(event.type==='agent_settled'||event.type==='agent_interrupted')return this.reset();
    const id=event.toolCallId;
    if(event.toolName!=='subagent'||typeof id!=='string'||!id)return;
    if(event.type==='tool_execution_start'){
      if(!this.calls.has(id))this.calls.set(id,new Map());
      return;
    }
    const call=this.calls.get(id),terminal=event.type==='tool_execution_end';
    if(!call||(!terminal&&event.type!=='tool_execution_update'))return;
    const result=terminal?event.result:event.partialResult;
    const details=record(result)&&record(result.details)?result.details:undefined;
    if(details&&details.mode!=='management'&&!details.background&&!details.asyncId){
      this.progress(call,details,id,terminal);
      if(terminal)this.results(call,details);
    }
    if(terminal){
      this.finish(call,event.isError?'failed':'completed');
      this.calls.delete(id);
    }
    this.publish();
  }
}
