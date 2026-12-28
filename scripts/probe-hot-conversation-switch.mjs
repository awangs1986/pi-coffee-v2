// Isolated acceptance only. Run after npm run build on an approved test machine.
// One real Browser/Web route per synthetic account, sharing a single ephemeral
// Host. No production transport, auth files, external CLI or model is used.
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {chromium} from 'playwright';
import {HostServer} from '../dist/src/host/server.js';
import {WebServer} from '../dist/src/web/server.js';
import {Workspaces} from '../dist/src/host/workspaces.js';

const samples=Number(process.env.HOT_SAMPLES??100);
const users=Number(process.env.HOT_USERS??1);
const delay=Number(process.env.HOT_DELAY_MS??0);
if(!Number.isInteger(samples)||samples<1||samples>1000||![1,5,10].includes(users)||
   !Number.isInteger(delay)||delay<0||delay>1000)throw Error('Invalid HOT_SAMPLES, HOT_USERS or HOT_DELAY_MS');
const groups=['cold','hostWarm','bothWarm','updated'];
const modes=['off','preview','indexed'];
const accountNames=Array.from({length:users},(_,i)=>'fixture-'+i);
const emptyCounts=()=>({opens:0,complete:0,recent:0,audits:0,commands:0});
const marker=(user,id,version)=>'FIXTURE_'+user+'_'+id+'_'+version+'_LATEST';
const historyText='合成消息。'.repeat(300);
const token='disposable-local-probe';
const idFor=(engine,n)=>engine+'-'+n;
const stamp=()=>new Date().toISOString();

async function fixture(root,user){
  const workspaces=new Workspaces(join(root,user,'projects'));
  const versions=new Map(),counts=emptyCounts();
  for(const engine of ['pi','codex']){
    for(let i=0;i<12;i++){
      const id=idFor(engine,i);
      await workspaces.createChatConversation(id,engine);versions.set(id,0);
      if(engine==='codex')await workspaces.setNativeBinding(id,{state:'bound',id:'thread-'+id});
    }
  }
  const history=id=>{
    const entries=Array.from({length:34},(_,n)=>({id:'m'+n,kind:'assistant',text:'FIXTURE_'+user+'_'+id+'_'+historyText}));
    entries.push({id:'terminal',kind:'assistant',text:marker(user,id,versions.get(id))});
    return {entries,leafId:'terminal'};
  };
  const unexpected=async()=>{counts.commands++;throw Error('Unexpected command while switching');};
  const factory={
    list:async()=>[],
    async capabilities(){
      if(delay)await pause(delay);
      return {stop:true,steer:true,followUp:true,tools:true,questions:true};
    },
    async readHistory(id){
      counts.audits++;
      const index=id.startsWith('pi-');
      return {history:index?history(id):{entries:[],leafId:null},binding:id,sourceGeneration:String(versions.get(id)),
        sourceFreshness:index?'current':'unknown',checkedAt:stamp()};
    },
    async create({sessionId:id}){
      counts.opens++;
      return {
        getState:async()=>({isStreaming:false,messageCount:35}),
        onEvent:()=>()=>{},stop:async()=>{},prompt:unexpected,abort:unexpected,steer:unexpected,followUp:unexpected,
        backgroundState:async()=>({known:true,active:0}),
        getHistory:async()=>{counts.complete++;return history(id);},
        ...(id.startsWith('codex-')?{
          getHistoryBinding:()=>'thread-'+id,
          getHistoryPage:async()=>{counts.recent++;return {...history(id),olderCursor:null,coverage:'recent'};},
        }:{}),
        getModels:async()=>({models:[],current:null,thinkingLevel:'medium',thinkingLevels:[]}),
        getCommands:async()=>[],getExtensions:async()=>[],getStats:async()=>({}),
      };
    },
  };
  return {workspaces,factory,user,versions,counts};
}

