import {it,expect} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CodexAppServer} from '../plugin/runtime/codex/rpc.js';
import {HostServer} from '../src/host/server.js';
import {NativeAgentFactory} from '../src/host/native/factory.js';
import {Workspaces} from '../src/host/workspaces.js';
import {once} from 'node:events';
import WebSocket from 'ws';
import {launchFailureText} from '../public/engine-directory.js';

it('only translates known startup errors and preserves ordinary upstream failures',()=>{
 const frame={code:'operation_failed',reasonCode:'native_executable_missing',engine:'codex',message:'private details'};
 expect(launchFailureText(frame)).toContain('Codex · 未找到启动程序');
 expect(launchFailureText(frame)).not.toContain(frame.message);
 expect(launchFailureText({...frame,reasonCode:'bad_request'})).toBe('');
 expect(launchFailureText({...frame,code:'busy'})).toBe('');
});

it.each([
  ['missing','native_executable_missing'],
  ['nonzero','native_process_exited'],
  ['rejected','native_initialize_failed'],
] as const)('sanitizes Codex startup failures and preserves the first cause after exit (%s)',async(kind,reasonCode)=>{
  const cwd=await mkdtemp(join(tmpdir(),'diagnostic-private-'));
  const child=new CodexAppServer({
    cliPath:kind==='missing'?join(cwd,'private-name'):process.execPath,cwd,env:{},
    args:['-e',kind==='rejected'?
      `process.stdin.once("data",data=>{const {id}=JSON.parse(data);console.log(JSON.stringify({id,error:{code:-1,message:"SENSITIVE_TOKEN"}}))})`:
      'process.stderr.write("SENSITIVE_TOKEN");process.exit(17)']
  });
  try{
    const err=await child.start('fixture','1').catch(e=>e);
    expect(err).toMatchObject({engine:'codex',reasonCode});
    expect(err.message).not.toMatch(/diagnostic-private|SENSITIVE_TOKEN|private-name/);
    if(kind!=='rejected')await expect(child.request('thread/list',{})).rejects.toMatchObject({reasonCode});
  }finally{await child.stop();await rm(cwd,{recursive:true,force:true});}
},15000);

it.each(['pi','codex'] as const)('provides a scoped %s failure over WS without echoing process or credential paths',async engine=>{
  const root=await mkdtemp(join(tmpdir(),'launch-private-'));
  const workspaces=new Workspaces(join(root,'work'));
  const secret=join(root,'private-command');
  const pi={list:async()=>[],delete:async()=>false,create:async()=>{throw Object.assign(Error('spawn '+secret+' EACCES'),{syscall:'spawn '+secret,code:'EACCES'})}};
  const factory=new NativeAgentFactory({workspaces,pi,codex:{command:secret}});
  const server=new HostServer({port:0,host:'127.0.0.1',token:'fixture',workspaces,factory});
  let socket:WebSocket|undefined;
  try{
    await workspaces.createChatConversation('test-task',engine);await server.start();
    socket=new WebSocket('ws://127.0.0.1:'+server.address().port+'/host',{headers:{authorization:'Bearer fixture'}});
    const frames:any[]=[];socket.on('message',bytes=>frames.push(JSON.parse(String(bytes))));
    await once(socket,'open');socket.send(JSON.stringify({v:1,type:'open',sessionId:'test-task',nativeProtocol:1}));
    await expect.poll(()=>frames.find(f=>f.type==='error')).toMatchObject({code:'operation_failed',engine,reasonCode:engine==='pi'?'native_executable_denied':'native_executable_missing'});
    expect(JSON.stringify(frames)).not.toContain(root);
  }finally{socket?.terminate();await server.close();await factory.close();await rm(root,{recursive:true,force:true});}
},15000);
