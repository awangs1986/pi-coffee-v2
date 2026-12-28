import {randomBytes} from 'node:crypto';

// Text-only HTTPS client for Tencent's documented v2.4.10 iLink protocol.
// See docs/spec/mishu-wechat.md. No OpenClaw environment or local token import.
const origin = 'https://ilinkai.weixin.qq.com';
export interface WechatAccount {
  base:string;
  bot:string;
  user:string;
  token:string;
}
export const field = (v:unknown, limit=2048):v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= limit && !/[\u0000-\u001f\u007f]/u.test(v);

function trustedUrl(value:string, api:boolean) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !url.hostname.endsWith('.weixin.qq.com') || api &&
      (!/^ilinkai[a-z0-9-]*\.weixin\.qq\.com$/u.test(url.hostname) ||
        url.pathname !== '/' || url.search || url.hash)) throw Error('Invalid iLink destination');
  return api ? url.origin : url.href;
}

type Json = Record<string,unknown>;
export function object(value:unknown):value is Json {
  return typeof value === 'object' && !!value && !Array.isArray(value);
}

async function request(base:string, path:string, body?:Json, token?:string, signal?:AbortSignal) {
  const headers:Record<string,string> = {'iLink-App-Id':'bot','iLink-App-ClientVersion':String(0x02040a)};
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers.AuthorizationType = 'ilink_bot_token';
    headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64');
  }
  if (token) headers.Authorization = 'Bearer ' + token;
  const timeout = AbortSignal.timeout(path === 'getupdates' ? 40_000 : 15_000);
  const response = await fetch(trustedUrl(base,true) + '/ilink/bot/' + path, {
    method:body ? 'POST' : 'GET', headers, redirect:'error',
    body:body && JSON.stringify({...body,...(token ? {base_info:{channel_version:'2.4.10',bot_agent:'MISHU/1'}} : {})}),
    signal:signal ? AbortSignal.any([signal,timeout]) : timeout,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error('iLink HTTP unavailable');
  }
  const chunks:Buffer[] = [];
  let bytes = 0;
  if (!response.body) throw Error('Empty iLink response');
  const reader = response.body.getReader();
  for (;;) {
    const {done,value} = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 2_000_000) {await reader.cancel(); throw Error('Oversized iLink response');}
    chunks.push(Buffer.from(value));
  }
  // Node 22 supplies the literal source before a uint64 becomes an imprecise
  // JS number. Without that source an unsafe numeric ID is unusable.
  const raw = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
  const result:unknown = JSON.parse(raw,(name:string,value:unknown,context?:{source?:string}) =>
    name === 'message_id' && typeof value === 'number'
      ? context?.source ?? (Number.isSafeInteger(value) ? String(value) : undefined) : value);
  if (!object(result)) throw Error('Malformed iLink response');
  return result;
}

export async function startLogin() {
  const data = await request(origin,'get_bot_qrcode?bot_type=3',{local_token_list:[]});
  if (!field(data.qrcode) || !field(data.qrcode_img_content,4096)) throw Error('Invalid iLink login');
  return {base:origin, code:data.qrcode, loginUrl:trustedUrl(data.qrcode_img_content,false)};
}

export async function scanLogin(login:{base:string;code:string}, verify?:string):Promise<{
  state:'waiting'|'verify'|'scanned'|'expired'; account?:WechatAccount;
}> {
  const params = new URLSearchParams({qrcode:login.code});
  if (verify) params.set('verify_code',verify);
  const data = await request(login.base,'get_qrcode_status?' + params);
  if (data.status === 'scaned_but_redirect' && field(data.redirect_host,200)) {
    login.base = trustedUrl('https://' + data.redirect_host,true);
    return {state:'waiting'};
  }
  if (data.status === 'wait' || data.status === 'scaned') return {state:'waiting'};
  if (data.status === 'need_verifycode') return {state:'verify'};
  if (data.status !== 'confirmed') return {state:'expired'};
  if (!field(data.bot_token,8192) || !field(data.ilink_bot_id,256) || !field(data.ilink_user_id,256) ||
      data.ilink_bot_id === data.ilink_user_id) throw Error('Unverified iLink account');
  return {state:'scanned',account:{base:trustedUrl(String(data.baseurl ?? login.base),true),
    bot:data.ilink_bot_id,user:data.ilink_user_id,token:data.bot_token}};
}

export function updates(account:WechatAccount, cursor:string, signal:AbortSignal) {
  return request(account.base,'getupdates',{get_updates_buf:cursor},account.token,signal);
}

export function ownerText(account:WechatAccount, message:unknown) {
  if (!object(message) || message.from_user_id !== account.user || message.to_user_id !== account.bot ||
      message.message_type !== 1 || message.message_state !== 2 || message.group_id || message.delete_time_ms ||
      !field(message.message_id,128) || !/^[1-9]\d*$/u.test(message.message_id) ||
      !field(message.context_token,8192) || !Array.isArray(message.item_list) || message.item_list.length !== 1) return;
  const part:unknown = message.item_list[0];
  if (!object(part) || part.type !== 1 || !object(part.text_item)) return;
  const text = part.text_item.text, at = message.create_time_ms;
  if (typeof text !== 'string' || !text.trim() || text.length > 4000 || text.includes('\0') ||
      text.trimStart().startsWith('/') || at !== undefined && (typeof at !== 'number' || !Number.isSafeInteger(at))) return;
  return {id:message.message_id,text,at,context:message.context_token};
}

export async function reply(account:WechatAccount, id:string, context:string, text:string, signal:AbortSignal) {
  const result = await request(account.base,'sendmessage',{msg:{
    from_user_id:'', to_user_id:account.user, client_id:id, context_token:context,
    message_type:2,message_state:2,item_list:[{type:1,text_item:{text}}],
  }},account.token,signal);
  if (result.ret || result.errcode) return 'rejected';
  return result.ret === 0 ? 'accepted' : 'unknown';
}