// Deliberately delay the regular reads only when explicitly requested. Such
// a run demonstrates independence from a slow source, not real-world latency.
async function openPage(browser,base,coldClient){
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  page.setDefaultTimeout(10000);
  await page.addInitScript(({coldClient})=>{
    if(coldClient)Object.defineProperty(window,'indexedDB',{get:()=>undefined});
    window.__probe={history:null,errors:0};
    window.addEventListener('error',()=>window.__probe.errors++);
    window.addEventListener('unhandledrejection',()=>window.__probe.errors++);
    // Observe incoming protocol events, never alter or replay them.
    const NativeSocket=window.WebSocket;
    window.WebSocket=class extends NativeSocket {
      constructor(...args){
        super(...args);
        this.addEventListener('message',event=>{
          if(typeof event.data!=='string')return;
          try {
            const frame=JSON.parse(event.data);
            if(frame.type==='history')window.__probe.history={id:frame.sessionId,at:performance.now(),
              path:frame.recentPage?'recent':frame.syncProtocol===2?'index':'legacy'};
          }catch{/* binary or non-protocol messages do not confirm a read */}
        });
      }
    };
  },{coldClient});
  if(delay)await page.route(/\/api\/conversations\/[^/]+\/(meta|page|changes)(\?|$)/,async route=>{
    await pause(delay);await route.continue().catch(()=>{});
  });
  await page.goto(base);
  await page.locator('.login-coffee-skip').click();
  await page.locator('#session-list [data-session-id]').first().waitFor();
  return page;
}

async function measure(page,id,user,version){
  const row=page.locator('#session-list [data-session-id="'+id+'"]').first();
  await row.waitFor({state:'attached'});
  const expected=marker(user,id,version);
  return row.evaluate((node,{id,expected,user})=>new Promise(resolve=>{
    const clock=window.__probe;
    clock.history=null;
    const result={failure:null,first:null,latest:null,confirmed:null,operable:null,source:null,path:null};
    const thread=document.querySelector('#thread'),prompt=document.querySelector('#prompt');
    const start=performance.now();
    node.click();
    prompt.value='synthetic unsent draft';
    prompt.dispatchEvent(new Event('input',{bubbles:true}));
    let stopped=false;
    const finish=failure=>{
      if(stopped)return;
      stopped=true;clearTimeout(timeout);resolve({...result,failure});
    };
    const timeout=setTimeout(()=>finish('timeout'),8000);
    const observe=()=>{
      if(stopped)return;
      const elapsed=performance.now()-start;
      if(clock.errors)return finish('browser_error');
      if(location.pathname!=='/conversations/'+id)return finish('selection_changed');
      const text=thread.textContent;
      const viewport=document.querySelector('#scroller').getBoundingClientRect();
      const visible=[...thread.querySelectorAll('.assistant .body')].filter(body=>{
        const rect=body.getBoundingClientRect();
        return rect.width>0&&rect.bottom>viewport.top&&rect.top<viewport.bottom;
      });
      const preview=thread.querySelector('[data-preview-source]');
      const confirmed=clock.history?.id===id && clock.history.at>=start;
      if(text.includes('FIXTURE_') && !text.includes('FIXTURE_'+user+'_'+id+'_'))return finish('wrong_content');
      if(visible.some(body=>body.textContent.includes('FIXTURE_'+user+'_'+id+'_'))){
        if(result.first===null){result.first=elapsed;result.source=preview?.dataset.previewSource??'history';}
        if(visible.some(body=>body.textContent.includes(expected)))result.latest??=elapsed;
      }
      if(confirmed){
        result.confirmed=clock.history.at-start;
        result.path=clock.history.path;
      }
      if(!document.querySelector('#send').disabled){
        if(!confirmed)return finish('early_control');
        result.operable??=elapsed;
      }
      if(confirmed&&!preview&&visible.some(body=>body.textContent.includes(expected))&&result.operable!==null){
        if(text.split(expected).length!==2)return finish('duplicate');
        if(prompt.value!=='synthetic unsent draft')return finish('lost_draft');
        return finish(null);
      }
      requestAnimationFrame(observe);
    };
    requestAnimationFrame(observe);
  }),{id,user,expected});
}

async function awaitIndex(base,user,id,version){
  for(let i=0;i<120;i++){
    const response=await fetch(base+'/api/conversations/'+id+'/page?displayMode=compact');
    const page=await response.json();
    if(page.sourceFreshness==='current'&&page.entries.at(-1)?.text===marker(user,id,version))return;
    await pause(25);
  }
  throw Error('Synthetic index did not converge');
}

function summarize(rows){
  const result={samples:rows.length,failures:{},sources:{},paths:{}};
  for(const row of rows){
    for(const [bucket,value] of [['failures',row.failure],['sources',row.source],['paths',row.path]]){
      if(value)result[bucket][value]=(result[bucket][value]||0)+1;
    }
  }
  for(const name of ['first','latest','confirmed','operable']){
    const times=rows.filter(row=>!row.failure).map(row=>row[name]).filter(Number.isFinite).sort((a,b)=>a-b);
    const quantile=q=>times.length?Math.round(times[Math.ceil(times.length*q)-1]*10)/10:null;
    result[name]={count:times.length,p50:quantile(.5),p95:quantile(.95),max:quantile(1)};
  }
  return result;
}

