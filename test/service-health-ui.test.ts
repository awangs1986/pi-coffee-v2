// @vitest-environment jsdom
import {expect,it} from 'vitest';
import {serviceHealthDialog} from '../public/service-health.js';

it('keeps outages, stale CLI samples, model uncertainty and independent backup receipts visible without executing work',async()=>{
 const requests:string[]=[];
 let owner='synthetic';
 const sample=new Date().toISOString();
 const dialog=serviceHealthDialog({owner:()=>owner,onOpen:()=>{},request:async(path:string)=>{
  requests.push(path);
  return {userScope:'synthetic',web:{state:'healthy',observedAt:sample},host:{state:'healthy',observedAt:sample},
   engines:[{id:'pi',state:'stale',checkedAt:sample}],plugins:[],backups:{
    native:{state:'healthy',frozen:true,lastBackupAt:sample},disk:{state:'warning',lastBackupAt:null},
    gitea:{state:'not_configured',lastBackupAt:null},
   }};
 }});
 await dialog.open();
 const text=document.querySelector('dialog')!.textContent;
 for(const expected of ['Web','Host','pi','样本已过期','模型调用未验证','原生','已冻结','磁盘','Gitea','未配置'])
  expect(text).toContain(expected);
 expect(requests).toEqual(['/api/service-health']);
 owner='replacement';dialog.close();
 expect(document.querySelector('dialog')).toBeNull();
});

it('discards a second operator’s pressure sample after a different tab changes the session',async()=>{
 const sample=new Date().toISOString();
 const dialog=serviceHealthDialog({owner:()=> 'gitea-1',onOpen:()=>{},request:async(path:string)=>
  path==='/api/service-health'
    ?{userScope:'gitea-1',web:{state:'healthy',observedAt:sample},host:{state:'healthy',observedAt:sample},historyOperator:true}
    :{userScope:'gitea-2',active:999,observedAt:Date.now()}});
 await dialog.open();
 expect(document.querySelector('dialog')).toBeNull();
});
