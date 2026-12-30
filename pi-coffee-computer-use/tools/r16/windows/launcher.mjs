// Program discovery and local document activation belong to the interactive
// worker. The model sees an expiring reference, never a command or arguments.
import {spawn,execFile} from 'node:child_process';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {join,win32} from 'node:path';
import {lstat} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';

const token=()=>randomBytes(12).toString('hex');
const norm=s=>String(s??'').normalize('NFC').trim().toLowerCase();
const refused=reason=>({status:'refused',reason,dispatch:'not_sent',canReplay:false,executor:'windows-launch'});
const reject=reason=>{throw Object.assign(Error(reason),{notSent:true})};
const safe=e=>/^[a-z][a-z_]{1,50}$/.test(e?.message)?e.message:'launch_unavailable';
const local=p=>typeof p==='string'&&/^[a-z]:\\[^:*?"<>|\x00-\x1f]+$/i.test(p)&&
 !p.slice(3).split('\\').some(x=>!x||/[. ]$/.test(x));
const appName=s=>typeof s==='string'&&s.trim()&&s.length<=160&&!/[\\/:*?"<>|\x00-\x1f]/.test(s);
const same=(a,b)=>a?.pid===b?.pid&&a?.birth===b?.birth&&a?.window_id===b?.window_id;
const isTitle=(name,title)=>{
 const t=norm(title),n=norm(name);
 return t===n||[' - ',' – ',' — ','. ', ', '].some(sep=>t.startsWith(n+sep));
};
const ticketMs=15000;

// The helper only returns metadata. Windows commands, scripts, shortcuts and
// URI schemes are never used as documents or forwarded for shell execution.
async function lookup(q,signal){
 if(q.path){
  const info=await lstat(q.path).catch(()=>null);
  if(!info?.isFile())reject('document_unavailable');
 }
 const file=join(import.meta.dirname,'launcher.ps1');
 const exe=process.env.CU_WINDOWS_SHELL;
 if(!exe)reject('powershell_unavailable');
 return new Promise((resolve,reject)=>{
  const child=execFile(exe,['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',file],
   {signal,windowsHide:true,maxBuffer:65536,timeout:12000},(error,stdout)=>{
    if(error)return reject(Error('program_discovery_failed'));
    try{resolve(JSON.parse(stdout))}catch{reject(Error('program_discovery_failed'))}
   });
  child.stdin.on('error',()=>{});
  child.stdin.end(JSON.stringify({exe:q.exe,name:q.name,extension:q.extension})+'\n');
 });
}
async function spawnProgram(exe,args){
 const child=spawn(exe,args,{cwd:win32.dirname(exe),stdio:'ignore',shell:false});
 await once(child,'spawn').catch(()=>reject('launch_failed'));
 child.unref();
 return child.pid;
}

export function createLauncher({mode,allowLaunch=false,current,tracker,guard,call,documentExecutable,signal,
 saveTarget,resolve=lookup,start=spawnProgram}){
 const enabled=mode==='control'&&allowLaunch===true;
 let ticket,active,binding;
 async function valid(){
  if(!enabled)reject('launch_not_authorized');
  if(signal?.aborted||!await current()||signal?.aborted)reject('binding_changed');
 }
 function query(name,path){
  if(!path){
   if(!appName(name))reject('invalid_program');
   return {name};
  }
  const extension=win32.extname(path);
  if(!local(path)||!/^\.[a-z0-9_+-]{1,32}$/i.test(extension)||
   /^\.(exe|dll|msi|cmd|bat|ps1|vbs|vbe|com|cpl|js|jse|hta|scr|wsf|wsh|lnk|url|reg|pif)$/i.test(extension))
   reject('invalid_document');
  return {extension,path,exe:documentExecutable};
 }
 async function discover(q){
  await valid();
  const result=await resolve(q,signal);
  if(result?.ambiguous)reject('ambiguous_program');
  if(!local(result?.exe)||!/[.]exe$/i.test(result.exe)||!Array.isArray(result.instances))
   reject('program_not_found');
  if(q.exe&&norm(q.exe)!==norm(result.exe))reject('program_changed');
  await valid();
  return result;
 }
 async function windows(){
  await valid();
  const rows=await call('list_windows',{});
  if(rows.error||rows.code||rows.truncated||!Array.isArray(rows.windows))reject('window_list_unavailable');
  return rows.windows;
 }
 // Inspect only windows owned by a resolved application. Require the exact
 // selected file label and a unique addition to a known multi-tab window.
 async function snapshot(row,birth){
  const target={pid:row.pid,window_id:row.window_id};
  const before=await guard.guard(target);
  if(before?.birth!==birth||before.owner)return;
  const s=await call('get_window_state',{...target,include_screenshot:false,
   include_accessibility_tree:true,tree_format:'both',timeout_ms:4000});
  if(s.pid!==row.pid||s.window_id!==row.window_id||s.error||s.code||s.truncated||
     s.elements_complete===false||!Array.isArray(s.elements)||s.observations_complete===false||
     s.elements_truncated||s.observations_truncated)reject('document_unavailable');
  const tabs=[...s.elements,...(s.observations??[])].filter(e=>/^tab[ _-]?item$/i.test(e.role));
  if(tabs.some(t=>t.is_protected||t.is_password||t.label_truncated))reject('document_unavailable');
  const names=tabs.map(t=>String(t.label||t.name||'').trim());
  const index=tabs.findIndex(t=>t.selected===true);
  if(tabs.length&&(tabs.filter(t=>t.selected===true).length!==1||!names.every(Boolean)))reject('document_ambiguous');
  const after=await guard.guard(target);
  if(after?.birth!==birth||after.owner)reject('window_changed');
  return {...target,birth,title:row.title,names,index,document:names[index]};
 }
 async function prior(plan,q){
  const entries=[];
  for(const row of await windows()){
   const instance=plan.instances.find(t=>t.pid===row.pid);
   if(!instance)continue;
   if(!q.path)reject('already_running');
   const target=await snapshot(row,instance.birth);
   if(!target)continue;
   const file=win32.basename(q.path);
   if([target.title,...target.names].some(name=>isTitle(file,name)))reject('document_already_open');
   entries.push(target);
  }
  return entries;
 }
 async function observe(plan,q,before,child){
  const deadline=Date.now()+5500;
  let instances=plan.instances;
  while(Date.now()<deadline){
   const rows=await windows();
   if(rows.some(w=>(w.pid!==child.pid||!child.birth)&&!instances.some(t=>t.pid===w.pid)&&
    (q.path?isTitle(win32.basename(q.path),w.title):norm(w.app_name)===norm(q.name)))){
    const actual=await discover(q);
    if(norm(actual.exe)!==norm(plan.exe))return;
    instances=actual.instances;
   }
   const found=[];
   for(const row of rows){
    const entry=row.pid===child.pid&&child.birth?child:instances.find(t=>t.pid===row.pid);
    if(!entry?.birth)continue;
    if(!q.path){
     const id=await guard.guard(row);
     if(id?.birth===entry.birth&&!id.owner)found.push({pid:row.pid,birth:id.birth,window_id:row.window_id});
     continue;
    }
    const file=win32.basename(q.path);
    if(!isTitle(file,row.title))continue;
    const target=await snapshot(row,entry.birth);
    if(!target)continue;
    const {index,document,names,pid,birth,window_id}=target;
    if(names.length&&(!isTitle(file,document)||names.filter(n=>isTitle(file,n)).length!==1))continue;
    const old=before.find(t=>same(t,target));
    if(old&&(!names.length||JSON.stringify(names.filter((_,i)=>i!==index))!==JSON.stringify(old.names)))continue;
    found.push({pid,birth,window_id,path:q.path,document,index,transition:true});
   }
   if(found.length===1&&await current())return found[0];
   if(found.length>1)return;
   await sleep(180,undefined,{signal});
  }
 }
 async function dispatch(q,exe){
  let plan,priorWindows;
  try{
   plan=await discover(q);
   if(exe&&norm(plan.exe)!==norm(exe))reject('program_changed');
   priorWindows=await prior(plan,q);
   await valid();
  }catch(e){reject(safe(e))}
  if(signal?.aborted)reject('binding_changed');
  const pid=await start(plan.exe,q.path?[q.path]:[]);
  // Only the worker's direct child is ours. A handoff to an already-running
  // application must never give us ownership of the user's process.
  try{
   const child=await tracker.register(pid);
   const target=await observe(plan,q,priorWindows,child);
   if(!target)return;
   if(q.path)binding=target;
   return target;
  }catch{return undefined}
 }
 async function openDocument(path){return dispatch(query(undefined,path))}
 async function choice(window){
  const spec=await saveTarget?.();
  const path=spec?.path;
  if(local(path)&&[path,win32.basename(path),win32.parse(path).name].some(name=>norm(name)===norm(window)))
   return query(undefined,path);
  return query(window);
 }
 function wrap(desktop){
  async function inspect(args){
   active=undefined;
   const old=ticket;ticket=undefined;
   const window=args?.window;
   if(old&&old.id===window&&args?.requestControl===true){
    if(!enabled||!await current()||signal?.aborted||performance.now()>old.until)return refused('inspect_first');
    active={...old,view:token(),ref:token()};
    return {status:'observed',windowId:old.id,access:'control',view:active.view,launchRef:active.ref,
     commands:['launch'],controls:[],executor:'windows-launch',_target:{launchRef:active.ref}};
   }
   const observed=await desktop.inspect(args);
   if(observed.status==='observed'){
    const t=observed._target;
    if(binding&&t&&same(t,binding)&&
      (binding.document?t.document===binding.document&&t.index===binding.index:isTitle(win32.basename(binding.path),observed.title)))
     t.path=binding.path;
    return observed;
   }
   if(!enabled||observed.reason!=='window_not_found'||args?.requestControl||typeof window!=='string'||
      /^[wl][a-f0-9]{24}$/.test(window))return observed;
   try{
    const q=await choice(window);
    const plan=await discover(q);
    const rows=(await windows()).filter(w=>plan.instances.some(t=>t.pid===w.pid));
    const matching=q.path?rows.filter(w=>isTitle(win32.basename(q.path),w.title)):rows;
    if(matching.length){
     if(matching.length!==1||!matching[0].title)return refused('ambiguous_window');
     const existing=await desktop.inspect({...args,window:matching[0].title});
     if(existing.status==='observed'&&!same(existing._target,{...matching[0],birth:plan.instances.find(t=>t.pid===matching[0].pid).birth}))
      return refused('window_changed');
     return existing;
    }
    ticket={id:'l'+token(),window,q,exe:plan.exe,until:performance.now()+ticketMs};
    return {status:'observed',access:'view',windowId:ticket.id,view:token(),reason:'app_not_running',
     canLaunch:true,commands:[],controls:[],executor:'windows-launch',next:'Inspect the returned ID with requestControl to launch.'};
   }catch(e){return refused(safe(e))}
  }
  async function run(args){
   const a=active;active=undefined;ticket=undefined;
   const step=args?.steps?.[0];
   if(!a&&step?.op!=='launch')return desktop.run(args);
   if(!a||!enabled||a.view!==args.base||a.ref!==step?.ref||step.op!=='launch'||
      !Array.isArray(args.steps)||args.steps.length!==1||Object.keys(step).length!==2||
      Object.keys(args).some(k=>!['base','steps'].includes(k))||performance.now()>a.until)
    return refused('invalid_launch');
   try{
    const fresh=await choice(a.window);
    if(fresh.path!==a.q.path||fresh.name!==a.q.name)return refused('document_changed');
    const target=await dispatch(fresh,a.exe);
    if(target)return {status:'verified',dispatch:'sent',effect:fresh.path?'document_opened':'window_opened',
     executor:'windows-launch',canReplay:false,next:'Inspect the application again before input.'};
   }catch(e){if(e.notSent)return refused(safe(e))}
   return {status:'effect_unknown',dispatch:'unknown',reason:'launch_unconfirmed',executor:'windows-launch',canReplay:false};
  }
  function invalidate(){
   ticket=active=binding=undefined;
   desktop.invalidate?.();
  }
  return {...desktop,inspect,run,invalidate};
 }
 return {wrap,openDocument};
}
