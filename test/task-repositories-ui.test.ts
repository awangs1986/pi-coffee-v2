// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {afterEach,expect,it,vi} from 'vitest';
import {createDialogManager} from '../public/dialogs.js';
import {initTaskRepositories,repositoryRequest} from '../public/task-repositories.js';

const click=(selector:string)=>document.querySelector<HTMLButtonElement>(selector)!.click();
const tick=()=>new Promise<void>(resolve=>setTimeout(resolve,0));
afterEach(()=>vi.restoreAllMocks());
function setup(){
 document.documentElement.innerHTML=readFileSync('public/index.html','utf8');
 const task={id:'work',projectId:'a',engine:'pi',workspaceKind:'project',taskRoot:'/tasks/work',repositoryRevision:4};
 const projects=[{id:'a',name:'a/app',forge:'github',webUrl:'https://github.com/a/app',branch:'main'},{id:'b',name:'team/lib',forge:'gitea',webUrl:'https://gitea.example.org/team/lib',branch:'trunk'},{id:'c',name:'z/core',forge:'github',webUrl:'https://github.com/z/core',branch:'main'}];
 const context={task,epoch:1,user:'owner',projects,enabled:true,blocked:'',forges:{github:true,gitea:true}};
 const view={revision:4,activeKey:'primary',items:[
   {key:'primary',projectId:'a',branch:'coffee/test',baseBranch:'main',cwd:'/workspace',active:true,dirty:true,state:'ahead'},
   {key:'second',projectId:'b',branch:'coffee/lib',baseBranch:'trunk',cwd:'/repositories/a',active:false,dirty:false,state:'synced'}
 ]};
 const request=vi.fn(async(data:any):Promise<any>=>data.action==='branches'?['main','feature/preview']:data.action==='task_repositories'?view:{...view,revision:5});
 const confirm=vi.fn(async(_value:any)=>true),refresh=vi.fn(async()=>{}),pick=vi.fn(),busy=vi.fn(),copy=vi.fn(async()=>true),diff=vi.fn();
 const menu=initTaskRepositories({context:()=>context,request,confirm,refresh,pick,copy,diff,busy,toast:vi.fn(),dialogs:createDialogManager(document.getElementById('app'),document.getElementById('prompt'))});
 menu.sync();click('#task-repositories-trigger');
 return {menu,context,request,confirm,refresh,pick,busy,copy,diff,view};
}
it('keeps the forge link and renders the complete active checkout and recent checkouts',async()=>{
 const f=setup();await tick();
 const panel=document.getElementById('task-repositories')!;
 expect(panel.textContent).toContain('GitHub');expect(panel.textContent).toContain('a/app');
 expect(panel.textContent).toContain('team/lib');expect(panel.textContent).toContain('待推送');
 click('[data-repo-action=copy-url]');expect(f.copy).toHaveBeenCalledWith('https://github.com/a/app');
 click('[data-repo-action=diff]');expect(f.diff).toHaveBeenCalledTimes(1);
 expect(panel.classList.contains('hidden')).toBe(true);
});
it('confirms keeping uncommitted files and uses only the checkout identity when returning to it',async()=>{
 const f=setup();await tick();click('[data-checkout=second]');await tick();
 expect(f.confirm.mock.calls[0][0].text).toContain('未提交');
 expect(f.request.mock.calls[1][0]).toEqual({action:'task_repository_change',id:'work',operation:'switch',key:'second',expectedRevision:4});
 expect(f.refresh).toHaveBeenCalledTimes(1);
});
it('adds a registered collaborator without switching project or submitting a path',async()=>{
 const f=setup();await tick();click('[data-repo-action=add]');click('[data-project-id=c]');await tick();
 expect(f.request.mock.calls.at(-1)![0]).toEqual({action:'task_repository_change',id:'work',operation:'add',projectId:'c',expectedRevision:4});
});
it('selects an explicitly named branch while preserving revision and task',async()=>{
 const f=setup();await tick();click('[data-repo-action=branch]');await tick();click('[data-branch="feature/preview"]');await tick();
 expect(f.request.mock.calls.at(-1)![0]).toEqual({action:'task_repository_change',id:'work',operation:'branch',branch:'feature/preview',expectedRevision:4});
});
it('does not mutate if the task changes or a queue arrives during confirmation',async()=>{
 const f=setup();await tick();f.confirm.mockImplementationOnce(async()=>{f.context.blocked='仍有待发消息';return true});
 click('[data-checkout=second]');await tick();expect(f.request).toHaveBeenCalledTimes(1);
 f.context.blocked='';f.menu.sync();f.confirm.mockImplementationOnce(async()=>{f.context.epoch++;return true});
 click('[data-checkout=second]');await tick();expect(f.request).toHaveBeenCalledTimes(1);
});
it('never reuses a picker result after an account change',async()=>{
 const f=setup();await tick();click('[data-repo-action=switch]');click('[data-forge-picker=github]');
 expect(f.pick).toHaveBeenCalledOnce();f.context.user='different';f.pick.mock.calls[0][1]('c');await tick();
 expect(f.request).toHaveBeenCalledTimes(1);
});
it('leaves focus and Escape to the native GitHub account dialog over the task repository panel',async()=>{
 const f=setup();await tick();click('[data-repo-action=switch]');click('[data-forge-picker=github]');
 const accounts=document.getElementById('github-accounts-dialog') as HTMLDialogElement;
 accounts.open=true;
 const close=document.getElementById('github-accounts-close')!;close.focus();
 expect(document.activeElement).toBe(close);
 const escape=new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true});close.dispatchEvent(escape);
 expect(escape.defaultPrevented).toBe(false);
 expect(document.getElementById('task-repositories')!.classList.contains('hidden')).toBe(false);
 expect(f.request).toHaveBeenCalledTimes(1);
 accounts.open=false;f.menu.close();
});
it('guards a delayed diff and subsequent checkpoint against a changed binding',async()=>{
 let revision=3;
 const send=vi.fn(async()=>{revision++;return {}});
 const scope=repositoryRequest(()=>({id:'work',user:'one',epoch:2,revision}),send);
 await expect(scope.call({action:'changes'})).rejects.toThrow(/已切换/);
 await expect(scope.call({action:'checkpoint',paths:['readme']})).rejects.toThrow(/已切换/);
 expect(send).toHaveBeenCalledTimes(1);
 expect(send.mock.calls[0][0]).toMatchObject({id:'work',expectedRevision:3});
});
it('ignores a late result after reset even when the next login selects a task with the same ID',async()=>{
 const f=setup();await tick();
 let finish!:(reply:any)=>void;
 f.request.mockImplementationOnce(async()=>new Promise(resolve=>{finish=resolve;}));
 click('[data-checkout=second]');await tick();
 expect(f.busy).toHaveBeenCalledWith('work');
 f.context.user='another';f.menu.resetOwner();
 finish({revision:5});await tick();
 expect(f.refresh).not.toHaveBeenCalled();
 expect(f.busy).toHaveBeenCalledTimes(1);
});
