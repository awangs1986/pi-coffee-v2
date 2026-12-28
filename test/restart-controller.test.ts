import {expect,it,vi} from 'vitest';
import {createRestartController} from '../public/restart.js';
it('requires confirmation and never resubmits a restart while restoring its receipt',async()=>{
 const values=new Map(),storage={getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>values.set(k,v),removeItem:(k:string)=>values.delete(k)};
 let accepted=false,posts=0;const notices:string[]=[];
 const request=vi.fn(async(_path:string,options?:RequestInit)=>{if(options?.method==='POST'){posts++;accepted=true;return Response.json({operation:{id:'id',phase:'scheduled'}},{status:202});}return Response.json({available:true,busy:false,operation:accepted?{id:'id',phase:'succeeded'}:null});});
 const cancelled=createRestartController({request,storage,confirm:()=>false,notify:(text:string)=>notices.push(text),newId:()=> 'id',wait:async()=>{}});
 expect(cancelled.handle('/restart')).toBe(true);await cancelled.settled();expect(posts).toBe(0);
 const controller=createRestartController({request,storage,confirm:()=>true,notify:(text:string)=>notices.push(text),newId:()=> 'id',wait:async()=>{}});
 expect(controller.handle('/restart extra')).toBe(true);expect(posts).toBe(0);
 expect(controller.handle('/restart')).toBe(true);expect(controller.handle('/restart')).toBe(true);await controller.settled();
 expect(posts).toBe(1);expect(notices).toContain('Web 和 Host 已重启，健康检查通过');expect(values.size).toBe(0);
 values.set('coffee-maintenance-restart','id');await controller.restore();expect(posts).toBe(1);expect(values.size).toBe(0);
 expect(controller.handle('explain /restart')).toBe(false);
});
it('keeps the operation ID for a new login instead of repeatedly treating 401 as a restart outage',async()=>{
 const values=new Map([['coffee-maintenance-restart','id']]),notices:string[]=[];
 const storage={getItem:(k:string)=>values.get(k)??null,removeItem:(k:string)=>values.delete(k),setItem:(k:string,v:string)=>values.set(k,v)};
 const request=vi.fn(async()=>Response.json({error:'Login required'},{status:401}));
 const controller=createRestartController({request,storage,notify:(text:string)=>notices.push(text),wait:async()=>{throw Error('Must not poll again before login');}});
 await controller.restore();expect(request).toHaveBeenCalledTimes(1);expect(values.get('coffee-maintenance-restart')).toBe('id');expect(notices[0]).toContain('重新登录');
});
it('submits on LAN HTTP where crypto.randomUUID is unavailable',async()=>{
 const getRandomValues=globalThis.crypto.getRandomValues.bind(globalThis.crypto);vi.stubGlobal('crypto',{getRandomValues});
 try{
  let body:{id:string;confirmed:boolean}|undefined;
  const request=async(_path:string,options?:RequestInit)=>{if(options?.method==='POST'){body=JSON.parse(String(options.body));return Response.json({operation:{id:body!.id,phase:'scheduled'}},{status:202});}return Response.json({available:true,busy:false,operation:body?{id:body.id,phase:'succeeded'}:null});};
  const controller=createRestartController({request,storage:{getItem:()=>null,setItem:()=>{},removeItem:()=>{}},confirm:()=>true,notify:()=>{},wait:async()=>{}});
  controller.handle('/restart');await controller.settled();expect(body).toMatchObject({confirmed:true,id:expect.stringMatching(/^[0-9a-f-]{36}$/)});
 }finally{vi.unstubAllGlobals();}
});

