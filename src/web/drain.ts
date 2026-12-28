import type {Server,ServerResponse} from 'node:http';
import type {Socket} from 'node:net';
import type {Duplex} from 'node:stream';
import type {WebSocketServer} from 'ws';

export interface WebShutdownEvent {
  event:'web_shutdown';
  phase:'drain'|'force'|'closed'|'failed';
  elapsedMs:number;
  connections:number;
  requests:number;
  transfers:number;
  upgrades:number;
  websockets:number;
  httpClosedMs?:number;
  wsClosedMs?:number;
}

export interface WebDrainOptions {
  /** Active HTTP requests get this long to finish. Normal transfers have no new time limit. */
  shutdownGraceMs?:number;
  onShutdown?:(event:WebShutdownEvent)=>void;
}

/** A Web listener owns transports only. Never send a Host task cancellation on shutdown. */
export class WebDrain {
  private readonly sockets=new Set<Socket>();
  private readonly upgrading=new Set<Duplex>();
  private readonly controller=new AbortController();
  private readonly graceMs:number;
  private readonly report?:WebDrainOptions['onShutdown'];
  private requests=0;
  private transfers=0;
  private closing?:Promise<void>;

  constructor(private readonly http:Server,private readonly ws:WebSocketServer,options:WebDrainOptions){
    this.graceMs=options.shutdownGraceMs??5000;
    this.report=options.onShutdown;
    if(!Number.isInteger(this.graceMs)||this.graceMs<0||this.graceMs>5000)throw Error('Invalid Web shutdown grace period');
    // HTTP connection helpers alone don't cover upgrades, incomplete headers or TLS handshakes.
    http.on('connection',socket=>{
      if(this.stopping){socket.destroy();return;}
      this.sockets.add(socket);
      socket.once('close',()=>this.sockets.delete(socket));
    });
  }

  get stopping(){return this.closing!==undefined;}
  signal(timeoutMs?:number):AbortSignal{
    const signal=this.controller.signal;
    return AbortSignal.any(timeoutMs===undefined?[signal]:[signal,AbortSignal.timeout(timeoutMs)]);
  }

  admit(response:ServerResponse,transfer:boolean){
    if(this.stopping){
      response.writeHead(503,{connection:'close','cache-control':'no-store'});
      response.end();
      return false;
    }
    this.requests++;
    if(transfer)this.transfers++;
    response.once('close',()=>{
      this.requests--;
      if(transfer)this.transfers--;
      // The socket may have become idle after http.close() swept its initial keep-alive pool.
      if(this.stopping)this.http.closeIdleConnections();
    });
    return true;
  }

  async upgrade(socket:Duplex,handle:()=>Promise<void>){
    if(this.stopping){socket.destroy();return;}
    this.upgrading.add(socket);
    try{await handle();}finally{this.upgrading.delete(socket);}
  }

  close(disconnect:()=>void):Promise<void>{
    // Publish the stopping state before a callback can re-enter close() or accept another frame.
    return this.closing??=Promise.resolve().then(()=>this.drain(disconnect));
  }

  private async drain(disconnect:()=>void){
    const start=performance.now();
    const elapsed=()=>Math.round(performance.now()-start);
    let httpClosedMs:number|undefined,wsClosedMs:number|undefined;
    const report=(phase:WebShutdownEvent['phase'])=>{
      try{
        this.report?.({event:'web_shutdown',phase,elapsedMs:elapsed(),connections:this.sockets.size,
          requests:this.requests,transfers:this.transfers,upgrades:this.upgrading.size,websockets:this.ws.clients.size,
          httpClosedMs,wsClosedMs});
      }catch{/* Telemetry must never prevent shutdown. */}
    };
    const release=()=>{
      this.controller.abort();
      for(const client of this.ws.clients)client.terminate();
      for(const socket of this.sockets)socket.destroy();
    };
    report('drain');
    const grace=setTimeout(()=>{report('force');release();},this.graceMs);
    let deadline:NodeJS.Timeout|undefined;
    try{
      const httpClosed=new Promise<void>((resolve,reject)=>this.http.close(error=>{
        httpClosedMs=elapsed();
        if(error&&(error as NodeJS.ErrnoException).code!=='ERR_SERVER_NOT_RUNNING')reject(error);
        else resolve();
      }));
      const wsClosed=new Promise<void>((resolve,reject)=>this.ws.close(error=>{
        wsClosedMs=elapsed();
        if(error)reject(error);else resolve();
      }));
      for(const socket of this.upgrading)socket.destroy();
      disconnect();
      await Promise.race([
        Promise.all([httpClosed,wsClosed]),
        new Promise<never>((_,reject)=>{
          deadline=setTimeout(()=>reject(Error('Web listener shutdown unconfirmed')),this.graceMs+3000);
        })
      ]);
      report('closed');
    }catch(error){
      release();
      report('failed');
      throw error;
    }finally{
      clearTimeout(grace);
      clearTimeout(deadline);
      this.controller.abort();
    }
  }
}
