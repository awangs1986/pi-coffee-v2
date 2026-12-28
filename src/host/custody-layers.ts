import {lstat,readFile} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {privateDir,sha} from './restore-files.js';

/** A single immutable block export and a separate private activity directory.
 * The operator owns the mount namespace. Never trust a read-only bind alone.
 * Identifying a mount must itself be independent of the number of launches. */
export async function custodyLayers(root:string){
 try{
  const mounts=(await readFile('/proc/self/mountinfo','utf8')).trim().split('\n').map(line=>line.split(' '));
  const matching=mounts.filter(row=>row[4]===root);
  if(matching.length!==1||matching[0][3]!=='/'||mounts.some(row=>row[4].startsWith(root+'/')))return;
  const row=matching[0],split=row.indexOf('-');
  if(split<6||row[split+1]!=='overlay')return;
  const options=row[split+3].split(',');
  if(options.includes('userxattr')||options.includes('metacopy=on'))return;
  const layer=(key:string)=>{
   const values=options.filter(option=>option.startsWith(key+'='));
   const path=values[0]?.slice(key.length+1);
   if(values.length!==1||!/^\/[a-zA-Z0-9/._-]+$/.test(path)||resolve(path)!==path)throw Error('Invalid layer');
   return path;
  };
  const lower=layer('lowerdir'),upper=layer('upperdir');
  if(mounts.some(item=>item[4]===upper||item[4].startsWith(upper+'/')))return;
  for(let parent=dirname(upper);parent!=='/';parent=dirname(parent)){
   const info=await lstat(parent);
   if(!info.isDirectory()||info.uid!==0||info.mode&0o022)return;
  }
  const {readonlyBlockExportIdentity}=await import('./cold-enrollment.js');
  const immutable=await readonlyBlockExportIdentity(lower);
  const boot=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
  if(!/^[0-9a-f-]{36}$/.test(boot))return;
  const current=await privateDir(upper),merged=await privateDir(root);
  await privateDir(lower);
  const identity=sha(JSON.stringify({root,boot,mount:row[0],immutable,upper,current,merged}));
  return {upper,lower,identity,mount:row[0],devices:new Set([current.dev,merged.dev,immutable.dev])};
 }catch{return;}
}
