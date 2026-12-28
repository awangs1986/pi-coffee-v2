import {constants} from 'node:fs';
import {lstat,open,readdir,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {durableFile,durableJson,exists,privateDir,readJson,syncDir} from '../../dist/src/host/restore-files.js';
import {sha256} from './artifacts.mjs';

const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const invalid=()=>Error('Retained browser asset verification failed');

async function receipt(path){
 if((await lstat(path)).mode&0o077)throw invalid();
 return readJson(path);
}

async function bytes(dir,hash){
 if(!digest(hash))throw invalid();
 const path=join(dir,hash);
 const info=await lstat(path);
 if(!info.isFile()||info.nlink!==1||info.uid!==process.getuid()||(info.mode&0o077)||await realpath(path)!==resolve(path))throw invalid();
 const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const actual=await handle.stat();
  if(actual.dev!==info.dev||actual.ino!==info.ino)throw invalid();
  const body=await handle.readFile();
  if(sha256(body)!==hash)throw invalid();
  return body;
 }finally{await handle.close();}
}

// The router is constructed and activated only from a prepared BrowserBuild.
// Record its served bytes, including rewritten URLs. No HTML, release package,
// Cookie, config, or path supplied by the browser enters this snapshot.
export async function retainBrowser(root,router,view){
 const consumer=Object.values(view?.parts??{}).filter(part=>part.kind==='browser');
 if(consumer.length!==1||consumer[0].digest!==router.current()?.id)throw invalid();
 const build=router.current();
 if(!digest(build?.id))throw invalid();
 await privateDir(root,true);
 const dir=join(root,'browser-retention');
 await privateDir(dir,true);
 await syncDir(root);
 const files=[];
 for(const name of build.files){
  if(name==='index.html')continue;
  const {body}=build.read(name);
  const hash=sha256(body),file=join(dir,hash);
  if(await exists(file))await bytes(dir,hash);
  else await durableFile(file,body);
  files.push([name,hash]);
 }
 const record={schema:2,requires:consumer[0].requires??{},id:build.id,commit:build.commit,version:build.version,files};
 const fingerprint=sha256(JSON.stringify(record));
 const path=join(dir,build.id+'.json');
 if(await exists(path)){
  const prior=await receipt(path);
  if(prior.fingerprint!==fingerprint||sha256(JSON.stringify(prior.record))!==fingerprint)throw invalid();
 }else{
  // This final rename publishes the complete set. A crash while storing
  // individual content objects leaves no partially routable generation.
  await durableJson(path,{record,fingerprint});
 }
 const index=join(root,'browser-readers.json');
 const readers=await exists(index)?await receipt(index):{};
 if(Object.hasOwn(readers,build.id)){
  if(readers[build.id]!==fingerprint)throw invalid();
 }else await durableJson(index,{...readers,[build.id]:fingerprint});
 return build.id;
}

// Serving the original URLs is only safe if their original readers can
// still use every provider. This includes tabs older than the rollback pair.
export async function checkBrowserReaders(root,view){
 const dir=join(root,'browser-retention'),index=join(root,'browser-readers.json');
 if(!await exists(dir)){
  if(await exists(index))throw invalid();
  return [];
 }
 await privateDir(root);
 await privateDir(dir);
 if(!await exists(index))throw invalid();
 const readers=await receipt(index);
 const names=(await readdir(dir)).filter(name=>name.endsWith('.json'));
 if(!names.length||names.length!==Object.keys(readers).length)throw invalid();
 const records=[];
 for(const name of names){
  const {record,fingerprint}=await receipt(join(dir,name));
  if(record?.schema!==2||!digest(record.id)||name!==record.id+'.json'||readers[record.id]!==fingerprint||
     !Array.isArray(record.files)||fingerprint!==sha256(JSON.stringify(record)))throw invalid();
  for(const [provider,contract] of Object.entries(record.requires)){
   if(!Object.hasOwn(view.parts,provider))throw Error('Retained browser provider missing');
   for(const [field,allowed] of Object.entries(contract)){
    const provides=view.parts[provider].provides??{};
    if(!Array.isArray(allowed)||!Object.hasOwn(provides,field)||!allowed.includes(provides[field]))
     throw Error('Retained browser protocol incompatible');
   }
  }
  records.push(record);
 }
 return records;
}

export async function restoreBrowsers(root,router,view){
 const dir=join(root,'browser-retention');
 for(const record of await checkBrowserReaders(root,view)){
  const files=new Map();
  for(const item of record.files){
   if(!Array.isArray(item)||item.length!==2||typeof item[0]!=='string'||files.has(item[0]))throw invalid();
   files.set(item[0],await bytes(dir,item[1]));
  }
  router.restoreAssets(record.id,record.commit,record.version,files);
 }
}
