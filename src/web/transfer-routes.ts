import {digest} from './oauth-state.js';
import type {UserRoute} from './identity.js';

export function transferAuthority(owner:string,route:UserRoute,login?:string){
 const binding=digest(JSON.stringify([owner,route.hostUrl,route.user,digest(route.hostToken),login]));
 return {owner,binding};
}
type Authority=ReturnType<typeof transferAuthority>;
type Entry={owner:string;expires:number};
type Grant=Entry&{url:string};
type Upload=Entry&{grant:string;url:string;files:Map<string,string>;sent:Set<string>;settled:number};
const grantKey=(binding:string,scope:string,token:string)=>digest(JSON.stringify([binding,scope,token]));
const denied={status:403,message:'Transfer grant does not belong to this user'} as const;
const duplicate={status:409,message:'Transfer already dispatched. Verify destination.'} as const;
const busy={status:429,message:'Too many pending transfers'} as const;
const lifetime=15*60_000;
type Selection={url:string;grant:string;finish?:()=>void;prepared?:(data:Record<string,unknown>)=>boolean};

/** Only authorization for a new dispatch expires. Streams already admitted
 * keep their original endpoint, including while a Web handler is draining. */
export class TransferRoutes {
 private readonly grants=new Map<string,Grant>();
 private readonly uploads=new Map<string,Upload>();
 private readonly preparing=new Set<Entry>();
 private readonly retired=new Map<string,Entry>();
 private timer?:NodeJS.Timeout;

 private prune(owner?:string){
  const now=Date.now();
  const remove=(entry:Entry)=>entry.owner===owner||entry.expires<=now;
  for(const table of [this.grants,this.uploads,this.retired]){
   for(const [key,row] of table)if(remove(row))table.delete(key);
  }
  for(const entry of this.preparing)if(remove(entry))this.preparing.delete(entry);
  if(!this.timer&&(this.grants.size||this.uploads.size||this.retired.size||this.preparing.size)){
   this.timer=setTimeout(()=>{this.timer=undefined;this.prune();},60_000).unref();
  }
 }
 close(){
  clearTimeout(this.timer);
  this.grants.clear();this.uploads.clear();this.preparing.clear();this.retired.clear();
 }
 revoke(owner:string){this.prune(owner);}
 grant({owner,binding}:Authority,payload:unknown){
  if(!payload||typeof payload!=='object')return true;
  const {scope,token,url}=payload as Record<string,unknown>;
  if(typeof scope!=='string'||!scope||typeof url!=='string'||!/^https?:\/\//.test(url))return true;
  if(url.length>4096)return false;
  this.prune();
  const key=grantKey(binding,scope,typeof token==='string'?token:'');
  const current=this.grants.get(key);
  if(current){
   if(current.url!==url)return false;
   current.expires=Date.now()+lifetime;
   return true;
  }
  if(this.grants.size>=512||[...this.grants.values()].filter(row=>row.owner===owner).length>=32)return false;
  this.grants.set(key,{owner,url,expires:Date.now()+lifetime});
  this.prune();
  return true;
 }
 private reserve({binding,owner}:Authority,grant:string,source:Grant){
  if(this.uploads.size+this.preparing.size>=256||
     [...this.uploads.values(),...this.preparing].filter(row=>row.owner===owner).length>=16)return busy;
  const slot={owner,expires:Date.now()+lifetime};
  this.preparing.add(slot);
  const prepared=(data:Record<string,unknown>)=>{
   this.prune();
   if(!this.preparing.delete(slot)||this.grants.get(grant)!==source)return false;
   if(typeof data.sessionId!=='string'||!data.sessionId||!data.files||typeof data.files!=='object'||Array.isArray(data.files))return false;
   const key=digest(JSON.stringify([binding,data.sessionId]));
   if(this.uploads.has(key)||this.retired.has(key))return false;
   const files=new Map<string,string>();
   for(const [id,token] of Object.entries(data.files)){
    if(typeof token!=='string'||!token||!id||id.length>256||files.size>=256)return false;
    files.set(id,digest(token));
   }
   if(!files.size)return false;
   this.uploads.set(key,{owner,grant,url:source.url,files,sent:new Set(),settled:0,expires:Date.now()+lifetime});
   return true;
  };
  return {url:source.url,grant,prepared,finish:()=>{this.preparing.delete(slot);}};
 }
 private retire(key:string,record:Upload){
  if(this.uploads.get(key)!==record)return;
  this.uploads.delete(key);
  // A lost upstream acknowledgement is never permission to send again.
  // Keep only a short-lived, route-scoped session digest after completion.
  const own=[...this.retired].filter(([,row])=>row.owner===record.owner);
  if(own.length>=256)this.retired.delete(own[0][0]);
  if(this.retired.size>=4096)this.retired.delete(this.retired.keys().next().value!);
  this.retired.set(key,{owner:record.owner,expires:Date.now()+lifetime});
 }
 resolve(access:Authority,request:URL,method:string):{status:number;message:string}|Selection{
  this.prune();
  const {binding}=access,params=request.searchParams;
  if(['scope','token','sessionId','fileId'].some(k=>params.getAll(k).length>1))return denied;
  const session=params.get('sessionId'),token=params.get('token')??'',scope=params.get('scope');
  const grant=grantKey(binding,scope??'',token);
  const action=request.pathname.slice('/api/localsend/v2/'.length);
  if(action==='upload'||action==='cancel'){
   const key=digest(JSON.stringify([binding,session]));
   const record=this.uploads.get(key);
   if(!record||method!=='POST')return this.retired.has(key)?duplicate:denied;
   if(action==='cancel'){
    if(grant!==record.grant)return denied;
    this.retire(key,record);
    return {url:record.url,grant:record.grant};
   }
   const file=params.get('fileId');
   if(scope!==null||!file||record.files.get(file)!==digest(token))return denied;
   if(record.sent.has(file))return duplicate;
   record.sent.add(file);
   let closed=false;
   const finish=()=>{
    if(closed)return;
    closed=true;
    if(++record.settled===record.files.size)this.retire(key,record);
   };
   return {url:record.url,grant:record.grant,finish};
  }
  if(!scope||session!==null)return denied;
  const source=this.grants.get(grant);
  if(!source)return denied;
  if(action==='prepare-upload'&&method==='POST')return this.reserve(access,grant,source);
  return {url:source.url,grant};
 }
}
