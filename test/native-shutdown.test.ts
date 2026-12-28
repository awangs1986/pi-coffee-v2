import {expect,it,vi} from 'vitest';
import {EventEmitter} from 'node:events';
import {closeNativeChild} from '../src/host/native/close-child.js';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,rm} from 'node:fs/promises';
import {NativeWriterCustody} from '../src/host/native-custody.js';
import {PhysicalWriterFence} from '../src/host/physical-writer-fence.js';
import {NativeProcess} from '../src/host/native/process.js';
import {CodexAppServer} from '../plugin/runtime/codex/rpc.js';

const slow=String.raw`
 const lines=require('node:readline').createInterface({input:process.stdin});
 let timer;
 function finish(){timer??=setTimeout(()=>process.exit(0),3350)}
 process.on('SIGTERM',finish);
 process.stdin.on('end',finish);
 lines.on('line',line=>{
  const request=JSON.parse(line);
  if(request.id!=null)console.log(JSON.stringify({id:request.id,result:{ready:true}}));
 });
`;

it('fails closed when a signal cannot produce an exit receipt',async()=>{
 vi.useFakeTimers();
 const kill=vi.spyOn(process,'kill').mockImplementation(()=>{throw Error('synthetic denial');});
 try{
  const processStub=Object.assign(new EventEmitter(),{pid:111,exitCode:null,signalCode:null});
  const done=expect(closeNativeChild(processStub as any,true,500)).rejects.toThrow('exit could not be confirmed');
  await vi.advanceTimersByTimeAsync(9001);await done;
  if(process.platform!=='win32')expect(kill.mock.calls.map(row=>row[1])).toEqual(['SIGTERM','SIGKILL']);
 }finally{kill.mockRestore();vi.useRealTimers();}
});

it.skipIf(process.platform!=='linux').each(['metadata','session'])(
 'retains real writer evidence through a slow supervised %s shutdown',async kind=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-slow-close-'));
  const lock=join(root,'lock'),custody=new NativeWriterCustody(join(root,'writers'),{lock});
  const fence=new PhysicalWriterFence({lock,custody});
  const launch=await custody.prepare({executable:process.execPath,args:['-e',slow],engine:'codex'});
  const env={PATH:process.env.PATH!,HOME:root,...launch.env};
  const server=kind==='session'
    ?new CodexAppServer({cliPath:process.execPath,args:[launch.cliPath],env,cwd:root})
    :new NativeProcess({command:process.execPath,env},[launch.cliPath],root);
  try{
   if(server instanceof CodexAppServer)await server.start('slow-close','1');
   else await server.call('initialize',{},6000);
   const close=server.stop();
   await expect(fence.lease()).rejects.toMatchObject({code:'writers_active'});
   await Promise.all([close,server.stop()]);
   expect((await custody.state()).state).toBe('quiescent');
   const lease=await fence.lease();lease.release();
  }finally{await server.stop();await rm(root,{recursive:true,force:true});}
 },16000);
