import {expect, vi} from 'vitest';
import type {HostServer} from '../../src/host/server.js';

export function post(host: HostServer, input: Record<string, unknown>, user?: string) {
  return fetch('http://127.0.0.1:' + host.address().port + '/api/mishu', {
    method:'POST', headers:{authorization:'Bearer fixture', 'content-type':'application/json',
      ...(user ? {'x-pi-coffee-user':user} : {})}, body:JSON.stringify(input),
  });
}

export const loginUrl = 'https://liteapp.weixin.qq.com/fixture';
export const credentials = {status:'confirmed', bot_token:'synthetic-secret', ilink_bot_id:'bot@im.bot',
  ilink_user_id:'alice@im.wechat', baseurl:'https://ilinkai.weixin.qq.com'};

// Only loopback can reach a real socket. Intercept at the iLink HTTPS boundary,
// keeping the production parser, request builder and Host polling loop in use.
export function iLink(bot: (path:string, body:any, signal:AbortSignal) => Response | Promise<Response>) {
  const local = globalThis.fetch, paths:string[] = [];
  const intercept: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return local(input, init);
    if (url.origin !== 'https://ilinkai.weixin.qq.com' || init?.redirect !== 'error') throw Error('Forbidden network');
    paths.push(url.pathname + url.search);
    const headers = new Headers(init.headers);
    if (url.pathname.endsWith('/get_bot_qrcode') && init.method === 'POST' && !headers.has('authorization'))
      return Response.json({qrcode:'private-flow', qrcode_img_content:loginUrl});
    if (url.pathname.endsWith('/get_qrcode_status') && init.method === 'GET' && url.searchParams.get('qrcode') === 'private-flow')
      return Response.json(credentials);
    if (headers.get('authorization') !== 'Bearer synthetic-secret') throw Error('Invalid fixture bot');
    return bot(url.pathname, JSON.parse(String(init.body)), init.signal!);
  };
  vi.stubGlobal('fetch', intercept);
  return paths;
}

export async function begin(host: HostServer, targetId:string|string[], user?:string) {
  const api = (input:Record<string,unknown>) => post(host,input,user);
  const {rosterToken} = await (await api({action:'openRoster'})).json();
  const saved = await api({action:'commitRoster', rosterToken, operationId:'enable', expectedRevision:0,
    selectedIds:Array.isArray(targetId) ? targetId : [targetId]});
  expect(saved.status).toBe(200);
  const {secretaryId} = await saved.json();
  return {secretaryId, call:(action:string, args = {}) => api({action,secretaryId,...args})};
}

export async function pair(call: (action:string,args?:object)=>Promise<Response>) {
  const {pairId} = await (await call('wechatLogin')).json();
  expect(await (await call('wechatScan',{pairId})).json()).toMatchObject({state:'scanned'});
  expect(await (await call('wechatConfirm',{pairId})).json()).toMatchObject({paired:true,active:false});
  return pairId;
}

export function inbound(message_id:string, text:string, create_time_ms:number) {
  return {message_id, create_time_ms, from_user_id:credentials.ilink_user_id, to_user_id:credentials.ilink_bot_id,
    message_type:1,message_state:2,context_token:'reply-' + message_id,item_list:[{type:1,text_item:{text}}]};
}
export function page(messages:unknown[], next:string) {
  const raw = JSON.stringify({ret:0,msgs:messages,get_updates_buf:next}).replace(/"message_id":"(\d+)"/g,'"message_id":$1');
  return new Response(raw,{headers:{'content-type':'application/json'}});
}

export function phone() {
  const waiting:unknown[] = [];
  const sent:{id:string;context:string;text:string;at:number}[] = [];
  let cursor = 0;
  let outage:'online'|'pause'|'checking'|'offline' = 'online';
  let loseReceipt = false;
  iLink((path,body)=>{
    if (path.endsWith('sendmessage')) {
      sent.push({id:body.msg.client_id,context:body.msg.context_token,text:body.msg.item_list[0].text_item.text,at:Date.now()});
      if (loseReceipt) {loseReceipt=false;throw Error('Synthetic lost send receipt');}
      return Response.json({ret:0});
    }
    if (outage==='pause') {
      outage='checking';
      return Response.json({ret:-14});
    }
    if (outage!=='online') {
      outage='offline';
      throw Error('Synthetic polling interruption');
    }
    if (waiting.length) cursor++;
    return page(waiting.splice(0),String(cursor));
  });
  const ask = (id:string,text:string) => {
    const message = inbound(id,text,Date.now());
    waiting.push(message,message);
    return message.create_time_ms;
  };
  const reply = async (index:number) => {
    await expect.poll(()=>sent.length,{timeout:22_000}).toBeGreaterThan(index);
    return sent[index];
  };
  // A single login warning suspends new outbound attempts until a poll
  // confirms the account. The external send recorder stays fully enabled.
  const pause = async () => {
    outage='pause';
    await expect.poll(()=>outage,{timeout:6_000}).toBe('offline');
  };
  const resume = () => {outage='online';};
  return {sent,ask,reply,pause,resume,loseNextReceipt:()=>{loseReceipt=true;}};
}
