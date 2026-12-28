import {digest, OAuthAttempts, RefreshClaims, RefreshDeferred, type LoginGuard} from './oauth-state.js';
import {json} from '../shared/http.js';
import {conversationReturnTo,loginDestination} from './conversation-route.js';
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export interface UserRoute { hostUrl: string; hostToken: string; user?:string; /** Explicitly retain this Host's pre-scoping owner registry. */ legacyDefault?:boolean }
export function parseUserRoutes(text:string):Record<string,UserRoute> {
  return JSON.parse(text.replace(/^\uFEFF/,'')) as Record<string,UserRoute>;
}
export interface IdentityOptions {
  giteaUrl: string; clientId: string; clientSecret: string; publicUrl: string;
  /** Admin-owned routing configuration, re-read for each authorization check. */
  routes: () => Record<string, UserRoute>;
  fetch?: typeof fetch;
  sessionMs?: number;
  sharedHost?: boolean;
}
interface AuthorizedRoute { id: string; login: string; route: UserRoute }
function sameRoute(a:UserRoute|undefined,b:UserRoute){
  return !!a&&a.hostUrl===b.hostUrl&&a.hostToken===b.hostToken&&a.user===b.user;
}
interface Login extends AuthorizedRoute { token: string; refreshToken?: string; expires: number; checked: number; checking?: Promise<boolean> }
export class IdentityUnavailableError extends Error {
  constructor(){super('Gitea identity check temporarily unavailable');}
}
class IdentityRejectedError extends Error {
  constructor(readonly reason: 'provider_401' | 'provider_403' | 'account_changed_or_disabled' | 'refresh_rejected') {
    super(reason);
  }
}
const COOKIE = "coffee_session";
function cookie(req: IncomingMessage, name: string) { return (req.headers.cookie ?? "").split(';').map(v=>v.trim()).find(v=>v.startsWith(name+'='))?.slice(name.length+1); }
// The stable identity process holds the grants in memory. Never persist
// bearer cookies, include them in a release, or transfer them to Web handlers.
export class Identity {
  private readonly refreshes = new RefreshClaims<{token:string;refreshToken?:string}>();
  private sessions = new Map<string, Login>();
  private readonly states = new OAuthAttempts<{verifier:string;returnTo:string}>();
  private request: typeof fetch;
  readonly origin: string;
  constructor(private options: IdentityOptions,private readonly guard?:LoginGuard<UserRoute>) {
    this.origin = new URL(options.publicUrl).origin;
    if (!['http:', 'https:'].includes(new URL(options.giteaUrl).protocol)) throw new Error('Gitea URL must be HTTP(S)');
    this.request = options.fetch ?? fetch;
  }
  private setCookie(res: ServerResponse, name: string, value: string, age: number) {
    res.setHeader('set-cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${this.origin.startsWith('https:') ? '; Secure' : ''}`);
  }
  originAllowed(req: IncomingMessage) { return req.headers.origin === this.origin; }
  sessionKey(req: IncomingMessage) { return digest(cookie(req, COOKIE) ?? ''); }
  async authorize(req: IncomingMessage): Promise<AuthorizedRoute | undefined> {
    const value = cookie(req, COOKIE);
    if (!value) return;
    const key = digest(value);
    const session = this.currentLogin(key);
    if (!session) return;
    if (Date.now() - session.checked > 30000) {
      // HTTP polling and WebSocket verification share one provider read.
      session.checking ??= this.recheck(key, session).finally(() => { session.checking = undefined; });
      if (!await session.checking || this.currentLogin(key) !== session) return;
    }
    return {id:session.id, login:session.login, route:{...session.route}};
  }

  private invalidate(key:string,session:Login){
    // A delayed provider rejection must never revoke a later login.
    if(this.sessions.get(key)!==session)return;
    this.sessions.delete(key);
    void this.guard?.revoke(session.id,[session.route],[key]);
  }

  private currentLogin(key: string): Login | undefined {
    const session = this.sessions.get(key);
    if (!session) return;
    if (session.expires <= Date.now()) {
      console.info('[web-auth] session expired');
      this.invalidate(key,session);
      return;
    }
    let route: UserRoute | undefined;
    try { route = this.routes()[session.id]; } catch { throw new IdentityUnavailableError(); }
    if (!sameRoute(route,session.route)) {
      console.info('[web-auth] route changed');
      this.invalidate(key,session);
      return;
    }
    return session;
  }

  private async recheck(key: string, session: Login): Promise<boolean> {
    try {
      const user = await this.user(session.token).catch(async error => {
        if (!(error instanceof IdentityRejectedError) || error.reason !== 'provider_401' || !session.refreshToken) throw error;
        if (this.currentLogin(key) !== session) throw error;
        await this.refresh(session, session.refreshToken);
        return this.user(session.token);
      });
      if (String(user.id) !== session.id || user.login !== session.login || user.active === false || user.prohibit_login === true) throw new IdentityRejectedError('account_changed_or_disabled');
      session.checked = Date.now();
      return true;
    } catch (error) {
      if (!(error instanceof IdentityRejectedError)) throw error;
      console.info('[web-auth] session rejected', error.reason);
      this.invalidate(key,session);
      return false;
    }
  }

  private async refresh(session: Login, refreshToken: string): Promise<void> {
    try {
      const renewed = await this.refreshes.redeem(session.id, refreshToken, session.expires, async () => {
        const response = await this.request(new URL('/login/oauth/access_token', this.options.giteaUrl), {
          method: 'POST',
          body: new URLSearchParams({grant_type:'refresh_token', refresh_token:refreshToken,
            client_id:this.options.clientId, client_secret:this.options.clientSecret}),
          signal: AbortSignal.timeout(8000), redirect: 'error'
        });
        const tokens = await response.json() as {access_token?:string; refresh_token?:string; error?:string};
        if (tokens.error === 'temporarily_unavailable') throw new RefreshDeferred();
        if (!response.ok) {
          if ((response.status === 400 || response.status === 401) && tokens.error === 'invalid_grant') throw new IdentityRejectedError('refresh_rejected');
          throw new IdentityUnavailableError();
        }
        if (typeof tokens.access_token !== 'string' || !tokens.access_token) throw new IdentityUnavailableError();
        return {token:tokens.access_token, refreshToken:typeof tokens.refresh_token === 'string' ? tokens.refresh_token : undefined};
      });
      // Retain a rotated grant even if the subsequent identity read times out.
      session.token = renewed.token;
      console.info('[web-auth] access token renewed');
      if (renewed.refreshToken) session.refreshToken = renewed.refreshToken;
    } catch (error) {
      if (error instanceof IdentityRejectedError) throw error;
      throw new IdentityUnavailableError();
    }
  }

  private routes(): Record<string, UserRoute> {
    const routes=this.options.routes();const urls=new Set<string>();const tokens=new Set<string>();
    const scopedUrls=new Set<string>();const scopedTokens=new Set<string>();const resolved:Record<string,UserRoute>={};
    if(!routes || typeof routes!=="object" || Array.isArray(routes))throw new Error("Invalid VM routes");
    for(const [id,route] of Object.entries(routes)) {
      if(!/^[1-9][0-9]*$/.test(id) || !route || typeof route.hostToken!=="string" || !route.hostToken || !/^wss?:\/\//.test(route.hostUrl))throw new Error("Invalid VM route");
      if(route.legacyDefault!==undefined && typeof route.legacyDefault!=="boolean")throw new Error("Invalid legacy default route");
      const url=new URL(route.hostUrl).href;
      if(!this.options.sharedHost && (urls.has(url) || tokens.has(route.hostToken)))throw new Error("Each user needs an independent Host and token");
      const user=this.options.sharedHost ? route.legacyDefault===true ? undefined : "gitea-"+id : route.user;
      const scopedUrl=JSON.stringify([url,user??null]),scopedToken=JSON.stringify([route.hostToken,user??null]);
      if(scopedUrls.has(scopedUrl)||scopedTokens.has(scopedToken))throw new Error("Each user needs an independent Host scope");
      scopedUrls.add(scopedUrl);scopedTokens.add(scopedToken);resolved[id]={...route,user};
      urls.add(url);tokens.add(route.hostToken);
    }
    return resolved;
  }
  /** Service-only reverse OAuth exchange; no browser session can use this grant. */
  authorizesHost(req:IncomingMessage):boolean {
    const token=req.headers.authorization?.replace(/^Bearer /,''),user=req.headers['x-pi-coffee-user'];
    if(!token||user!==undefined&&typeof user!=='string')return false;
    try{return Object.values(this.routes()).some(route=>route.user===user&&timingSafeEqual(createHash('sha256').update(route.hostToken).digest(),createHash('sha256').update(token).digest()));}catch{return false;}
  }
  private async user(token: string) {
    try {
      const res = await this.request(`${this.options.giteaUrl.replace(/\/$/,'')}/api/v1/user`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000), redirect: 'error' });
      if (res.status === 401) throw new IdentityRejectedError('provider_401');
      if (res.status === 403) throw new IdentityRejectedError('provider_403');
      if (!res.ok) throw new IdentityUnavailableError();
      const user = await res.json() as {id?:number;login?:string;active?:boolean;prohibit_login?:boolean};
      if (!Number.isSafeInteger(user.id) || typeof user.login !== 'string') throw new IdentityUnavailableError();
      return { ...user, login: user.login };
    } catch (error) {
      if (error instanceof IdentityRejectedError) throw error;
      throw new IdentityUnavailableError();
    }
  }
  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const guard=this.guard;
    const url = new URL(req.url ?? '/', this.origin);
    if (!['/login','/auth/login','/auth/callback','/auth/logout','/api/me'].includes(url.pathname)) return false;
    res.setHeader('cache-control','no-store');
    try {
      if (url.pathname === '/login' && req.method === 'GET') {
        res.writeHead(302,{location:loginDestination('/auth/login',conversationReturnTo(url.searchParams.get('returnTo')))});
        res.end();return true;
      }
      if (url.pathname === '/auth/login' && req.method === 'GET') {
        const state = randomBytes(32).toString('hex'); const verifier = randomBytes(32).toString('base64url');
        const previous=cookie(req,'coffee_oauth'),returnTo=conversationReturnTo(url.searchParams.get('returnTo'));
        if (!this.states.begin(state,{verifier,returnTo},300000,Date.now(),{peer:req.socket.remoteAddress,previous})) {
          res.writeHead(429);res.end();return true;
        }
        this.setCookie(res,'coffee_oauth',state,300);
        const target = new URL('/login/oauth/authorize',this.options.giteaUrl);
        target.search = new URLSearchParams({client_id:this.options.clientId,redirect_uri:this.origin+'/auth/callback',response_type:'code',state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',scope:'read:user'}).toString();
        res.writeHead(302,{location:target.href});res.end();return true;
      }
      if (url.pathname === '/auth/callback' && req.method === 'GET') {
        const state = url.searchParams.get('state') ?? ''; const pending = cookie(req,'coffee_oauth') === state ? this.states.claim(state) : undefined;
        if (!pending) {
          res.writeHead(303,{'location':'/auth/login','cache-control':'no-store'});res.end();return true;
        }
        const code = url.searchParams.get('code'); if (!code) throw new Error('Missing login code');
        const response = await this.request(new URL('/login/oauth/access_token',this.options.giteaUrl), {method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:this.options.clientId,client_secret:this.options.clientSecret,code,redirect_uri:this.origin+'/auth/callback',code_verifier:pending.verifier}),signal:AbortSignal.timeout(8000),redirect:'error'});
        if (!response.ok) throw new Error('Login failed');
        const tokens = await response.json() as any;
        if (typeof tokens.access_token !== 'string') throw new Error('Login failed');
        const user = await this.user(tokens.access_token);
        // The browser may no longer send the old cookie. Retire expired
        // logins and superseded routes before allowing a new grant.
        const id=String(user.id),route=this.routes()[id];
        for(const [k,v] of this.sessions){
          if(v.expires<=Date.now()||v.id===id&&(!sameRoute(route,v.route)||v.login!==user.login||
            user.active===false||user.prohibit_login===true))this.invalidate(k,v);
        }
        if(guard&&this.states.current(pending,id)&&!await guard.ready(id)){
          json(res,503,{error:'logout_unconfirmed'});return true;
        }
        if (!route || !sameRoute(this.routes()[id],route) || user.active === false || user.prohibit_login === true) throw new Error('No authorized VM');
        if (!this.states.current(pending, String(user.id))) throw Error('Login expired');
        if(this.sessions.size >= 1000) throw new Error('Session capacity reached');
        const key = randomBytes(32).toString('hex'); const duration = this.options.sessionMs ?? 8*3600000;
        this.sessions.set(digest(key),{id:String(user.id),login:user.login,token:tokens.access_token,refreshToken:typeof tokens.refresh_token === 'string' ? tokens.refresh_token : undefined,expires:Date.now()+duration,checked:Date.now(),route:{...route}});
        this.setCookie(res,COOKIE,key,Math.floor(duration/1000));res.writeHead(302,{location:pending.returnTo});res.end();return true;
      }
      if(url.pathname === '/auth/logout' && req.method === 'POST') {
        if(!this.originAllowed(req)) throw new Error('Invalid origin');
        // Local revocation must not wait for or initiate a provider refresh.
        const value = cookie(req, COOKIE);
        const key = value ? digest(value) : undefined;
        const session = key ? this.sessions.get(key) : undefined;
        this.setCookie(res,COOKIE,'',0);
        if (session) {
          // The login snapshot is the authority for cleanup, even if the
          // inventory is temporarily unreadable or names another machine.
          this.states.revoke(session.id);
          const routes:UserRoute[]=[],keys:string[]=[];
          for(const [k,v] of this.sessions) if(v.id===session.id){
            routes.push(v.route);keys.push(k);this.sessions.delete(k);
          }
          if(guard&&!await guard.revoke(session.id,routes,keys)){
            json(res,503,{error:'logout_unconfirmed'});return true;
          }
        }else if(key&&guard&&!await guard.confirm(key)){
          json(res,503,{error:'logout_unconfirmed'});return true;
        }
        res.writeHead(204);res.end();return true;
      }
      if(url.pathname === '/api/me' && req.method === 'GET') {
        const session=await this.authorize(req);
        if(!session) {
          res.writeHead(401,{'content-type':'application/json; charset=utf-8'});
          res.end(JSON.stringify({error:'Login required',loginUrl:'/auth/login'}));
          return true;
        }
        res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:session.id,login:session.login}));return true;
      }
      res.writeHead(405);res.end();
    } catch (error) {
      if (url.pathname === '/api/me' && error instanceof IdentityUnavailableError) {
        res.writeHead(503,{'content-type':'application/json; charset=utf-8'});
        res.end(JSON.stringify({error:'identity_unavailable'}));
        return true;
      }
      if (req.method === 'GET' && url.pathname !== '/api/me') {
        // OAuth provider cookies belong to Gitea: a local retry cannot sign out
        // that account. Offer both actions without redirecting into a loop.
        const giteaLogin = new URL('/user/login', this.options.giteaUrl).href.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
        res.writeHead(401,{'content-type':'text/html; charset=utf-8','referrer-policy':'no-referrer','content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"});
        res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>重新登录 · PI Coffee</title><style>body{margin:0;background:#f7f7f7;color:#222;font:16px/1.6 system-ui,sans-serif;min-height:100dvh;display:grid;place-items:center}main{max-width:440px;margin:24px;padding:28px;border:1px solid #ddd;border-radius:16px;background:white}h1{font-size:22px;margin:0 0 12px}p{color:#555}nav{display:flex;gap:12px;flex-wrap:wrap}a{display:inline-block;padding:10px 16px;border:1px solid #ccc;border-radius:8px;color:#222;text-decoration:none}a.primary{background:#222;color:white;border-color:#222}a:focus-visible{outline:3px solid #7c9cc3;outline-offset:3px}</style></head><body><main><h1>请重新登录</h1><p>本次登录未能完成，或当前 Gitea 账号尚未配置工作区。</p><nav><a class="primary" href="/auth/login">重新登录</a><a href="${giteaLogin}" target="_blank" rel="noopener noreferrer">切换 Gitea 账号</a></nav><p>需要换账号？先打开 Gitea，从右上角账号菜单退出并登录其他账号，再回到这里点击“重新登录”。仅重试会继续使用 Gitea 当前登录的账号。</p></main></body></html>`);
      } else {
        res.writeHead(401,{'content-type':'text/plain; charset=utf-8'});res.end('登录或 VM 授权无效。请重新登录，或联系管理员检查固定 VM 路由。');
      }
    }
    return true;
  }
}
