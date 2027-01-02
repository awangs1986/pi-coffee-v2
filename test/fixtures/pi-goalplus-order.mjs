// Preserve the real CLI and its native decisions. Inject duplicate and
// delayed lifecycle frames only at the RPC boundary.
import {spawn} from 'node:child_process';
import {dirname,join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
const cli=join(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),'bundle','cli.js');
const child=spawn(process.execPath,[cli,...process.argv.slice(2)],{stdio:['inherit','pipe','inherit']});
process.once('SIGTERM',()=>child.kill('SIGTERM'));
const emit=line=>process.stdout.write(line+'\n');
let starts=0,lastEnd,priorState,queued,running,start;
for await(const line of createInterface({input:child.stdout})){
 emit(line);
 const e=JSON.parse(line);
 if(e.type==='entry_appended'&&e.entry?.customType==='pi-goalplus:state'){
  const goal=e.entry.data.goal;
  if(goal?.dispatch?.phase==='queued')queued=line;
  if(goal?.dispatch?.phase==='running'&&goal.status==='active')running=line;
  if(!goal?.dispatch&&goal?.lastSettledId)priorState=line;
 }
 if(e.type==='agent_settled'){
  lastEnd=line;
  if(starts===4){
   emit(queued);emit(running);emit(start);
   emit(JSON.stringify({type:'queue_update',steering:[],followUp:[],fixtureLateStart:true}));
  }
 }
 if(e.type==='agent_start'){start=line;starts++;}
 if(e.type==='agent_start'&&starts===3){
  emit(line);
  emit(priorState);
  emit(lastEnd);
  emit(JSON.stringify({type:'agent_settled',aborted:true}));
  emit(JSON.stringify({type:'queue_update',steering:[],followUp:[],fixtureReplayed:true}));
 }
}
