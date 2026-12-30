import {createServer} from 'node:net';
import {once} from 'node:events';
import {createHash} from 'node:crypto';

export function writerName(root){
 // Same physical namespace as 0.9.3, independent of caller, task and version.
 const identity=createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0,24);
 return '\\\\.\\pipe\\coffee-windows-writer-'+identity;
}
export function writerLease(name){
 let server;
 function held(){return !!server?.listening}
 async function acquire(){
  if(held())return;
  const candidate=createServer(socket=>socket.destroy());
  candidate.listen(name);
  try{await once(candidate,'listening')}
  catch{throw Error('desktop_busy')}
  server=candidate;
 }
 async function release(){
  if(held())await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
 }
 return {held,acquire,release,unref:()=>server?.unref()};
}
