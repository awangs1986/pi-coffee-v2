// Shared by both ends of the SSH stream. A limit on an emitted line would
// allow a stalled peer to consume memory forever by omitting the newline.
export function readFrames(input,limit,onLine,onInvalid){
 const decoder=new TextDecoder('utf-8',{fatal:true});
 let stopped=false,used=0;
 let buffer=Buffer.alloc(0);
 function cancel(){
  if(stopped)return;
  stopped=true;
  input.removeListener('data',consume);
  buffer=Buffer.alloc(0);
 }
 function invalid(){
  cancel();
  onInvalid();
 }
 function consume(chunk){
  const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
  for(let start=0;start<bytes.length&&!stopped;){
   const newline=bytes.indexOf(10,start);
   const end=newline===-1?bytes.length:newline;
   const size=used+end-start;
   if(size>limit)return invalid();
   if(size>buffer.length){
    // Geometric growth also bounds metadata for single-byte chunks.
    const next=Buffer.allocUnsafe(Math.min(limit,Math.max(size,4096,buffer.length*2)));
    buffer.copy(next,0,0,used);
    buffer=next;
   }
   bytes.copy(buffer,used,start,end);
   used=size;
   if(newline===-1)return;
   let line;
   try{line=decoder.decode(buffer.subarray(0,used))}catch{return invalid()}
   used=0;
   if(buffer.length>65536)buffer=Buffer.alloc(0);
   start=newline+1;
   onLine(line);
  }
 }
 input.on('data',consume);
 return cancel;
}
