import {resolveAsset} from './browser-assets.js';
import {releaseVersion} from '../shared/release.js';
import {readyBrowser,type BrowserBuild,type BrowserView} from './browser-preview.js';

/** Private entry owned by the stable Web listener. Only the deployment owner
 * calls activate, after checking combination evidence against the running id. */
export class BrowserRouter implements BrowserView {
 readonly #builds=new Map<string,BrowserBuild>();
 #active:BrowserBuild;
 #previous?:BrowserBuild;
 constructor(baseline:BrowserBuild){
  if(!readyBrowser(baseline))throw Error('Unverified baseline');
  this.#builds.set(baseline.id,baseline);
  this.#active=baseline;
 }
 current(){return this.#active;}
 get(id:string){return this.#builds.get(id);}
 /** Restored snapshots can only answer old versioned asset requests.
  * They never enter the private readiness set or the rollback chain. */
 restoreAssets(id:string,commit:string,version:string,files:ReadonlyMap<string,Buffer>){
  if(!/^[a-f0-9]{64}$/.test(id)||!/^[a-f0-9]{40}$/.test(commit)||releaseVersion(version)==='unknown'||
     !files.has('app.js'))throw Error('Invalid retained browser identity');
  const bodies=new Map<string,{body:Buffer;contentType:string}>();
  for(const [name,bytes] of files){
   const asset=resolveAsset('/'+name);
   if(!asset||asset.file!==name||name.endsWith('.html')||!Buffer.isBuffer(bytes))
    throw Error('Invalid retained browser asset');
   bodies.set(name,{body:Buffer.from(bytes),contentType:asset.contentType});
  }
  if(this.#builds.has(id))return;
  const archived=Object.freeze({id,commit,version,files:Object.freeze([...bodies.keys()]),
   read(name:string){const item=bodies.get(name);return item&&{...item,body:Buffer.from(item.body)};}});
  this.#builds.set(id,archived);
 }
 assertReady(next:BrowserBuild,expected:string){
  if(this.#active.id!==expected)throw Error('Browser changed during preparation');
  if(!readyBrowser(next))throw Error('Unverified browser');
 }
 activate(next:BrowserBuild,expected:string){
  this.assertReady(next,expected);
  this.#builds.set(next.id,next);
  this.#previous=this.#active;
  this.#active=next;
 }
 rollback(expected:string){
  const prior=this.#previous;
  if(!prior)throw Error('No previous browser');
  this.assertReady(prior,expected);
  this.#active=prior;
  this.#previous=undefined;
 }
}
