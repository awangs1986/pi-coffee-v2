// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {it,expect} from 'vitest';
import {initMishuRoster} from '../public/mishu-roster.js';

it('queries the same goal after a lost response and never offers dispatch for uncertain work',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 const overlay=document.querySelector('#mishu-roster')!;
 overlay.querySelector('.mishu-wechat')?.remove();
 const actions:string[]=[];
 let id='',text='';
 let owner='gitea-1';
 const owners:string[]=[];
 const request=async(body:any,_signal:AbortSignal,openedFor:string)=>{
  owners.push(openedFor);
  actions.push(body.action);
  if(body.action==='openRoster')return {schemaVersion:1,rosterToken:'opaque',revision:3,candidates:[],selectedIds:[],
    projects:true,goals:[],secretaryId:'one'};
  if(body.action==='submitGoal'){id=body.operationId;text=body.text;throw Error('response lost');}
  if(body.operationId!==id||!id)throw Error('unbound request');
  if(body.action==='dispatchGoal')throw Error('interrupted');
  return {operationId:id,text,revision:3,state:'pending',tasks:[
    {engine:'pi',id:'task',session:'current',state:actions.includes('dispatchGoal')?'uncertain':'not_sent'}]};
 };
 const panel=initMishuRoster({overlay,scope:()=>owner,dialogs:{show(){},hide(){}},request,onRead(){},onSaved(){}});
 const projects=overlay.querySelector('.mishu-projects')!;
 const button=(label:string)=>Array.from(projects.querySelectorAll('button')).find(b=>b.textContent===label);
 try{
  await panel.open();
  owner='gitea-2';
  projects.querySelector('textarea')!.value='目标 <img src=x>\n交给task：检查';
  button('登记目标')!.click();
  await expect.poll(()=>actions).toEqual(['openRoster','submitGoal','goalStatus']);
  expect(projects.querySelector('img')).toBeNull();
  const send=button('确认派发未发送的任务')!;
  send.click();send.click();
  await expect.poll(()=>projects.textContent).toContain('派工结果待核实');
  expect(send.disabled).toBe(true);
  button('按原号查询')!.click();
  await expect.poll(()=>projects.textContent).toContain('结果未知');
  expect(button('确认派发未发送的任务')).toBeUndefined();
  expect(projects.textContent).not.toContain('派工结果待核实，请按原号查询');
  expect(actions).toEqual(['openRoster','submitGoal','goalStatus','dispatchGoal','goalStatus']);
  expect(projects.querySelectorAll('article')).toHaveLength(1);
  expect(owners).toEqual(actions.map(()=> 'gitea-1'));
 }finally{panel.close();}
 expect(projects.textContent).toBe('');
});
