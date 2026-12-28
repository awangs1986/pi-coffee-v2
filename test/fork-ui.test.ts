// @vitest-environment jsdom
import {readFileSync} from 'node:fs';import {it,expect,vi,afterEach} from 'vitest';import {initForkControls} from '../public/fork.js';
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
it.each([true,false])('offers native and Handoff modes and opens an independent task (native UUID available: %s)',async nativeUuid=>{
 if(!nativeUuid)vi.stubGlobal('crypto',{getRandomValues:crypto.getRandomValues.bind(crypto)});
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};
 const tasks:any[]=[{id:'source',engine:'pi',workspaceKind:'project'}],requests:any[]=[];const complete=vi.fn();
 const controls=initForkControls({task:id=>tasks.find(t=>t.id===id),modes:()=>['native','handoff'],request:async value=>{requests.push(value);tasks.push({id:value.targetId,fork:{status:'preparing'}});return {};},refresh:async()=>{},changed:()=>{},complete,selection:()=>1,toast:()=>{}});
 controls.open({id:'source',name:'Original'});expect(document.getElementById('fork-dialog')!.hasAttribute('open')).toBe(true);
 (document.querySelector('input[name="fork-mode"][value="handoff"]') as HTMLInputElement).click();expect(document.getElementById('fork-warning')!.hidden).toBe(false);
 document.getElementById('fork-confirm')!.click();await new Promise(r=>setTimeout(r,0));expect(requests[0]).toMatchObject({action:'fork',id:'source',mode:'handoff',acceptDrift:true});expect(controls.busy('source')).toBe(true);
 tasks.at(-1).fork.status='completed';controls.sync();expect(complete).toHaveBeenCalledWith(requests[0].targetId,1);expect(controls.busy('source')).toBe(false);
});
it('retains an uncertain operation and retries its original ID instead of charging for a second Fork',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');HTMLDialogElement.prototype.showModal=function(){};HTMLDialogElement.prototype.close=function(){};
 const requests:any[]=[];let offline=true;const tasks:any[]=[{id:'source',engine:'codex'}];
 const controls=initForkControls({task:id=>tasks.find(t=>t.id===id),modes:()=>['native','handoff'],request:async value=>{requests.push(value);if(offline)throw Error('Failed to fetch');tasks.push({id:value.targetId,fork:{status:'completed'}});},refresh:async()=>{if(offline)throw Error('offline');},changed:()=>{},complete:()=>{},selection:()=>1,toast:()=>{}});
 controls.open({id:'source'});document.getElementById('fork-confirm')!.click();await new Promise(r=>setTimeout(r,0));expect(controls.busy('source')).toBe(true);
 offline=false;document.getElementById('fork-confirm')!.click();await new Promise(r=>setTimeout(r,0));expect(requests).toHaveLength(2);expect(requests[1]).toEqual(requests[0]);expect(controls.busy('source')).toBe(false);
});

