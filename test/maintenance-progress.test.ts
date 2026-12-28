// @vitest-environment jsdom
import {expect,it} from 'vitest';
import {createMaintenanceProgress} from '../public/maintenance-progress.js';

it('keeps the latest operation across background responses and drops operator history on revocation',()=>{
  const banner=document.createElement('section');
  const view=createMaintenanceProgress(banner);
  const first={operationId:'one',generation:2,phase:'draining',reasonCode:'pending_queue',
    elapsedMs:11000,phaseElapsedMs:3500,stale:false};
  view.update({progress:first,history:[],blocked:true});
  expect(banner.textContent).toContain('队列');
  expect(banner.textContent).toContain('11 秒');
  view.update({progress:{...first,stale:true},blocked:true,error:'maintenance_unknown'});
  expect(banner.textContent).toContain('等待核实');
  view.update({progress:{...first,generation:3,phase:'complete',outcome:'rolled_back'},blocked:false});
  expect(banner.textContent).toContain('已回退');
  view.update({progress:{...first,operationId:'two',generation:4,phase:'verifying'},history:[first],blocked:true});
  expect(banner.textContent).toContain('核验');
  expect(banner.querySelector('details')?.textContent).toContain('one');
  const received=view.update({progress:{...first,generation:5,phase:'complete',outcome:'failed'},blocked:true});
  expect(received).toBe(false);
  expect(banner.textContent).toContain('核验');
  view.update({progress:{...first,operationId:'two',generation:6,phase:'complete',outcome:'success'},blocked:false});
  expect(banner.textContent).toContain('发布成功');
  view.clear();
  expect(banner.textContent).toBe('');
  expect(banner.classList.contains('hidden')).toBe(true);
});

it('accepts the same completed operation after a Web restart or loss of operator visibility',()=>{
  const banner=document.createElement('section');
  const view=createMaintenanceProgress(banner);
  const terminal={generation:9,phase:'complete',outcome:'success',elapsedMs:3000,phaseElapsedMs:0,stale:false};
  const status=(projection:string,operationId:string)=>({projection,blocked:false,progress:{...terminal,operationId}});
  expect(view.update({...status('operator','private-operation'),history:[]})).toBe(true);
  expect(banner.querySelector('details')).not.toBeNull();
  expect(view.update(status('ordinary','opaque1'))).toBe(true);
  expect(banner.textContent).not.toContain('private-operation');
  expect(banner.querySelector('details')).toBeNull();
  expect(view.update(status('new-process','opaque2'))).toBe(true);
  expect(view.update(status('new-process','conflicting-alias'))).toBe(false);
  expect(view.update({projection:'yet-another',progress:{...terminal,operationId:'older',generation:8}})).toBe(false);
  expect(banner.textContent).toContain('发布成功');
});