it('shares one operation between the menu and slash command without consuming the draft',async()=>{
 const notify=vi.fn(),accepted=vi.fn(),confirm=vi.fn(()=>true);
 const calls:string[]=[];
 const request=vi.fn(async(url:string,init:RequestInit)=>{
  calls.push((init.method||'GET')+' '+url);
  if(init.method==='POST'){
   expect(new Headers(init.headers).get('x-coffee-expected-scope')).toBe('gitea-17');
   expect(JSON.parse(String(init.body))).toEqual({id:'one',confirmed:true});
   return Response.json({operation:{id:'one',phase:'scheduled'}},{status:202});
  }
  return Response.json({available:true,busy:false,operation:url.endsWith('?id=one')?{id:'one',phase:'failed'}:null});
 });
 const controller=createRestartController({notify,accepted,scope:()=> 'gitea-17',confirm,request,newId:()=> 'one'});
 controller.fromMenu();controller.handle('/restart');controller.fromMenu();await controller.settled();
 expect(confirm).toHaveBeenCalledOnce();expect(confirm).toHaveBeenCalledWith(expect.stringContaining('所有账号'));
 expect(calls).toEqual(['GET /api/restart','POST /api/restart','GET /api/restart?id=one']);
 expect(accepted).not.toHaveBeenCalled();
 expect(notify).toHaveBeenCalledWith(expect.stringContaining('已提交'));
 expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('重启未完成'));
});
it.each([403,503])('does not prompt or send for a rejected menu preflight (%i)',async status=>{
 const notify=vi.fn(),confirm=vi.fn(()=>true),request=vi.fn(async()=>Response.json({error:'restart_forbidden'},{status}));
 const controller=createRestartController({notify,confirm,request});
 controller.fromMenu();await controller.settled();
 expect(request).toHaveBeenCalledOnce();expect(confirm).not.toHaveBeenCalled();expect(notify).toHaveBeenCalled();
});
it('rechecks the tab account after confirmation before issuing any restart',async()=>{
 let user='a';
 const request=vi.fn(async()=>Response.json({available:true,busy:false}));
 const controller=createRestartController({scope:()=>user,request,notify:vi.fn(),confirm:()=>{user='b';return true;}});
 controller.fromMenu();await controller.settled();expect(request).toHaveBeenCalledOnce();
});
it.each(['lost response','wrong operation','proxy error'])('checks the original receipt after %s without another POST',async mode=>{
 const notify=vi.fn(),accepted=vi.fn(),calls:string[]=[];
 const request=async(url:string,init:RequestInit)=>{
  calls.push((init.method||'GET')+' '+url);
  if(init.method==='POST'){
   if(mode==='lost response')throw new TypeError('disconnected');
   if(mode==='wrong operation')return Response.json({operation:{id:'other',phase:'succeeded'}},{status:202});
   return new Response('failed',{status:502});
  }
  return Response.json({available:true,busy:false,operation:url.endsWith('?id=one')?{id:'one',phase:'succeeded'}:null});
 };
 const controller=createRestartController({request,notify,accepted,confirm:()=>true,newId:()=> 'one'});
 controller.handle('/restart');await controller.settled();
 expect(calls).toEqual(['GET /api/restart','POST /api/restart','GET /api/restart?id=one']);
 expect(accepted).not.toHaveBeenCalled();
 expect(notify).toHaveBeenCalledWith(expect.stringContaining('结果未知'));
 expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('健康检查通过'));
});
it('only follows an existing job when an operator returns to the restart menu',async()=>{
 const confirm=vi.fn(),notify=vi.fn(),calls:string[]=[];
 const request=async(url:string,init:RequestInit)=>{
  calls.push((init.method||'GET')+' '+url);
  return Response.json({available:true,busy:!url.includes('?'),operation:{id:'old-job',phase:url.includes('?')?'succeeded':'running'}});
 };
 const controller=createRestartController({request,notify,confirm});
 controller.fromMenu();await controller.settled();
 expect(confirm).not.toHaveBeenCalled();
 expect(calls).toEqual(['GET /api/restart','GET /api/restart?id=old-job']);
 expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('健康检查通过'));
});
it('does not submit another restart after an inconclusive read of the original operation',async()=>{
 let reads=0;const calls:string[]=[];
 const request=async(url:string,init:RequestInit)=>{
  calls.push((init.method||'GET')+' '+url);
  if(init.method==='POST')throw Error('connection closed');
  if(url.includes('?'))return Response.json({available:true,busy:false,operation:++reads===1?null:{id:'one',phase:'failed'}});
  return Response.json({available:true,busy:false,operation:null});
 };
 const controller=createRestartController({request,notify:vi.fn(),confirm:()=>true,newId:()=> 'one'});
 controller.fromMenu();await controller.settled();
 controller.handle('/restart');await controller.settled();
 expect(calls).toEqual(['GET /api/restart','POST /api/restart','GET /api/restart?id=one','GET /api/restart?id=one']);
});