it('shows durable failure after reopening the dialog without creating or retrying a Fork',()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');HTMLDialogElement.prototype.showModal=function(){};
 const request=vi.fn();const controls=initForkControls({task:()=>({engine:'codex',forking:{status:'failed',error:'Workspace Git request exceeds its resource budget'}}),modes:()=>['native','handoff'],request,refresh:async()=>{},changed:()=>{},complete:()=>{},selection:()=>1,toast:()=>{}});
 controls.open({id:'source'});expect(document.getElementById('fork-status')!.textContent).toContain('Workspace Git request exceeds its resource budget');expect(controls.busy('source')).toBe(false);expect(request).not.toHaveBeenCalled();
});
it('keeps a durable operation across dialog reload and offers only Host-authorized resume',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');HTMLDialogElement.prototype.showModal=function(){};HTMLDialogElement.prototype.close=function(){};
 const calls:any[]=[];const saved=new Map<string,string>();const storage={getItem:(key:string)=>saved.get(key)??null,setItem:(key:string,value:string)=>saved.set(key,value),removeItem:(key:string)=>saved.delete(key)};
 const options={task:()=>({id:'source',engine:'codex'}),modes:()=>['handoff'],durable:()=>true,scope:()=> 'alice',storage,request:async value=>{calls.push(value);return {operationId:value.operationId,targetTaskId:value.targetTaskId,status:'failed',phase:'seed',revision:8,error:'seed failed',allowedActions:['resume']};},refresh:async()=>{},changed:()=>{},complete:()=>{},selection:()=>1,toast:()=>{}};
 const first=initForkControls(options);first.open({id:'source'});document.getElementById('fork-confirm')!.click();await new Promise(r=>setTimeout(r,0));
 expect(calls[0].action).toBe('preparation_start');expect(document.getElementById('fork-resume')!.hidden).toBe(false);
 const original=calls[0].operationId;
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');const second=initForkControls(options);second.open({id:'source'});await new Promise(r=>setTimeout(r,0));
 expect(calls.at(-1)).toMatchObject({action:'preparation_get',operationId:original});
 expect(calls.filter(c=>c.action==='preparation_start')).toHaveLength(1);
});
it('allows an explicit new Fork after a definite failure while retaining the failed operation until that click',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');HTMLDialogElement.prototype.showModal=function(){};HTMLDialogElement.prototype.close=function(){};
 const calls:any[]=[];const controls=initForkControls({task:()=>({id:'source',engine:'codex'}),modes:()=>['handoff'],durable:()=>true,scope:()=> 'retry-test',storage:null,request:async input=>{calls.push(input);return {operationId:input.operationId,status:'failed',phase:'source-snapshot',allowedActions:[],error:'Source was busy'};},refresh:async()=>{},changed:()=>{},complete:()=>{},selection:()=>1,toast:()=>{}});
 controls.open({id:'source'});document.getElementById('fork-confirm')!.click();await new Promise(resolve=>setTimeout(resolve,0));expect(calls).toHaveLength(1);
 document.getElementById('fork-confirm')!.click();await new Promise(resolve=>setTimeout(resolve,0));expect(calls).toHaveLength(2);expect(calls[1].operationId).not.toBe(calls[0].operationId);
});

function durableFixture(request:(value:any)=>Promise<any>,overrides:{scope?:()=>string;task?:(id:string)=>any;refresh?:()=>Promise<void>}={}){
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
 HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};
 const saved=new Map<string,string>();
 const storage={getItem:(key:string)=>saved.get(key)??null,setItem:(key:string,value:string)=>saved.set(key,value),removeItem:(key:string)=>saved.delete(key)};
 const options={task:(id:string)=>({id,engine:'codex'}),modes:()=>['native','handoff'],request,storage,durable:()=>true,scope:()=> 'alice',refresh:async()=>{},changed:vi.fn(),complete:vi.fn(),selection:()=>1,toast:vi.fn(),...overrides};
 return {options,saved,controls:initForkControls(options),button:(id:string)=>document.getElementById('fork-'+id) as HTMLButtonElement};
}

it.each(['failed','cancelled'])('unlocks source and other conversations after %s without replay or losing the failure message',async status=>{
 const error='Native Fork history page exceeds its 32 MiB read budget; original history is retained';
 const request=vi.fn(async input=>({status,operationId:input.operationId,phase:'cleanup',allowedActions:[],error}));
 const {controls,button,options}=durableFixture(request);
 controls.open({id:'source'});button('confirm').click();await new Promise(resolve=>setTimeout(resolve,0));
 expect(button('status').textContent).toBe(error);
 expect(controls.busy('source')).toBe(false);
 button('cancel').click();controls.open({id:'other'});expect(button('dialog').hasAttribute('open')).toBe(true);
 expect(button('status').textContent).toBe('');expect(button('confirm').disabled).toBe(false);
 expect(options.complete).not.toHaveBeenCalled();expect(request).toHaveBeenCalledTimes(1);
});

