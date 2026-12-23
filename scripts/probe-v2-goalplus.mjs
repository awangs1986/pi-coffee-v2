// Verify the target's own runtime, including a relocatable staged release.
// No API key, existing session or provider call is required.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
const root=resolve(process.argv[2]??'.');
const {RpcClient}=await import(pathToFileURL(join(root,'node_modules/@earendil-works/pi-coding-agent/dist/index.js')).href);
const cliPath=join(root,'node_modules/@earendil-works/pi-coding-agent/dist/cli.js');
const directory=await realpath(join(root,'node_modules/pi-goalplus'));
assert.equal(directory,join(root,'plugin/agents/pi/extensions/goalplus'));
assert.equal(JSON.parse(await readFile(join(directory,'package.json'),'utf8')).version,'0.4.2');
const {resolveHostPiExtensions}=await import(pathToFileURL(join(root,'dist/plugin/runtime/pi/pi-extensions.js')).href);
const home=await mkdtemp(join(tmpdir(),'v2-goal-'));
try{
  for(const flag of [undefined,'off','on']){
    const roots=resolveHostPiExtensions({PI_COFFEE_XAI_OAUTH:'off',PI_COFFEE_GOALPLUS:flag});
    const client=new RpcClient({cliPath,cwd:home,env:{HOME:home,PI_CODING_AGENT_DIR:join(home,'agent-'+(flag??'default')),PI_OFFLINE:'1'},
      args:['--offline','--no-extensions',...roots.flatMap(dir=>['-e',dir])]});
    try{
      await client.start();
      const commands=await client.getCommands();
      const count=name=>commands.filter(c=>c.name===name).length;
      assert.equal(count('goal'),flag==='off'?0:1);
      assert.equal(count('harness'),1);
      assert.equal(count('handoff'),1);
      console.log('GoalPlus 0.4.2',flag??'default','goal',count('goal'),'harness',count('harness'),'handoff',count('handoff'));
    }finally{await client.stop();}
  }
}finally{await rm(home,{recursive:true,force:true});}
