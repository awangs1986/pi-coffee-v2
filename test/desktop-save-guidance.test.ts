import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {DesktopTurn,desktopEntries} from '../src/host/tool-registry/desktop.js';
import type {DesktopBinding,DesktopInvocation} from '../src/host/desktop-provider.js';
import type {ManagedProvider} from '../src/host/desktop-authority.js';

const menu={op:'menu',value:'save'};
const save={op:'keys',keys:['Ctrl+S']};
const focused={windowId:'chosen',focused:true,canSwitch:true,commands:['menu','keys'],capabilities:{display:'verified'}};
function setup(version='0.10.0',mode:'control'|'background'|'view'='control'){
 const signal=new AbortController().signal;
 const binding:DesktopBinding={scope:'alice',task:'task',generation:'g',runtimeId:'runtime',turn:'turn',
  engine:'pi',target:{purpose:'testing',alias:'pc',revision:'r'},current:async()=>true,signal};
 let observation:object=focused,unknown=false;
 const writes:DesktopInvocation[]=[];
 const provider:ManagedProvider={id:'desktop-runner',version,capabilities:[
  {name:'desktop.run',effect:'write',description:'Use observed commands. menu takes save or saveAs. For QA use documentMenu.',inputSchema:{}}
 ],async open(){return {async invoke(req){
  if(req.name==='desktop.inspect')return {status:'ok',result:{status:'observed',access:'control',view:'latest',...observation}};
  writes.push(req);
  return unknown?{status:'effect_unknown',result:{dispatch:'unknown'}}:
   {status:'ok',result:{status:'verified',dispatch:'sent',id:'device'}};
 },async close(){}};}};
 const turn=new DesktopTurn(provider,binding,mode,'req');
 return {writes,description:desktopEntries(provider,()=>turn)[0].definition.description,
  inspect:(state:object={})=>{observation={...focused,...state};return turn.invoke('desktop.inspect',{window:'chosen',requestControl:true},signal,randomUUID());},
  run:(steps:object[],base='latest')=>turn.invoke('desktop.run',{base,steps},signal,randomUUID()),
  loseReply:()=>{unknown=true;}};
}

it('narrows R12 save discovery and refuses the whole menu batch before any desktop dispatch',async()=>{
 const f=setup();
 expect(f.description).not.toContain('menu takes save');
 expect(f.description).toContain('Ctrl+S');
 const observed=await f.inspect();
 expect(observed.commands).not.toContain('menu');
 expect(observed.commands).toContain('keys');
 for(const steps of [[menu],[{op:'set',ref:'a',value:'text'},menu],[{op:'menu',value:'saveAs'}],
   [{op:'key',key:'Ctrl+S',ref:'a'}],[save,{op:'check'}],[{op:'keys',keys:['Ctrl+S','Enter']}]]){
  expect(await f.run(steps)).toMatchObject({status:'refused',dispatch:'not_sent',canReplay:false,next:expect.stringContaining('Ctrl+S')});
 }
 expect(f.writes).toHaveLength(0);
 expect(await f.run([save])).toMatchObject({status:'verified'});
 expect(f.writes.map(req=>req.arguments)).toEqual([{base:'latest',steps:[save]}]);
});
it('offers one native window close for R12 while preserving an unrelated in-app close button',async()=>{
 const f=setup();
 const controls=['Close window','最小化','最大化','关闭','关闭'].map((name,i)=>({
  name,id:i?'o'+i:'w:systemClose',role:'button',actions:['invoke']
 }));
 const view=await f.inspect({controls});
 expect(view.windowCloseRef).toBe('w:systemClose');
 expect(view.controls).toEqual([controls[0],controls[1],controls[2],controls[4]]);
 expect(await f.run([{op:'invoke',ref:'o3'}])).toMatchObject({status:'refused',dispatch:'not_sent'});
 expect(f.writes).toHaveLength(0);
 expect(await f.run([{op:'invoke',ref:'w:systemClose'}])).toMatchObject({status:'verified'});
 expect(f.writes).toHaveLength(1);
 const later=await f.inspect({controls:controls.slice(1)});
 expect(later.windowCloseRef).toBeUndefined();
 expect(later.controls).toEqual(controls.slice(1));
});
it('requires the latest foreground-capable control observation with an authorized keyboard',async()=>{
 for(const state of [{focused:false},{canSwitch:false},{commands:['key','menu']},{capabilities:{display:'unavailable'}},
   {windowId:undefined},{access:'view'}]){
  const f=setup();
  await f.inspect();await f.inspect(state);
  expect(await f.run([save])).toMatchObject({status:'refused',dispatch:'not_sent'});
  expect(f.writes).toHaveLength(0);
 }
 const f=setup('0.10.0','background');
 await f.inspect();
 expect(await f.run([save])).toMatchObject({status:'refused',dispatch:'not_sent'});
 expect(f.writes).toHaveLength(0);
});
it('retains QA document menus when observed, and does not impose the R12 workaround on later providers',async()=>{
 const f=setup(),step={op:'menu',value:'closeTestDocument'};
 const result=await f.inspect({documentMenu:step.value});
 expect(result.commands).toContain('menu');
 expect(await f.run([step])).toMatchObject({status:'verified'});
 const later=setup('0.11.0');
 expect(later.description).toContain('menu takes save');
 await later.inspect();
 expect(await later.run([menu])).toMatchObject({status:'verified'});
});
it('cannot turn an uncertain save into a suggested second dispatch',async()=>{
 const f=setup();await f.inspect();f.loseReply();
 expect(await f.run([save])).toMatchObject({status:'effect_unknown'});
 await f.inspect();
 for(const step of [menu,save]){
  const result=await f.run([step]);
  expect(result).toMatchObject({canReplay:false,reason:'effect_unknown'});
  expect(result.next).toBeUndefined();
 }
 expect(f.writes).toHaveLength(1);
});
