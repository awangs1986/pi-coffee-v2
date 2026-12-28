import {createHash,randomUUID} from 'node:crypto';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {resolve,posix} from 'node:path';
import {releaseVersion} from '../shared/release.js';
import {resolveAsset} from './browser-assets.js';
import {WebServer} from './server.js';

export interface BrowserManifest {role:string;version:string;sourceCommit:string;assets:Record<string,string>}
interface Asset {body:Buffer;contentType:string}
export interface BrowserBuild {
 readonly id:string; readonly commit:string; readonly version:string;
 readonly files:readonly string[];
 read(name:string):Asset|undefined;
}
export interface BrowserView {current():BrowserBuild|undefined; get(id:string):BrowserBuild|undefined}
const digest=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
const verified=new WeakSet<BrowserBuild>();
export const readyBrowser=(build:BrowserBuild)=>verified.has(build);

// Snapshot the verified files. Never edit a release package or let a file
// change between the private probe and the first document served to a user.
export async function prepareBrowser(dir:string,manifest:BrowserManifest):Promise<BrowserBuild>{
 const {sourceCommit:commit,version,assets}=structuredClone(manifest);
 if(manifest.role!=='browser'||typeof commit!=='string'||!/^[a-f0-9]{40}$/.test(commit)||releaseVersion(version)==='unknown')
  throw Error('Invalid browser identity');
 const root=await realpath(dir),id=digest(JSON.stringify(assets));
 const bodies=new Map<string,Asset>();
 let matched=false;
 for(const [name,hash] of Object.entries(assets)){
  if(!/^[\w.-]+(?:\/[\w.-]+)*$/.test(name)||name.split('/').some(s=>s.startsWith('.')))throw Error('Invalid browser path');
  const path=resolve(root,name);
  if(await realpath(path)!==path||!(await lstat(path)).isFile())throw Error('Invalid browser file');
  const body=await readFile(path);
  if(digest(body)!==hash)throw Error('Browser bytes changed: '+name);
  if(name==='release-manifest.json'){
   const meta=JSON.parse(body.toString());matched=meta.sourceCommit===commit&&meta.version===version;
   continue;
  }
  if(name.endsWith('.d.ts'))continue;
  const asset=resolveAsset('/'+name);
  if(asset?.file!==name||name.endsWith('.html')&&name!=='index.html')throw Error('Unknown browser asset '+name);
  bodies.set(name,{body,contentType:asset.contentType});
 }
 if(!matched||!bodies.has('index.html'))throw Error('Browser entry or identity missing');
 const prefix='/assets/'+id+'/';
 for(const [name,asset] of bodies){
  if(!/\.(js|css|html)$/.test(name))continue;
  const source=asset.body.toString();
  const output=source.replace(/(["'(])((?:\.\.?\/|\/)[\w./-]+\.(?:js|css|webp|gif|woff2|svg|png|ico))(?=[?"')])/g,
    (_,quote,ref:string)=>{
      const dest=posix.normalize(ref.startsWith('/')?ref.slice(1):posix.join(posix.dirname(name),ref));
      if(!bodies.has(dest))throw Error('Missing browser dependency '+dest);
      return quote+(ref.startsWith('/')?prefix+dest:ref);
    });
  if(name==='index.html'&&(!output.includes(prefix+'app.js')||!output.includes('<head>')))throw Error('Missing module entry');
  asset.body=Buffer.from(name==='index.html'?output.replace('<head>','<head><meta name="coffee-build" content="'+id+'">'):output);
 }
 const build=Object.freeze({id,commit,version,files:Object.freeze([...bodies.keys()]),
  read(name:string){const item=bodies.get(name);return item&&{...item,body:Buffer.from(item.body)};}});
 await probeBrowser(build);
 verified.add(build);
 return build;
}

// Use the normal protected shell route with an isolated identity provider. No
// production cookie, Host, or credentials take part in the readiness decision.
export async function probeBrowser(build:BrowserBuild,request:typeof fetch=fetch){
 const route={hostUrl:'ws://127.0.0.1:1',hostToken:randomUUID()};
 const preview=new WebServer({port:0,host:'127.0.0.1',...route,
  identity:{giteaUrl:'http://invalid.test',clientId:'preview',clientSecret:randomUUID(),publicUrl:'http://preview.test',
   sharedHost:true,routes:()=>({'1':{...route,legacyDefault:true}}),
   fetch:async url=>String(url).endsWith('/access_token')?Response.json({access_token:randomUUID()}):Response.json({id:1,login:'preview'})},
  browser:{current:()=>build,get:id=>id===build.id?build:undefined}});
 try{
  await preview.start();
  const base='http://127.0.0.1:'+preview.address().port;
  const get=(path:string,cookie='')=>request(base+path,{headers:{cookie},redirect:'manual',signal:AbortSignal.timeout(10000)});
  if((await get('/')).status!==302)throw Error('Preview entry is not protected');
  const start=await get('/auth/login');
  const state=new URL(start.headers.get('location')!).searchParams.get('state');
  const callback=await get('/auth/callback?state='+state+'&code=preview',start.headers.get('set-cookie')?.split(';')[0]);
  const cookie=callback.headers.get('set-cookie')?.split(';')[0];
  if(!cookie||callback.headers.get('location')!=='/')throw Error('Preview login failed');
  for(const file of build.files){
   const expected=build.read(file)!;
   const response=await get(file==='index.html'?'/':'/assets/'+build.id+'/'+file,cookie);
   if(response.status!==200||response.redirected||response.headers.get('content-type')!==expected.contentType||
      !Buffer.from(await response.arrayBuffer()).equals(expected.body))throw Error('Preview mismatch '+file);
  }
 }finally{await preview.close();}
}
