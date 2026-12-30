import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {spawn,execFileSync} from 'node:child_process';
import {copyFile,cp,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {binding,fixture} from '../examples/standalone.mjs';
import {release} from '../provider/index.mjs';

const digest=data=>createHash('sha256').update(data).digest('hex');
const windows={skip:process.platform!=='win32'};

// The actual deployment commands run under a disposable LOCALAPPDATA. Only
// the SSH transport and the interactive application are external fixtures.
async function windowsHost(t,{binaryFailure=false,interrupt=false,spoof=false,sampleBytes=0}={}){
 const assets=await mkdtemp(join(tmpdir(),'cu-transfer-'));
 t.after(()=>rm(assets,{recursive:true,force:true,maxRetries:3}));
 const local=join(assets,'测试 target');
 await cp(new URL('../provider',import.meta.url),join(assets,'provider'),{recursive:true});
 await cp(new URL('../package.json',import.meta.url),join(assets,'package.json'));
 await cp(new URL('../windows/framing.mjs',import.meta.url),join(assets,'windows','framing.mjs'));
 const payload=sampleBytes?randomBytes(sampleBytes):(binaryFailure||interrupt)?randomBytes(1200*1024):'versioned sample';
 const manifest=JSON.stringify({'sample.txt':digest(payload)});
 await writeFile(join(assets,'files.json'),manifest);
 await writeFile(join(assets,'sample.txt'),payload);
 const file='computer-use-'+release.assistant+'.zip';
 execFileSync('tar.exe',['-a','-cf',file,'files.json','sample.txt'],{cwd:assets});
 const source=join(assets,file),archive=await readFile(source);
 const pins={version:release.assistant,file,hash:digest(archive),manifest:digest(manifest)};
 await writeFile(join(assets,'provider','pins.json'),JSON.stringify(pins));
 const {createComputerUse}=await import(pathToFileURL(join(assets,'provider','index.mjs')).href);
 const {options,control}=fixture();
 const calls=[],events=[];
 const transfer={onAttempt:event=>events.push(event)};
 function execute(command,input){
  if(input){
   const binary=input[0]===80&&input[1]===75&&input[2]===3&&input[3]===4;
   calls.push(binary?'stream':'chunks');
   if(binary&&binaryFailure)input=input.subarray(0,64);
   if(interrupt&&(binary||calls.length===3))return Promise.resolve({code:1,stdout:''});
  }
  return new Promise((resolve,reject)=>{
   const child=spawn('cmd.exe',['/d','/c',command],{env:{...process.env,LOCALAPPDATA:local},windowsHide:true});
   const out=[];
   child.stdout.on('data',part=>out.push(part));
   child.stderr.resume();
   child.on('error',reject);
   child.on('close',code=>{
    const stdout=Buffer.concat(out).toString();
    resolve({code,stdout:spoof&&stdout.trim().endsWith('.zip')?stdout.replace('ComputerUse','Windows'):stdout});
   });
   child.stdin.end(input);
  });
 }
 const open=async(managed={})=>{
  const provider=createComputerUse({assets,execute,transfer,root:options.root,current:options.current,
   signal:options.signal,launch:(_,request)=>options.channel(request),...managed});
  const session=await provider.open(binding());
  try{
   const reply=await session.inspect({window:'sample'});
   if(managed.transfer)return {reply,status:(await session.status()).result};
   return reply;
  }
  finally{await session.close()}
 };
 const base=join(local,'ComputerUse','windows');
 const installed=join(base,release.assistant+'-'+pins.hash.slice(0,16),'sample.txt');
 return {open,control,transfer,calls,events,base,installed,payload,source,archive,pins};
}

test('C1: LocalSend can lose its reply after delivery; verified ZIP is installed once, then reused',windows,async t=>{
 const {open,transfer,calls,events,installed,payload,source,archive,pins}=await windowsHost(t);
 transfer.localSend=async request=>{
  calls.push('localSend');
  assert.equal(request.source,source);
  assert.equal(request.size,archive.length);
  assert.equal(request.sha256,pins.hash);
  assert.equal(request.context.target.revision,'local-v1');
  await copyFile(request.source,request.destination);
  throw Error('timeout');
 };
 transfer.scp=async()=>calls.push('scp');
 assert.equal((await open()).status,'ok');
 assert.equal(await readFile(installed,'utf8'),payload);
 assert.equal((await open()).status,'ok');
 assert.deepEqual(calls,['localSend']);
 assert.deepEqual(events.map(x=>[x.method,x.state]),[['localSend','verified']]);
});

test('C1: a corrupt LocalSend copy is isolated before scp to the same binding',windows,async t=>{
 const {open,transfer,calls,events,base,installed,payload,archive}=await windowsHost(t);
 const destinations=[];
 transfer.localSend=async request=>{
  calls.push('localSend');
  destinations.push(request.destination);
  await writeFile(request.destination,Buffer.alloc(archive.length));
 };
 transfer.scp=async request=>{
  calls.push('scp');
  destinations.push(request.destination);
  assert.equal(request.context.target.revision,'local-v1');
  await copyFile(request.source,request.destination);
 };
 assert.equal((await open()).status,'ok');
 assert.deepEqual(calls,['localSend','scp']);
 assert.deepEqual(events.map(x=>[x.method,x.state]),[['localSend','failed'],['scp','verified']]);
 assert.notEqual(destinations[0],destinations[1]);
 assert.equal(await readFile(installed,'utf8'),payload);
 assert.equal((await readdir(base)).length,1);
});

test('C1: binary stream delivers the pinned ZIP after both file services fail',windows,async t=>{
 const {open,transfer,calls,events,installed,payload,base}=await windowsHost(t);
 transfer.localSend=async()=>{calls.push('localSend');throw Error('unavailable')};
 transfer.scp=async()=>{calls.push('scp');throw Error('unavailable')};
 assert.equal((await open()).status,'ok');
 assert.equal(await readFile(installed,'utf8'),payload);
 assert.equal((await readdir(base)).length,1);
 assert.deepEqual(calls,['localSend','scp','stream']);
 assert.deepEqual(events.map(x=>[x.method,x.state]),[['localSend','failed'],['scp','failed'],['stream','verified']]);
});

test('C1: truncated binary stream falls back to numbered PowerShell parts and leaves no transfer files',windows,async t=>{
 const {open,calls,events,installed,payload,base}=await windowsHost(t,{binaryFailure:true});
 const reply=await open();
 assert.equal(reply.status,'ok',JSON.stringify(reply));
 const actual=await readFile(installed);
 assert.equal(digest(actual),digest(payload));
 assert.equal((await readdir(base)).length,1);
 assert.equal(calls[0],'stream');
 assert.ok(calls.filter(x=>x==='chunks').length>1);
 assert.deepEqual(events.map(x=>[x.method,x.state]),[
  ['localSend','unavailable'],['scp','unavailable'],['stream','failed'],['chunks','verified']
 ]);
});

test('C1: failed stream and interrupted second part report exhaustion, no activation or orphan',windows,async t=>{
 const {open,calls,events,base}=await windowsHost(t,{interrupt:true});
 const reply=await open();
 assert.equal(reply.phase,'install');
 assert.equal(reply.reason,'desktop_transfer_failed');
 assert.deepEqual(calls,['stream','chunks','chunks']);
 assert.deepEqual(events.map(x=>[x.method,x.state]),[
  ['localSend','unavailable'],['scp','unavailable'],['stream','failed'],['chunks','failed']
 ]);
 assert.deepEqual(await readdir(base),[]);
});

test('C1: native scp is pinned to one OpenSSH destination and cannot accept a remote command',async()=>{
 const {openSshScp}=await import('../provider/index.mjs');
 const options={host:'192.0.2.7',username:'tester',knownHosts:join(tmpdir(),'known hosts')};
 for(const patch of [{host:'-F'},{username:'root@elsewhere'},{port:0},{knownHosts:'relative'},{controlPath:'relative'}]){
  assert.throws(()=>openSshScp({...options,...patch}),/invalid_scp_binding/);
 }
 const upload=openSshScp(options);
 await assert.rejects(upload({source:join(tmpdir(),'file.zip'),destination:'C:/bad | echo unsafe'}),/invalid_scp_path/);
 const signal=AbortSignal.abort();
 await assert.rejects(upload({source:join(tmpdir(),'file.zip'),
  destination:'C:\\Users\\tester\\ComputerUse\\windows\\7280069418915f6b30c4541cf73e9ee3.zip',signal}),{name:'AbortError'});
});

test('C1: reject redirected destination before calling any Host upload service',windows,async t=>{
 const {open,calls,transfer,base}=await windowsHost(t,{spoof:true});
 transfer.localSend=async()=>calls.push('localSend');
 transfer.scp=async()=>calls.push('scp');
 const reply=await open();
 assert.equal(reply.reason,'desktop_package_probe_failed');
 assert.deepEqual(calls,[]);
 assert.deepEqual(await readdir(base),[]);
});

test('C1: an asynchronous telemetry error cannot veto deployment or become unhandled',windows,async t=>{
 const {open,transfer,installed,payload}=await windowsHost(t);
 transfer.onAttempt=async()=>{throw Error('observer failed')};
 assert.equal((await open()).status,'ok');
 assert.equal(await readFile(installed,'utf8'),payload);
});

test('C1: revocation stops a stalled external uploader without switching targets or waiting for its return',windows,async t=>{
 const {open,control,calls,transfer,base}=await windowsHost(t);
 const entered=Promise.withResolvers(),stalled=Promise.withResolvers();
 transfer.localSend=({signal})=>{
  calls.push('localSend');
  entered.resolve(signal);
  return stalled.promise;
 };
 transfer.scp=async()=>calls.push('scp');
 const outcome=open();
 const signal=await entered.promise;
 control.abort();
 let timer;
 try{
  const reply=await Promise.race([outcome,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1500)})]);
  assert.equal(reply?.reason,'binding_changed');
  assert.ok(signal.aborted);
  assert.deepEqual(calls,['localSend']);
  assert.deepEqual(await readdir(base),[]);
 }finally{
  clearTimeout(timer);
  stalled.resolve();
  await outcome;
 }
});

