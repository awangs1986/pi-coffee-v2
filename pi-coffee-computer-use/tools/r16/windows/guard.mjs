import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';

// One private FIFO per interactive worker. A failed or late exchange retires
// the entire probe so a response cannot be paired with a different window.
export async function openGuard({signal}={}){
  signal?.throwIfAborted();
  if(process.platform!=='win32')throw Error('platform_mismatch');
  const exe=process.env.CU_WINDOWS_SHELL;
  if(!exe)throw Error('powershell_unavailable');
  const file=fileURLToPath(new URL('./guard.ps1',import.meta.url));
  const child=spawn(exe,['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',file],
    {stdio:['pipe','pipe','ignore'],windowsHide:true});
  const pending=[];
  let stopped=false,closing,buffer='';
  function stop(){
    stopped=true;
    for(const q of pending.splice(0)){
      clearTimeout(q.timer);
      q.reject(Error('guard_unavailable'));
    }
  }
  const exit=new Promise(resolve=>{
    child.once('close',()=>{stop();resolve(true)});
    child.once('error',stop);
  });
  function close(){
    if(closing)return closing;
    signal?.removeEventListener('abort',close);
    stop();
    child.stdin.end();
    const wait=ms=>Promise.race([exit,sleep(ms,false,{ref:false})]);
    return closing=(async()=>{
      if(await wait(1200))return true;
      child.kill();
      return wait(1000);
    })();
  }
  child.stdin.on('error',close);
  child.stdout.on('error',close);
  signal?.addEventListener('abort',close,{once:true});
  child.stdout.setEncoding('utf8').on('data',chunk=>{
    if(stopped)return;
    buffer+=chunk;
    while(buffer.includes('\n')){
      const end=buffer.indexOf('\n');
      if(end>512||!pending.length)return void close();
      let value;
      try{value=JSON.parse(buffer.slice(0,end))}catch{return void close()}
      buffer=buffer.slice(end+1);
      const q=pending.shift();
      clearTimeout(q.timer);
      if(value?.error)q.reject(Error('identity_unavailable'));
      else q.resolve(value);
      if(value===false)return void close();
    }
    if(buffer.length>512)void close();
  });
  function exchange(args,timeout=3000){
    if(stopped||signal?.aborted||pending.length>=128)throw Error('guard_unavailable');
    return new Promise((resolve,reject)=>{
      pending.push({resolve,reject,timer:setTimeout(close,timeout)});
      child.stdin.write(JSON.stringify(args)+'\n');
    });
  }
  async function guard({pid,window_id}){
    if(!Number.isSafeInteger(pid)||pid<=0||pid>0x7fffffff||
       !Number.isSafeInteger(window_id)||window_id<=0)throw Error('invalid_window');
    const v=await exchange([pid,window_id]);
    if(v===null)return null;
    if(typeof v.birth!=='string'||!/^[1-9]\d+$/.test(v.birth)||typeof v.focused!=='boolean'||
       !Number.isSafeInteger(v.foreground)||!Number.isSafeInteger(v.owner)||
       typeof v.layout!=='string'||!v.layout)throw Error('identity_unavailable');
    return v;
  }
  async function current(timeout){
    try{return (await exchange([],timeout))===true}catch{return false}
  }
  if(!await current(12000)){await close();throw Error('desktop_unavailable')}
  async function birth(pid){
    if(!Number.isSafeInteger(pid)||pid<=1||pid>0x7fffffff)throw Error('invalid_process');
    const result=await exchange([pid]);
    if(typeof result!=='string'||!/^\d{15,20}$/.test(result))throw Error('process_unknown');
    return result;
  }
  async function processInfo(pid,parent){
    const ids=parent===undefined?[pid]:[pid,parent];
    if(!ids.every(x=>Number.isInteger(x)&&x>0&&x<=0x7fffffff))throw Error('invalid_process');
    return exchange([0,...ids],parent===undefined?3000:7000);
  }
  return {current:()=>current(),guard,birth,processInfo,close};
}
