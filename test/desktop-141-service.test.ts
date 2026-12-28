import {expect,it,vi} from 'vitest';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {resolveAuthorizedWindowsTurn,type ManagedProvider} from '../src/host/desktop-authority.js';
import type {DesktopBinding} from '../src/host/desktop-provider.js';
import type {RunnerManager} from '../src/host/runners.js';

const eventId='29395d0a-22bf-4b63-9792-c42d28134d16';
const context={scope:'',task:'work',engine:'codex' as const,generation:'1',workspace:'/fixture',current:async()=>true};
const base={id:'desktop-runner' as const,version:'0.13.1',capabilities:[],
 async open():Promise<never>{throw Error('unexpected desktop connection');}};

it('reads only public report fields from a still-current Work of the authenticated account',async()=>{
 const list=vi.fn(async()=>[{eventId,system:{phase:'observe',code:'not a token',operationId:'private',source:'uia'},
  notes:[{cause:'missing control',resolutionOperationId:'private',raw:'hidden'}]}]);
 const tools=new CoffeeTools({...base,reports:{list},accepts:(_scope:string,task:string)=>task!=='disabled'} as unknown as ManagedProvider);
 try{
  tools.open('fixture',{...context,scope:'@local'});
  tools.open('fixture',{...context,task:'personal',assistanceOnly:true});
  tools.open('fixture',{...context,task:'disabled'});
  const current=vi.fn(async()=>true);
  tools.open('fixture',{...context,current});
  expect(await tools.desktopReport('','invalid')).toBeUndefined();
  expect(list).not.toHaveBeenCalled();
  expect(await tools.desktopReport('',eventId.toUpperCase())).toEqual({
   eventId,system:{phase:'observe',source:'uia'},notes:[{cause:'missing control'}]});
  expect(list).toHaveBeenCalledExactlyOnceWith({scope:'@local',task:'work'},{eventId});
  current.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await tools.desktopReport('',eventId)).toBeUndefined();
  tools.withdraw('','work');
  expect(await tools.desktopReport('',eventId)).toBeUndefined();
  expect(list).toHaveBeenCalledTimes(2);
 }finally{await tools.close();}
});

function fixture(){
 let binding:DesktopBinding;
 const current=vi.fn(async()=>true);
 const run=vi.fn(async()=>({code:0,stdout:'{"complete":true,"processes":[]}',stderr:''}));
 const manager={
  root:'/fixture',desktopLimit:async()=>'control',testingRestriction:async()=>undefined,
  boundTarget:async()=>({revision:'r',purpose:'testing',windows:true,platform:'windows',alias:'win',valid:current,runner:{run}}),
  desktopPermission:async()=>({id:'grant',revision:'r',current})
 } as unknown as RunnerManager;
 const register=vi.fn(async()=>({ref:'registered'}));
 const check=vi.fn(async()=>({reminder:'pending'}));
 const probe=vi.fn(async()=>'fixture private query');
 const tools=new CoffeeTools({...base,resources:{probe},
  work(b:DesktopBinding){binding=b;return {register,check};}
 } as unknown as ManagedProvider);
 tools.open('fixture',{...context,manager});
 const begin=(text:string,id='web-user')=>tools.begin('','work',text,id);
 const work=()=>tools.desktopWork('','work')!;
 const document=async()=>{
  work();
  const grant=await resolveAuthorizedWindowsTurn(binding);
  expect(grant).toBeDefined();
  return grant?.saveTarget?.();
 };
 return {tools,current,begin,work,document,run,register,check,probe};
}

it('binds only one explicit local document, preserves trusted evidence and rejects ambiguous replacements',async()=>{
 const f=fixture(),path='D:\\项目\\工作 草稿.txt';
 try{
  await f.begin('请打开“'+path+'”，修改后保存。');
  expect(await f.document()).toEqual({path});
  await f.work().expectDocument({path,expectedText:'proof'});
  await f.begin('编辑 "'+path+'"');
  expect(await f.document()).toMatchObject({path,expectedText:'proof'});
  await f.begin('打开 D:\\other.txt','conversation-relay-abc');
  expect(await f.document()).toMatchObject({path,expectedText:'proof'});
  await f.begin('打开 D:\\one.txt 或 D:\\two.txt');
  expect(await f.document()).toBeUndefined();
  await f.begin('打开 D:\\one.txt 或 \\\\server\\shared\\two.txt');
  expect(await f.document()).toBeUndefined();
  await f.begin('另存为 D:\\工作\\输出.txt。');
  expect(await f.document()).toEqual({path:'D:\\工作\\输出.txt'});
  await f.begin('打开 D:\\unsafe.exe');
  expect(await f.document()).toBeUndefined();
  expect(f.run).not.toHaveBeenCalled();
 }finally{await f.tools.close();}
});

it('queries only a private process probe after trusted registration and drops revoked work',async()=>{
 const f=fixture();
 try{
  await f.begin('hello');
  await f.tools.finish('','work');
  expect(f.run).not.toHaveBeenCalled();
  const identity={pid:42,sessionId:2,createdAt:'639300000000000000'};
  await f.work().commandLaunched('one',identity);
  expect(f.register).toHaveBeenCalledWith(expect.objectContaining({source:'runner',...identity}));
  await f.tools.finish('','work');
  expect(f.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
   kind:'exec',environment:'windows',command:'fixture private query'}));
  expect(f.check).toHaveBeenCalledWith({stage:'finish',snapshot:{complete:true,processes:[]}});
  await f.work().commandLaunched('two');
  expect(f.register).toHaveBeenLastCalledWith(expect.objectContaining({source:'runner',retention:'unknown'}));
  f.current.mockResolvedValue(false);
  await f.tools.finish('','work');
  expect(f.run).toHaveBeenCalledTimes(1);
 }finally{await f.tools.close();}
});