test('C1: expiry cancels a stalled uploader and scp uses a fresh target path',windows,async t=>{
 const {open,calls,transfer,installed,payload}=await windowsHost(t);
 const stalled=Promise.withResolvers();
 let timer;
 transfer.timeoutMs=500;
 transfer.localSend=request=>{
  timer=setTimeout(stalled.resolve,1000);
  request.signal.addEventListener('abort',()=>calls.push('abort'),{once:true});
  return stalled.promise;
 };
 transfer.scp=async request=>{
  calls.push('scp');
  await copyFile(request.source,request.destination);
 };
 try{
  assert.equal((await open()).status,'ok');
  assert.equal(await readFile(installed,'utf8'),payload);
  assert.deepEqual(calls,['abort','scp']);
 }finally{clearTimeout(timer);stalled.resolve()}
});

test('V2 LocalSend stages a ZIP above 4 MiB once despite lost ack and failed telemetry, then reuses',windows,async t=>{
 const {bindR16Transfer}=await import('../integration/localsend.mts');
 const {open,calls,archive,pins,installed,payload}=await windowsHost(t,{sampleBytes:5*1024*1024});
 const receipts=[],attempts=[],ids=[];
 const target={revision:'local-v1'};
 const server={bind(bound){
  calls.push('bind');
  assert.equal(bound,target);
  let copy;
  return {
   async send(file){
    calls.push('send');
    ids.push(file.operationId);
    copy=file;
    await copyFile(file.local,file.remote);
    throw Error('reply lost');
   },
   async status(id){
    calls.push('status');
    ids.push(id);
    return {operationId:id,state:'staged',bytes:copy.bytes,sha256:copy.sha256};
   }
  };
 }};
 function prepare(){
  return bindR16Transfer({
   binding:binding(),target,server,current:()=>true,signal:new AbortController().signal,
   remainingMs:()=>340000,reserveMs:100000,
   scp:async()=>{calls.push('scp')},
   async onReceipt(event){receipts.push(event);throw Error('observer unavailable')},
   onAttempt:event=>attempts.push(event)
  });
 }
 const cold=await open(prepare());
 assert.equal(cold.reply.status,'ok');
 assert.ok(archive.length>4*1024*1024);
 assert.deepEqual(cold.status.deployment,{cached:false,deviceHash:pins.hash,bytes:archive.length});
 assert.equal(digest(await readFile(installed)),digest(payload));
 const warm=await open(prepare());
 assert.equal(warm.reply.status,'ok');
 assert.deepEqual(warm.status.deployment,{cached:true,deviceHash:pins.hash,bytes:0});
 assert.deepEqual(calls,['bind','send','status']);
 assert.equal(ids[0],ids[1]);
 assert.deepEqual(receipts,[{operationId:ids[0],via:'status',state:'staged',bytes:archive.length,sha256:pins.hash}]);
 assert.deepEqual(attempts,[{method:'localSend',state:'verified',size:archive.length,sha256:pins.hash}]);
});

