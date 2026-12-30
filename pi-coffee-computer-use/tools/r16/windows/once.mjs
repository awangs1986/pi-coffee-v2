import {createConnection} from 'node:net';
import {createHash} from 'node:crypto';
import {readFrames} from './framing.mjs';

// Only the local interactive launcher can write notifications. Each nonce
// refers to a fresh owner-only pipe created by one short-lived SSH command.
export function serveCommands({initial,notifications,onRequest,onStop}){
 let session,last=0;
 function accept(route){
  if(!/^[a-f0-9]{32}$/.test(route))return;
  const name=route===initial?route:createHash('sha256').update(session+route).digest('hex').slice(0,32);
  const socket=createConnection('\\\\.\\pipe\\coffee-r14-'+name);
  socket.on('error',()=>socket.destroy());
  socket.setTimeout(5000,()=>socket.destroy());
  const cancel=readFrames(socket,2*1024*1024,line=>{
   cancel();
   let request;
   try{request=JSON.parse(line)}catch{return socket.destroy()}
   socket.setTimeout(60000);
   const reply=result=>{if(!socket.destroyed)socket.end(JSON.stringify(result)+'\n')};
   const {id,name,session:key,args}=request??{};
   if(!Number.isSafeInteger(id)||id<1)return socket.destroy();
   if(typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key)||
      (route===initial?session||name!=='open'||id!==1:session!==key||name==='open'))
    return reply({id,error:'invalid_session'});
   session=key;
   // Heartbeats can overtake a command while separate SSH processes start.
   if(name!=='ping'){
    if(id<=last)return reply({id,error:'stale_request'});
    last=id;
   }
   // EOF is normal after a response. Losing the caller during a command
   // must cancel pending steps even if its SSH process cannot send close.
   const lost=()=>onStop();
   socket.once('close',lost);
   onRequest({id,name,args},result=>{
    socket.removeListener('close',lost);
    reply(result);
   });
  },()=>socket.destroy());
 }
 notifications.on('end',onStop).on('error',onStop);
 readFrames(notifications,34,route=>accept(route.trim()),onStop);
 accept(initial);
}
