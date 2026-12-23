// Check the execution path without submitting a prompt or reading transcript text.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';

export function probeConversationReady({ url, id, engine, cookie, token, scope, timeoutMs = 25_000 }) {
  const destination = new URL(url);
  const web = destination.pathname === '/ws';
  if (!['ws:', 'wss:'].includes(destination.protocol) || destination.username || destination.password ||
      destination.search || destination.hash || (!web && destination.pathname !== '/host') ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(id || '') || !['pi', 'codex', 'claude', 'cursor', 'grok'].includes(engine)) {
    throw Error('invalid_probe_target');
  }
  if (web ? !cookie || token || scope : !token || cookie) throw Error('missing_or_conflicting_probe_credentials');

  const headers = web ? { cookie, origin:destination.origin.replace(/^ws/, 'http') }
    : { authorization:'Bearer ' + token, ...(scope ? {'x-pi-coffee-user':scope} : {}) };
  return new Promise((resolveProbe, reject) => {
    const started = Date.now();
    const socket = new WebSocket(destination, {headers, maxPayload:1024 * 1024, handshakeTimeout:timeoutMs});
    const modelRequest = 'readiness-' + randomUUID();
    let opened = false, history = false, models = false, finished = false;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      socket.terminate();
      if (error) reject(Error(error));
      else resolveProbe({ready:true, path:web ? 'web' : 'host', engine, elapsedMs:Date.now() - started});
    };
    const deadline = setTimeout(() => finish(!opened ? 'open_timeout' : !history ? 'history_timeout' : 'models_timeout'), timeoutMs);
    const send = (frame) => socket.send(JSON.stringify(frame), error => { if (error) finish('send_failed'); });
    socket.once('error', () => finish('websocket_unavailable'));
    socket.once('close', () => finish('websocket_closed'));
    socket.once('open', () => send({v:1, type:'open', sessionId:id, nativeProtocol:1, recentHistory:true, displayMode:'compact', syncProtocol:2}));
    socket.on('message', data => {
      let frame;
      try { frame = JSON.parse(String(data)); }
      catch { finish('invalid_host_frame'); return; }
      if (frame?.type === 'error') {
        if (frame.message === 'Source group lock identity changed') finish('source_group_lock_changed');
        else finish(opened ? 'conversation_metadata_failed' : 'conversation_open_failed');
        return;
      }
      if (frame?.type === 'opened') {
        if (opened || frame.sessionId !== id || frame.engine !== engine) {
          finish('unexpected_conversation'); return;
        }
        if (!frame.capabilities?.models) { finish('model_read_unavailable'); return; }
        opened = true;
        send({v:1, type:'get_models', requestId:modelRequest});
      }
      if (opened && frame?.type === 'history' && frame.sessionId === id && Array.isArray(frame.entries)) history = true;
      if (opened && frame?.type === 'models' && frame.requestId === modelRequest) {
        if ((frame.sessionId !== undefined && frame.sessionId !== id) ||
            !Array.isArray(frame.models) || !frame.models.length || typeof frame.current?.id !== 'string' || !frame.current.id) {
          finish('model_not_ready'); return;
        }
        models = true;
      }
      if (opened && history && models) finish();
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [url, id, engine] = process.argv.slice(2);
  try {
    const result = await probeConversationReady({
      url, id, engine, cookie:process.env.PI_COFFEE_PROBE_COOKIE, token:process.env.PI_COFFEE_PROBE_HOST_TOKEN,
      scope:process.env.PI_COFFEE_PROBE_HOST_SCOPE,
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const code = /^[a-z_]+$/.test(message) ? message : 'invalid_probe_configuration';
    console.error(JSON.stringify({ready:false, code}));
    process.exitCode = 1;
  }
}
