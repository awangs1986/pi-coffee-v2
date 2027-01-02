import {publicHostHealth,publicHistoryPressure} from '../shared/service-health.js';
import {publicPluginInventory} from '../shared/plugin-inventory.js';
import {PluginPolicy,policyState} from '../shared/plugin-policy.js';
import {maintenanceStatus} from './maintenance-status.js';
import {rollbackId,rollbackRequest} from '../shared/release-rollback.js';
import {supervisorIntent,type SupervisorEndpoint} from './supervisor.js';
import {readReleaseCenter,maintenanceKey,maintenanceConfirmation,publicMaintenancePreview,publicMaintenanceResult} from './release-center.js';
import {RollbackError,Rollbacks,type RollbackOptions} from './release-rollback.js';
import {MaintenanceGate} from '../shared/maintenance.js';
import {TransferRoutes,transferAuthority} from './transfer-routes.js';
import {resolveAsset} from './browser-assets.js';
import type {BrowserView} from './browser-preview.js';
import { WebBusiness, type WebHandler } from './business.js';
export { WebBusiness } from './business.js';
import { publicDesktopPlugin, publicPluginReleases } from '../shared/plugin-release.js';
import {githubSecret,type GitHubCredentials} from '../shared/github-credentials.js';
import {digest, RefreshClaims,type LoginGuard} from './oauth-state.js';
import {Restarts,RestartError,type RestartOptions} from './restart.js';
import {readBusinessRelease,readReleaseIdentity,releaseVersion,releaseCommit} from '../shared/release.js';
import {publicDiskBackupStatus} from '../shared/disk-backup-status.js';
import {isShellPath,loginDestination} from './conversation-route.js';
import {GitHubOAuth,type GitHubOAuthOptions} from './github-oauth.js';
import { USER_HEADER,ACTOR_HEADER } from "../shared/identity.js";
import {clientAddress} from './client-address.js';
import type { GiteaAuth } from "./auth.js";
import {isWorkConnectionAction,readRunnerInput} from '../shared/runner-input.js';
import { readJson, json, parseRequestTarget } from "../shared/http.js";
import { Identity, IdentityUnavailableError, type IdentityOptions, type UserRoute } from "./identity.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { HostClient } from "./host-client.js";
import { WebDrain, type WebDrainOptions } from "./drain.js";
import type {ServiceTiming} from '../shared/service-timing.js';

/** PEM material for the optional HTTPS route (internal CA); HTTP when omitted. */
export interface TlsMaterial {
  cert: string | Buffer;
  key: string | Buffer;
}

export interface WebServerOptions extends WebDrainOptions {
  maintenanceFile?:string;
  releaseCenterFile?:string;
  supervisor?:SupervisorEndpoint;
  rollback?:RollbackOptions;
  rollbackOperators?:readonly string[];
  maintenanceOperators?:readonly string[];
  pluginPolicyFile?:string;
  pluginOperators?:readonly string[];
  backupAdministrator?:string;
  timing?: ServiceTiming;
  agentIds?:readonly string[];
  restart?:RestartOptions;
  releaseDir?:string;
  githubOAuth?:GitHubOAuthOptions;
  host?: string;
  port?: number;
  hostUrl: string;
  hostToken?: string;
  publicDir?: string;
  browser?:BrowserView;
  business?:WebHandler;
  tls?: TlsMaterial;
  identity?: IdentityOptions;
  auth?: GiteaAuth;
  defaultUser?: string;
  /** Deliberate single-user LAN/demo compatibility, never a multi-user deployment. */
  allowUnauthenticated?: boolean;
}

export interface WebAddress {
  host: string;
  port: number;
}

const SUPPORTED_HOST_PROTOCOL = 1;

/** Browser-facing HTTP and WebSocket server. */
export class WebServer {
  private business: WebHandler;
  private readonly restarts?:Restarts;
  private readonly maintenance:MaintenanceGate;
  private readonly maintenanceOperators:Set<string>;
  private readonly pluginOperators:Set<string>;
  private readonly pluginPolicy:PluginPolicy;
  private readonly releaseCenterFile?:string;
  private readonly supervisor?:SupervisorEndpoint;
  private readonly rollbacks?:Rollbacks;
  private readonly rollbackOperators:Set<string>;
  private readonly backupAdministrator:string;
  private readonly host: string;
  private readonly port: number;
  private hostUrl: string;
  private readonly hostToken?: string;
  private readonly browser?:BrowserView;
  private readonly publicDir: string;
  private readonly releaseDir:string;
  private readonly http: HttpServer;
  private readonly wsServer: WebSocketServer;
  private readonly drain: WebDrain;
  private readonly timing?: ServiceTiming;
  private readonly bridges = new Set<BrowserBridge>();
  private readonly secure: boolean;
  private started = false;
  private readonly identity?: Identity;
  private readonly auth?: GiteaAuth;
  private readonly githubOAuth?:GitHubOAuth;
  private readonly defaultUser?:string;
  private readonly allowUnauthenticated: boolean;
  private githubRefreshRequests=0;
  private readonly githubRefreshes = new RefreshClaims<GitHubCredentials>();
  private readonly assets = new Map<string, CachedAsset>();
  private readonly transfers=new TransferRoutes();
  private readonly revocations=new Map<string,Map<string,{route:UserRoute;pending?:Promise<boolean>}>>();
  private readonly retiredLogins=new Map<string,string>();
  private readonly identityGuard:LoginGuard<UserRoute>={
    revoke:(id,routes,keys)=>this.revoke('identity:'+id,routes,keys),
    confirm:key=>this.confirmRetired(key),
    ready:id=>this.confirmLogout('identity:'+id),
  };
  private readonly authGuard:LoginGuard={
    revoke:(user,_,keys)=>this.revoke('auth:'+user,[{hostUrl:this.hostUrl,hostToken:this.hostToken??'',user}],keys),
    confirm:key=>this.confirmRetired(key),
    ready:user=>this.confirmLogout('auth:'+user),
  };

