import {chmod, mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {it, expect} from 'vitest';
import {prepareBrowser,readyBrowser} from '../src/web/browser-preview.js';
import {BrowserRouter} from '../src/web/browser-router.js';
import {WebServer} from '../src/web/server.js';
import {artifacts,sha256} from '../scripts/lib/artifacts.mjs';

const view=(digest:string)=>({parts:{client:{kind:'browser',digest}}});

async function generation(root: string, n: number) {
 const dir=join(root,'package-'+n);
 const identity={sourceCommit:String(n).repeat(40), version:'2.0.'+n};
 await mkdir(join(dir,'workers'),{recursive:true});
 for(const [file,body] of Object.entries({
  'release-manifest.json':JSON.stringify(identity),
  'index.html':'<html><head></head><script src="/app.js"></script></html>',
  'app.js':"export const src='/lazy.js'",
  'lazy.js':'export const version='+n,
  'workers/conversation-sync.js':'self.onmessage=()=>{}',
 }))await writeFile(join(dir,file),body);
 return prepareBrowser(dir,{...identity,role:'browser',assets:await artifacts(dir)});
}

it('serves transformed old modules and workers after restart without granting an archived build activation rights',async()=>{
 const {retainBrowser,restoreBrowsers}=await import('../scripts/lib/browser-retention.mjs');
 const root=await mkdtemp(join(tmpdir(),'coffee-retained-assets-'));
 try{
  const a=await generation(root,1),b=await generation(root,2);
  const router=new BrowserRouter(a);
  const state=join(root,'state');
  await retainBrowser(state,router,view(router.current().id));
  await retainBrowser(state,router,view(router.current().id));
  router.activate(b,a.id);
  await retainBrowser(state,router,view(router.current().id));
  await rm(join(root,'package-1'),{recursive:true});
  const restarted=new BrowserRouter(b);
  await restoreBrowsers(state,restarted,view(b.id));
  expect(restarted.current()).toBe(b);
  expect(restarted.get(b.id)).toBe(b);
  const old=restarted.get(a.id)!;
  expect(readyBrowser(old)).toBe(false);
  expect(()=>restarted.activate(old,b.id)).toThrow();
  expect(()=>restarted.rollback(b.id)).toThrow();
  const web=new WebServer({port:0,browser:restarted,hostUrl:'ws://127.0.0.1:1'});
  await web.start();
  try{
   const read=(path:string)=>fetch('http://127.0.0.1:'+web.address().port+path);
   expect(await (await read('/')).text()).toContain(b.id);
   const base='/assets/'+a.id+'/';
   for(const name of ['app.js','lazy.js','workers/conversation-sync.js']){
    const response=await read(base+name);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('javascript');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(a.read(name)!.body);
   }
   for(const name of ['index.html','release-manifest.json','%2Flazy.js','../lazy.js','__proto__']){
    expect((await read(base+name)).status).toBe(404);
   }
  }finally{await web.close();}
 }finally{await rm(root,{recursive:true,force:true});}
});

it('refuses exposed receipts and corrupted retained bytes before registering any old URL', async () => {
 const {retainBrowser, restoreBrowsers}=await import('../scripts/lib/browser-retention.mjs');
 const root=await mkdtemp(join(tmpdir(),'coffee-retained-corruption-'));
 try {
  const a=await generation(root,1),b=await generation(root,2);
  await retainBrowser(root,new BrowserRouter(a),view(a.id));
  const dir=join(root,'browser-retention'), receipt=join(dir,a.id+'.json');
  const restarted=new BrowserRouter(b);
  await chmod(receipt,0o644);
  await expect(restoreBrowsers(root,restarted,view(b.id))).rejects.toThrow();
  expect(restarted.get(a.id)).toBeUndefined();
  await chmod(receipt,0o600);
  await writeFile(join(dir,sha256(a.read('app.js')!.body)),'unverified');
  await expect(restoreBrowsers(root,restarted,view(b.id))).rejects.toThrow();
  expect(restarted.get(a.id)).toBeUndefined();
  expect(restarted.current()).toBe(b);
 }finally{await rm(root,{recursive:true,force:true});}
});
