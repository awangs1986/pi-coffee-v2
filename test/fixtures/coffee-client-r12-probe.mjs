// Run from an isolated, built checkout with the test Codex CLI path.
// No real login, runner, paid model, or external endpoint is used.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {CodexSessionFactory} from '../../dist/plugin/runtime/codex/codex-adapter.js';
import {localProvider} from './v2-provider.mjs';
import {until} from './v2-work.mjs';

assert.ok(process.argv[2],'Provide a test Codex CLI path');
const cliPath=resolve(process.argv[2]);
const root=await mkdtemp(join(tmpdir(),'coffee-r12-client-'));
const home=join(root,'home'),cwd=join(root,'workspace');
const calls=[],updates=[];
const local=localProvider(calls);
let toolCalls=0;
const server=createServer((req,res)=>{
 if(req.url==='/coffee-tools'){
  toolCalls++;
  res.writeHead(403).end();
 }else void local(req,res);
});
let factory,session;
try{
 await mkdir(home,{mode:0o700});
 await mkdir(cwd);
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port;
 await writeFile(join(home,'config.toml'),[
  'model = "gpt-6.3-astra"','model_provider = "fixture"','check_for_update_on_startup = false',
  '[model_providers.fixture]','name = "fixture"','base_url = "'+origin+'/v1"',
  'wire_api = "responses"','requires_openai_auth = false','request_max_retries = 0','stream_max_retries = 0',''
 ].join('\n'));
 const create=()=>new CodexSessionFactory({
  cwd,cliPath,codexHome:home,env:{HOME:home,CODEX_HOME:home,CODEX_SQLITE_HOME:home},
  sandbox:'read-only',model:'gpt-6.3-astra',reasoningEffort:'low',
  coffeeTools:async()=>({url:origin+'/coffee-tools',token:randomUUID(),updateClient:value=>updates.push(value)})
 });
 const sessionId='coffee-work';
 factory=create();
 session=await factory.create({sessionId});
 assert.equal(updates.at(-1)?.ready,true,'incomplete new-thread coffee_tools inventory');
 console.log('new Work thread: eight client tools verified',updates.at(-1));
 const original=session.threadId;
 assert.ok(original);
 await session.prompt('Synthetic Work greeting');
 await until(()=>session.getHistory(),history=>history.entries.some(entry=>entry.kind==='assistant'&&entry.text.includes('fixture-1')),'synthetic reply');
 await until(()=>session.getState(),state=>!state.isStreaming&&calls.length===1,'synthetic acknowledgement');
 await session.stop();
 await factory.close();
 updates.length=0;
 factory=create();
 session=await factory.create({sessionId});
 assert.equal(session.threadId,original);
 assert.equal(updates.at(-1)?.ready,true,'incomplete resumed-thread coffee_tools inventory');
 assert.equal((await session.getHistory()).entries.filter(entry=>entry.kind==='user').length,1);
 assert.equal(calls.length,1);
 assert.equal(toolCalls,0);
 console.log('resumed same native Work thread: eight tools, one synthetic request, zero device calls',updates.at(-1));
}finally{
 await session?.stop();
 await factory?.close();
 server.closeAllConnections();
 await new Promise(done=>server.close(done));
 await rm(root,{recursive:true,force:true});
}