it('can reopen a running preparation and stop only that revision, then waits for confirmed cancellation',async()=>{
 vi.useFakeTimers();const calls:any[]=[];
 const {controls,button}=durableFixture(async input=>{
  calls.push(input);
  return {operationId:input.operationId,status:input.action==='preparation_get'?'cancelled':'running',revision:7,phase:'source-snapshot',allowedActions:input.action==='preparation_start'?['cancel']:[]};
 });
 controls.open({id:'source'});button('confirm').click();await vi.advanceTimersByTimeAsync(0);
 button('cancel').click();expect(controls.busy('source')).toBe(true);expect(controls.recoverable('source')).toBe(true);
 controls.open({id:'source'});button('stop').click();await vi.advanceTimersByTimeAsync(0);
 expect(controls.busy('source')).toBe(true);
 await vi.advanceTimersByTimeAsync(751);expect(controls.busy('source')).toBe(false);
 expect(calls.slice(1)).toEqual([{action:'preparation_cancel',operationId:calls[0].operationId,expectedRevision:7},{action:'preparation_get',operationId:calls[0].operationId}]);
});

it('keeps a Host-quarantined operation locked and queryable, even when the dialog closes',async()=>{
 const request=vi.fn(async input=>({operationId:input.operationId,status:'uncertain',revision:7,phase:'cleanup',allowedActions:[]}));
 const {controls,button}=durableFixture(request);
 controls.open({id:'source'});button('confirm').click();await new Promise(resolve=>setTimeout(resolve,0));
 expect(controls.busy('source')).toBe(true);expect(controls.recoverable('source')).toBe(true);
 button('cancel').click();controls.open({id:'source'});await new Promise(resolve=>setTimeout(resolve,0));
 expect(button('confirm').disabled).toBe(true);
 expect(request.mock.calls.map(([input])=>input.action)).toEqual(['preparation_start','preparation_get']);
});

it('releases a rejected initial start but keeps a rejected lookup after a lost reply on its original ID',async()=>{
 const rejected=()=>Object.assign(Error('busy'),{status:409});
 const request=vi.fn(async (input:any)=>{throw rejected();});
 const {controls,button}=durableFixture(request);
 controls.open({id:'source'});button('confirm').click();await new Promise(resolve=>setTimeout(resolve,0));
 expect(controls.busy('source')).toBe(false);
 request.mockRejectedValueOnce(Error('lost reply'));
 button('confirm').click();await new Promise(resolve=>setTimeout(resolve,0));
 expect(controls.busy('source')).toBe(true);
 expect(request.mock.calls[2][0]).toEqual({action:'preparation_get',operationId:request.mock.calls[1][0].operationId});
 expect(request.mock.calls[1][0].operationId).not.toBe(request.mock.calls[0][0].operationId);
});

it('recovers a legacy pending receipt for its own task without blocking a different task',async()=>{
 const request=vi.fn(async input=>({operationId:input.operationId,status:'failed',phase:'cleanup',allowedActions:[]}));
 const {saved,button,controls}=durableFixture(request);
 saved.set('coffee.pending-fork.alice',JSON.stringify({durable:true,scope:'alice',sourceId:'source',targetId:'prior',mode:'native',selection:1}));
 controls.open({id:'other'});expect(button('confirm').disabled).toBe(false);expect(request).not.toHaveBeenCalled();
 button('cancel').click();controls.open({id:'source'});await new Promise(resolve=>setTimeout(resolve,0));
 expect(request).toHaveBeenCalledTimes(1);expect(request.mock.calls[0][0]).toEqual({action:'preparation_get',operationId:'prior'});
 expect(saved.has('coffee.pending-fork.alice')).toBe(false);expect(controls.busy('source')).toBe(false);
});

function snapshot(id:string,status:string,revision:number,patch:Record<string,unknown>={}){
 return {operationId:id,targetTaskId:id,sourceId:'source',kind:'native-fork',status,revision,phase:'source-snapshot',allowedActions:[],...patch};
}

