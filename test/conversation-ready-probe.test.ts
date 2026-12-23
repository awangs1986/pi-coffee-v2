import {once} from 'node:events';
import {createServer} from 'node:http';
import {type AddressInfo} from 'node:net';
import {WebSocket, WebSocketServer} from 'ws';
import {expect, it} from 'vitest';
import {probeConversationReady} from '../scripts/probe-conversation-ready.mjs';

async function fixture(reply: (socket: WebSocket, frame: Record<string, unknown>) => void) {
  const server = createServer((_request, response) => { response.end('{"ok":true}'); });
  const wss = new WebSocketServer({server, path:'/ws'});
  const received: Record<string, unknown>[] = [];
  let cookie: string | undefined;
  let origin: string | undefined;
  wss.on('connection', (socket, request) => {
    cookie = request.headers.cookie;
    origin = request.headers.origin;
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw));
      received.push(frame);
      reply(socket, frame);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return {
    base:'http://127.0.0.1:' + port, received, headers:() => ({cookie, origin}),
    probe: (timeoutMs = 1500) => probeConversationReady({
      url:'ws://127.0.0.1:' + port + '/ws', id:'fixture-task', engine:'codex', cookie:'coffee_session=fixture', timeoutMs,
    }),
    close: async () => {
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>(done => wss.close(() => server.close(() => done())));
    },
  };
}

const emit = (socket: WebSocket, frame: object) => socket.send(JSON.stringify(frame));
const opened = {type:'opened', sessionId:'fixture-task', engine:'codex', capabilities:{models:true}};
const history = {type:'history', sessionId:'fixture-task', entries:[{kind:'user', text:'Private fixture body'}]};

it('proves one authenticated conversation can open and load history and models without emitting a prompt', async () => {
  const app = await fixture((socket, frame) => {
    if (frame.type === 'open') {
      emit(socket, opened);
      emit(socket, history);
    }
    if (frame.type === 'get_models') emit(socket, {
      type:'models', requestId:frame.requestId, models:[{id:'fixture-model'}], current:{id:'fixture-model'},
    });
  });
  try {
    expect(await app.probe()).toEqual({ready:true, path:'web', engine:'codex', elapsedMs:expect.any(Number)});
    expect(app.headers()).toEqual({cookie:'coffee_session=fixture', origin:app.base});
    expect(app.received.map(frame => frame.type)).toEqual(['open', 'get_models']);
  } finally { await app.close(); }
});

it('fails conversation readiness when process health succeeds but writer custody blocks model loading', async () => {
  const app = await fixture((socket, frame) => {
    if (frame.type === 'open') {
      emit(socket, opened);
      emit(socket, history);
    }
    if (frame.type === 'get_models') emit(socket, {
      type:'error', requestId:frame.requestId, code:'metadata_unavailable', message:'Source group lock identity changed',
    });
  });
  try {
    expect(await (await fetch(app.base + '/healthz')).json()).toEqual({ok:true});
    await expect(app.probe()).rejects.toThrow('source_group_lock_changed');
  } finally { await app.close(); }
});

it('requires history for the selected conversation even when opening and model lookup succeed', async () => {
  const app = await fixture((socket, frame) => {
    if (frame.type === 'open') {
      emit(socket, opened);
      emit(socket, {...history, sessionId:'other-task'});
    }
    if (frame.type === 'get_models') emit(socket, {
      type:'models', requestId:frame.requestId, models:[{id:'fixture-model'}], current:{id:'fixture-model'},
    });
  });
  try {
    await expect(app.probe(300)).rejects.toThrow('history_timeout');
  } finally { await app.close(); }
});