test('V2 LocalSend not_sent lets R16 fall back once to a fresh SCP path',windows,async t=>{
 const {bindR16Transfer}=await import('../integration/localsend.mts');
 const {open,calls,events,installed,payload}=await windowsHost(t);
 const receipts=[],paths=[];
 const managed=bindR16Transfer({
  binding:binding(),target:{revision:'local-v1'},current:()=>true,signal:new AbortController().signal,
  remainingMs:()=>340000,reserveMs:100000,
  server:{bind(){return {async send(file){
   calls.push('send');
   paths.push(file.remote);
   return {operationId:file.operationId,state:'not_sent',bytes:0,reason:'private host information'};
  }}}},
  async scp(request){
   calls.push('scp');
   paths.push(request.destination.replaceAll('\\','/'));
   await copyFile(request.source,request.destination);
  },
  onReceipt:event=>receipts.push(event),onAttempt:event=>events.push(event)
 });
 const {reply}=await open(managed);
 assert.equal(reply.status,'ok');
 assert.equal(await readFile(installed,'utf8'),payload);
 assert.deepEqual(calls,['send','scp']);
 assert.notEqual(paths[0],paths[1]);
 assert.deepEqual(events.map(e=>[e.method,e.state]),[['localSend','failed'],['scp','verified']]);
 assert.deepEqual(receipts.map(e=>[e.via,e.state]),[['send','not_sent']]);
 assert.ok(!JSON.stringify(receipts).includes('private'));
});

