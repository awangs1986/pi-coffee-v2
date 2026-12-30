import {openScheduler} from './scheduler.mjs';
import profile from './profile.mjs';
// Interactive Windows worker. SSH relays a private stream. Only Cua issues UI
// actions. The Host, never the model, supplies document policy and identity.
import {createConnection} from 'node:net';
import {writerLease,writerName} from './writer.mjs';
import {readFrames} from './framing.mjs';
import {serveCommands} from './once.mjs';

import {createHash,randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {openDriver} from './driver.mjs';
import {openGuard} from './guard.mjs';
import {cropPng} from './png.mjs';
import {createDesktop} from './desktop.mjs';
import {createWork} from './work.mjs';
import {createLauncher} from './launcher.mjs';
import {createTracker} from './processes.mjs';

const pipe=process.argv[2];
if(process.platform!=='win32'||!/^\\\\\.\\pipe\\coffee-r14-[a-f0-9]{32}$/.test(pipe))throw Error('invalid_channel');
const instance=process.argv[3],workerId=randomUUID();
if(!/^[a-f0-9]{64}$/i.test(instance))throw Error('invalid_login');
const single=process.argv[4]==='--once';
const socket=single?undefined:createConnection(pipe);
const life=new AbortController(),signal=life.signal;
const root=join(process.env.LOCALAPPDATA,'PI-Coffee','receipts');
const writer=writerLease(writerName(process.env.LOCALAPPDATA));
let access,canLaunch=false,operationId,scheduled;
let scheduler,guard,client,work,tracker,busy,closed,opened,spec,expiry,desktop,stopFile;
const current=async()=>!signal.aborted&&scheduler?.current()&&client.current()&&await guard.current()&&!signal.aborted;
const safe=error=>/^[a-z][a-z0-9_]{1,63}$/.test(error?.message)?error.message:'device_error';
function respond(msg){
 if(!socket.destroyed)socket.write(JSON.stringify(msg)+'\n');
}
function heartbeat(){
 clearTimeout(expiry);
 expiry=setTimeout(()=>stop(),30000);
}
function stop(id,reply=respond){
 return closed??=Promise.resolve().then(async()=>{
  clearTimeout(expiry);
  life.abort();
  await busy?.catch(()=>{});
  const done=await Promise.allSettled([desktop?desktop.stop():client?.close(),guard?.close(),scheduler?.close()]);
  let confirmed=done.every(r=>r.status==='fulfilled'&&r.value!==false);
  if(confirmed&&stopFile){
   try{await writeFile(stopFile,workerId,{mode:0o600,flush:true})}catch{confirmed=false}
  }
  if(confirmed)try{await writer.release()}catch{confirmed=false}
  if(id)reply({id,result:{confirmed}});
  if(single)process.stdin.destroy();
  socket?.end();
  socket?.unref();
  if(writer)writer.unref();
 });
}

async function begin({mode,binding,allowLaunch,documentExecutable,previousWorker,expectedInstance}){
 // The read package never opens a writer, even for a different SSH client.
 if(!['business','full'].includes(profile.profile)&&mode!=='view')throw Error('read_only_candidate');
 access=mode;
 canLaunch=mode==='control'&&allowLaunch===true;
 if(opened||!['control','view','background'].includes(mode)||!binding?.target?.purpose)
  throw Error('invalid_binding');
 opened=true;
 if(expectedInstance&&expectedInstance!==instance)throw Error('login_changed');
 if(mode!=='view'){
  const key=createHash('sha256').update(JSON.stringify([binding.scope,binding.task,binding.generation,
   binding.target.revision,instance])).digest('hex');
  const path=join(root,'stop-'+key);
  if(previousWorker&&(await readFile(path,'utf8').catch(()=>null))!==previousWorker)throw Error('stop_unknown');
  stopFile=path;
 }
 scheduler=await openScheduler({signal,mode});
 guard=await openGuard({signal});
 tracker=createTracker({guard});
 client=await openDriver({command:join(import.meta.dirname,'cua','cua-driver.exe'),args:['mcp','--legacy-mcp'],
  env:{...process.env,DO_NOT_TRACK:'1',CUA_DRIVER_RS_TELEMETRY_ENABLED:'false'},signal});
 if(!await current())throw Error('desktop_session_changed');
 const saveTarget=async()=>spec;
 const launcher=createLauncher({mode,allowLaunch:canLaunch,current,tracker,guard,call:client.call,
  documentExecutable:canLaunch?documentExecutable:undefined,signal,saveTarget});
 async function schedule(step,command){
  if(!writer.held()||!await current())throw Error('binding_changed');
  scheduled=await scheduler.dispatch({operationId,op:step.op,chord:!!command.args.keys,
   delivery:command.args.delivery_mode??'foreground'});
  if(scheduled.command!==command.name||!writer.held()||!await current())throw Error('dispatch_mismatch');
  return scheduled.command;
 }
 desktop=launcher.wrap(createDesktop({scheduler,schedule,mode,current,call:client.call,supports:client.supports,
  guard:guard.guard,crop:cropPng,stop:client.close}));
 work=await createWork({root,binding,mode,desktop,current,saveTarget,openDocument:canLaunch?launcher.openDocument:undefined});
 return {...profile,platform:'windows',assistantVersion:scheduler.identity.version,scheduler:scheduler.identity,driverVersion:client.version,executor:'cua',
  capabilities:{...desktop.capabilities(),launch:canLaunch,reopen:canLaunch},instance,workerId,reopen:canLaunch};
}

async function handle(name,args){
 if(name==='open')return begin(args);
 const unavailable=!work||!client.current()?'driver_disconnected':
  !await current()?'desktop_session_changed':undefined;
 if(unavailable){
  // Only this pre-dispatch branch can attest that a stale channel sent no input.
  if(name==='run'||name==='reopen')return {status:'refused',reason:unavailable,dispatch:'not_sent',canReplay:false};
  throw Error(unavailable);
 }
 spec=args.spec;
 try{
  switch(name){
   case 'inspect':{
    const result=await work.inspect(args);
    if(result.status==='observed'&&result.access==='control'){
     if(access==='view')throw Error('view_only');
     try{await writer.acquire()}
     catch{desktop.invalidate();return {status:'refused',dispatch:'not_sent',reason:'desktop_busy'}}
     if(!await current())throw Error('binding_changed');
    }
    return result;
   }
   case 'run':
   case 'reopen':{
    if(name==='reopen'){
     if(!canLaunch)return {status:'refused',dispatch:'not_sent',reason:'launch_not_authorized'};
     await writer.acquire();
    }
    if(!writer.held()||access==='view')return {status:'refused',dispatch:'not_sent',reason:'control_required'};
    operationId=args.operationId;
    const result=await (name==='run'?work.run(args):work.reopen(args.id));
    return {...result,...(scheduled?{scheduler:scheduled}:{}),_launches:tracker.drain()};
   }
   case 'receipt':return await work.receipt(args.id);
   case 'reconcile':return await work.reconcile(args.id,args);
   case 'verifyReopenedText':return await work.verifyReopenedText(args.id,{ref:args.ref});
   case 'resources':return tracker.snapshot(args.pids);
   default:throw Error('unsupported_tool');
  }
 }finally{spec=operationId=scheduled=undefined}
}

function dispatch(msg,reply){
 if(closed)return;
 if(!msg||typeof msg!=='object')return void stop();
 heartbeat();
 const {id,name,args={}}=msg;
 if(name==='ping')return single?reply({id,result:{}}):undefined;
 if(!Number.isSafeInteger(id)||id<1)return void stop();
 if(name==='close')return void stop(id,reply);
 if(busy)return reply({id,error:'desktop_busy'});
 busy=handle(name,args).then(result=>{
  if(['run','reopen','receipt'].includes(name)){
   const operationId=name==='run'?args.operationId:args.id;
   // Preserve any explicit mismatch so the receiving side cannot misattribute it.
   result={operationId,...result};
  }
  reply({id,result});
 },e=>reply({id,error:safe(e)})).finally(()=>{busy=undefined});
}

heartbeat();
if(single){
 serveCommands({initial:pipe.slice(-32),notifications:process.stdin,onRequest:dispatch,onStop:()=>stop()});
}else{
 socket.on('error',()=>stop());
 socket.on('close',()=>stop());
 socket.on('end',()=>stop());
 readFrames(socket,2*1024*1024,line=>{
  let msg;
  try{msg=JSON.parse(line)}catch{return void stop()}
  dispatch(msg,respond);
 },()=>stop());
}
