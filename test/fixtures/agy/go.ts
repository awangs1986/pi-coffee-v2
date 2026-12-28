import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open, realpath} from 'node:fs/promises';
import {createServer, type ServerResponse} from 'node:http';
import {join} from 'node:path';
import {createParser} from 'eventsource-parser';
import type {SyntheticTarget} from './tools.js';

export type GoTarget = {tools?:SyntheticTarget} & (
  | {mode:'online'; requests:number; credential:() => string | undefined | Promise<string|undefined>}
  | {mode:'loopback'; port:number; requests?:number; rejectHigh?:boolean; approval?:boolean; timeoutMs?:number});

const pinnedModel = 'deepseek-v4.1-flash';
const api = '/inference/go/openai/v1/chat/completions';
const maxInput = 16384;
const frame = (res:ServerResponse, data:unknown) => res.write(JSON.stringify(data) + '\n');
const tag = (value:string) => createHash('sha256').update(value).digest('hex').slice(0,16);
export type WireRequest = {origin:string; path:string; model:string; route:string;
  tool:'none'|'offered'|'result'; call?:string};

// A named, read-only credential injected by the authorized test service.
// Avoid putting its value into the environment inherited by Chromium or Git.
export async function testGoKey() {
  const directory = process.env.CREDENTIALS_DIRECTORY;
  if (!directory || !['A02','A08'].includes(process.env.PI_COFFEE_AGY_ONLINE ?? '')) return;
  try {
    const path = join(directory, 'PI_COFFEE_AGY_TEST_GO_KEY');
    if (await realpath(path) !== path) return;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
          (stat.mode & 0o077) !== 0 || stat.size > 4096) return;
      return (await file.readFile('utf8')).trim();
    } finally { await file.close(); }
  } catch { return; }
}

// The test harness alone owns the credential. Keep the raw wire model and
// terminal markers, which normalized SDK replies can replace with request data.
export async function startGoClient(home:string, target:GoTarget, wire:WireRequest[]) {
  if (!['online', 'loopback'].includes(target.mode)) throw Error('Invalid model mode');
  let remaining = target.requests ?? 8;
  if (!Number.isSafeInteger(remaining) || remaining < 1 || remaining > 8) throw Error('Invalid request budget');
  if (target.mode === 'loopback' && (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535)) {
    throw Error('Invalid loopback port');
  }
  const online = target.mode === 'online';
  const deadline = online ? 30000 : target.timeoutMs ?? 30000;
  if (!Number.isSafeInteger(deadline) || deadline < 1 || deadline > 30000) throw Error('Invalid timeout');
  const url = (online ? 'https://opencode.ai' : 'http://127.0.0.1:' + target.port) + api;
  const server = createServer(async (req, res) => {
    const stop = new AbortController();
    const timeout = AbortSignal.timeout(deadline);
    const signal = AbortSignal.any([stop.signal, timeout]);
    res.on('close', () => stop.abort());
    const fail = (error:string) => res.end(JSON.stringify({error}) + '\n');
    try {
      if (req.method !== 'POST' || req.url !== '/turn') return fail('invalid_request');
      let data = '';
      for await (const chunk of req.setEncoding('utf8')) {
        data += chunk;
        if (Buffer.byteLength(data) > maxInput) return fail('input_limit');
      }
      const {route, messages, model, effort, tools} = JSON.parse(data);
      if (tools !== undefined && (!target.tools || tools.length !== 1 ||
          tools[0]?.function?.name !== 'coffee_read_nonce')) return fail('invalid_tools');
      if (model !== pinnedModel && (online || model !== 'simulated-alt')) return fail('invalid_model');
      if (effort !== undefined && (online || effort !== 'high')) return fail('invalid_effort');
      if (typeof route !== 'string' || !/^[a-f0-9-]{36}$/.test(route)
          || !Array.isArray(messages) || !messages.length || messages.some(m =>
            !['user','assistant','tool'].includes(m.role) || typeof m.content !== 'string')) return fail('invalid_request');
      if (remaining < 1) return fail('request_limit');
      remaining--;
      const headers: Record<string,string> = {'content-type':'application/json', 'x-opencode-session':route};
      if (online) {
        const key = await target.credential();
        if (!key || !/^[!-~]+$/.test(key)) return fail('credential_unavailable');
        headers.authorization = 'Bearer ' + key;
      }
      // One fetch, no redirect, fallback, or transparent SDK retries.
      const last = messages.at(-1);
      wire.push({origin:online ? new URL(url).origin : 'loopback', path:new URL(url).pathname,
        model, route:tag(route), tool:tools ? 'offered' : last.role === 'tool' ? 'result' : 'none',
        ...(last.role === 'tool' ? {call:tag(last.tool_call_id)} : {})});
      const response = await fetch(url, {
        method:'POST', headers, redirect:'error', signal,
        body:JSON.stringify({model, messages, tools, stream:true, stream_options:{include_usage:true}, max_tokens:512,
          ...(effort ? {reasoning_effort:effort} : {})}),
      });
      if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        await response.body?.cancel();
        return fail(response.status === 429 ? 'rate_limited' : [401,403].includes(response.status) ? 'access_denied' : 'provider_failed');
      }
      res.setHeader('content-type', 'application/x-ndjson');
      await streamGo(response.body, res, model);
    } catch {
      if (!res.destroyed) fail(timeout.aborted ? 'timeout' : 'stream_failed');
    }
  });
  server.listen(join(home, 'go.sock'));
  await once(server, 'listening');
  return async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
}