test('V2 unresolved delivery with no verifiable ZIP stops before SCP, stream or chunks',windows,async t=>{
 const {bindR16Transfer}=await import('../integration/localsend.mts');
 const {open,calls,events,base}=await windowsHost(t);
 const receipts=[];
 const managed=bindR16Transfer({
  binding:binding(),target:{revision:'local-v1'},current:()=>true,signal:new AbortController().signal,
  remainingMs:()=>340000,reserveMs:100000,
  server:{bind(){return {
   async send({operationId}){calls.push('send');return {operationId,state:'unknown'}},
   async status(operationId){calls.push('status');return {operationId,state:'unknown'}}
  }}},
  async scp(){calls.push('scp')},
  onReceipt:event=>receipts.push(event),onAttempt:event=>events.push(event)
 });
 const {reply}=await open(managed);
 assert.notEqual(reply.status,'ok');
 assert.deepEqual(calls,['send','status']);
 assert.deepEqual(events.map(e=>[e.method,e.state]),[['localSend','failed']]);
 assert.deepEqual(receipts.map(e=>[e.via,e.state]),[['status','unknown']]);
 assert.deepEqual(await readdir(base),[]);
});

test('V2 b04ce50 not_sent, broken SCP and a short binary stream reach PowerShell text in order',windows,async t=>{
 const {bindR16Transfer}=await import('../integration/localsend.mts');
 const {open,calls,events,base,payload,installed}=await windowsHost(t,{binaryFailure:true});
 const managed=bindR16Transfer({
  binding:binding(),target:{revision:'local-v1'},current:()=>true,signal:new AbortController().signal,
  remainingMs:()=>340000,reserveMs:100000,
  server:{bind(){return {async send({operationId}){
   calls.push('localSend');
   return {operationId,state:'not_sent',bytes:0};
  }}}},
  async scp(){calls.push('scp');throw Error('scp_failed')},
  onAttempt:event=>events.push(event)
 });
 const {reply}=await open(managed);
 assert.equal(reply.status,'ok');
 assert.deepEqual(calls,['localSend','scp','stream','chunks','chunks']);
 assert.deepEqual(events.map(e=>[e.method,e.state]),[
  ['localSend','failed'],['scp','failed'],['stream','failed'],['chunks','verified']
 ]);
 assert.equal(digest(await readFile(installed)),digest(payload));
 assert.equal((await readdir(base)).length,1);
});
