import {mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect,afterEach} from 'vitest';
import {artifacts,sha256} from '../scripts/lib/artifacts.mjs';
import {prepareBrowser,probeBrowser} from '../src/web/browser-preview.js';

const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture(){
 const dir=await mkdtemp(join(tmpdir(),'browser-'));roots.push(dir);
 const sourceCommit='1'.repeat(40),version='2.0.5';
 const files={
  'index.html':'<html><head><link rel="stylesheet" href="/app.css"></head><body><script type="module" src="/app.js"></script></body></html>',
  'release-manifest.json':JSON.stringify({sourceCommit,version}),
  'app.js':"import('./lazy.js');new URL('./workers/conversation-sync.js',import.meta.url);const art='/icon.gif';",
  'app.css':'body{src:url("./font.woff2")}','font.woff2':'font','icon.gif':'gif','lazy.js':'export const lazy=true',
  'workers/conversation-sync.js':'self.onmessage=()=>{}',
 };
 await mkdir(join(dir,'workers'));
 for(const [file,body] of Object.entries(files))await writeFile(join(dir,file),body);
 return {dir,manifest:{role:'browser',sourceCommit,version,assets:await artifacts(dir)}};
}
it('preflights a real private Web entry and all same-build resources, with no Host traffic',async()=>{
 const {dir,manifest}=await fixture();
 const gen=await prepareBrowser(dir,manifest);
 expect(gen.id).toBe(sha256(JSON.stringify(manifest.assets)));
 expect(gen.read('index.html')?.body.toString()).toContain('/assets/'+gen.id+'/app.js');
 expect(gen.read('app.js')?.body.toString()).toContain('/assets/'+gen.id+'/icon.gif');
 expect(gen.read('release-manifest.json')).toBeUndefined();
 await writeFile(join(dir,'app.js'),'replaced');
 await expect(prepareBrowser(dir,manifest)).rejects.toThrow(/bytes/);
});
it.each(['redirect','mime','length-preserving'])('does not qualify a %s substitution',async mode=>{
 const {dir,manifest}=await fixture();
 const gen=await prepareBrowser(dir,manifest);
 await expect(probeBrowser(gen,async(url,init)=>{
  if(!String(url).endsWith('/font.woff2'))return fetch(url,init);
  if(mode==='redirect')return Response.redirect('http://example.invalid/');
  return new Response(mode==='mime'?'font':'same',{headers:{'content-type':mode==='mime'?'text/html':'font/woff2'}});
 })).rejects.toThrow(/mismatch/);
});
it('rejects a missing lazy dependency even if the candidate manifest omits it',async()=>{
 const {dir,manifest}=await fixture();
 delete manifest.assets['lazy.js'];
 await expect(prepareBrowser(dir,manifest)).rejects.toThrow(/dependency/);
});

import {BrowserRouter} from '../src/web/browser-router.js';
import {WebServer} from '../src/web/server.js';
async function generation(label:string){
 const {dir,manifest}=await fixture();
 await writeFile(join(dir,'lazy.js'),"export const label='"+label+"'");
 const identity={version:label==='A'?'2.0.4':'2.0.5',sourceCommit:(label==='A'?'1':'2').repeat(40)};
 await writeFile(join(dir,'release-manifest.json'),JSON.stringify(identity));
 return prepareBrowser(dir,{...manifest,...identity,assets:await artifacts(dir)});
}
it('changes only the entry at a compare-and-swap boundary, leaving old modules immutable',async()=>{
 const [a,b]=await Promise.all(['A','B'].map(generation));
 const router=new BrowserRouter(a);
 const web=new WebServer({browser:router,port:0,hostUrl:'ws://localhost:1'});
 await web.start();
 try{
  const base='http://127.0.0.1:'+web.address().port;
  const read=async path=>fetch(base+path,{redirect:'manual'});
  expect(await (await read('/')).text()).toContain(a.id);
  expect(()=>router.activate({...b},a.id)).toThrow();
  expect(()=>router.activate(b,b.id)).toThrow();
  expect(router.current()).toBe(a);
  router.activate(b,a.id);
  expect(await (await read('/conversations/demo')).text()).toContain(b.id);
  for(const [build,label] of [[a,'A'],[b,'B']]){
   const resource=await read('/assets/'+build.id+'/lazy.js');
   expect(resource.headers.get('cache-control')).toContain('immutable');
   expect(await resource.text()).toContain("'"+label+"'");
   for(const path of ['index.html','%2Flazy.js','release-manifest.json','__proto__','../x']){
    expect((await read('/assets/'+build.id+'/'+path)).status).toBe(404);
   }
  }
 }finally{await web.close();}
});
it('keeps the same Host stream open while a new entry begins serving',async()=>{
 const {HostServer}=await import('../src/host/server.js');
 const {WebSocket}=await import('ws');
 const [a,b]=await Promise.all(['A','B'].map(generation));
 const router=new BrowserRouter(a);
 let emit,starts=0;
 const resume=Promise.withResolvers<void>();
 const adapter={
  getState:async()=>({isStreaming:false,messageCount:0}),getHistory:async()=>({entries:[],leafId:null}),
  onEvent(fn){emit=fn;return ()=>{};},stop:async()=>{},prompt:async()=>{
   starts++;emit({type:'agent_start'});
   const delta=text=>emit({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:text}});
   delta('before');await resume.promise;delta('after');emit({type:'agent_settled'});
  },
 };
 const host=new HostServer({port:0,factory:{create:async()=>adapter,list:async()=>[]}});
 await host.start();
 const web=new WebServer({browser:router,port:0,hostUrl:'ws://127.0.0.1:'+host.address().port+'/host'});
 await web.start();
 const base='127.0.0.1:'+web.address().port;
 const ws=new WebSocket('ws://'+base+'/ws');
 const events=[];
 ws.on('message',data=>events.push(JSON.parse(String(data))));
 const send=frame=>ws.send(JSON.stringify({v:1,...frame}));
 try{
  await expect.poll(()=>ws.readyState).toBe(1);
  send({type:'open'});
  await expect.poll(()=>events.some(f=>f.type==='history')).toBe(true);
  send({type:'prompt',requestId:'switch',text:'stream'});
  const deltas=()=>events.map(f=>f.event?.assistantMessageEvent?.delta).filter(Boolean);
  await expect.poll(deltas).toEqual(['before']);
  router.activate(b,a.id);
  expect(await (await fetch('http://'+base+'/')).text()).toContain(b.id);
  expect(await (await fetch('http://'+base+'/api/release')).json()).toMatchObject({pageBuild:b.id});
  resume.resolve();
  await expect.poll(deltas).toEqual(['before','after']);
  expect(starts).toBe(1);
  expect(ws.readyState).toBe(1);
 }finally{resume.resolve();ws.close();await web.close();await host.close();}
});
it('rolls back only to the retained predecessor without forgetting open pages',async()=>{
 const [a,b]=await Promise.all(['A','B'].map(generation));
 const router=new BrowserRouter(a);
 expect(()=>router.rollback(a.id)).toThrow();
 router.activate(b,a.id);
 expect(()=>router.rollback(a.id)).toThrow();
 router.rollback(b.id);
 expect(router.current()).toBe(a);
 expect(router.get(b.id)?.read('lazy.js')?.body.toString()).toContain("'B'");
 expect(()=>router.rollback(b.id)).toThrow();
});