async function account(browser,scope,base,group,engine){
  const {user,versions}=scope;
  const count=group==='bothWarm'?5:12;
  const page=await openPage(browser,base,group!=='bothWarm');
  try {
    const rows=[];
    // Use a 12-task rotation with IndexedDB disabled to evict the 5-item
    // browser cache, and a separate 5-task rotation with local caching enabled.
    const warm=group==='cold'?0:count;
    for(let step=0;step<warm+(group==='cold'?count:samples);step++){
      const id=idFor(engine,step%count);
      if(group==='updated'&&step>=warm)versions.set(id,versions.get(id)+1);
      const version=versions.get(id);
      if(engine==='pi'&&(step<count||group==='updated'))await awaitIndex(base,user,id,version);
      const observation=await measure(page,id,user,version);
      if(step>=warm||observation.failure)rows.push(observation);
      if(observation.failure)break;
    }
    return rows;
  } finally {await page.close();}
}

async function trial(browser,root,mode){
  const scopes=new Map(),webs=[],results=[];
  for(const name of accountNames)scopes.set(name,await fixture(root,name));
  const host=new HostServer({host:'127.0.0.1',port:0,token,factory:scopes.values().next().value.factory,
    scopeForUser:user=>scopes.get(user),requireUser:true,hotCacheMode:mode,mishuEnabled:false});
  await host.start();
  const hostBase='http://127.0.0.1:'+host.address().port;
  const pressure=async()=>{
    const result=await (await fetch(hostBase+'/api/history-pressure',{headers:{
      authorization:'Bearer '+token,'x-pi-coffee-user':accountNames[0],
    }})).json();
    return result.hotCache??null;
  };
  try {
    for(const user of accountNames){
      const web=new WebServer({host:'127.0.0.1',port:0,hostUrl:hostBase.replace('http:','ws:')+'/host',
        hostToken:token,defaultUser:user,allowUnauthenticated:true});
      await web.start();webs.push(web);
    }
    for(const group of groups)for(const engine of ['pi','codex']){
      const before=await pressure();
      const settled=await Promise.allSettled(webs.map((web,i)=>account(browser,scopes.get(accountNames[i]),
        'http://127.0.0.1:'+web.address().port,group,engine)));
      const rows=settled.flatMap(value=>value.status==='fulfilled'?value.value:[{failure:'fixture_error'}]);
      results.push({mode,engine,group,...summarize(rows),before,after:await pressure()});
    }
    const counts=emptyCounts();
    for(const {counts:local} of scopes.values())for(const key of Object.keys(counts))counts[key]+=local[key];
    return {mode,counts,results};
  } finally {
    for(const web of webs)await web.close();
    await host.close();
  }
}

const evidence=process.env.EVIDENCE_DIR||await mkdtemp(join(tmpdir(),'coffee-hot-evidence-'));
await mkdir(evidence,{recursive:true});
const root=await mkdtemp(join(tmpdir(),'coffee-hot-probe-'));
let browser;
try {
  browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{})});
  const runs=[];
  for(const mode of (process.env.HOT_REVERSE==='1'?[...modes].reverse():modes))
    runs.push(await trial(browser,join(root,mode),mode));
  const base=runs.find(row=>row.mode==='off');
  for(const run of runs)for(const row of run.results){
    const old=base.results.find(other=>other.engine===row.engine&&other.group===row.group);
    row.p95ReductionPct={};
    for(const field of ['first','latest','confirmed','operable']){
      row.p95ReductionPct[field]=old[field].p95&&row[field].p95!==null?
        Math.round(1000*(1-row[field].p95/old[field].p95))/10:null;
    }
  }
  const valid=runs.every(run=>!run.counts.commands&&run.results.every(row=>
    !Object.keys(row.failures).length&&row.samples===(row.group==='cold'?12:samples)*users&&
    row.paths[row.engine==='pi'?'index':'recent']>0&&(run.mode!=='off'||!row.sources.host)&&
    (delay<100||run.mode==='off'||row.group!=='hostWarm'||row.sources.host>0)));
  const result={synthetic:true,observationsValid:valid,samples,users,delayMs:delay,unit:'ms',runs};
  await writeFile(join(evidence,'hot-switch.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify(result));
  if(!valid)process.exitCode=1;
} finally {await browser?.close();await rm(root,{recursive:true,force:true});}
