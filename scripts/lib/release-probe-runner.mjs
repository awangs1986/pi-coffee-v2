// Executed only as the hash-pinned program on the isolated acceptance machine.
// No deployment APIs, operator configuration, model or Host connection.
import {createHash} from 'node:crypto';
import {lstat,mkdir,readFile,readdir,realpath,writeFile} from 'node:fs/promises';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const sha=body=>createHash('sha256').update(body).digest('hex');
const root=dirname(fileURLToPath(import.meta.url));
async function read(path,pin){
 assert.equal(await realpath(path),path);
 assert.ok((await lstat(path)).isFile());
 const bytes=await readFile(path);
 assert.equal(sha(bytes),pin);
 return bytes;
}
const input=JSON.parse(await read(join(root,'input.json'),'__PINNED_INPUT__'));
const {operationId,scope,before,after,web,inventory}=input;
async function check(path){
 for(const entry of await readdir(join(root,path),{withFileTypes:true})){
  const name=path+'/'+entry.name;
  if(entry.isDirectory())await check(name);
  else {assert.ok(entry.isFile()&&Object.hasOwn(inventory,name));await read(join(root,name),inventory[name]);}
 }
}
await check('resident');
for(const [path,pin] of Object.entries(inventory))await read(join(root,path),pin);
const target=resolve(root,'../stage/packages/'+after.commit+'-browser');
const previous=join(root,'before');
const old=JSON.parse(await read(join(previous,'release.json'),before.manifest));
const next=JSON.parse(await read(join(target,'release.json'),after.manifest));
for(const [name,pin] of Object.entries(old.assets)){
 assert.match(name,/^[\w.-]+(?:\/[\w.-]+)*$/);
 assert.ok(!name.split('/').some(segment=>segment.startsWith('.')));
 if(next.assets[name]!==pin)continue;
 const path=join(previous,'public',name);
 await mkdir(dirname(path),{recursive:true,mode:0o700});
 await writeFile(path,await read(join(target,'public',name),pin),{flag:'wx',mode:0o600});
}
process.env.WS_NO_BUFFER_UTIL='1';
process.env.WS_NO_UTF_8_VALIDATE='1';
const {prepareBrowser}=await import('./resident/dist/src/web/browser-preview.js');
const {BrowserRouter}=await import('./resident/dist/src/web/browser-router.js');
const {WebBusinessController}=await import('./resident/dist/src/web/business-controller.js');
const {WebServer}=await import('./resident/dist/src/web/server.js');
const a=await prepareBrowser(join(previous,'public'),old);
const b=await prepareBrowser(join(target,'public'),next);
const router=new BrowserRouter(a),business=new WebBusinessController(['pi','codex']);
const readback=[],http=[];
let server;
try{
 const prepared=await business.prepare({directory:join(root,'resident'),commit:web.commit,
  manifestSha256:web.manifest,digest:web.id});
 prepared.activate(null);
 const pid=business.observe().activePid;
 assert.ok(Number.isSafeInteger(pid)&&pid>0);
 server=new WebServer({host:'127.0.0.1',port:0,hostUrl:'ws://127.0.0.1:1',browser:router,business});
 await server.start();
 const base='http://127.0.0.1:'+server.address().port;
 async function page(path,expected){
  const res=await fetch(base+path,{redirect:'manual',signal:AbortSignal.timeout(5000)});
  assert.equal(res.status,200);
  assert.equal(res.headers.get('content-type'),expected.contentType);
  const body=Buffer.from(await res.arrayBuffer());
  assert.ok(body.equals(expected.body));
  return sha(body);
 }
 async function observe(build,pin){
  assert.equal(router.current(),build);
  assert.deepEqual({id:build.id,commit:build.commit,version:build.version,manifest:pin.manifest},pin);
  const entry=await page('/',build.read('index.html')),assets=[];
  const state=business.observe();
  assert.ok(state.ready&&state.activePid===pid&&state.activeDigest===web.id&&state.commit===web.commit&&state.version===web.version);
  for(const [method,path,forward] of [['GET','/api/workspace',true],['UPGRADE','/ws',true],['POST','/api/runtime',false]]){
   const decision=await business.decide({scope:'identity:0',method,path});
   assert.ok(decision.handlerDigest===web.id&&decision.forward===forward&&(forward||decision.status===405));
  }
  for(const generation of [a,b]){
   if(!readback.length&&generation===b)continue;
   assert.equal(router.get(generation.id),generation);
   for(const file of ['app.js','workbench.css','context-status.js']){
    const observed=await page('/assets/'+generation.id+'/'+file,generation.read(file));
    if(generation===build)assets.push(observed);
   }
  }
  readback.push(pin);
  http.push({entry,assets:sha(JSON.stringify(assets))});
 }
 await observe(a,before);
 router.activate(b,a.id);
 await observe(b,after);
 router.rollback(b.id);
 await observe(a,before);
 assert.equal(router.get(b.id),b);
 await server.close();
 server=undefined;
 await business.close();
 const result=JSON.stringify({operationId,scope,pid,handler:web,readback,http,protected:true,retained:true,neighbor:true});
 await writeFile(join(root,'probe.log'),result+'\n',{mode:0o600,flag:'wx',flush:true});
 console.log(result);
}finally{
 await server?.close();
 await business.close();
}
