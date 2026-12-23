// Read-only native metadata through the compiled all role and a synthetic Relay upstream.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {resolveHostPiExtensions} from '../dist/plugin/runtime/pi/pi-extensions.js';
import {open, prepare, until} from '../test/fixtures/v2-work.mjs';

const root = await mkdtemp(join(tmpdir(), 'v2-native-boundaries-'));
const envOnly = ['PI_COFFEE_UPSTREAM_KEY','PI_COFFEE_SERPER_KEY','PI_COFFEE_RELAY_TOKENS'];
const marks = Object.fromEntries(envOnly.map(key => [key, randomUUID()]));
const trace = join(root, 'launch.ndjson');
const fixtureRoot = resolve('test/fixtures');
const ports = {};
const sockets = [];
let child;
let ended;
let output = '';
const calls = [];
const upstream = createServer(async (req, res) => {
  for await(const chunk of req) void chunk;
  calls.push({authorization:req.headers.authorization,search:req.headers['x-api-key']});
  res.writeHead(200,{'content-type':'application/json'});
  res.end(JSON.stringify(req.url==='/search'?{organic:[]}:{data:[]}));
});

async function codexFixture() {
  const target = join(root, 'codex');
  await writeFile(target, `#!/usr/bin/env node
    import {appendFileSync} from 'node:fs';
    const flags=${JSON.stringify(envOnly)}.filter(key=>process.env[key]!==undefined);
    const piFlags=process.argv.some(arg=>arg==='--extension'||arg==='-e'||/pi-coffee-(?:lsp|harness)|context-handoff/.test(arg));
    appendFileSync(${JSON.stringify(trace)},JSON.stringify({flags,piFlags})+'\\n');
    if(process.argv.includes('--version'))console.log('codex-cli 0.177.3');
    else await import(${JSON.stringify(pathToFileURL(join(fixtureRoot,'fake-codex-app-server.mjs')).href)});
  `, {mode:0o700});
  return target;
}