async function streamGo(stream:ReadableStream<Uint8Array>, res:ServerResponse, model:string) {
  let done = false, returned = '', finish = '', deltas = 0;
  let call: {id:string; type:'function'; function:{name:string; arguments:string}}|undefined;
  let inputTokens:number|undefined, outputTokens:number|undefined;
  const parser = createParser({
    onError() { throw Error('Invalid event'); },
    onEvent({data}) {
      if (done) throw Error('Late event');
      if (data === '[DONE]') { done = true; return; }
      const packet = JSON.parse(data);
      if (packet.error || !Array.isArray(packet.choices) || packet.choices.length > 1) throw Error('Invalid reply');
      if (packet.model !== undefined) {
        if (packet.model !== model) throw Error('Wrong model');
        returned = model;
      }
      const choice = packet.choices[0];
      if (choice) {
        if (!returned || finish) throw Error('Unexpected choice');
        const parts = choice.delta?.tool_calls;
        if (parts != null) {
          if (!Array.isArray(parts) || parts.length !== 1 || parts[0].index !== 0) throw Error('Expected one tool');
          const part = parts[0];
          if (!call) {
            if (part.type !== 'function' || typeof part.id !== 'string' || !/^[\w.-]{1,128}$/.test(part.id)) {
              throw Error('Missing tool identity');
            }
            call = {id:part.id, type:'function', function:{name:'', arguments:''}};
          }
          if (part.id && part.id !== call.id) throw Error('Changed tool identity');
          for (const key of ['name','arguments'] as const) {
            const fragment = part.function?.[key] ?? '';
            if (typeof fragment !== 'string') throw Error('Invalid tool fragment');
            call.function[key] += fragment;
          }
          if (call.function.name.length > 64 || call.function.arguments.length > 1024) throw Error('Tool call too large');
        }
        const delta = choice.delta?.content;
        if (delta != null && typeof delta !== 'string') throw Error('Invalid delta');
        if (delta) { frame(res, {delta}); deltas++; }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
      if (packet.usage) {
        const {prompt_tokens:input, completion_tokens:output} = packet.usage;
        if (![input, output].every(value => Number.isSafeInteger(value) && value >= 0)) throw Error('Invalid usage');
        inputTokens = input; outputTokens = output;
      }
    },
  });
  const reader = stream.getReader(), decoder = new TextDecoder('utf8', {fatal:true});
  let size = 0;
  try {
    while (!done) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 1024 * 1024) throw Error('Response too large');
      parser.feed(decoder.decode(part.value, {stream:true}));
    }
  } finally { await reader.cancel(); }
  if (!done || !returned || (call ? finish !== 'tool_calls' : finish !== 'stop' || !deltas)) {
    throw Error('Incomplete stream');
  }
  res.end(JSON.stringify({outcome:finish, returned, call, deltas, inputTokens, outputTokens}) + '\n');
}
