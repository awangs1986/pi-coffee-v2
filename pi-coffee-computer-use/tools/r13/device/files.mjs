// Device-side file witness. A trusted Host supplies the target, never the
// model. Only a digest, byte count and optional text encoding leave here.
import {createHash} from 'node:crypto';
import {constants as flags} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';

const validHash=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
function textVariants(text){
  const lf=text.replaceAll('\r\n','\n');
  const table=new Map();
  const add=(bytes,name)=>table.set(createHash('sha256').update(bytes).digest('hex'),name);
  for(const value of new Set([lf,lf.replaceAll('\n','\r\n')])){
    add(Buffer.from(value),'utf8');
    add(Buffer.from('\ufeff'+value),'utf8-bom');
    const utf16=Buffer.from('\ufeff'+value,'utf16le');
    add(utf16,'utf16le-bom');
    add(utf16.swap16(),'utf16be-bom');
  }
  return table;
}
const unavailable=()=>({state:'file_unavailable'});
const unchanged=(a,b)=>['dev','ino','size','mtimeNs','ctimeNs'].every(k=>a[k]===b[k]);

async function sample(path){
  let handle,name;
  try{
    name=await lstat(path,{bigint:true});
    if(!name.isFile()||name.size>BigInt(Number.MAX_SAFE_INTEGER))return unavailable();
    handle=await open(path,flags.O_RDONLY|flags.O_NOFOLLOW|flags.O_NONBLOCK);
    const original=await handle.stat({bigint:true});
    if(!original.isFile()||!unchanged(name,original))return unavailable();
    const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(128*1024);
    let bytes=0;
    for(;;){
      const {bytesRead}=await handle.read(buffer,0,buffer.length,null);
      if(!bytesRead)break;
      bytes+=bytesRead;
      if(bytes>Number(original.size))return unavailable();
      hash.update(buffer.subarray(0,bytesRead));
    }
    // A save may replace the pathname while the old descriptor still reads
    // successfully. Never bind that stale image to the new file.
    if(bytes!==Number(original.size)||!unchanged(original,await handle.stat({bigint:true}))||
        !unchanged(original,await lstat(path,{bigint:true})))return unavailable();
    return {state:'observed',sha256:hash.digest('hex'),bytes};
  }catch(error){
    return !name&&error.code==='ENOENT'?{state:'missing'}:unavailable();
  }finally{await handle?.close().catch(()=>{});}
}

// Capture the baseline with evidence({path}). With no expectation, a
// change alone says nothing about the requested contents.
export async function evidence(spec,before){
  const {path,sha256,expectedText}=spec??{};
  if(typeof path!=='string'||!path.startsWith('/')||Buffer.byteLength(path)>4096||
      /[\x00-\x1f]/.test(path)||path.slice(1).split('/').some(p=>!p||p==='.'||p==='..')||
      sha256!==undefined&&!validHash(sha256)||expectedText!==undefined&&typeof expectedText!=='string')
    throw Error('invalid_file_target');
  if(before!==undefined&&before?.state!=='missing'&&
      (!['observed','changed','disk_verified'].includes(before?.state)||!validHash(before.sha256)))return unavailable();
  const prior=before?.sha256;
  let after=await sample(path);
  // One independent reread allows delayed saves and atomic replacements.
  if(before!==undefined&&(after.state!=='observed'||after.sha256===prior)){
    await delay(250);
    after=await sample(path);
  }
  if(after.state!=='observed')return after;
  if(after.sha256===prior)return {state:'unchanged'};
  if(sha256!==undefined&&sha256!==after.sha256)return {state:'mismatch'};
  if(expectedText!==undefined){
    const encoding=textVariants(expectedText).get(after.sha256);
    return encoding?{...after,state:'disk_verified',encoding}:{state:'mismatch'};
  }
  if(sha256!==undefined)return {...after,state:'disk_verified'};
  return before===undefined?after:{...after,state:'changed'};
}