  constructor(options: WebServerOptions) {
    this.maintenance = new MaintenanceGate(options.maintenanceFile);
    this.maintenanceOperators = new Set(options.maintenanceOperators);
    this.pluginOperators = new Set(options.pluginOperators);
    this.pluginPolicy = new PluginPolicy(options.pluginPolicyFile);
    this.releaseCenterFile = options.releaseCenterFile;
    this.supervisor = options.supervisor;
    this.rollbackOperators=new Set(options.rollbackOperators??options.rollback?.operators);
    if(options.rollback)this.rollbacks=new Rollbacks(options.rollback);
    this.backupAdministrator=options.backupAdministrator??(process.env.PI_COFFEE_BACKUP_ADMIN?.trim() || "!disabled!");
    this.timing = options.timing;
    this.business = options.business ?? new WebBusiness(options.agentIds);
    this.restarts=options.restart?new Restarts(options.restart,this.supervisor):undefined;
    this.githubOAuth=options.githubOAuth?new GitHubOAuth(options.githubOAuth):undefined;
    this.auth=options.auth;this.defaultUser=options.defaultUser;
    this.allowUnauthenticated = options.allowUnauthenticated ?? false;
    this.identity = options.identity ? new Identity(options.identity,this.identityGuard) : undefined;
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 3000;
    this.hostUrl = options.hostUrl;
    this.hostToken = options.hostToken;
    this.releaseDir=options.releaseDir??process.cwd();
    this.browser = options.browser;
    this.publicDir = options.publicDir ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../public");
    this.secure = options.tls !== undefined;
    const handler = (request: IncomingMessage, response: ServerResponse) => {
      if(!this.drain.admit(response,request.url?.startsWith('/api/localsend/v2/')??false))return;
      void this.handleHttp(request, response).catch(error=>{
        if(response.destroyed)return;
        if(response.headersSent){response.destroy();return;}
        if(error instanceof IdentityUnavailableError){
          response.setHeader('cache-control','no-store');
          json(response,503,{error:'identity_unavailable'});
        }else json(response,500,{error:'Web operation failed'});
      });
    };
    this.http = options.tls ? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, handler) : createServer(handler);
    this.http.requestTimeout = 0;
    this.wsServer = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    this.drain = new WebDrain(this.http,this.wsServer,options);
    this.http.on("upgrade", (request, socket, head) => {
      void this.drain.upgrade(socket,()=>this.handleUpgrade(request, socket, head)).catch(error=>{
        if(socket.destroyed)return;
        if(error instanceof IdentityUnavailableError)socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        else socket.destroy();
      });
    });
    this.wsServer.on("headers", (headers, request) => {
      const digest = (request as IncomingMessage & {handlerDigest?:string}).handlerDigest;
      if (digest) headers.push('X-PI-Coffee-Web-Handler: ' + digest);
    });
    this.wsServer.on("connection", (socket, request) => {
      const route = (request as IncomingMessage & { coffeeRoute?: { hostUrl: string; hostToken: string; user?:string } }).coffeeRoute;
      const actor=(request as IncomingMessage & {coffeeActor?:string}).coffeeActor;
      const authorized=async()=>{if(this.identity){const session=await this.identity.authorize(request);return Boolean(session&&session.login===actor&&session.route.hostUrl===route?.hostUrl&&session.route.hostToken===route?.hostToken&&session.route.user===route?.user);}if(this.auth)return this.auth.principalOf(request)?.user===actor&&actor!==undefined;return true;};
      const owner = (request as IncomingMessage & {coffeeTransferOwner?:string}).coffeeTransferOwner ?? "local";
      const authority=transferAuthority(owner,route!,this.identity?.sessionKey(request)??this.auth?.principalOf(request)?.session);
      const bridge = new BrowserBridge(socket, {owner, actor, maintenance:this.maintenance, shutdown:this.drain.signal(),url: route?.hostUrl ?? this.hostUrl, token: route?.hostToken ?? this.hostToken, user:route?route.user:this.defaultUser, authorize:authorized,
        onFrame:(data,binary)=>{if(!binary){try{return this.transfers.grant(authority,JSON.parse(data.toString()));}catch{}}} });
      if (this.identity || this.auth) {
        let checking = false;
        const timer = setInterval(async () => {
          if(checking||this.drain.stopping) return; checking = true;
          try { if (!await authorized()) bridge.close(); }
          catch { bridge.close(); } finally { checking=false; }
        }, 5000);
        timer.unref(); socket.once("close", () => clearInterval(timer));
      }
      this.bridges.add(bridge);
      bridge.onClose = () => this.bridges.delete(bridge);
    });
  }

  /** Only the local supervisor can switch handlers. Identity and live sockets
   * belong to this entry, including when the previous handler is restored. */
  replaceBusiness(next: WebHandler): WebHandler {
    if (this.drain.stopping) throw Error("WebServer is shutting down");
    const previous = this.business;
    this.business = next;
    return previous;
  }

  /** Resolve only the co-located ephemeral Host before opening this listener.
   * An explicit route and all administrator-owned identity routes stay fixed. */
  bindLocalHost(port: number) {
    if (this.started || this.http.listening || this.drain.stopping ||
        this.hostUrl !== 'ws://127.0.0.1:0/host' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw Error('Invalid local Host binding');
    }
    this.hostUrl = `ws://127.0.0.1:${port}/host`;
  }

  async start(): Promise<void> {
    if(this.drain.stopping)throw Error("WebServer is shutting down");
    if (this.started) return;
    if(!this.identity && !this.auth && !this.allowUnauthenticated && !["127.0.0.1","::1","localhost"].includes(this.host))throw new Error("Public Web binding requires Gitea identity. Explicit single-user demo mode is not multi-user isolation.");
    await new Promise<void>((resolvePromise, reject) => {
      const onError = (error: Error) => {
        this.http.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.http.off("error", onError);
        resolvePromise();
      };
      this.http.once("error", onError);
      this.http.once("listening", onListening);
      this.http.listen(this.port, this.host);
    });
    this.started = true;
  }

  address(): WebAddress {
    const address = this.http.address();
    if (address === null || typeof address === "string") throw new Error("WebServer is not listening");
    return { host: this.host, port: address.port };
  }

  /** `https` when started with TLS material, otherwise `http`. */
  get scheme(): "http" | "https" {
    return this.secure ? "https" : "http";
  }

  close(): Promise<void> {
    if (!this.started) return Promise.resolve();
    return this.drain.close(()=>{
      for (const bridge of this.bridges) bridge.close(1001);
      this.bridges.clear();
      this.transfers.close();
    });
  }

  private confirmRetired(key:string){
    const owner=this.retiredLogins.get(key);
    return owner?this.confirmLogout(owner):Promise.resolve(true);
  }

  private revoke(owner:string,routes:UserRoute[],keys:string[]){
    for(const key of keys)this.retiredLogins.set(key,owner);
    for(const bridge of this.bridges)if(bridge.owner===owner)bridge.close();
    this.transfers.revoke(owner);
    const records=this.revocations.get(owner)??new Map<string,{route:UserRoute;pending?:Promise<boolean>}>();
    for(const route of routes){
      const id=transferAuthority(owner,route).binding;
      if(!records.has(id))records.set(id,{route:{...route}});
    }
    this.revocations.set(owner,records);
    return this.confirmLogout(owner);
  }

  // Revocation is idempotent. A failed or lost acknowledgement only allows
  // another revocation, never a fresh session carrying old SSHME authority.
  private async confirmLogout(owner:string){
    const records=this.revocations.get(owner);
    if(!records)return true;
    await Promise.all([...records].map(([key,row])=>{
      row.pending??=this.hostApi(row.route,'/api/revoke-files','POST',{},undefined,5000)
        .then(async response=>{
          if(!response.ok){await response.body?.cancel();return false;}
          if((await response.json())?.ok!==true)return false;
          records.delete(key);
          return true;
        }).catch(()=>false).finally(()=>{row.pending=undefined;});
      return row.pending;
    }));
    if(!records.size&&this.revocations.get(owner)===records){
      this.revocations.delete(owner);
      for(const [key,id] of this.retiredLogins)if(id===owner)this.retiredLogins.delete(key);
    }
    return !this.revocations.has(owner);
  }

  private rejectMaintenance(response:ServerResponse){
    const error=this.maintenance.error();
    if(!error)return false;
    json(response,503,{error});
    return true;
  }

  private async handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const target=parseRequestTarget(request.url);
    if(!target){json(response,400,{error:'Invalid request target'});return;}
    const path=target.pathname;
    if(path==='/internal/github-refresh') {
      const bearer=request.headers.authorization?.replace(/^Bearer /,'');
      const allowed=this.identity?this.identity.authorizesHost(request):Boolean(this.hostToken&&bearer&&timingSafeEqual(createHash('sha256').update(this.hostToken).digest(),createHash('sha256').update(bearer).digest()));
      if(!allowed||request.headers.origin||request.headers.cookie){json(response,401,{error:'Host authorization required'});return;}
      if(request.method!=='POST'){json(response,405,{error:'Use POST'});return;}
      if(!this.githubOAuth){json(response,503,{error:'github_refresh_unavailable'});return;}
      if(this.githubRefreshRequests>=32){json(response,503,{error:'github_refresh_unavailable'});return;}
      this.githubRefreshRequests++;
      try {
        const input=await readJson(request,8192,10000);
        if(!githubSecret(input.refreshToken)){json(response,400,{error:'Invalid refresh request'});return;}
        // A refresh response can be lost on either leg. Do not submit that
        // grant again, even after the Host's transient retry interval.
        const owner = digest(JSON.stringify([request.headers[USER_HEADER], bearer]));
        if(this.identity && !this.identity.authorizesHost(request)){json(response,401,{error:'Host authorization required'});return;}
        if(this.rejectMaintenance(response))return;
        // Same upper bound as oauthCredentials for the provider grant.
        const renewed = await this.githubRefreshes.redeem(owner,input.refreshToken,Date.now()+366*86400000,
          () => this.githubOAuth!.refresh(input.refreshToken));
        if(this.identity && !this.identity.authorizesHost(request)){json(response,401,{error:'Host authorization required'});return;}
        json(response,200,renewed);
      }catch(error){const reconnect=error instanceof Error&&error.message==='github_reconnect_required';json(response,reconnect?409:503,{error:reconnect?'github_reconnect_required':'github_refresh_unavailable'});}finally{this.githubRefreshRequests--;}return;
    }
    if (path === "/healthz") {
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ ok: true, role: "web" }));
      return;
    }
    if(path==='/auth/me')response.setHeader('X-PI-Coffee-Maintenance','1');
    if (this.identity && await this.identity.handle(request, response)) return;
    if (this.auth && await this.auth.handle(request,response,this.authGuard)) return;
    if (path==="/auth/me") {
      response.setHeader('cache-control','no-store');
      const session=await this.identity?.authorize(request);
      if(this.identity && !session){json(response,401,{error:"Login required",loginUrl:"/auth/login"});return;}
      json(response,200,{auth:Boolean(this.identity),user:session?{id:session.id,login:session.login}:this.defaultUser??null});return;
    }
    if (this.auth && !this.auth.principalOf(request) && (path.startsWith('/api/') || isShellPath(path))) {
      if(path.startsWith('/api/'))json(response,401,{error:"Login required"});
      else {response.writeHead(302,{location:loginDestination('/login',path)});response.end();}return;
    }
    if(path==='/api/service-health'){
      const session=await this.identity?.authorize(request),principal=this.auth?.principalOf(request);
      if((this.identity&&!session)||(this.auth&&!principal)){json(response,401,{error:'Login required'});return;}
      if(request.method!=='GET'){json(response,405,{error:'Use GET'});return;}
      if(target.search){json(response,400,{error:'Selectors not supported'});return;}
      const owner=session?'id:'+session.id:principal?'login:'+principal.user:undefined;
      const actor=session?.login??principal?.user;
      const route=session?.route??{hostUrl:this.hostUrl,hostToken:this.hostToken??'',user:principal?.user??this.defaultUser};
      const userScope=session?'gitea-'+session.id:principal?.user??this.defaultUser??null;
      const scope=session?'identity:'+session.id:principal?'auth:'+principal.user:'local';
      let health:ReturnType<typeof publicHostHealth>;
      let unavailable='unreachable';
      try{
        const reply=await this.hostApi(route,path,'GET',undefined,actor,4000);
        unavailable='unknown';
        if(reply.ok){
          const body=await reply.json();
          const decision=await this.business.decide({scope,path:'/api/engines',method:'GET'});
          health=publicHostHealth(body,actor===this.backupAdministrator,decision.forward?decision.visibleAgents:[]);
        }else await reply.body?.cancel();
      }catch{/* Web remains observable during a Host outage. */}
      if((session&&!(await this.identity!.authorize(request)))||
         (principal&&this.auth!.principalOf(request)?.user!==principal.user)){
        json(response,401,{error:'Login required'});return;
      }
      json(response,200,{userScope,web:{state:'healthy',observedAt:new Date().toISOString()},
        historyOperator:Boolean(owner&&this.maintenanceOperators.has(owner)),
        ...(health??{host:{state:unavailable,observedAt:null}})});
      return;
    }
    if(path==='/api/plugins'||path==='/api/plugins/selection'){
      const session=await this.identity?.authorize(request),principal=this.auth?.principalOf(request);
      if((this.identity&&!session)||(this.auth&&!principal)){json(response,401,{error:'Login required'});return;}
      const change=path==='/api/plugins/selection';
      const actor=session?'id:'+session.id:principal?'login:'+principal.user:undefined;
      const operator=Boolean(actor&&this.pluginOperators.has(actor));
      if(request.method!==(change?'POST':'GET')){json(response,405,{error:'Invalid method'});return;}
      if(change&&(!operator||!(this.identity?this.identity.originAllowed(request):this.auth?.originAllowed(request)))){
        json(response,403,{error:'plugin_selection_forbidden'});return;
      }
      if(change&&request.headers['x-coffee-expected-scope']!==encodeURIComponent(session?'gitea-'+session.id:principal!.user)){
        json(response,409,{error:'plugin_account_changed'});return;
      }
      if(target.search){json(response,400,{error:'Selectors not supported'});return;}
      const route=session?.route??{hostUrl:this.hostUrl,hostToken:this.hostToken??'',user:principal?.user??this.defaultUser};
      try{
        const input=change?await readJson(request,1024,5000):undefined;
        const reply=await this.hostApi(route,'/api/plugins','GET',undefined,undefined,5000);
        if(!reply.ok){await reply.body?.cancel();throw Error('Inventory unavailable');}
        const raw=await reply.json() as {policy?:unknown};
        const inventory=publicPluginInventory(raw);
        if(!inventory)throw Error('Inventory unavailable');
        const policy=this.pluginPolicy;
        const live=policyState(raw.policy);
        const managed=operator&&live&&(this.supervisor||JSON.stringify(live)===JSON.stringify(policy.read()))?live:undefined;
        const authorized=async()=>{
          if(session){
            const current=await this.identity!.authorize(request);
            return current?.id===session.id&&current.route.user===route.user&&
              current.route.hostUrl===route.hostUrl&&current.route.hostToken===route.hostToken;
          }
          return !principal||this.auth!.principalOf(request)?.session===principal.session;
        };
        if(!await authorized()){
          json(response,401,{error:'Login required'});return;
        }
        const userScope=session?'gitea-'+session.id:principal?.user??this.defaultUser??null;
        if(change){
          if(this.rejectMaintenance(response))return;
          if(!managed){json(response,409,{error:'unconfirmed_plugin_state'});return;}
          if(this.supervisor||input?.plugin==='desktop-runner'){
            // Only the Host can revoke live desktop bindings and observe
            // cleanup. Shared-file installations use the same route.
            // Selection has no path, user or operator fields from the browser.
            const result=await this.hostApi(route,path,'POST',{owner:actor,selection:input},session?.login??principal?.user,5000);
            if(!await authorized()){await result.body?.cancel();json(response,401,{error:'Login required'});return;}
            if(result.status===403){await result.body?.cancel();json(response,403,{error:'plugin_selection_forbidden'});return;}
            const state=result.ok?policyState((await result.json() as {policy:unknown}).policy):undefined;
            if(!result.ok){
              const detail=await result.json().catch(()=>null) as {error?:string}|null;
              if(detail?.error==='desktop_stop_unconfirmed'){
                json(response,409,{error:detail.error});return;
              }
            }
            if(!state||state.instance!==managed.instance||state.generation!==managed.generation+1){
              json(response,409,{error:'plugin_selection_changed'});return;
            }
            json(response,200,{userScope,policy:state});return;
          }
          try{json(response,200,{userScope,policy:policy.change(input)});}
          catch{json(response,409,{error:'plugin_selection_changed'});}
          return;
        }
        json(response,200,{...inventory,userScope,policy:managed});
      }catch{json(response,503,{error:'plugin_inventory_unavailable'});}
      return;
    }
    if(path==='/api/release-center/maintenance'||path==='/api/release-center'||path==='/api/release-center/rollback'||path==='/api/release-center/deploy'){
      const session=await this.identity?.authorize(request),principal=this.auth?.principalOf(request);
      const owner=session?'id:'+session.id:principal?'login:'+principal.user:undefined;
      if(!owner){json(response,401,{error:'Login required'});return;}
      if(!this.maintenanceOperators.has(owner)){json(response,403,{error:'release_center_forbidden'});return;}
      const route=session?.route??{hostUrl:this.hostUrl,hostToken:this.hostToken??'',user:principal?.user};
      const userScope=session?'gitea-'+session.id:principal!.user;
      const authorized=async()=>{
        if(session){
          const current=await this.identity!.authorize(request);
          return current?.id===session.id&&current.route.user===route.user&&
            current.route.hostUrl===route.hostUrl&&current.route.hostToken===route.hostToken;
        }
        return this.auth!.principalOf(request)?.session===principal!.session;
      };
      response.setHeader('cache-control','no-store');
      if(request.headers['x-coffee-expected-scope']!==undefined&&
        request.headers['x-coffee-expected-scope']!==encodeURIComponent(userScope)){
        json(response,409,{error:'account_changed'});return;
      }
      if(path.endsWith('/maintenance')){
        if(!this.supervisor){json(response,403,{error:'maintenance_forbidden'});return;}
        try{
          if(request.headers['x-coffee-expected-scope']!==encodeURIComponent(userScope))throw new RollbackError(409);
          let intent;
          if(request.method==='GET'){
            const fields=[...target.searchParams.keys()].join(',');
            const operationId=target.searchParams.get('operationId'),key=target.searchParams.get('key');
            if(fields==='key'&&maintenanceKey(key))intent={action:'maintenance-preview',key,...(!this.rollbackOperators.has(owner)?{noRollback:true}:{})};
            else if(fields==='operationId'&&rollbackId(operationId))intent={action:'result',operationId};
            else throw new RollbackError(400);
          }else if(request.method==='POST'){
            if(!(this.identity?this.identity.originAllowed(request):this.auth!.originAllowed(request)))throw new RollbackError(403);
            const body=await readJson(request,2048,5000).catch(()=>{throw new RollbackError(400);});
            if(target.search||!maintenanceConfirmation(body)||!rollbackId(body.operationId))throw new RollbackError(400);
            if(!await authorized())throw new RollbackError(403);
            if(body.action==='force'){
              // Only an already admitted waiting job can request an upgrade.
              // The supervisor rechecks ownership, current work and permissions.
              const job=this.maintenance.read();
              if(job?.phase!=='draining'||job.operationId!==body.operationId||job.deadline<=Date.now())throw new RollbackError(403);
              intent=body;
            }else{
              if(this.maintenance.blocked())throw new RollbackError(403);
              intent={action:'maintenance',...body,...(!this.rollbackOperators.has(owner)?{noRollback:true}:{})};
            }
          }else throw new RollbackError(405);
          const answer=await supervisorIntent(this.supervisor,owner,intent);
          if(!await authorized())throw new RollbackError(401);
          if(!answer.ok)throw new RollbackError(answer.error==='forbidden'?403:answer.error==='not_found'?404:
            ['busy','conflict'].includes(answer.error)?409:503);
          if(intent.action==='maintenance-preview'){
            const preview=publicMaintenancePreview(answer.preview,intent.key);
            if(!preview)throw new RollbackError(409);
            json(response,200,{userScope,preview});
          }else{
            const status=publicMaintenanceResult(answer.operation,intent.operationId);
            if(!status)throw new RollbackError(404);
            json(response,request.method==='POST'&&status.state==='submitted'?202:200,{userScope,...status});
          }
        }catch(error){json(response,error instanceof RollbackError?error.status:503,{error:'maintenance_unavailable'});}
        return;
      }
      const reverse=path.endsWith('/rollback');
      if(path.endsWith('/deploy')||reverse&&this.supervisor){
        const action=reverse?'rollback':'deploy';
        if(reverse&&!this.rollbackOperators.has(owner)){json(response,403,{error:'rollback_forbidden'});return;}
        if(!this.supervisor){json(response,403,{error:'deploy_forbidden'});return;}
        try{
          let intent;
          if(request.method==='GET'){
            const operationId=target.searchParams.get('operationId');
            if([...target.searchParams.keys()].join(',')!=='operationId'||!rollbackId(operationId))throw new RollbackError(400);
            intent={action:'result',operationId};
          }else if(request.method==='POST'){
            if(!(this.identity?this.identity.originAllowed(request):this.auth!.originAllowed(request)))
              throw new RollbackError(403);
            if(request.headers['x-coffee-expected-scope']!==encodeURIComponent(userScope))throw new RollbackError(409);
            const body=await readJson(request,2048,5000).catch(()=>{throw new RollbackError(400);});
            if(!body||typeof body!=='object'||Array.isArray(body))throw new RollbackError(400);
            const {webGeneration,...input}=body;
            if(target.search||!rollbackRequest(input)||webGeneration!==undefined&&
               (!Number.isSafeInteger(webGeneration)||webGeneration<0))throw new RollbackError(400);
            const report=await this.releaseCenter(owner,userScope,route);
            const entry=(reverse?report.rollbacks:report.candidates).find(plan=>plan.eligible&&
              plan.key===input.key&&plan.generation===input.generation&&plan.webGeneration===webGeneration&&
              (plan.plugin??null)===input.plugin&&plan.planSha256===input.planSha256&&
              plan.version===input.version&&plan.commit===input.commit);
            if(!report.aligned||report.source!=='current'||!entry)throw new RollbackError(409);
            const path=entry.impact.join(',');
            const selected=path==='business,web'&&webGeneration!==undefined&&!input.plugin?(reverse?'rollback-pair':'upgrade-pair'):
              path==='business'&&!input.plugin?(reverse?'rollback-host':'upgrade-host'):
              path==='web'&&!input.plugin?(reverse?'rollback-web':'upgrade-web'):
              path==='plugin'&&input.plugin?(reverse?'rollback-plugin':'upgrade-plugin'):
              path==='assets'&&!input.plugin?action:undefined;
            if(!selected||!report.allowedActions.includes(selected))throw new RollbackError(403);
            if(!await authorized()||this.maintenance.blocked())throw new RollbackError(403);
            intent={...input,...(webGeneration!==undefined?{webGeneration}:{}),action:selected};
          }else throw new RollbackError(405);
          const answer=await supervisorIntent(this.supervisor,owner,intent);
          if(!await authorized())throw new RollbackError(401);
          if(!answer.ok)throw new RollbackError(answer.error==='forbidden'?403:
            answer.error==='not_found'?404:['busy','conflict'].includes(answer.error)?409:503);
          const op=answer.operation;
          if(op?.operationId!==intent.operationId||!(reverse?['rollback','rollback-plugin','rollback-web','rollback-host','rollback-pair']:['deploy','upgrade-plugin','upgrade-web','upgrade-host','upgrade-pair']).includes(op.action)||
             intent.action!=='result'&&intent.action!==op.action)throw new RollbackError(404);
          const partial=op.action==='rollback-plugin'&&op.rollback==='partial';
          const state=op.phase==='succeeded'?(reverse?(partial?'partial_rollback':'rolled_back'):'published'):op.phase==='failed'?'blocked':
            ['accepted','running'].includes(op.phase)?'submitted':'unconfirmed';
          const verified=state==='published'||state==='rolled_back'||state==='partial_rollback';
          const plugin=op.action==='upgrade-plugin'||op.action==='rollback-plugin';
          if(verified&&plugin&&(!['runner.inspect','desktop-runner'].includes(op.member?.id)||
            releaseVersion(op.member?.version)==='unknown'))throw new RollbackError(503);
          if(verified&&(!Number.isSafeInteger(op.generation)||op.generation<1||releaseCommit(op.commit).length!==40))
            throw new RollbackError(503);
          if(verified&&reverse&&releaseVersion(op.version)==='unknown')throw new RollbackError(503);
          json(response,request.method==='POST'&&state==='submitted'?202:200,
            {userScope,operationId:intent.operationId,state,...(verified?{commit:op.commit,generation:op.generation}:{}),
             ...(verified&&reverse?{version:op.version}:{}),
             ...(verified&&(op.channel==='cli'||op.channel==='web')?{channel:op.channel}:{}),
             ...(verified&&typeof op.member?.digest==='string'&&/^[a-f0-9]{64}$/.test(op.member.digest)?
               {memberDigest:op.member.digest}:{}),
             ...(verified&&reverse&&rollbackId(op.originalOperationId)?{originalOperationId:op.originalOperationId}:{}),
             ...(verified&&plugin?{plugin:op.member.id,memberVersion:op.member.version}:{})});
        }catch(error){json(response,error instanceof RollbackError?error.status:503,{error:action+'_unavailable'});}
        return;
      }
      const rollbackEnabled=!this.supervisor&&this.rollbacks?.allows(owner)===true;
      if(path.endsWith('/rollback')){
        if(!this.rollbacks||!rollbackEnabled){json(response,403,{error:'rollback_forbidden'});return;}
        try{
          let receipt;
          if(request.method==='GET'){
            if([...target.searchParams.keys()].join(',')!=='operationId')throw new RollbackError(400);
            receipt=await this.rollbacks.status(owner,target.searchParams.get('operationId'));
          }else if(request.method==='POST'){
            if(!(this.identity?this.identity.originAllowed(request):this.auth!.originAllowed(request)))
              throw new RollbackError(403);
            if(request.headers['x-coffee-expected-scope']!==encodeURIComponent(userScope))
              throw new RollbackError(409);
            if(target.search)throw new RollbackError(400);
            const input=await readJson(request,2048,5000).catch(()=>{throw new RollbackError(400);});
            receipt=await this.rollbacks.submit(owner,input,()=>this.releaseCenter(owner,userScope,route),async()=>
              await authorized()&&!this.maintenance.blocked());
          }else throw new RollbackError(405);
          if(!await authorized())throw new RollbackError(401);
          json(response,receipt.state==='submitted'&&request.method==='POST'?202:200,{userScope,...receipt});
        }catch(error){json(response,error instanceof RollbackError?error.status:503,{error:'rollback_unavailable'});}
        return;
      }
      if(request.method!=='GET'){json(response,405,{error:'Use GET'});return;}
      if(target.search){json(response,400,{error:'Selectors not supported'});return;}
      const report=await this.releaseCenter(owner,userScope,route);
      if(!await authorized()){json(response,401,{error:'Login required'});return;}
      json(response,200,{...report,rollbackEnabled:report.supervisorRollback||report.pluginRollbackEnabled||report.webRollbackEnabled||report.hostRollbackEnabled||report.pairRollbackEnabled||rollbackEnabled});return;
    }
    if(path==='/api/history-pressure'){
      const session=await this.identity?.authorize(request),principal=this.auth?.principalOf(request);
      const owner=session?'id:'+session.id:principal?'login:'+principal.user:undefined;
      if(!owner){json(response,401,{error:'Login required'});return;}
      if(!this.maintenanceOperators.has(owner)){json(response,403,{error:'history_pressure_forbidden'});return;}
      if(request.method!=='GET'){json(response,405,{error:'Use GET'});return;}
      if(target.search){json(response,400,{error:'Selectors not supported'});return;}
      const route=session?.route??{hostUrl:this.hostUrl,hostToken:this.hostToken??'',user:principal?.user};
      try{
        const reply=await this.hostApi(route,path,'GET',undefined,undefined,3000);
        if(!reply.ok){await reply.body?.cancel();throw Error('Host unavailable');}
        const snapshot=publicHistoryPressure(await reply.json());
        const current=session?await this.identity!.authorize(request):undefined;
        if((session&&(!current||current.id!==session.id||current.route.user!==route.user||
            current.route.hostUrl!==route.hostUrl||current.route.hostToken!==route.hostToken))||
           (principal&&this.auth!.principalOf(request)?.session!==principal.session)){
          json(response,401,{error:'Login required'});return;
        }
        json(response,200,{...snapshot,userScope:session?'gitea-'+session.id:principal!.user});
      }catch{json(response,503,{error:'history_pressure_unavailable'});}
      return;
    }
    if(path==='/api/maintenance'){
      const session=await this.identity?.authorize(request),principal=this.auth?.principalOf(request);
      if((this.identity&&!session)||(this.auth&&!principal)){json(response,401,{error:'Login required'});return;}
      if(request.method!=='GET'){json(response,405,{error:'Use GET'});return;}
      const owner=session?'id:'+session.id:principal?'login:'+principal.user:undefined;
      const operator=Boolean(owner&&this.maintenanceOperators.has(owner));
      if(operator)response.setHeader('X-PI-Coffee-Operator','1');
      if(target.searchParams.has('view')&&!operator){json(response,403,{error:'maintenance_forbidden'});return;}
      if([...target.searchParams.keys()].some(key=>key!=='view') ||
        (target.searchParams.has('view')&&target.searchParams.get('view')!=='operator')){
        json(response,400,{error:'invalid_maintenance_request'});return;
      }
      const userScope=session?'gitea-'+session.id:principal?.user??this.defaultUser??null;
      const view=()=>maintenanceStatus(this.maintenance,userScope,operator);
      const initial=view();
      if(this.supervisor&&!initial.blocked&&request.headers['x-coffee-resume']==='1'){
        // Only on initial attachment/reconnect. Do not poll the Host per tab
        // while the gateway is holding a maintenance gate or a live socket.
        const route=session?.route??{hostUrl:this.hostUrl,hostToken:this.hostToken??'',user:principal?.user??this.defaultUser};
        let usable=false;
        try{
          const reply=await this.hostApi(route,'/api/service-health','GET',undefined,undefined,2000);
          if(reply.ok){
            const health=publicHostHealth(await reply.json(),false);
            usable=health?.host.state==='healthy'&&!health.host.maintenance;
          }else await reply.body?.cancel();
        }catch{/* A listening Web never attests to the selected Host. */}
        const current=session?await this.identity!.authorize(request):undefined;
        if(session&&(!current||current.id!==session.id||current.route.user!==route.user||
             current.route.hostUrl!==route.hostUrl||current.route.hostToken!==route.hostToken)||
           principal&&this.auth!.principalOf(request)?.session!==principal.session){
          json(response,401,{error:'Login required'});return;
        }
        const latest=view();
        if(!usable&&!latest.blocked){
          json(response,200,{userScope,blocked:true,error:'host_unavailable'});return;
        }
        json(response,200,latest);return;
      }
      json(response,200,initial);return;
    }
    if(path === '/api/restart') {
      try{
        const session=await this.identity?.authorize(request),principal=this.auth?.principalOf(request);
        const owner=session?'id:'+session.id:principal?'login:'+principal.user:undefined;
        if(!owner){json(response,401,{error:'Login required'});return;}
        if(!['GET','POST'].includes(request.method??'')){json(response,405,{error:'Use GET or POST'});return;}
        if(!this.restarts){json(response,request.method==='GET'?200:503,{available:false,error:'restart_unconfigured'});return;}
        if(!this.restarts.allows(owner)){json(response,403,{error:'restart_forbidden'});return;}
        // New tabs pin restart intent to the account that opened the page.
        // Older /restart clients still use the original same-origin contract.
        const expectedScope=request.headers['x-coffee-expected-scope'];
        if((this.supervisor&&request.method==='POST'||expectedScope!==undefined)&&expectedScope!==encodeURIComponent(session?'gitea-'+session.id:principal!.user)){
          json(response,409,{error:'restart_account_changed'});return;
        }
        const authorized=async()=>{
          if(session){
            const fresh=await this.identity!.authorize(request);
            return fresh?.id===session.id&&fresh.route.user===session.route.user&&
              fresh.route.hostUrl===session.route.hostUrl&&fresh.route.hostToken===session.route.hostToken;
          }
          const fresh=this.auth?.principalOf(request);
          return !!fresh&&!!principal&&fresh.user===principal.user&&fresh.session===principal.session;
        };
        if(request.method==='GET'){
          const view=await this.restarts.status(owner,new URL(request.url??'/', 'http://localhost').searchParams.get('id')??undefined);
          if(!await authorized()){json(response,401,{error:'Login required'});return;}
          json(response,200,view);return;
        }
        if(!(this.identity?this.identity.originAllowed(request):this.auth!.originAllowed(request))){json(response,403,{error:'Invalid origin'});return;}
        let input;try{input=await readJson(request,1024,5000);}catch{json(response,400,{error:'invalid_restart_request'});return;}
        if(!await authorized()){json(response,401,{error:'Login required'});return;}
        if(this.rejectMaintenance(response))return;
        json(response,202,await this.restarts.request(owner,input));
      }catch(error){json(response,error instanceof RestartError?error.status:503,{error:error instanceof RestartError?error.code:'restart_unavailable'});}return;
    }
    if(path === '/api/client-address') {
      if(this.identity && !await this.identity.authorize(request)) {json(response,401,{error:'Login required'});return;}
      if(request.method!=='GET'){json(response,405,{error:'Use GET'});return;}
      response.setHeader('cache-control','no-store');
      json(response,200,clientAddress(request.socket.remoteAddress));return;
    }
    if(path === '/api/github-accounts' || path === '/auth/github/callback') {
      try {
        const session=await this.identity?.authorize(request);
        const user=session?.login??this.auth?.principalOf(request)?.user;
        if(!user){json(response,401,{error:'Login with Gitea to manage GitHub accounts'});return;}
        const route=session?.route??{hostUrl:this.hostUrl,hostToken:this.hostToken??'',user};
        const authorized = async () => session
          ? (await this.identity!.authorize(request))?.id === session.id
          : this.auth?.principalOf(request)?.user === user;
        if(this.rejectMaintenance(response))return;
        if(path==='/auth/github/callback'){
          if(request.method!=='GET'||!this.githubOAuth){json(response,400,{error:'GitHub OAuth is not configured'});return;}
          await this.githubOAuth.callback(request,response,user,async credentials=>{
            if(!await authorized() || this.maintenance.blocked())throw Error('Login or Host unavailable');
            const r=await this.hostApi(route,'/api/github-accounts','POST',{action:'bind',...credentials});
            if(!r.ok)throw Error('Host rejected authorization');
          });return;
        }
        if(request.method!=='POST'){json(response,405,{error:'Use POST'});return;}
        if(!(this.identity?this.identity.originAllowed(request):this.auth!.originAllowed(request))){json(response,403,{error:'Invalid origin'});return;}
        // This hint only rejects stale tabs. Authentication still determines the route.
        const expected=request.headers['x-coffee-expected-scope'];
        if(expected!==undefined&&expected!==encodeURIComponent(session?'gitea-'+session.id:user)){
          json(response,409,{error:'账号已改变，请重新打开 GitHub 账号或仓库选择器。'});return;
        }
        const input=await readJson(request);
        if(!await authorized()){json(response,401,{error:'Login required'});return;}
        if(this.rejectMaintenance(response))return;
        if(input.action==='connect'){
          if(!this.githubOAuth){json(response,409,{error:'管理员尚未配置 GitHub OAuth App'});return;}
          json(response,200,this.githubOAuth.start(request,user));return;
        }
        if(!['list','delete','check'].includes(input.action)){json(response,400,{error:'Invalid account operation'});return;}
        const result=await this.hostApi(route,'/api/github-accounts','POST',{action:input.action,id:input.id});
        json(response,result.status,{...await result.json(),oauthConfigured:Boolean(this.githubOAuth)});
      }catch(error){if(error instanceof IdentityUnavailableError)throw error;json(response,502,{error:'GitHub account management unavailable'});}return;
    }
    if(/^\/api\/conversations\/[^/]+\/(meta|page|changes|content|commands|recent-page|recent-content|native-export|deliveries|desktop-receipt|control-receipt|upload-receipt)$/.test(path)) {
      response.setHeader('cache-control','no-store');
      if(request.method!=='GET'){json(response,405,{error:'Use GET'});return;}
      const session=await this.identity?.authorize(request);
      if(this.identity&&!session){json(response,401,{error:'Login required'});return;}
      try {
        const route=session?.route??{hostUrl:this.hostUrl,hostToken:this.hostToken??'',user:this.auth?.principalOf(request)?.user??this.defaultUser};
        const upstreamUrl=new URL(route.hostUrl);upstreamUrl.protocol=upstreamUrl.protocol==='wss:'?'https:':'http:';upstreamUrl.pathname=path;upstreamUrl.search=new URL(request.url??'/', 'http://web').search;
        let signal=this.drain.signal(path.endsWith('/native-export')?120000:path.endsWith('/meta')?3000:10000);
        // A departed reader no longer needs its place in the Host's history queue.
        // This cancellation is deliberately not attached to workspace mutations.
        if(path.endsWith('/recent-page')){
          if(response.destroyed)return;
          const viewer=new AbortController();
          response.once('close',()=>{if(!response.writableFinished)viewer.abort();});
          signal=AbortSignal.any([signal,viewer.signal]);
        }
        const init:RequestInit={headers:{authorization:`Bearer ${route.hostToken}`,...(route.user?{[USER_HEADER]:route.user}:{})},signal,redirect:'error'};
        // The gateway has not sent any bytes to the browser yet. Only repeat a
        // read on a broken connection before headers, within the same deadline.
        // Receipt GETs already have one bounded retry at the browser boundary.
        const upstream=await fetch(upstreamUrl,init).catch(error=>{
          const cause=error?.cause?.code;
          if(!['ECONNRESET','EPIPE','UND_ERR_SOCKET'].includes(cause)
            || path.endsWith('/commands') || path.endsWith('/native-export')
            || init.signal?.aborted || response.destroyed || this.drain.stopping)throw error;
          return fetch(upstreamUrl,init);
        });
        if(path.endsWith('/native-export')&&upstream.ok){const body=Buffer.from(await upstream.arrayBuffer());response.writeHead(200,{'content-type':'text/markdown; charset=utf-8','content-disposition':upstream.headers.get('content-disposition')??'attachment; filename=conversation.md'});response.end(body);return;}
        if(upstream.status===401){await upstream.body?.cancel();json(response,502,{error:'Host route authorization unavailable'});return;}
        const userScope=session?`gitea-${session.id}`:this.auth?.principalOf(request)?.user??this.defaultUser??null;
        json(response,upstream.status,{...await upstream.json(),userScope});
      }catch{if(!response.destroyed)json(response,502,{error:'sync_unavailable'});}
      return;
    }
    if(path === '/api/release') {
      try {
        const session=await this.identity?.authorize(request);if(this.identity&&!session){json(response,401,{error:'Login required'});return;}
        if(request.method!=='GET'){json(response,405,{error:'Method not allowed'});return;}
        const route=session?.route??{hostUrl:this.hostUrl,hostToken:this.hostToken??'',user:this.auth?.principalOf(request)?.user??this.defaultUser};
        const actor = session?.login ?? this.auth?.principalOf(request)?.user;
        const upstream=await this.hostApi(route,'/api/release','GET',undefined,actor);const body=upstream.ok?await upstream.json():{};
        const backend=await readReleaseIdentity(this.releaseDir),entry=this.browser?.current();
        const frontend=entry??await readReleaseIdentity(this.publicDir,'release-manifest.json');
        const worker=this.business.observe?await readBusinessRelease(this.releaseDir,this.business):undefined;
        const hostWorker=body.hostBusinessCommit?{hostBusinessCommit:releaseCommit(body.hostBusinessCommit),
          hostBusinessVersion:releaseVersion(body.hostBusinessVersion)}:{};
        json(response,200,{...hostWorker,...(worker?{webBusinessCommit:worker.commit,webBusinessVersion:worker.version}:{}),webBackendCommit:backend.commit,webVersion:backend.version,pageBuild:entry?.id,frontendCommit:frontend.commit,frontendVersion:frontend.version,hostBackendCommit:releaseCommit(body.hostBackendCommit),hostVersion:releaseVersion(body.hostVersion),hostPlugins:publicPluginReleases(body.hostPlugins),desktopPlugin:publicDesktopPlugin(body.desktopPlugin),diskBackup:actor ? publicDiskBackupStatus(body.diskBackup) : undefined});
      }catch{json(response,503,{error:'Release status unavailable'});}return;
    }
    const engineRoute = /^\/api\/engines\/([a-z][a-z0-9-]{0,49})(?:\/retry)?$/.exec(path);
    const engineRead = path === '/api/engines' || Boolean(engineRoute);
    const storage = path === '/api/storage' || path === '/api/storage/preview';
    if(storage || path === "/api/backup" || path === "/api/completion-speech" || path === "/api/mishu" || path === "/api/workspace" || engineRead || path === "/api/runtime" || path === "/api/skills" || path === "/api/runners" || path === "/api/sshme") {
      const business = this.business;
      const session = await this.identity?.authorize(request);
      const principal = this.auth?.principalOf(request);
      if ((this.identity && !session) || (this.auth && !principal)) {json(response,401,{error:"Login required"});return;}
      const scope = session ? `identity:${session.id}` : principal ? `auth:${principal.user}` : "local";
      // A different tab may have replaced the login cookie since the form
      // opened. Refuse before reading the password or forwarding the request.
      if(path==='/api/sshme'&&(session||principal)&&request.headers['x-coffee-expected-scope']!==
          encodeURIComponent(session?'gitea-'+session.id:principal!.user)){
        json(response,409,{error:'账号或页面已改变，请在当前账号重新打开 /sshme。'});return;
      }
      const method = request.method ?? "";
      try {
        if((storage || engineRead || path === "/api/runtime") && method !== "GET") {json(response,405,{error:"Method not allowed"});return;}
        if(storage && request.url !== path){json(response,400,{error:'Unexpected storage parameters'});return;}
        if(method === "POST" && (this.identity ? !this.identity.originAllowed(request) : this.auth ? !this.auth.originAllowed(request) : request.headers.origin !== `${this.scheme}://${request.headers.host}`)) {json(response,403,{error:"Invalid origin"});return;}
        const write=method!=='GET'||path.endsWith('/retry');
        if(write&&this.rejectMaintenance(response))return;
        const input=method!=='POST'?undefined:path==='/api/runners'?await readRunnerInput(request):
          await readJson(request,path==='/api/sshme'?1024*1024:65536);
        const expected=request.headers['x-coffee-expected-scope'];
        if((path==='/api/mishu'||path==='/api/backup')&&(session||principal)){
          // Compare only with the authenticated Web identity, including on
          // legacy Host routes. The header cannot choose an actor or target.
          const bound=path==='/api/mishu'?['submitGoal','dispatchGoal','goalStatus'].includes(input?.action):
            input?.action==='plugin-run';
          if((bound||expected!==undefined)&&expected!==encodeURIComponent(session?'gitea-'+session.id:principal!.user)){
            json(response,409,{error:path==='/api/mishu'?'账号已改变，请重新打开 MISHU。':'账号已改变，请重新打开备份面板。'});
            return;
          }
        }
        if(path==='/api/runners'&&isWorkConnectionAction(input?.action)&&(session||principal)&&
           expected!==encodeURIComponent(session?'gitea-'+session.id:principal!.user)){
          json(response,409,{error:'temporary_target_scope_changed'});return;
        }
        if(path==='/api/workspace'&&typeof input?.action==='string'&&input.action.startsWith('github_')&&
          expected!==undefined&&expected!==encodeURIComponent(session?'gitea-'+session.id:principal?.user??this.defaultUser??'')){
          json(response,409,{error:'账号已改变，请重新打开 GitHub 仓库选择器。'});return;
        }
        const skillEngine=path==='/api/skills'&&typeof input?.engine==='string'?input.engine:undefined;
        const decision = await business.decide({scope, method, path, skillEngine});
        if (decision.handlerDigest) response.setHeader('x-pi-coffee-web-handler',decision.handlerDigest);
        if(!decision.forward){json(response,decision.status,{error:decision.error});return;}
        // Reading the body or consulting the handler may outlive a logout,
        // expiry or route change. Never fall back to the default Host on loss.
        const current=session ? await this.identity!.authorize(request) : undefined;
        const live=principal ? this.auth!.principalOf(request) : undefined;
        if (session && (!current || current.id!==session.id || current.login!==session.login ||
              current.route.user!==session.route.user || current.route.hostUrl!==session.route.hostUrl ||
              current.route.hostToken!==session.route.hostToken) ||
            principal && (!live || live.user!==principal.user || live.session!==principal.session)) {
          json(response,401,{error:"Login required"});return;
        }
        const route=session?.route ?? {hostUrl:this.hostUrl,hostToken:this.hostToken ?? "",user:principal?.user ?? this.defaultUser};
        if(write&&this.rejectMaintenance(response))return;
        const viewer=storage ? new AbortController() : undefined;
        if(viewer){
          response.setHeader('cache-control','no-store');
          if(response.destroyed)return;
          response.once('close',()=>{if(!response.writableFinished)viewer.abort();});
        }
        const result=await this.hostApi(route,path,method,input,path==='/api/backup'?session?.login??principal?.user:undefined,undefined,viewer?.signal);
        if(result.status===401){await result.body?.cancel();json(response,502,{error:'Host route authorization unavailable'});return;}
        const body=await result.json();
        if(storage){
          const current=session ? await this.identity!.authorize(request) : undefined;
          const live=principal ? this.auth!.principalOf(request) : undefined;
          if(session && (!current || current.id!==session.id || current.login!==session.login || current.route.user!==route.user ||
              current.route.hostUrl!==route.hostUrl || current.route.hostToken!==route.hostToken) ||
              principal && (!live || live.user!==principal.user || live.session!==principal.session)){
            json(response,401,{error:'Login required'});return;
          }
          // The Host's storage user can differ from the Web login. Never let
          // an upstream payload provide the browser account binding.
          const userScope=session?'gitea-'+session.id:principal?.user??this.defaultUser??null;
          json(response,result.status,{...body,userScope});return;
        }
        if(decision.visibleAgents&&engineRead&&result.ok){
          const agents=new Set(decision.visibleAgents);
          if(Array.isArray(body.engines))body.engines=body.engines.filter((row:{id?:string})=>row?.id&&agents.has(row.id));
          for(const key of ['chatEngines','contextResetEngines'])if(Array.isArray(body[key]))body[key]=body[key].filter((id:string)=>agents.has(id));
          if(body.forkModes&&typeof body.forkModes==='object')body.forkModes=Object.fromEntries(Object.entries(body.forkModes).filter(([id])=>agents.has(id)));
        }
        if(result.ok&&path==='/api/workspace'){
          if(method === 'GET' && Array.isArray(body?.conversations))this.timing?.workspaceRead(response);
          if(body?.scope&&body?.url){
            if((session&&!await this.identity!.authorize(request))||(principal&&!this.auth!.principalOf(request))){
              json(response,401,{error:'Login required'});return;
            }
            if(!this.transfers.grant(transferAuthority(scope,route,this.identity?.sessionKey(request)??principal?.session),body)){
              json(response,429,{error:'Transfer grant unavailable'});return;
            }
          }
        }
        json(response,result.status,body);
      } catch (error) {if(error instanceof IdentityUnavailableError) throw error;json(response,502,{error:"VM unavailable or invalid request"});}
      return;
    }
    if (path.startsWith("/api/localsend/v2/")) {
      const release=this.business.retain?.('transfer');
      if(release){
        if(response.destroyed){release();return;}
        response.once('close',release);
      }
      await this.proxyLocalSend(request, response);
      return;
    }
    if (this.identity && (isShellPath(path)) && !await this.identity.authorize(request)) {
      response.writeHead(302,{location:loginDestination("/auth/login",path)});response.end();return;
    }
    const scoped = /^\/assets\/([a-f0-9]{64})\/(.+)$/.exec(path);
    const entry = isShellPath(path) ? this.browser?.current() : undefined;
    if (scoped || entry) {
      const build = scoped ? this.browser?.get(scoped[1]) : entry;
      const file = scoped ? scoped[2] : 'index.html';
      const asset = build?.read(file);
      if (!asset || (scoped && (file==='index.html' || request.url?.split('?')[0]!==path))) {
        response.writeHead(404);response.end();return;
      }
      response.writeHead(200,{'content-type':asset.contentType,'content-length':asset.body.length,
        'x-content-type-options':'nosniff','cache-control':scoped?'public, max-age=31536000, immutable':'no-store'});
      response.end(request.method==='HEAD'?undefined:asset.body);return;
    }
    const asset = resolveAsset(path);
    if (asset === undefined) {
      response.writeHead(404);
      response.end();
      return;
    }
    try {
      const cached = await this.readAsset(asset.file);
      const cacheControl = assetCacheControl(asset.file);
      const headers: Record<string, string> = { "content-type": asset.contentType, "cache-control": cacheControl, vary: "accept-encoding" };
      if (cacheControl !== "no-store") {
        headers.etag = cached.etag;
        if (request.headers["if-none-match"] === cached.etag) {
          response.writeHead(304, headers);
          response.end();
          return;
        }
      }
      let body = cached.body;
      if (cached.compressible && /\bgzip\b/.test(String(request.headers["accept-encoding"] ?? ""))) {
        cached.gzipped ??= await gzipAsync(cached.body);
        body = cached.gzipped;
        headers["content-encoding"] = "gzip";
      }
      headers["content-length"] = String(body.length);
      response.writeHead(200, headers);
      response.end(request.method === "HEAD" ? undefined : body);
    } catch {
      response.writeHead(asset.file === "index.html" ? 500 : 404, { "content-type": "text/plain; charset=utf-8" });
      response.end(asset.file === "index.html" ? "PI Coffee shell is not installed" : "Not found");
    }
  }

  /** Shell files, re-read only when their size or mtime changes; gzip is computed once per version. */
  private async readAsset(file: string): Promise<CachedAsset> {
    const path = resolve(this.publicDir, file);
    const info = await stat(path);
    const known = this.assets.get(path);
    if (known && known.mtimeMs === info.mtimeMs && known.size === info.size) return known;
    const body = await readFile(path);
    const asset: CachedAsset = {
      mtimeMs: info.mtimeMs, size: info.size, body,
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 22)}"`,
      compressible: body.length >= 1024 && !/\.(png|ico|woff2)$/.test(file),
    };
    if (body.length <= 16 * 1024 * 1024) this.assets.set(path, asset);
    return asset;
  }

  /** Same-origin LocalSend v2 streaming proxy (ADR-0010 §4) when direct browser-to-VM transfer is unreachable. */
  private async proxyLocalSend(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const session=this.identity ? await this.identity.authorize(request) : undefined;
    if (this.identity && !session) { json(response, 401, { message: "Login required" }); return; }
    const principal=this.auth?.principalOf(request);
    if (this.auth && !principal) { json(response, 401, { message: "Login required" }); return; }
    const scope=session ? `identity:${session.id}` : principal ? `auth:${principal.user}` : "local";
    const route=session?.route??{hostUrl:this.hostUrl,hostToken:this.hostToken??'',user:principal?.user??this.defaultUser};
    const owner=transferAuthority(scope,route,this.identity?.sessionKey(request)??principal?.session);
    const reqUrl = new URL(request.url ?? "/", "http://localhost");
    let preparation:unknown;
    if(reqUrl.pathname==='/api/localsend/v2/prepare-upload'&&request.method==='POST'){
      try{preparation=await readJson(request,65536,30000);}
      catch{json(response,400,{message:'Invalid upload request'});return;}
      if((session&&!await this.identity!.authorize(request))||(principal&&!this.auth!.principalOf(request))){
        json(response,401,{message:'Login required'});return;
      }
    }
    if(request.method==='POST'&&this.rejectMaintenance(response))return;
    const selected=this.transfers.resolve(owner,reqUrl,request.method??'GET');
    if('status' in selected){json(response,selected.status,{message:selected.message});return;}
    if(selected.finish)response.once('close',selected.finish);
    const baseUrl=selected.url;
    let target: URL;
    try { target = new URL(reqUrl.pathname + reqUrl.search, baseUrl); }
    catch { json(response, 502, { message: "Invalid transfer target" }); return; }
    if (selected.prepared) {
      try {
        const upstream = await fetch(target, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(preparation), redirect: "error", signal:this.drain.signal(30000) });
        const data = await upstream.json().catch(() => ({})) as Record<string, unknown>;
        if(upstream.ok&&!selected.prepared(data)){
          json(response,409,{message:'Invalid or conflicting transfer session'});return;
        }
        json(response, upstream.status, data);
      } catch { json(response, 502, { message: "Transfer service unreachable" }); }
      return;
    }
    const requester = target.protocol === "https:" ? httpsRequest : httpRequest;
    const headers: Record<string, string> = {};
    for (const key of ["content-type", "content-length", "range"]) {
      const value = request.headers[key];
      if (typeof value === "string") headers[key] = value;
    }
    const upstreamReq = requester(target, { method: request.method ?? "GET", headers,signal:this.drain.signal() }, (upstreamRes) => {
      if(response.destroyed){upstreamRes.destroy();return;}
      upstreamRes.once("error",()=>response.destroy());
      const outHeaders: Record<string, string | string[]> = {};
      for (const key of ["content-type", "content-length", "content-disposition", "content-security-policy", "cache-control", "x-content-type-options", "referrer-policy", "content-range", "accept-ranges"]) {
        const value = upstreamRes.headers[key];
        if (value !== undefined) outHeaders[key] = value;
      }
      response.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
      upstreamRes.pipe(response);
    });
    upstreamReq.on("error", () => {
      if(response.destroyed)return;
      if (!response.headersSent) json(response, 502, { message: "Transfer stream failed" });
      else response.destroy();
    });
    request.on("aborted", () => upstreamReq.destroy());
    response.on("close", () => { if (!response.writableEnded) upstreamReq.destroy(); });
    request.pipe(upstreamReq);
  }

  private async releaseCenter(owner:string,userScope:string,route:UserRoute) {
    const reply=this.supervisor?await supervisorIntent(this.supervisor,owner,{action:'releases'}).catch(()=>undefined):undefined;
    const runtime=await this.hostApi(route,'/api/release-center/runtime','GET',undefined,undefined,3000)
      .then(async r=>{if(r.ok)return r.json();await r.body?.cancel();}).catch(()=>undefined);
    const web=await readBusinessRelease(this.releaseDir,this.business);
    const browser=this.browser?.current()??await readReleaseIdentity(this.publicDir,'release-manifest.json');
    const report=await readReleaseCenter({file:this.supervisor?undefined:this.releaseCenterFile,owner,userScope,gate:this.maintenance,
      supervised:!!this.supervisor,observation:reply?.ok?reply.observation:undefined,
      browser,web,host:runtime?.host,inventory:runtime?.inventory});
    const observed=reply?.ok&&reply.observation?.owner===owner;
    const allowedActions=observed&&Array.isArray(reply.webPermissions)?
      ['deploy','upgrade-plugin','upgrade-web','upgrade-host','upgrade-pair','rollback','rollback-plugin','rollback-web','rollback-host','rollback-pair']
       .filter(action=>reply.webPermissions.includes(action)&&(!action.startsWith('rollback')||this.rollbackOperators.has(owner))):[];
    const maintenanceVisible=observed&&Array.isArray(reply.webPermissions)&&reply.webPermissions.includes('maintenance-preview');
    const maintenanceKeys=maintenanceVisible&&Array.isArray(reply.observation.maintenanceKeys)?
      reply.observation.maintenanceKeys.slice(0,16).filter(maintenanceKey):[];
    return {...report,supervised:!!this.supervisor,allowedActions,maintenanceKeys,
      maintenanceEnabled:Boolean(maintenanceVisible&&reply.webPermissions.includes('maintenance')),
      lastMaintenance:maintenanceVisible&&rollbackId(reply.observation.lastMaintenance)?reply.observation.lastMaintenance:undefined,
      webDeploymentEnabled:allowedActions.includes('upgrade-web'),
      hostDeploymentEnabled:allowedActions.includes('upgrade-host'),hostRollbackEnabled:allowedActions.includes('rollback-host'),
      pairDeploymentEnabled:allowedActions.includes('upgrade-pair'),pairRollbackEnabled:allowedActions.includes('rollback-pair'),
      webRollbackEnabled:allowedActions.includes('rollback-web'),deploymentEnabled:Boolean(observed&&
      Array.isArray(reply.webPermissions)&&reply.webPermissions.includes('deploy')),
      pluginDeploymentEnabled:Boolean(observed&&Array.isArray(reply.webPermissions)&&reply.webPermissions.includes('upgrade-plugin')),
      pluginRollbackEnabled:Boolean(observed&&this.rollbackOperators.has(owner)&&
        Array.isArray(reply.webPermissions)&&reply.webPermissions.includes('rollback-plugin')),
      supervisorRollback:Boolean(observed&&this.rollbackOperators.has(owner)&&
        Array.isArray(reply.webPermissions)&&reply.webPermissions.includes('rollback')),
      lastRollback:observed&&this.rollbackOperators.has(owner)&&rollbackId(reply.observation.lastRollback)?
        reply.observation.lastRollback:undefined,
      lastDeployment:observed&&rollbackId(reply.observation.lastDeployment)?reply.observation.lastDeployment:undefined};
  }

  private hostApi(route: UserRoute, path:string, method:string, value?:unknown,actor?:string,timeout=125000,viewer?:AbortSignal) {
    const url=new URL(route.hostUrl);url.protocol=url.protocol==="wss:" ? "https:" : "http:";url.pathname=path;url.search="";
    const limit=this.drain.signal(timeout);
    return fetch(url,{method,headers:{authorization:`Bearer ${route.hostToken}`,"content-type":"application/json",...(route.user?{[USER_HEADER]:route.user}:{}),...(actor?{[ACTOR_HEADER]:actor}:{})},...(value===undefined ? {} : {body:JSON.stringify(value)}),signal:viewer?AbortSignal.any([limit,viewer]):limit,redirect:"error"});
  }

  private async assertHostCompatibility(route: { hostUrl: string; hostToken: string; user?:string }): Promise<void> {
    const response = await this.hostApi(route, "/healthz", "GET");
    if (!response.ok) throw new Error("Host health check failed");
    const health = await response.json() as { protocolVersion?: unknown };
    if (health.protocolVersion !== SUPPORTED_HOST_PROTOCOL) {
      throw new Error(`Unsupported Host protocol version: ${String(health.protocolVersion)}`);
    }
  }

  private async handleUpgrade(request: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): Promise<void> {
    const target=parseRequestTarget(request.url);
    if(!target){socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');return;}
    const path=target.pathname;
    if (path !== "/ws") {
      socket.destroy();
      return;
    }
    let transferOwner="local",actor:string|undefined;
    let route:{hostUrl:string;hostToken:string;user?:string} = { hostUrl: this.hostUrl, hostToken: this.hostToken ?? "",user:this.defaultUser };
    if(this.auth){
      const principal=this.auth.principalOf(request);
      if(!principal){socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");return;}
      if(!this.auth.originAllowed(request)){socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");return;}
      actor=principal.user;route.user=principal.user;transferOwner=`auth:${principal.user}`;
    }
    if (this.identity) {
      if (!this.identity.originAllowed(request)) { socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return; }
      const session = await this.identity.authorize(request);
      if(this.drain.stopping||socket.destroyed)return;
      if (!session) { socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); return; }
      if(this.maintenance.blocked()){socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');return;}
      actor=session.login;route = session.route;transferOwner=`identity:${session.id}`;
      try {
        const readiness=await this.hostApi(route,"/api/workspace","GET");
        await readiness.body?.cancel();
        if(!readiness.ok)throw new Error("VM workspace mode required");
      } catch {if(!socket.destroyed)socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");return;}
      (request as IncomingMessage & { coffeeRoute?: unknown }).coffeeRoute = session.route;
    }
    if(this.drain.stopping||socket.destroyed)return;
    try {
      if(this.maintenance.blocked())throw Error('Host maintenance');
      // New handshakes follow the current handler. Established bridges remain
      // entirely on this resident entry, including pending answers and pings.
      const release=this.business.retain?.('bridge');
      if(release)socket.once('close',release);
      const decision = await this.business.decide({scope:transferOwner,method:'UPGRADE',path});
      if(!decision.forward)throw Error('Upgrade unavailable');
      (request as IncomingMessage & {handlerDigest?:string}).handlerDigest = decision.handlerDigest;
      await this.assertHostCompatibility(route);
    } catch {
      if(!socket.destroyed)socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    if(this.drain.stopping||socket.destroyed)return;
    // A logout can race the Host readiness and compatibility reads.
    if ((this.identity && !await this.identity.authorize(request)) ||
        (this.auth && this.auth.principalOf(request)?.user !== actor)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");return;
    }
    if(this.drain.stopping||socket.destroyed)return;
    if(this.maintenance.blocked()){socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');return;}
    (request as IncomingMessage & {coffeeActor?:string}).coffeeActor=actor;
    (request as IncomingMessage & { coffeeTransferOwner?:string }).coffeeTransferOwner=transferOwner;
    (request as IncomingMessage & { coffeeRoute?: unknown }).coffeeRoute=route;
    this.wsServer.handleUpgrade(request, socket, head, (websocket) => {
      this.wsServer.emit("connection", websocket, request);
    });
  }
}

interface BrowserBridgeOptions {
  maintenance:MaintenanceGate;
  owner:string;
  shutdown:AbortSignal;
  actor?:string;
  authorize?:()=>Promise<boolean>;
  onFrame?:(data: RawData, isBinary: boolean)=>void|boolean;
  user?: string;
  url: string;
  token?: string;
}

class BrowserBridge {
  readonly owner:string;
  private readonly authorize?:()=>Promise<boolean>;
  private readonly onFrame?:BrowserBridgeOptions['onFrame'];
  private readonly maintenance:MaintenanceGate;
  private readonly browser: WebSocket;
  private readonly host: HostClient;
  private hostUnsubscribe?: () => void;
  private connected = false;
  private closed = false;
  private messageQueue: Promise<void> = Promise.resolve();
  onClose: () => void = () => undefined;

  constructor(browser: WebSocket, options: BrowserBridgeOptions) {
    this.browser = browser;
    this.maintenance = options.maintenance;
    this.owner=options.owner;this.authorize=options.authorize;this.onFrame=options.onFrame;
    this.host = new HostClient({
      ...options,
      onUnavailable: (error) => {
        if(this.rejectMaintenance())return;
        this.sendGatewayError("host_unavailable", error.message);
        this.close();
      },
    });
    browser.on("message", (data: RawData, isBinary: boolean) => {
      if(this.rejectMaintenance())return;
      this.messageQueue = this.messageQueue.then(() => this.handleMessage(data, isBinary)).catch(() => undefined);
    });
    browser.on("close", () => this.close());
    browser.on("error", () => this.close());
  }

  close(code?:number): void {
    if (this.closed) return;
    this.closed = true;
    this.hostUnsubscribe?.();
    this.hostUnsubscribe = undefined;
    this.host.close();
    if (this.browser.readyState !== WebSocket.CLOSED) this.browser.close(code);
    this.onClose();
  }

  private send(data: RawData | string, isBinary = false): void {
    if (this.closed || this.browser.readyState !== WebSocket.OPEN) return;
    try {
      this.browser.send(data, { binary: isBinary });
    } catch {
      this.close();
    }
  }

  private sendGatewayError(code: string, message: string): void {
    this.send(JSON.stringify({ v: 1, type: "error", code, message }));
  }

  private rejectMaintenance(){
    const error=this.maintenance.error();
    if(!error)return false;
    this.sendGatewayError(error,'Host 暂停接收新请求，请保留草稿。');
    this.close(1013);
    return true;
  }

  private async handleMessage(data: RawData, isBinary: boolean): Promise<void> {
    if (this.closed) return;
    try {
      if(this.authorize && !await this.authorize()){this.close();return;}
      if(this.closed||this.rejectMaintenance())return;
      if (!this.connected) {
        await this.host.connect();
        if(this.closed||this.rejectMaintenance())return;
        if(this.authorize && !await this.authorize()){this.close();return;}
        if(this.closed||this.rejectMaintenance())return;
        this.hostUnsubscribe = this.host.onFrame((hostData, hostBinary) => {
          if(this.onFrame?.(hostData, hostBinary)===false){
            this.sendGatewayError('transfer_unavailable','Transfer grant unavailable');return;
          }
          this.send(hostData, hostBinary);
        });
        this.connected = true;
      }
      this.host.send(data, isBinary);
    } catch (error) {
      if(error instanceof IdentityUnavailableError){this.close();return;}
      this.sendGatewayError("host_unavailable", error instanceof Error ? error.message : "Host is unavailable");
    }
  }
}

interface CachedAsset { mtimeMs: number; size: number; body: Buffer; etag: string; compressible: boolean; gzipped?: Buffer }
const gzipAsync = promisify(gzip);

/**
 * The shell itself is replaced in place on deploy, so it is never cached. The Diff
 * bundle's chunks are content-hashed by esbuild (diffs-<hash>.js) and never change
 * under the same name; its stable entry revalidates with an ETag instead.
 */
function assetCacheControl(file: string): string {
  if (/^vendor\/[A-Za-z0-9_]+-[A-Z0-9]{8}\.js$/.test(file)) return "public, max-age=31536000, immutable";
  if (file.startsWith("vendor/")) return "no-cache";
  return "no-store";
}
