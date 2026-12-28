// Child of the startup probe only. The release main never selects this
// coordinator. Resolve Host and Pi from the probe's isolated runtime copy.
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const env = process.env;
if (env.PI_COFFEE_HOST_TOKEN !== 'synthetic-startup' ||
    process.cwd() !== join(env.HOME, 'runtime') || env.PI_COFFEE_WORKDIR !== join(env.HOME, 'work')) {
  throw Error('Expected the isolated MISHU startup fixture');
}
const load = name => import(pathToFileURL(resolve('src/host', name + '.js')).href);
const {HostServer} = await load('server');
const {Workspaces} = await load('workspaces');
const {savedMishuScopes} = await load('mishu-recovery');
const {NativeAgentFactory} = await load('native/factory');
const {RpcPiSessionFactory} = await load('pi-adapter');

function scope(user) {
  const cwd = user ? join(env.PI_COFFEE_WORKDIR, user) : env.PI_COFFEE_WORKDIR;
  const workspaces = new Workspaces(user ? join(cwd, 'projects') : env.PI_COFFEE_PROJECT_ROOT, {
    chatRoot: user ? join(cwd, 'chats') : env.PI_COFFEE_CHAT_ROOT, ownerId: user,
  });
  const pi = new RpcPiSessionFactory({
    cwd, agentDir: env.PI_COFFEE_AGENT_DIR,
    sessionDir: user ? join(env.PI_COFFEE_SESSION_DIR, user) : env.PI_COFFEE_SESSION_DIR,
    provider: 'fixture', model: 'fixture', args: ['--no-extensions', '--offline'],
    extensions: [env.PI_COFFEE_EXTENSIONS],
    cwdForSession: id => workspaces.file(id, ''),
    extensionsForSession: async id => (await host.mishuRuntime(user, id)).extensions,
    envForSession: async id => ({
      ...await workspaces.runtimeEnvironment(id), ...(await host.mishuRuntime(user, id)).env,
    }),
  });
  return {workspaces, factory: new NativeAgentFactory({workspaces, pi, agentIds:['pi']})};
}

const host = new HostServer({
  host: '127.0.0.1', port: 0, token: env.PI_COFFEE_HOST_TOKEN,
  mishuEnabled: true, mishuLegacy: true,
  ...scope(), scopeForUser: scope,
  savedMishuScopes: () => savedMishuScopes(env.PI_COFFEE_WORKDIR, env.PI_COFFEE_PROJECT_ROOT, 'legacy'),
});
await host.start();
process.once('SIGTERM', async () => {
  await host.close();
  process.exit(0);
});
console.log('Host ws://127.0.0.1:' + host.address().port);
