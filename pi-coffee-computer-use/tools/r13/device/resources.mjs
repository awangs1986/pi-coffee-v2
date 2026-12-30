// Only trusted launch receipts are registered. Do not enumerate other
// applications, inspect command lines or terminate anything for a reminder.
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {freemem,totalmem} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
const validPid=pid=>Number.isSafeInteger(pid)&&pid>1&&pid<=0x7fffffff;
const validBirth=id=>typeof id==='string'&&id.trim().length>0&&id.length<=512;
const key=({pid,birth})=>JSON.stringify([pid,birth]);
const ranks=['normal','low','critical'];

function absent(pid){
  // POSIX signal zero is a presence check. No signal is delivered.
  try{process.kill(pid,0);return false;}catch(e){return e.code==='ESRCH';}
}
async function workingSet(pid){
  let kib;
  if(process.platform==='linux'){
    const status=await readFile('/proc/'+pid+'/status','utf8');
    kib=Number(/^VmRSS:\s*(\d+)\s+kB$/m.exec(status)?.[1]);
  }else if(process.platform==='darwin'){
    const {stdout}=await exec('/bin/ps',['-p',String(pid),'-o','rss='],
      {timeout:2000,env:{LC_ALL:'C',PATH:'/usr/bin:/bin'}});
    kib=/^\d+$/.test(stdout.trim())?Number(stdout.trim()):NaN;
  }
  if(Number.isSafeInteger(kib)&&kib>=0)return Math.ceil(kib/1024);
}
async function memory(){
  let free=freemem(),total=totalmem();
  if(process.platform==='linux'){
    const body=await readFile('/proc/meminfo','utf8').catch(()=>'');
    const kb=Number(/^MemAvailable:\s*(\d+)\s+kB$/m.exec(body)?.[1]);
    const max=Number(/^MemTotal:\s*(\d+)\s+kB$/m.exec(body)?.[1]);
    if(kb>=0&&max>0&&kb<=max){free=kb*1024;total=max*1024;}
  }
  const ratio=total>0?free/total:1;
  return {availableMB:Math.floor(free/1048576),pressure:ratio<0.05?'critical':ratio<0.1?'low':'normal'};
}

export function resourceTracker({processIdentity}){
  const entries=new Map();
  async function identity(pid){
    try{
      const birth=await processIdentity(pid);
      if(validBirth(birth))return birth;
    }catch{}
    return null;
  }
  async function register(pid){
    if(!validPid(pid))throw Error('invalid_process');
    const birth=await identity(pid);
    const k=key({pid,birth});
    if(!entries.has(k))entries.set(k,{ref:randomUUID(),pid,birth});
    const {ref}=entries.get(k);
    return {ref,pid,birth};
  }
  async function status(pid,birth){
    if(!validPid(pid)||birth!==null&&!validBirth(birth))return 'unknown';
    const now=birth===null?null:await identity(pid);
    if(now===null)return absent(pid)?'exited':'unknown';
    return now===birth?'running':'exited';
  }
  async function exited(pid,birth){
    return await status(pid,birth)==='exited';
  }
  async function inspect({pid,birth,ref}){
    let state=await status(pid,birth),workingSetMB;
    if(state==='running'){
      workingSetMB=await workingSet(pid).catch(()=>undefined);
      // A replacement during the RSS read must not inherit the old ref.
      state=await status(pid,birth);
    }
    return {ref,source:'desktop',status:state,
      ...(state==='unknown'?{reason:birth===null?'untracked':'probe_unavailable'}:{}),
      ...(state==='running'&&workingSetMB!==undefined?{workingSetMB}:{})};
  }
  async function snapshot({prior=[]}={}){
    if(!Array.isArray(prior))throw Error('invalid_process');
    const previous=prior.map(r=>{
      if(!validPid(r?.pid)||r.birth!==null&&!validBirth(r.birth)||
          typeof r.ref!=='string'||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(r.ref)||
          r.warned!==undefined&&!ranks.includes(r.warned))throw Error('invalid_process');
      return {ref:r.ref,pid:r.pid,birth:r.birth,...(r.warned?{warned:r.warned}:{})};
    });
    for(const r of previous)if(!entries.has(key(r)))entries.set(key(r),r);
    const counts={running:0,retained:0,unknown:0,exited:0};
    const summary={items:[],counts,...await memory()};
    const running=[];
    for(const [k,r] of entries){
      const item=await inspect(r);
      summary.items.push(item);
      counts[item.status]++;
      if(item.status==='exited')entries.delete(k);
      if(item.status==='running')running.push(r);
    }
    const rank=ranks.indexOf(summary.pressure);
    if(running.some(r=>ranks.indexOf(r.warned)<rank)){
      const measured=summary.items.filter(i=>i.workingSetMB!==undefined);
      const total=measured.reduce((sum,i)=>sum+i.workingSetMB,0);
      const usage=measured.length===running.length?'，约占 '+total+' MB':'';
      summary.reminder=(rank>0?'可用内存偏低。':'')+'本任务仍有 '+running.length+' 个进程运行'+usage+'。请正常退出不再使用的实例，核实退出并说明保留原因。';
      for(const r of running)r.warned=summary.pressure;
    }
    return {records:Array.from(entries.values(),r=>({...r})),summary};
  }
  return {register,snapshot,exited};
}
