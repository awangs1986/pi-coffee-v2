import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {HostServer} from '../../../src/host/server.js';
import {WebServer} from '../../../src/web/server.js';
import {GiteaAuth} from '../../../src/web/auth.js';
import {createAgySimulation, type GoTarget} from './simulation.js';
import type {WebSocket} from 'ws';

type Simulation = Awaited<ReturnType<typeof createAgySimulation>>;
export type Account = Awaited<ReturnType<typeof signIn>>;

async function signIn(base:string, code:string, simulation:Simulation, sockets:WebSocket[]) {
  const login = await fetch(base + '/auth/login', {redirect:'manual'});
  const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
  const callback = await fetch(base + '/auth/callback?' + new URLSearchParams({state, code}), {
    redirect:'manual', headers:{cookie:login.headers.get('set-cookie')!.split(';')[0]},
  });
  if (callback.status !== 303) throw Error('Synthetic login failed');
  const headers = {origin:base, cookie:callback.headers.get('set-cookie')!.split(';')[0],
    'content-type':'application/json'};
  const api = async (path:string, body?:unknown, status = 200) => {
    const response = await fetch(base + '/api/' + path, {
      headers, ...(body ? {method:'POST', body:JSON.stringify(body)} : {}),
    });
    if (response.status !== status) throw Error('Workbench HTTP ' + response.status);
    return response.json();
  };
  return {api, base, headers, sockets, root:simulation.root, evidence:simulation.evidence, wire:simulation.wire};
}

// Share real Web and Host listeners. Only the OAuth exchange and model
// endpoint are test boundaries. v2-work's open() and prepare() use this shape.
export async function withWorkbench<User extends string>(
  targets: Record<User,GoTarget>, run: (accounts:Record<User,Account>) => Promise<void>,
  afterRestart?: (accounts:Record<User,Account>) => Promise<void>,
) {
  const users = Object.keys(targets) as User[];
  const scopes = new Map<string,Simulation>();
  try {
    for (const user of users) scopes.set(user, await createAgySimulation(targets[user], {workbench:true, scope:user}));
    await serve(users, scopes, run);
    if (afterRestart) {
      for (const simulation of scopes.values()) await simulation.restart();
      await serve(users, scopes, afterRestart);
    }
  } finally {
    for (const simulation of scopes.values()) await simulation.close();
  }
}

async function serve<User extends string>(
  users:User[], scopes:Map<string,Simulation>, run:(accounts:Record<User,Account>) => Promise<void>,
) {
  const sockets: WebSocket[] = [];
  let host:HostServer|undefined, web:WebServer|undefined;
  try {
    const first = scopes.get(users[0])!;
    const fresh=()=>randomBytes(32).toString('hex');
    const hostToken=fresh();
    const codes=new Map<string,User>(),tokens=new Map<string,User>();
    host = new HostServer({
      host:'127.0.0.1', port:0, token:hostToken, requireUser:true, factory:first.factory,
      scopeForUser(user) {
        const account = scopes.get(user);
        if (!account) throw Error('Unknown synthetic account');
        return {workspaces:account.workspaces, factory:account.factory, workdir:account.root};
      },
    });
    await host.start();
    const auth = new GiteaAuth({
      giteaUrl:'http://fixture.invalid', clientId:'fixture', clientSecret:'fixture', allowedUsers:users,
      fetch:async (url, options) => {
        const exchange = String(url).endsWith('/access_token');
        const store=exchange?codes:tokens;
        const key=exchange?JSON.parse(String(options?.body)).code:
          new Headers(options?.headers).get('authorization')?.split(' ').at(-1);
        const user=store.get(key);
        if(!user||!store.delete(key))return Response.json({}, {status:401});
        if(!exchange)return Response.json({login:user});
        const token=fresh();
        tokens.set(token,user);
        return Response.json({access_token:token});
      },
    });
    web = new WebServer({
      host:'127.0.0.1', port:0, publicDir:resolve('public'), agentIds:['antigravity'], auth,
      hostToken, hostUrl:'ws://127.0.0.1:' + host.address().port + '/host',
    });
    await web.start();
    const base = 'http://127.0.0.1:' + web.address().port;
    const accounts = {} as Record<User,Account>;
    for (const user of users){
      const code=fresh();
      codes.set(code,user);
      accounts[user]=await signIn(base,code,scopes.get(user)!,sockets);
    }
    await run(accounts);
  } finally {
    for (const socket of sockets) socket.terminate();
    await web?.close();
    await host?.close();
  }
}
