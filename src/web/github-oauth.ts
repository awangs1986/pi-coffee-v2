import {OAuthAttempts,RefreshDeferred} from './oauth-state.js';
import {githubOAuthResponse,oauthCredentials,githubSecret,type GitHubCredentials} from '../shared/github-credentials.js';
import {createHash,randomBytes} from 'node:crypto';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {json} from '../shared/http.js';
export interface GitHubOAuthOptions {clientId:string;clientSecret:string;publicUrl:string;providerUrl?:string;}
/** Shared by unified and compatibility Web entrypoints. */
export function githubOAuthOptions(env:NodeJS.ProcessEnv=process.env):GitHubOAuthOptions|undefined {
 const clientId=env.PI_COFFEE_GITHUB_CLIENT_ID?.trim(),clientSecret=env.PI_COFFEE_GITHUB_CLIENT_SECRET?.trim();
 if(Boolean(clientId)!==Boolean(clientSecret))throw Error('Configure both GitHub OAuth client ID and secret');
 return clientId&&clientSecret?{clientId,clientSecret,publicUrl:env.PI_COFFEE_PUBLIC_URL?.trim()??''}:undefined;
}
/** Short-lived OAuth transactions only. Durable account credentials belong to Host. */
export class GitHubOAuth {
  private readonly pending=new OAuthAttempts<{user:string;browser:string;verifier:string}>();
  private readonly origin:string;
  private readonly provider:string;
  constructor(private readonly options:GitHubOAuthOptions){
    this.origin=new URL(options.publicUrl).origin;this.provider=options.providerUrl??'https://github.com';
    if(!options.clientId||!options.clientSecret)throw Error('GitHub OAuth App configuration is incomplete');
  }
  private browser(req:IncomingMessage){return createHash('sha256').update(req.headers.cookie??'').digest('hex');}
  start(req:IncomingMessage,user:string){
    const state=randomBytes(32).toString('base64url'),verifier=randomBytes(32).toString('base64url');
    this.pending.begin(state,{user,browser:this.browser(req),verifier},600000);
    const url=new URL('/login/oauth/authorize',this.provider);
    url.search=new URLSearchParams({client_id:this.options.clientId,redirect_uri:this.origin+'/auth/github/callback',scope:'repo read:user workflow offline_access',state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',prompt:'select_account'}).toString();
    return {authorizeUrl:url.href};
  }
  async callback(req:IncomingMessage,res:ServerResponse,user:string,bind:(credentials:GitHubCredentials)=>Promise<void>){
    const url=new URL(req.url??'/',this.origin),state=url.searchParams.get('state')??'',entry=this.pending.claim(state);
    const code=url.searchParams.get('code');
    if(!entry||entry.user!==user||entry.browser!==this.browser(req)||!code||code.length>2048||url.searchParams.has('error')){json(res,400,{error:'GitHub authorization expired or does not match this login; connect again'});return;}
    try {
      const response=await fetch(new URL('/login/oauth/access_token',this.provider),{method:'POST',headers:{accept:'application/json','content-type':'application/json'},body:JSON.stringify({client_id:this.options.clientId,client_secret:this.options.clientSecret,code,code_verifier:entry.verifier,redirect_uri:this.origin+'/auth/github/callback'}),redirect:'error',signal:AbortSignal.timeout(15000)});
      if(!response.ok)throw Error('OAuth rejected');
      const credentials = oauthCredentials(await githubOAuthResponse(response));
      if(!this.pending.current(entry,user))throw Error('GitHub authorization expired');
      await bind(credentials);
      res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"});
      res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>GitHub 已连接</title><p>GitHub 账号已连接。请关闭此窗口，返回 PI Coffee 刷新账号列表。</p></html>');
    }catch{json(res,502,{error:'GitHub connection failed; retry authorization. No shared account was used.'});}
  }
  async refresh(refreshToken:unknown):Promise<GitHubCredentials> {
    if(!githubSecret(refreshToken))throw Error('Invalid GitHub refresh credential');
    const response=await fetch(new URL('/login/oauth/access_token',this.provider),{method:'POST',headers:{accept:'application/json','content-type':'application/json'},body:JSON.stringify({client_id:this.options.clientId,client_secret:this.options.clientSecret,grant_type:'refresh_token',refresh_token:refreshToken}),redirect:'error',signal:AbortSignal.timeout(15000)});
    const result=await githubOAuthResponse(response) as Record<string,unknown>;
    if(result.error==='temporarily_unavailable')throw new RefreshDeferred();
    if(['bad_refresh_token','invalid_grant','expired_token'].includes(String(result.error)))throw Error('github_reconnect_required');
    if(!response.ok||result.error)throw Error('github_refresh_unavailable');
    const credentials=oauthCredentials(result);
    if(!credentials.refreshToken)throw Error('github_refresh_unavailable');
    return credentials;
  }

}
