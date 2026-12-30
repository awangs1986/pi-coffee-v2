#!/usr/bin/env node
import {createConnection} from 'node:net';
import {isAbsolute,basename} from 'node:path';
import {readFrames} from '../windows/framing.mjs';

const name=process.argv[2];
const limit=2*1024*1024;
function failure(reason,uncertain=false){
 const status=uncertain?'effect_unknown':'refused';
 return {status,reason,phase:'cli',result:{status,reason,
  dispatch:uncertain?'unknown':'not_sent',canReplay:false}};
}

async function request(){
 const {CU_CLI_PATH:path,CU_CLI_TOKEN:token}=process.env;
 if(!path||!isAbsolute(path)||!/^cu-[0-9a-f]{32}$/.test(basename(path))||
    (process.platform==='win32'&&path!=='\\\\.\\pipe\\'+basename(path))||!token)
  return failure('cli_unavailable');
 let data;
 try{
  if(process.argv.length!==3)return failure('invalid_arguments');
  const chunks=[];
  let bytes=0;
  if(!process.stdin.isTTY)for await(const chunk of process.stdin){
   bytes+=chunk.length;
   if(bytes>limit)return failure('invalid_arguments');
   chunks.push(chunk);
  }
  const input=new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks)).trim();
  data=JSON.stringify({token,name,args:JSON.parse(input||'{}')});
  if(Buffer.byteLength(data)>limit)return failure('invalid_arguments');
 }catch{return failure('invalid_arguments')}

 return new Promise(resolve=>{
  let sent=false;
  const socket=createConnection({path});
  const fail=()=>{
   socket.destroy();
   resolve(failure('cli_unavailable',sent&&(name==='run'||name==='stop')));
  };
  socket.once('connect',()=>{
   sent=true;
   socket.write(data+'\n');
  });
  socket.setTimeout(120000,fail);
  socket.once('error',fail);
  socket.once('close',fail);
  readFrames(socket,48*1024*1024,line=>{
   try{resolve(JSON.parse(line))}catch{fail()}
   socket.destroy();
  },fail);
 });
}

const reply=await request().catch(()=>failure('cli_unavailable'));
process.stdout.write(JSON.stringify(reply)+'\n');
if(reply.status!=='ok')process.exitCode=1;