it.each(['quarantined','lost'])('holds only the %s source when another conversation starts a Fork',async state=>{
 vi.useFakeTimers();
 let original='';
 const request=vi.fn(async input=>{
  if(input.sourceId==='other')return snapshot(input.operationId,'completed',4,{sourceId:'other'});
  if(input.action==='preparation_start')original=input.operationId;
  if(state==='lost')throw Error('offline');
  return snapshot(original,'uncertain',3,{phase:'cleanup'});
 });
 const {controls,button,options}=durableFixture(request);
 options.storage.setItem=()=>{throw Error('storage unavailable');};
 controls.open({id:'source'});button('confirm').click();await vi.advanceTimersByTimeAsync(0);
 button('cancel').click();controls.open({id:'other'});
 expect(controls.busy('source')).toBe(true);expect(controls.recoverable('source')).toBe(true);
 expect(controls.busy('other')).toBe(false);expect(button('confirm').disabled).toBe(false);
 button('confirm').click();await vi.advanceTimersByTimeAsync(0);
 expect(options.complete).toHaveBeenCalledTimes(1);expect(options.complete.mock.calls[0][0]).not.toBe(original);
 controls.open({id:'source'});await vi.advanceTimersByTimeAsync(0);
 expect(controls.busy('source')).toBe(true);
 expect(request.mock.calls.at(-1)?.[0]).toEqual({action:'preparation_get',operationId:original});
 expect(request.mock.calls.filter(([input])=>input.action==='preparation_start').map(([input])=>input.sourceId)).toEqual(['source','other']);
});

it('keeps a cross-tab resume locked when the target and operation IDs match the old failure',async()=>{
 vi.useFakeTimers();
 let target='',revision=0,lookups=0;
 const request=vi.fn(async input=>{
  if(input.action==='preparation_start')target=input.operationId;
  if(input.action==='preparation_get'&&++lookups>1)return snapshot(target,'running',9,{allowedActions:['cancel']});
  if(input.action==='preparation_cancel')return snapshot(target,'cancelled',10);
  return snapshot(target,'failed',8,{allowedActions:['resume']});
 });
 const {controls,button}=durableFixture(request,{task:id=>id==='source'
  ?{id,engine:'codex',forking:revision?{targetId:target,operationId:target,mode:'native',status:'preparing',revision}:undefined}
  :{id,preparationId:target,fork:{sourceId:'source',mode:'native',status:'preparing'}}});
 controls.open({id:'source'});button('confirm').click();await vi.advanceTimersByTimeAsync(0);
 revision=8;controls.sync();expect(controls.busy('source')).toBe(false);
 revision=9;controls.sync();expect(controls.busy('source')).toBe(true);
 expect(button('resume').hidden).toBe(true);
 button('resume').click();expect(request).toHaveBeenCalledTimes(1);
 button('cancel').click();controls.open({id:'source'});await vi.advanceTimersByTimeAsync(0);
 expect(controls.busy('source')).toBe(true);expect(button('resume').hidden).toBe(true);
 button('confirm').click();await vi.advanceTimersByTimeAsync(0);
 expect(button('stop').hidden).toBe(false);button('stop').click();await vi.advanceTimersByTimeAsync(0);
 expect(request.mock.calls.at(-1)?.[0]).toEqual({action:'preparation_cancel',operationId:target,expectedRevision:9});
 expect(controls.busy('source')).toBe(false);
});

it.each(['failed','cancelled','completed'])('uses the exact %s receipt to override a stale preparing source, never another target',async status=>{
 vi.useFakeTimers();
 let forking:any;
 const request=vi.fn(async input=>{
  forking={targetId:input.operationId,mode:'native',status:'preparing'};
  return snapshot(input.operationId,status,7);
 });
 const {controls,button,options}=durableFixture(request,{task:id=>({id,engine:'codex',forking:id==='source'?forking:undefined}),refresh:async()=>{throw Error('stale workspace');}});
 controls.open({id:'source'});button('confirm').click();await vi.advanceTimersByTimeAsync(0);
 expect(controls.busy('source')).toBe(false);
 expect(options.complete).toHaveBeenCalledTimes(status==='completed'?1:0);
 forking.mode='handoff';expect(controls.busy('source')).toBe(true);
 forking.mode='native';forking.targetId='another';expect(controls.busy('source')).toBe(true);
 button('confirm').click();expect(request).toHaveBeenCalledTimes(1);
});

