import {lstatSync,mkdirSync,realpathSync,rmdirSync} from 'node:fs';
import {dirname,isAbsolute} from 'node:path';
import {readPrivate,replacePrivate} from './maintenance.js';

export interface PluginState {instance:string;generation:number;inspect:boolean;desktop:boolean}
export function policyState(input:unknown):PluginState|undefined{
 const row=input as PluginState;
 if(!row||typeof row.instance!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(row.instance)||
    !Number.isSafeInteger(row.generation)||row.generation<1||typeof row.inspect!=='boolean'||typeof row.desktop!=='boolean')return;
 return {instance:row.instance,generation:row.generation,inspect:row.inspect,desktop:row.desktop};
}

// A policy masks existing capabilities. It never installs a provider, grants
// device access, changes SSHME routing or touches the secretary roster.
export class PluginPolicy {
 constructor(private readonly file?:string){}
 read(){
  if(!this.file)return;
  const root=dirname(this.file),info=lstatSync(root);
  if(!isAbsolute(this.file)||realpathSync(root)!==root||info.uid!==process.getuid?.()||
    (info.mode&0o777)!==0o700)throw Error('Unsafe plugin policy');
  const raw=JSON.parse(readPrivate(this.file,4096)),row=policyState(raw);
  if(!row||Object.keys(raw).length!==4)throw Error('Invalid plugin policy');
  return row;
 }
 snapshot(){
  try{return this.read()??{inspect:true,desktop:true};}
  catch{return {inspect:false,desktop:false};}
 }
 change(input:unknown){
  const value=input as Record<string,unknown>;
  if(!this.file||!value||Object.keys(value).sort().join(',')!=='confirmed,enabled,expected,instance,plugin'||
    value.confirmed!==true||typeof value.enabled!=='boolean'||
    (value.plugin!=='runner.inspect'&&value.plugin!=='desktop-runner'))throw Error('Invalid selection');
  this.read();
  const lock=this.file+'.lock';
  mkdirSync(lock,{mode:0o700});
  try{
   const current=this.read()!;
   const field=value.plugin==='runner.inspect'?'inspect':'desktop';
   if(value.instance!==current.instance||value.expected!==current.generation||
     current.generation>=Number.MAX_SAFE_INTEGER||current[field]===value.enabled)throw Error('Plugin selection changed');
   const next={...current,generation:current.generation+1,[field]:value.enabled};
   replacePrivate(this.file,JSON.stringify(next)+'\n');
   return next;
  }finally{rmdirSync(lock);}
 }
}
