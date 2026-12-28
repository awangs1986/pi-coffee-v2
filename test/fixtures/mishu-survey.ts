import {join} from 'node:path';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {setupRosterPi} from './mishu-pi.js';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {expect} from 'vitest';
import type {HostServer} from '../../src/host/server.js';

export async function openWindow(host:HostServer,sessionId:string,user?:string) {
  const frames:any[]=[];
  const socket=new WebSocket('ws://127.0.0.1:'+host.address().port+'/host',{headers:{
    authorization:'Bearer fixture',...(user?{'x-pi-coffee-user':user}:{})}});
  socket.on('message',raw=>frames.push(JSON.parse(String(raw))));
  await once(socket,'open');
  const send=(frame:object)=>socket.send(JSON.stringify({v:1,...frame}));
  const wait=async(match:(f:any)=>boolean,start=0)=>{
    await expect.poll(()=>frames.slice(start).some(match),{timeout:20000}).toBe(true);
  };
  send({type:'open',sessionId,nativeProtocol:1});
  await wait(f=>f.type==='opened');
  const ask=async(text:string,requestId=crypto.randomUUID() as string)=>{
    const start=frames.length;
    send({type:'prompt',requestId,text});
    await wait(f=>f.event?.type==='agent_settled'||f.type==='error',start);
    const turn=frames.slice(start);
    expect(turn.find(f=>f.type==='error')).toBeUndefined();
    return turn.filter(f=>f.type==='mishu_report').map(f=>f.entry.text as string).join('\n');
  };
  return {socket,send,frames,ask,wait};
}

export async function setupMixedReview(root:string,user?:string,secondGap=false,codexHome?:string) {
  let finish!:()=>void;
  const gate=new Promise<void>(resolve=>{finish=resolve;});
  const app=await setupRosterPi(root,user,async request=>{
    const latest=JSON.stringify(request.messages.at(-1));
    if (latest.includes('仅信息通知')) {
      await gate;
      if (JSON.stringify(request.messages).includes('检查东岸')) return '东岸已复核，下一步交接。';
      return '已核对六项，下一步检查泊位。';
    }
    if (latest.includes('已开启持续关注')) return '已开启持续关注。';
    if (latest.includes('单独列出复盘结果')) return '请查阅上面的复盘结果。';
    if (latest.includes('东岸前一项')) return '东岸等待验收。';
    if (latest.includes('东岸新一项')) return '东岸还缺泊位图。';
    if (latest.includes('海港新一项')) return '海港还缺签字。';
    return '已收到。';
  },codexHome,'收到。');
  try {
    const outside=await app.workspaces.createChatConversation();
    const other=await app.workspaces.lookup(app.otherId);
    const native=SessionManager.create(other!.cwd,join(root,'sessions'),{id:app.otherId});
    native.appendSessionInfo('东岸');
    native.appendMessage({role:'user',content:'检查东岸',timestamp:Date.now()});
    native.appendMessage({role:'assistant',content:[{type:'text',text:secondGap?'好的。':'已验收四项，下一步封存。'}],
      api:'openai-completions',provider:'fixture',model:'fixture',
      usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
      stopReason:'stop',timestamp:Date.now()});
    return {...app,finish,outside};
  } catch(error) {finish();await app.close();throw error;}
}
