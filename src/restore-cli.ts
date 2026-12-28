/** Authenticated Host recovery client. This process never opens repository keys. */
import {readRestoreConflict} from './host/restore-conflict.js';
import {open,realpath} from 'node:fs/promises';import {constants} from 'node:fs';import {isAbsolute,resolve} from 'node:path';import {normalizeUsername} from './shared/identity.js';
const args=process.argv.slice(2),command=args.shift(),options=new Map<string,string>();
try{
 if(!command||!['points','status','request','plan','approve','publish','cancel','revise','preview','confirm','account-preview','account-confirm','collection-preview','collection-confirm','collection-cancel'].includes(command)||args.length%2)throw Error('invalid_command');
 const names=new Set(['--profile','--scope','--jobs','--mode','--id','--revision','--digest','--limit','--cursor','--captured-from','--captured-to','--task','--job','--scopes']);for(let i=0;i<args.length;i+=2){if(!names.has(args[i])||options.has(args[i]))throw Error('invalid_option');options.set(args[i],args[i+1]);}
 const required=(name:string)=>{const value=options.get('--'+name);if(!value)throw Error('missing_'+name);return value;};const path=required('profile');if(!isAbsolute(path))throw Error('profile_invalid');
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);let profile;try{const info=await file.stat();if(!info.isFile()||info.uid!==process.getuid?.()||info.mode&0o077||info.nlink!==1||info.size>8192||await realpath(path)!==resolve(path))throw Error('profile_invalid');profile=JSON.parse(await file.readFile('utf8'));}finally{await file.close();}
 const personal=profile?.schema===3;
 if(personal){
  if(Object.keys(profile).some(name=>!['schema','endpoint','token','scope'].includes(name))||typeof profile.scope!=='string'||profile.scope!=='__legacy_default__'&&normalizeUsername(profile.scope)!==profile.scope)throw Error('profile_invalid');
  profile={schema:2,endpoint:profile.endpoint,token:profile.token,user:profile.scope,actor:(process.env.PI_COFFEE_BACKUP_ADMIN?.trim() || "!disabled!")};
 }
 if(!profile||profile.schema!==2||Object.keys(profile).some(name=>!['schema','endpoint','token','user','actor'].includes(name))||typeof profile.token!=='string'||!profile.token||profile.token.length>4096||typeof profile.user!=='string'||(!personal||profile.user!=='__legacy_default__')&&normalizeUsername(profile.user)!==profile.user||typeof profile.actor!=='string'||normalizeUsername(profile.actor)!==profile.actor)throw Error('profile_invalid');
 const endpoint=new URL(profile.endpoint);if(endpoint.username||endpoint.password||endpoint.search||endpoint.hash||endpoint.pathname!=='/'||endpoint.protocol!=='https:'&&!(endpoint.protocol==='http:'&&['127.0.0.1','[::1]','localhost'].includes(endpoint.hostname)))throw Error('endpoint_invalid');
 const scope=options.get('--scope'),query={...(options.has('--limit')?{limit:Number(required('limit'))}:{}),...(options.has('--cursor')?{cursor:required('cursor')}:{}),...(options.has('--captured-from')?{capturedFrom:required('captured-from')}:{}),...(options.has('--captured-to')?{capturedTo:required('captured-to')}:{})};let body:Record<string,unknown>|undefined;
 if(command==='collection-preview'){
  if(!personal)throw Error('personal_profile_required');body={action:'collection-preview',selections:required('scopes').split(',').map(scope=>({scope,jobIds:required('jobs').split(',')})),...(options.has('--mode')?{mode:required('mode')}:{})};
 }else if(command==='collection-confirm'||command==='collection-cancel'){
  if(!personal)throw Error('personal_profile_required');body={action:command,id:required('id'),...(command==='collection-confirm'?{digest:required('digest')}:{})};
 }else if(command==='account-preview'){
  if(!personal)throw Error('personal_profile_required');body={action:'account-restore-preview',scope:scope??profile.user,jobIds:required('jobs').split(','),...(options.has('--mode')?{mode:required('mode')}:{})};
 }else if(command==='account-confirm'){
  if(!personal)throw Error('personal_profile_required');const revision=Number(required('revision'));if(!Number.isSafeInteger(revision)||revision<1)throw Error('revision_invalid');body={action:'account-restore-confirm',id:required('id'),revision,digest:required('digest')};
 }else if(command==='preview'){if(!personal)throw Error('personal_profile_required');body={action:'restore-preview',scope:scope??profile.user,taskId:required('task'),jobId:required('job'),...(options.has('--mode')?{mode:required('mode')}:{})};}
 else if(command==='confirm'){if(!personal)throw Error('personal_profile_required');const revision=Number(required('revision'));if(!Number.isSafeInteger(revision)||revision<1)throw Error('revision_invalid');body={action:'restore-confirm',id:required('id'),revision,digest:required('digest')};}
 else if(command==='points')body={action:'recovery-points',...(scope?{scope}:{}),query};else if(command==='status')body=scope?{action:'status',scope}:undefined;else if(command==='request')body={action:'account-restore-request',...(scope?{scope}:{}),jobIds:required('jobs').split(','),...(options.has('--mode')?{mode:required('mode')}:{})};else{const revision=Number(required('revision'));if(!Number.isSafeInteger(revision)||revision<1)throw Error('revision_invalid');body={action:'account-restore-'+command,id:required('id'),revision,...(['approve','publish'].includes(command)?{digest:required('digest')}:{})};}
 const response=await fetch(new URL('/api/backup',endpoint),{method:body?'POST':'GET',headers:{authorization:'Bearer '+profile.token,...(profile.user==='__legacy_default__'?{}:{'x-pi-coffee-user':profile.user}),'x-pi-coffee-actor':profile.actor,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(['plan','publish','preview','confirm','account-preview','account-confirm','collection-preview','collection-confirm','collection-cancel'].includes(command)?30*60000:10000)}),text=await response.text();
 if(Buffer.byteLength(text)>1024*1024)throw Error('response_limit');
 if(!response.ok){
  const detail=personal&&response.status===409?readRestoreConflict(command,text):undefined;
  console.error(JSON.stringify({error:'http_'+response.status,...detail}));
  process.exitCode=1;
 }else console.log(JSON.stringify(JSON.parse(text)));
}catch(error){const message=error instanceof Error&&/^[a-z_][a-z_0-9-]{0,63}$/.test(error.message)?error.message:'recovery_request_failed';console.error(JSON.stringify({error:message}));process.exitCode=1;}
