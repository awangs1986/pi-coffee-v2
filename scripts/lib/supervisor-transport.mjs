import {createServer,createConnection} from 'node:net';
import {once} from 'node:events';
import {chmod,lstat,realpath,unlink} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {kernelPeerCredentials} from '../../dist/src/host/linux-file-lease.js';

const error=code=>({ok:false,error:code});
// No identity claims travel over the wire. SO_PEERCRED binds one request to
// the connecting process even if another user can open the operator socket.
export async function listen(path,handle,commandTimeout=10000){
 if(typeof path!=='string'||resolve(path)!==path||Buffer.byteLength(path)>107)throw Error('unsafe_socket');
 const directory=dirname(path),info=await lstat(directory);
 if(!info.isDirectory()||info.uid!==process.getuid()||info.mode&0o027||await realpath(directory)!==directory)
  throw Error('unsafe_control_directory');
 const stale=await lstat(path).catch(e=>{if(e.code!=='ENOENT')throw e;});
 if(stale){
  if(!stale.isSocket()||stale.uid!==process.getuid())throw Error('unsafe_control_socket');
  // Another live server may own the path even with a different state root.
  const socket=createConnection(path);
  try{await once(socket,'connect');throw Error('live_control_socket');}
  catch(e){if(e.code!=='ECONNREFUSED')throw e;}finally{socket.destroy();}
  const check=await lstat(path);
  if(check.dev!==stale.dev||check.ino!==stale.ino)throw Error('socket_changed');
  await unlink(path);
 }
 const server=createServer(socket=>{
  const timer=setTimeout(()=>socket.destroy(),10000);
  socket.once('close',()=>clearTimeout(timer));
  socket.on('error',()=>{});
  void (async()=>{
   const {uid,pid}=kernelPeerCredentials(socket._handle?.fd);
   let line='';
   socket.setEncoding('utf8');
   for await(const bytes of socket.iterator({destroyOnReturn:false})){
    line+=bytes;
    if(Buffer.byteLength(line)>8192)break;
    if(!line.includes('\n'))continue;
    if(line.indexOf('\n')!==line.length-1)break;
    const input=JSON.parse(line);
    if(!input||typeof input!=='object'||Array.isArray(input))break;
    timer.refresh();
    if(commandTimeout>10000){
     clearTimeout(timer);
     const commandTimer=setTimeout(()=>socket.destroy(),commandTimeout);
     socket.once('close',()=>clearTimeout(commandTimer));
    }
    return handle(uid,input,{pid});
   }
   return error('invalid_request');
  })().catch(()=>error('unavailable')).then(result=>{
   if(!socket.destroyed)socket.end(JSON.stringify(result)+'\n');
  });
 });
 server.maxConnections=64;
 server.listen(path);
 await once(server,'listening');
 try{await chmod(path,0o660);}catch(e){server.close();throw e;}
 return server;
}
