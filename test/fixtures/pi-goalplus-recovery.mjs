// Deterministic Pi RPC boundary. The foreground always appears idle. Only
// the GoalPlus state on the active branch identifies a pending native run.
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const sessionId=process.argv[process.argv.indexOf('--session-id')+1];
const scenario=process.env.FIXTURE_PI_GOAL;
const entries=[];
const send=row=>process.stdout.write(JSON.stringify(row)+'\n');
function append(customType,data,live=true){
 const entry={type:'custom',id:String(entries.length+1),parentId:entries.at(-1)?.id??null,customType,data};
 entries.push(entry);
 if(live)send({type:'entry_appended',entry});
}
const record=(status,phase,live=true)=>append('pi-goalplus:state',{schema:1,goal:{
 schema:1,ownerSessionId:sessionId,id:'work',revision:1,status,
 ...(phase?{dispatch:{id:'next',revision:1,phase}}:{lastSettledId:'done'})
}},live);
if(scenario==='resumed')record('active',undefined,false);
for await(const line of createInterface({input:process.stdin})){
 const {id,type,message,since}=JSON.parse(line);
 const reply=data=>send({type:'response',id,command:type,success:true,data});
 if(type==='get_state')reply({sessionId,isStreaming:false,messageCount:0,pendingMessageCount:0,isCompacting:false});
 else if(type==='get_commands')reply({commands:[{name:'coffee-workspace-jobs',source:'extension'},{name:'goal',source:'extension'}]});
 else if(type==='get_entries')reply({entries:entries.slice(Number(since??0)),leafId:entries.at(-1)?.id??null});
 else if(type==='prompt'){
  if(message.startsWith('/coffee-workspace-jobs ')){
   if(scenario==='race'&&!entries.length)record('active');
   append('coffee-workspace-jobs',{nonce:message.split(' ')[1],known:true,active:0});
  }else{
   appendFileSync(process.env.FIXTURE_PI_INPUTS,message+'\n');
   if(message==='waiting')record('active');
   if(message==='queued'||message==='running')record('paused',message);
   if(message==='paused'||message==='complete')record(message);
  }
  reply({disposition:'handled'});
 }else reply({});
}
