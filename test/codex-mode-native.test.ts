import {expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';
import {CodexAppServer} from '../plugin/runtime/codex/rpc.js';

// Opt-in protocol check against an installed CLI, with an empty profile and
// no user messages, real model requests, assistance credentials or network tools.
const cli=process.env.PI_COFFEE_MODE_TEST_CLI;
it.skipIf(!cli)('reads both native templates in disposable threads without touching the work thread',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-mode-protocol-')),cwd=join(root,'work');
 await mkdir(cwd);
 const env:Record<string,string>={HOME:root,USERPROFILE:root,CODEX_SQLITE_HOME:root};
 for(const k of Object.keys(process.env))if(/(TOKEN|API_KEY|AUTH|PASSWORD|SECRET)/i.test(k))env[k]='';
 const factory=new CodexSessionFactory({cliPath:cli,
  args:['-c','mcp_servers.coffee_tools.command='+JSON.stringify(process.execPath),'-c','mcp_servers.coffee_tools.enabled=false',
   '-c','mcp_servers.remote_example.url="http://127.0.0.1:1/unused"','-c','mcp_servers.remote_example.enabled=false'],
  cwd,codexHome:root,model:'gpt-6.3-astra',reasoningEffort:'max',env,approvalPolicy:'never',sandbox:'read-only',mappingFile:join(root,'map.json')});
 const spy=vi.spyOn(CodexAppServer.prototype,'request');
 try{
  const s=await factory.create({sessionId:'work'});
  try{
   const original=s.getHistoryBinding!();
   await s.setTurnInstructions!('Use the selected speech profile.');
   await s.runCommand!('plan','on');await s.setTurnInstructions!('Use the selected speech profile.');
   await s.runCommand!('plan','off');await s.setTurnInstructions!('Use the selected speech profile.');
   await s.setTurnInstructions!(undefined);
   expect(s.getHistoryBinding!()).toBe(original);
   const calls=spy.mock.calls;
   expect(calls.some(([m])=>m.startsWith('turn/'))).toBe(false);
   const ids=calls.filter(([m])=>m==='thread/settings/update').map(([,p])=>p.threadId);
   expect(ids).not.toContain(original);expect(new Set(ids).size).toBe(2);
   const lookups=calls.filter(([m,p])=>m==='thread/start'&&p.ephemeral);
   expect(lookups).toHaveLength(2);
   for(const [,params] of lookups)expect(params).toMatchObject({sandbox:'read-only',approvalPolicy:'never',
    config:{'features.hooks':false,mcp_servers:{coffee_tools:{enabled:false,command:process.execPath},remote_example:{enabled:false,command:process.execPath}}}});
   expect(calls.filter(([m])=>m==='thread/unsubscribe').map(([,p])=>p.threadId)).toEqual([...new Set(ids)]);
  }finally{await s.stop()}
 }finally{await factory.close();spy.mockRestore();await rm(root,{recursive:true,force:true})}
},40000);
