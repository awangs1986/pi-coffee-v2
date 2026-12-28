// @vitest-environment jsdom
import {expect,it} from 'vitest';
import {storageDialog} from '../public/storage-usage.js';

it('labels partial usage and parked repositories and discards late data after an account switch',async()=>{
 let user='alice';
 const report={userScope:'alice',complete:false,measuredAt:'2026-01-01T00:00:00Z',issues:{links:2},
  total:{files:1,logicalBytes:123,allocatedBytes:4096,sharedFiles:0},tasks:[{id:'first',rows:[
   {kind:'repository',active:false,name:'tools',branch:'feature',logicalBytes:123,allocatedBytes:4096,files:1},
  ]}]};
 const panel=storageDialog({owner:()=>user,onOpen:()=>{},request:async()=>report});
 await panel.open();
 const text=document.querySelector('dialog')!.textContent;
 expect(text).toContain('部分统计');
 expect(text).toContain('软链接 2');
 expect(text).toContain('tools');
 expect(text).toContain('停用检出');
 expect(text).toContain('4 KiB');
 const pending=panel.open();
 user='bob';
 await pending;
 expect(document.body.textContent).not.toContain('first');
 panel.close();
});

it('filters the read-only preview by age and category and refreshes using new observations',async()=>{
  let calls=0;
  const report={userScope:'alice',complete:true,measuredAt:'2026-01-01T00:00:00Z',issues:{},
    total:{files:2,logicalBytes:150,allocatedBytes:8192,sharedFiles:0},tasks:[]};
  const panel=storageDialog({owner:()=> 'alice',onOpen:()=>{},request:async(_signal:AbortSignal,preview:boolean)=>{
    if(!preview)return report;
    calls++;
    return {...report,preview:[
      {id:'archived',kind:'artifacts',ageDays:30,reason:calls===1?'duplicate':'keep',files:1,allocatedBytes:4096},
      {id:'work',kind:'repository',ageDays:90,reason:'source',files:1,allocatedBytes:4096},
    ]};
  }});
  const click=async(name:string)=>{
    [...document.querySelectorAll('button')].find(btn=>btn.textContent===name)!.click();
    await new Promise(resolve=>setTimeout(resolve,0));
  };
  await panel.open();
  await click('清理预览');
  expect(document.body.textContent).toContain('预计可释放 4 KiB');
  expect(document.body.textContent).toContain('保留工作区');
  const age=document.querySelector<HTMLSelectElement>('select[aria-label="文件时间"]')!;
  age.value='90';age.dispatchEvent(new Event('change'));
  expect(document.body.textContent).toContain('预计可释放 0 B');
  const category=document.querySelector<HTMLSelectElement>('select[aria-label="文件类别"]')!;
  category.value='artifacts';category.dispatchEvent(new Event('change'));
  expect(document.body.textContent).not.toContain('保留工作区');
  await click('刷新');
  expect(calls).toBe(2);
  expect(document.body.textContent).not.toContain('删除');
  panel.close();
});

it.each([false,true])('hides a different cookie scope even when this tab still belongs to Alice (preview=%s)',async preview=>{
  const report={complete:true,measuredAt:'2026-01-01T00:00:00Z',issues:{},
    total:{files:1,logicalBytes:10,allocatedBytes:512,sharedFiles:0}};
  const panel=storageDialog({owner:()=> 'alice',onOpen:()=>{},request:async(_signal:AbortSignal,requested:boolean)=>{
    const userScope=requested===preview?'bob':'alice';
    return {...report,userScope,tasks:[{id:userScope+'-task',rows:[]}],
      preview:[{id:userScope+'-task',kind:'artifacts',reason:'keep',ageDays:90,files:1,allocatedBytes:512}]};
  }});
  try{
    await panel.open();
    if(preview){
      expect(document.body.textContent).toContain('alice-task');
      [...document.querySelectorAll('button')].find(button=>button.textContent==='清理预览')!.click();
      expect(document.body.textContent).not.toContain('alice-task');
      await new Promise(resolve=>setTimeout(resolve,0));
    }
    expect(document.body.textContent).not.toContain('bob-task');
    expect(document.querySelector('.storage-dialog')).toBeNull();
  }finally{panel.close();}
});

it('discards an old same-scope response when the live login changed during the read', async()=>{
  const panel=storageDialog({owner:()=> 'alice',onOpen:()=>{},recheck:async()=> 'bob',
    request:async()=>({userScope:'alice',complete:true,total:{files:0,logicalBytes:0,allocatedBytes:0},tasks:[{id:'stale',rows:[]}]})});
  try{
    await panel.open();
    expect(document.querySelector('.storage-dialog')).toBeNull();
    expect(document.body.textContent).not.toContain('stale');
  }finally{panel.close();}
});

it('removes already rendered details before the page can be restored from the browser cache',async()=>{
  const panel=storageDialog({owner:()=> 'alice',onOpen:()=>{},
    request:async()=>({userScope:'alice',complete:true,total:{files:0,logicalBytes:0,allocatedBytes:0},tasks:[{id:'archived',rows:[]}]})});
  try{
    await panel.open();
    expect(document.body.textContent).toContain('archived');
    window.dispatchEvent(new Event('pagehide'));
    expect(document.querySelector('.storage-dialog')).toBeNull();
  }finally{panel.close();}
});
