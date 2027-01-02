// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {afterEach,expect,it,vi} from 'vitest';
afterEach(()=>{
 vi.clearAllTimers();vi.useRealTimers();vi.unstubAllGlobals();
 history.replaceState(null,'','/');localStorage.clear();sessionStorage.clear();vi.resetModules();
});

it('recovers a pending desktop stop without an event, ignores stale replies and clears it when changing tasks',async()=>{
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 Object.defineProperty(window,'matchMedia',{value:()=>({matches:false,addEventListener(){}}),configurable:true});
 Element.prototype.scrollTo=vi.fn();
 const task={id:'task-1',workspaceKind:'project',engine:'pi',creationState:'ready',projectId:'demo',cwd:'/fixture/work',branch:'main',createdAt:'2026-12-01',archived:false};
 sessionStorage.setItem('pi-coffee.active.v2',task.id);
 const sockets:Socket[]=[];
 class Socket {
  static OPEN=1;readyState=1;onopen?:()=>void;onmessage?:(frame:{data:string})=>void;
  constructor(){sockets.push(this);queueMicrotask(()=>this.onopen?.());}
  close(){}send(){}
  receive(value:unknown){this.onmessage?.({data:JSON.stringify(value)});}
 }
 vi.stubGlobal('WebSocket',Socket);
 const json=(body:unknown)=>({ok:true,status:200,json:async()=>body});
 const pending={revision:4,outcome:'effect_unknown',confirmed:true,display:'unconfirmed',private:'PRIVATE',
  operation:{status:'effect_unknown',phase:'dispatch',reason:'receipt_unconfirmed',effect:'unknown'}};
 const reply=(receipt:object|null)=>json({receipt,binding:'binding',conversationId:task.id,userScope:null});
 const read=vi.fn(async()=>reply(pending));
 vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
  if(url==='/api/conversations/task-1/desktop-receipt')return read();
  if(url==='/auth/me')return json({auth:false});
  if(url==='/api/engines')return json({engines:[{id:'pi',available:true,name:'Pi'}]});
  if(url==='/api/workspace'&&!init?.body)return json({projects:[{id:'demo',name:'Demo',branch:'main'}],conversations:[task],sidebar:{assignments:{},collapsed:[]},vmId:'fixture',capabilities:{chatWorkspaces:true}});
  return json({});
 }));
 vi.useFakeTimers();
 const tick=()=>vi.advanceTimersByTimeAsync(40);
 await import('../public/app.js');await tick();
 const ws=sockets.at(-1)!;
 ws.receive({type:'opened',sessionId:task.id,engine:'pi',state:{}});await tick();
 const status=document.querySelector<HTMLElement>('#desktop-receipt-status')!;
 expect(status.hidden).toBe(false);
 expect(status.textContent).toContain('桌面控制已停止');
 expect(status.textContent).toContain('上次操作结果未知');
 expect(status.textContent).toContain('显示会话归还未确认');
 expect(status.textContent).not.toContain('PRIVATE');
 expect(status.title).toContain('阶段 dispatch · 原因 receipt_unconfirmed · 效果 unknown');
 const notify=(revision:number,sessionId=task.id)=>ws.receive({type:'event',sessionId,event:{type:'desktop_stopped',revision,confirmed:true}});
 const before=read.mock.calls.length;
 notify(5,'unrelated');await tick();expect(read.mock.calls.length).toBe(before);
 read.mockResolvedValueOnce(reply({revision:5,purpose:'saved',outcome:'delivered',display:'returned',confirmed:false}));
 notify(5);await tick();
 expect(status.textContent).toContain('尚未确认桌面控制已停止');
 expect(status.textContent).toContain('输入已送达');
 expect(status.textContent).toContain('已保存的 SSH 连接');
 expect(status.textContent).not.toContain('上次操作已核验');
 expect(status.textContent).toContain('显示会话已归还');
 notify(4);await tick();expect(status.textContent).toContain('输入已送达');
 expect(document.querySelectorAll('#desktop-receipt-status')).toHaveLength(1);
 const documentReceipt={operationId:'f55b24b2-d734-4517-9128-013e111c00bc',file:'disk_verified',progress:'waiting_reopen'};
 const done={revision:6,outcome:'verified',display:'returned',confirmed:true,operation:{status:'verified'},document:documentReceipt};
 read.mockResolvedValueOnce(reply(done));
 notify(6);await tick();
 expect(status.hidden).toBe(false);
 expect(status.textContent).toContain('尚未核验重开内容');
 read.mockResolvedValueOnce(reply({...done,revision:7,document:{...documentReceipt,progress:'reopened'}}));
 notify(7);await tick();
 expect(status.hidden).toBe(false);
 expect(status.textContent).toContain('重开内容已核验');
 expect(status.textContent).not.toContain('尚未');
 expect(status.title).toContain(documentReceipt.operationId);
 read.mockResolvedValueOnce(reply({...pending,revision:8,document:{...documentReceipt,progress:'reopened'}}));
 notify(8);await tick();
 expect(status.textContent).toContain('上次操作结果未知');
 expect(status.textContent).toContain('重开内容已核验');
 read.mockResolvedValueOnce(reply(null));
 ws.receive({type:'event',sessionId:task.id,event:{type:'desktop_receipt_changed'}});await tick();
 expect(status.hidden).toBe(true);
 let finish!:(value:ReturnType<typeof reply>)=>void;
 read.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
 notify(6);await tick();
 document.querySelector<HTMLButtonElement>('#new-task')!.click();await tick();
 finish(reply({...pending,revision:6}));await tick();
 expect(status.hidden).toBe(true);
 expect(status.textContent).toBe('');
});
