// This bootstrap belongs to the resident entry. Only the verified module
// bytes and scoped decisions travel on this child's inherited IPC channel.
import {createHash} from 'node:crypto';
import {createContext,SourceTextModule} from 'node:vm';

let handler,nonce;
process.on('disconnect',()=>process.exit(0));
process.on('message',async message=>{
  try {
    const {id,kind}=message;
    if(kind==='start' && !handler){
      const {source,agents}=message;
      nonce=message.nonce;
      const context=createContext(Object.create(null),{codeGeneration:{strings:false,wasm:false}});
      const module=new SourceTextModule(source,{context});
      await module.link(()=>{throw Error('Web handler must be self-contained');});
      await module.evaluate({timeout:3000});
      const {webProtocol,WebBusiness}=module.namespace;
      if(webProtocol!==1 || typeof WebBusiness!=='function')throw Error('Invalid Web protocol');
      handler=new WebBusiness(agents);
      const sha256=createHash('sha256').update(source).digest('hex');
      process.send({nonce,id,value:{webProtocol,sha256,pid:process.pid}});
      return;
    }
    if(!handler || kind!=='decide' || message.nonce!==nonce)throw Error('Unsolicited request');
    const body=JSON.stringify(await handler.decide(message.operation));
    if(Buffer.byteLength(body)>16384)throw Error('Oversized decision');
    process.send({nonce,id,value:JSON.parse(body)});
  } catch {
    // No raw module exceptions, request payloads or source bytes in logs.
    process.exit(1);
  }
});
