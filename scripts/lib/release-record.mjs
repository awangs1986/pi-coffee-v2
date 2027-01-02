import {open,readFile,mkdir,realpath,rename,link,unlink,lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {randomUUID} from 'node:crypto';
import {sha256} from './artifacts.mjs';
import {requireMatch,validateRemoteState} from './release-candidate.mjs';
import {readForge} from './release-forge.mjs';

async function write(path,body){
 const temp=path+'.'+randomUUID();
 const fd=await open(temp,'wx',0o600);
 try{await fd.writeFile(body);await fd.sync();}finally{await fd.close();}
 return temp;
}
function render(candidate,status,remote,notes,at=new Date().toISOString()){
 const {identity,version,node,hashes,manifests,review,plan,lock,steps,finished,probes,lines}=candidate;
 const remoteText=remote?(remote.required?'主线已核对，必需检查已通过。':'主线已核对，未配置必需检查。'):'尚未核对远端主线。';
 const evidence={...hashes,...manifests,...(remote?{'remote-after.json':remote.digest}:{})};
 const counts=lines.filter(line=>/^Tests +\d+ passed/.test(line));
 return [
  '# PI-COFFEEV2 · '+version,'','状态 '+status,'',
  '记录生成于 '+at+'。'+remoteText+'本记录不代表已切换服务。',
  '','提交 '+identity.commit,'源码树 '+identity.tree,'源码指纹 '+identity.sourceFingerprint,
  '运行时 '+node,'依赖锁 '+lock,'验证计划 '+plan,'评审收据 '+review,
  '','## 验收','',steps.join('、')+' 于 '+finished+' 通过。',
  ...(candidate.verification??[]).map(row=>row.name+' · '+(row.mode==='reused'
   ?'复用 '+row.from+' 的原始步骤 '+row.original:'执行')+' · '+row.reason),
  ...counts,'',probes.length+' 项制品检查通过。',probes.join('、'),'',
  ...(candidate.remoteP0?['## 独立远程访问验收','',
    'RA-01 至 RA-27 · '+candidate.remoteP0.revision+' · '+candidate.remoteP0.status,
    '原件 verified-summary.json 的 remoteP0 与 proof.tgz 内 full.log 对应，日志摘要 '+candidate.remoteP0.source,'']:[]),
  notes.trim(),'','## SHA-256','',
  ...Object.entries(evidence).map(([key,sum])=>'    '+sum+'  '+key),''
 ].join('\n');
}

async function noWriter(lock){
 const writer=await lstat(lock).catch(error=>{if(error.code!=='ENOENT')throw error;});
 requireMatch(!writer,'record_locked');
}

export async function recordRelease({mode,repo,candidate,records,root,forge,readRemote=readForge}){
 requireMatch(['verify','seal','status'].includes(mode),'usage');
 const {identity,version,hashes}=candidate;
 const releaseDir=join(records,'PI-COFFEEV2',version,identity.commit);
 const dir=candidate.combination
  ?join(releaseDir,'combinations',sha256(JSON.stringify(candidate.combination))):releaseDir;
 const path=join(dir,'release.md'),lock=join(dir,'.record.lock');
 const scope=await readFile(join(root,'acceptance.md'),'utf8');
 requireMatch(sha256(scope)===hashes['acceptance.md'],'notes_changed');
 if(mode!=='status')await mkdir(dir,{recursive:true,mode:0o700});
 requireMatch(dir===await realpath(dir)&&!((await lstat(dir)).mode&0o077),'unsafe_records');
 let guard;
 if(mode!=='status')guard=await open(lock,'wx',0o600);
 else await noWriter(lock);
 try{
  if(guard)await guard.writeFile(JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()}));
  const old=await readFile(path,'utf8').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
  const digest=sha256(JSON.stringify(candidate));
  let previous;
  const timestamp=/^记录生成于 ([^。]+)。/m.exec(old)?.[1];
  if(old){
   const prefix=join(dir,'record-'+sha256(old));
   for(const file of [path,prefix+'.json',prefix+'.md'])requireMatch((await lstat(file)).isFile(),'unsafe_records');
   previous=JSON.parse(await readFile(prefix+'.json','utf8'));
   requireMatch(await readFile(prefix+'.md','utf8')===old&&Number.isFinite(Date.parse(timestamp))
    &&previous.fingerprint===digest&&isDeepStrictEqual(previous.combination,candidate.combination)
    &&['VERIFIED','READY'].includes(previous.status),'stale_record');
   if(previous.status==='VERIFIED'){
    requireMatch(old===render(candidate,'VERIFIED',undefined,scope,timestamp),'stale_record');
   }
  }
  if(mode==='seal')requireMatch(previous,candidate.combination?'verify_combination_first':'verify_first');
  const status=mode==='seal'?'READY':previous?.status??'VERIFIED';
  let remote;
  if(status==='READY'){
   const state=await readRemote(repo,identity,forge);
   validateRemoteState(state,identity);
   const file=join(root,'remote-after.json');
   const existing=await readFile(file,'utf8').catch(e=>{if(e.code==='ENOENT')return '';throw e;});
   const text=existing||JSON.stringify({...state,time:new Date().toISOString()},null,2)+'\n';
   if(!existing){
    requireMatch(mode==='seal'&&previous.status==='VERIFIED','missing_remote');
    const tmp=await write(file,text);
    await link(tmp,file);await unlink(tmp);
   }
   const record=JSON.parse(text);
   requireMatch((await lstat(file)).isFile()&&record.main===state.main&&record.tree===state.tree&&
    JSON.stringify(record.required)===JSON.stringify(state.required)&&(!state.required.length||record.ciState==='success'),'remote_changed');
   remote={digest:sha256(text),required:state.required.length};
  }
  if(previous?.status==='READY'){
   requireMatch(previous.remote===remote.digest,'remote_changed');
   requireMatch(old===render(candidate,'READY',remote,scope,timestamp),'stale_record');
  }
  if(mode==='status')requireMatch(previous,'missing_record');
  if(mode!=='status'&&previous?.status!==status){
   const body=render(candidate,status,remote,scope);
   const record=JSON.stringify({status,fingerprint:digest,remote:remote?.digest,combination:candidate.combination})+'\n';
   const snapshot=join(dir,'record-'+sha256(body));
   const tmp=await write(path,body);
   await link(tmp,snapshot+'.md');
   await rename(await write(snapshot,record),snapshot+'.json');
   await rename(tmp,path);
   const fd=await open(dir,'r');try{await fd.sync();}finally{await fd.close();}
  }
  const recordSha256=sha256(await readFile(path));
  if(!guard){
   await noWriter(lock);
   requireMatch(recordSha256===sha256(old),'record_changed');
  }
  return {status,commit:identity.commit,version,recordSha256,deployment:'unchecked'};
 }finally{
  if(guard){await guard.close();await unlink(lock);}
 }
}