it('ignores a late polling result after a terminal cancellation and keeps the source unlocked',async()=>{
 vi.useFakeTimers();
 let finish!:(value:any)=>void;
 const request=vi.fn(async input=>{
  if(input.action==='preparation_get')return new Promise(resolve=>{finish=resolve;});
  if(input.action==='preparation_cancel')return snapshot(input.operationId,'cancelled',9,{error:'已确认停止'});
  return snapshot(input.operationId,'running',8,{allowedActions:['cancel']});
 });
 const {controls,button,options}=durableFixture(request);
 controls.open({id:'source'});button('confirm').click();await vi.advanceTimersByTimeAsync(751);
 button('stop').click();await vi.advanceTimersByTimeAsync(0);
 expect(controls.busy('source')).toBe(false);
 expect(button('confirm').disabled).toBe(false);
 const id=request.mock.calls[0][0].operationId;
 expect(request.mock.calls[2][0]).toEqual({action:'preparation_cancel',operationId:id,expectedRevision:8});
 finish(snapshot(id,'completed',8));await vi.advanceTimersByTimeAsync(1000);
 expect(options.complete).not.toHaveBeenCalled();expect(controls.busy('source')).toBe(false);
 expect(button('status').textContent).toBe('已确认停止');expect(request).toHaveBeenCalledTimes(3);
});

it('locks immediately during resume and ignores an older failed snapshot until the resumed revision completes',async()=>{
 vi.useFakeTimers();
 let resume!:(value:any)=>void,lookups=0;
 const request=vi.fn(async input=>{
  if(input.action==='preparation_resume')return new Promise(resolve=>{resume=resolve;});
  if(input.action==='preparation_get'&&++lookups===2)return snapshot(input.operationId,'completed',10);
  return snapshot(input.operationId,'failed',8,{allowedActions:['resume']});
 });
 const {controls,button,options}=durableFixture(request);
 controls.open({id:'source'});button('confirm').click();await vi.advanceTimersByTimeAsync(0);
 expect(controls.busy('source')).toBe(false);
 button('resume').click();expect(controls.busy('source')).toBe(true);
 const id=request.mock.calls[0][0].operationId;
 resume(snapshot(id,'running',9));await vi.advanceTimersByTimeAsync(751);
 expect(controls.busy('source')).toBe(true);expect(button('resume').hidden).toBe(true);
 await vi.advanceTimersByTimeAsync(751);
 expect(controls.busy('source')).toBe(false);expect(options.complete).toHaveBeenCalledWith(id,1);
 expect(request.mock.calls.map(([input])=>input.action)).toEqual(['preparation_start','preparation_resume','preparation_get','preparation_get']);
});

it('always queries the same identity after losing start and lookup responses, including manual confirmation and reopen',async()=>{
 vi.useFakeTimers();
 const calls:any[]=[];
 const {controls,button}=durableFixture(async input=>{
  calls.push(input);
  if(calls.length<4)throw Error('offline');
  return snapshot(input.operationId,'cancelled',3);
 });
 controls.open({id:'source'});button('confirm').click();await vi.advanceTimersByTimeAsync(0);
 expect(controls.busy('source')).toBe(true);
 button('confirm').click();await vi.advanceTimersByTimeAsync(0);expect(controls.busy('source')).toBe(true);
 button('cancel').click();controls.open({id:'source'});await vi.advanceTimersByTimeAsync(0);
 expect(controls.busy('source')).toBe(false);
 expect(calls.slice(1)).toEqual(Array(3).fill({action:'preparation_get',operationId:calls[0].operationId}));
});

it.each([{operationId:'foreign'},{targetTaskId:'foreign'},{sourceId:'foreign'},{kind:'handoff-fork'},{task:{id:'foreign'}},{scope:'bob'}])('does not adopt a mismatched terminal receipt %o',async mismatch=>{
 vi.useFakeTimers();
 const request=vi.fn(async input=>snapshot(input.operationId,'completed',7,mismatch));
 const {controls,options,button}=durableFixture(request);
 controls.open({id:'source'});button('confirm').click();await vi.advanceTimersByTimeAsync(0);
 expect(controls.busy('source')).toBe(true);expect(options.complete).not.toHaveBeenCalled();
 expect(button('status').textContent).toContain('回执与当前操作不一致');
 expect(request.mock.calls.map(([input])=>input.action)).toEqual(['preparation_start','preparation_get']);
});