try{
  const agent=join(root,'pi-config');
  await mkdir(agent);
  const piTrace=join(root,'pi-tools.json');
  const inspector=join(root,'inspect.mjs');
  await writeFile(inspector, `import {writeFileSync} from 'node:fs';
    export default pi => pi.on('session_start', () => {
      const flags=${JSON.stringify(envOnly)}.filter(key=>process.env[key]!==undefined);
      writeFileSync(${JSON.stringify(piTrace)},JSON.stringify({flags,tools:pi.getAllTools().map(t=>t.name)}));
    });`);
  const env={
    PATH:process.env.PATH,
    PI_OFFLINE:'1',
    PI_COFFEE_WORKDIR:root,
    PI_COFFEE_SESSION_DIR:join(root,'sessions'),
    PI_COFFEE_HOST_BIND:'127.0.0.1',
    PI_COFFEE_HOST_PORT:'0',
    PI_COFFEE_HOST_TOKEN:'fixture',
    PI_COFFEE_WEB_BIND:'127.0.0.1',
    PI_COFFEE_WEB_PORT:'0',
    PI_COFFEE_RELAY_BIND:'127.0.0.1',
    PI_COFFEE_RELAY_PORT:'0',
    PI_COFFEE_ALLOW_UNAUTHENTICATED:'1',
    PI_COFFEE_DEFAULT_USER:'allowed',
    PI_COFFEE_TRANSFER_BIND:'off',
    PI_COFFEE_AGENT_DIR:agent,
    PI_COFFEE_EXTENSIONS:[...resolveHostPiExtensions({PI_COFFEE_GOALPLUS:'off',PI_COFFEE_XAI_OAUTH:'off',PI_COFFEE_ANTIGRAVITY:'off'}),inspector].join(delimiter),
    PI_COFFEE_CODEX_HOME:join(root,'codex-state'),
    PI_COFFEE_CODEX_SANDBOX:'read-only',
    PI_COFFEE_CODEX_MODEL:'gpt-fake',
    PI_COFFEE_CODEX_COMMAND:await codexFixture(),
    ...marks,
  };

  upstream.listen(0,'127.0.0.1');
  await once(upstream,'listening');
  const local='http://127.0.0.1:'+upstream.address().port;
  env.PI_COFFEE_UPSTREAM_URL=local+'/v1';
  env.PI_COFFEE_SERPER_ENDPOINT=local+'/search';
  child=spawn(process.execPath,['dist/src/main.js','all'],{env,stdio:['ignore','pipe','pipe']});
  ended=once(child,'exit');
  child.stderr.on('data',data=>{output+=String(data);});
  child.stdout.on('data',data=>{
    output+=String(data);
    for (const [,role,port] of output.matchAll(/^(Host|Web|Relay) (?:ws|http):\/\/127\.0\.0\.1:(\d+)/gm)) ports[role]=port;
  });
  await until(()=>ports,p=>p.Host&&p.Web&&p.Relay,'all role listeners');
  const base='http://127.0.0.1:'+ports.Web;
  const headers={'content-type':'application/json',origin:base};
  async function api(path,body,status=200){
    const res=await fetch(base+'/api/'+path,{headers,signal:AbortSignal.timeout(10000),
      ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
    const text=await res.text();
    assert.ok(Object.values(marks).every(mark=>!text.includes(mark)));
    assert.equal(res.status,status,path);
    return JSON.parse(text);
  }
  for(const id of ['pi','codex']){
    const result=await api('engines/'+id);
    assert.equal(result.engine.available,true,JSON.stringify(result.engine));
  }

  const relay='http://127.0.0.1:'+ports.Relay+'/v1';
  const relayHeaders={authorization:'Bearer '+marks.PI_COFFEE_RELAY_TOKENS,'content-type':'application/json'};
  assert.equal((await fetch(relay+'/models',{headers:relayHeaders})).status,200);
  assert.equal((await fetch(relay+'/search/serper',{method:'POST',headers:relayHeaders,
    body:JSON.stringify({queries:['synthetic']})})).status,200);
  assert.deepEqual(calls,[{authorization:'Bearer '+marks.PI_COFFEE_UPSTREAM_KEY,search:undefined},
    {authorization:undefined,search:marks.PI_COFFEE_SERPER_KEY}]);

  const context={api,base,headers,root,sockets};
  await api('workspace',{action:'conversation',workspaceKind:'chat',engine:'pi',id:'pi-check'});
  const pi=await open(context,'pi-check');
  const piObservation=JSON.parse(await readFile(piTrace,'utf8'));
  assert.deepEqual(piObservation.flags,[]);
  for(const tool of ['web_search','lsp'])assert.equal(piObservation.tools.filter(t=>t===tool).length,1);
  pi.socket.close();

  const task=await prepare(context,'codex','codex-work');
  const codex=await open(context,task.id);
  assert.equal(codex.opened.engine,'codex');
  codex.send({type:'get_extensions'});
  const {extensions}=await codex.next(frame=>frame.type==='extensions');
  assert.ok(extensions.every(e=>!/pi-coffee|context-handoff|pi-web-access|\bharness\b|\blsp\b/i.test(e.name)));
  codex.socket.close();

  assert.equal(calls.length,2,'Native inspection must not make provider requests');
  const launches=(await readFile(trace,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(launches.length>1);
  assert.ok(launches.every(row=>!row.flags.length&&!row.piFlags));
  console.log('Codex CLI observations',launches.length,'relay credentials absent, Pi extensions absent');
  assert.ok(Object.values(marks).every(mark=>!output.includes(mark)));
  console.log('Pi tool isolation verified. Both Relay credentials reached only their stub upstreams.');
}finally{
  for(const socket of sockets)socket.terminate();
  if(child){
    if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
    await ended;
  }
  upstream.closeAllConnections();
  await new Promise(resolve=>upstream.close(resolve));
  await rm(root,{recursive:true,force:true});
}