it('isolates a new user on the same source from an old pending request, callbacks and stored receipts',async()=>{
 vi.useFakeTimers();
 let actor='alice',finish!:(value:any)=>void;
 const request=vi.fn(async input=>{
  if(actor==='alice')return new Promise(resolve=>{finish=resolve;});
  return snapshot(input.operationId,'failed',4,{error:'Bob failure'});
 });
 const {controls,options,button,saved}=durableFixture(request,{scope:()=>actor});
 controls.open({id:'source'});button('confirm').click();await vi.advanceTimersByTimeAsync(0);
 actor='bob';controls.sync();
 expect(controls.busy('source')).toBe(false);expect(controls.recoverable('source')).toBe(false);
 controls.open({id:'source'});button('confirm').click();await vi.advanceTimersByTimeAsync(0);
 finish(snapshot(request.mock.calls[0][0].operationId,'completed',3));await vi.advanceTimersByTimeAsync(0);
 expect(button('status').textContent).toBe('Bob failure');expect(options.complete).not.toHaveBeenCalled();
 expect(saved.has('coffee.fork-receipt.bob.source')).toBe(true);expect(saved.has('coffee.fork-receipt.alice.source')).toBe(true);
 expect(request.mock.calls[1][0].operationId).not.toBe(request.mock.calls[0][0].operationId);
});

it('reopens an owned server projection from another tab and cancels by preparation ID, not task ID',async()=>{
 vi.useFakeTimers();
 const request=vi.fn(async input=>input.action==='preparation_get'
  ?snapshot('receipt','running',7,{targetTaskId:'target',allowedActions:['cancel']})
  :snapshot('receipt','cancelled',8,{targetTaskId:'target'}));
 const {controls,button}=durableFixture(request,{task:id=>id==='source'
  ?{id,engine:'codex',forking:{targetId:'target',mode:'native',status:'preparing'}}
  :{id,engine:'codex',preparationId:'receipt',fork:{sourceId:'source',mode:'native',status:'preparing'}}});
 expect(controls.busy('source')).toBe(true);expect(controls.recoverable('source')).toBe(true);
 controls.open({id:'source'});await vi.advanceTimersByTimeAsync(0);button('stop').click();await vi.advanceTimersByTimeAsync(0);
 expect(request.mock.calls.map(([input])=>input)).toEqual([{action:'preparation_get',operationId:'receipt'},{action:'preparation_cancel',operationId:'receipt',expectedRevision:7}]);
 expect(controls.busy('source')).toBe(false);
});

it('replaces a previous failed view with the active server Fork when a different tab starts a new preparation',async()=>{
 vi.useFakeTimers();
 let active=false;
 const request=vi.fn(async input=>input.action==='preparation_start'
  ?snapshot(input.operationId,'failed',5,{allowedActions:['resume']})
  :snapshot('new-op','running',6,{targetTaskId:'new-target',allowedActions:['cancel']}));
 const {controls,button}=durableFixture(request,{task:id=>id==='source'
  ?{id,engine:'codex',forking:active?{status:'preparing',mode:'native',targetId:'new-target'}:undefined}
  :id==='new-target'?{id,preparationId:'new-op',fork:{sourceId:'source',mode:'native',status:'preparing'}}:undefined});
 controls.open({id:'source'});button('confirm').click();await vi.advanceTimersByTimeAsync(0);
 expect(button('resume').hidden).toBe(false);
 active=true;controls.sync();expect(button('resume').hidden).toBe(true);
 button('resume').click();button('cancel').click();controls.open({id:'source'});await vi.advanceTimersByTimeAsync(0);
 expect(request.mock.calls.slice(1).map(([input])=>input)).toEqual([{action:'preparation_get',operationId:'new-op'}]);
 expect(controls.busy('source')).toBe(true);expect(button('stop').hidden).toBe(false);
});
