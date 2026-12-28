#!/usr/bin/env node
import {dirname,resolve,basename} from 'node:path';
const args=process.argv.slice(2);

// Configuration paths can persist in old transcripts and be inherited by
// child agents. This is a routing guard for managed sessions, not a sandbox.
function requireIndependentOperator(env:NodeJS.ProcessEnv){
 const has=(key:string)=>Object.hasOwn(env,key);
 const assist=['PI_COFFEE_ASSIST_CLI','PI_COFFEE_ASSIST_URL','PI_COFFEE_ASSIST_TOKEN'].some(has);
 const tools=['COFFEE_TOOLS_URL','COFFEE_TOOLS_TOKEN'].some(has);
 const task=['PI_COFFEE_INITIAL_MODE','PI_COFFEE_DATA_ROOT','PI_COFFEE_WORKSPACE_CWD','PI_COFFEE_TASK_REPOSITORIES',
  'PI_COFFEE_ROOT_SESSION','PI_COFFEE_CONTEXT_CONTROL','PI_COFFEE_DISPATCH_CONTROL',
  'PI_COFFEE_PEER_CLI','PI_COFFEE_PEER_URL','PI_COFFEE_PEER_TOKEN'].some(has);
 const subagent=/[\\/]artifacts[\\/]subagent-runs[\\/]?$/.test(env.PI_SUBAGENTS_TEMP_ROOT??'');
 if(!task&&!subagent&&!assist&&!tools)return;
 const chat='Chat: only use node "$PI_COFFEE_ASSIST_CLI" inspect for this confirmed turn. If unavailable or expired, stop and ask for /sshme.';
 const work='Work: use Coffee Tools to find runner.inspect.';
 const mode=env.PI_COFFEE_INITIAL_MODE?.trim().toLowerCase();
 const hint=mode==='chat'?chat:mode==='work'?work:assist?chat:tools?work:chat+' '+work;
 throw Error('managed_runner_cli_denied: '+hint+' Never try another target.');
}

async function main(){
 requireIndependentOperator(process.env);
 if(args.shift()!=='--config')throw new Error('Usage: node runner-cli.js --config /absolute/path/runners.json list|exec|upload|download ...');
 const config=args.shift();if(!config||basename(config)!=='runners.json')throw new Error('Specify runners.json');
 const {RunnerManager}=await import('./runners.js');
 const manager=new RunnerManager(dirname(resolve(config))),action=args.shift();
 if(action==='list'){console.log(JSON.stringify(await manager.list(),null,2));return;}
 const id=args.shift();if(!id)throw new Error('Specify a runner id');
 let operation:import('./runner-ssh.js').RunnerOperation;
 if(action==='exec'){let environment:'windows'|'wsl'|undefined;if(args[0]==='--env'){args.shift();const value=args.shift();if(value!=='windows'&&value!=='wsl')throw new Error('Use --env windows or --env wsl');environment=value;}if(args.shift()!=='--'||args.length!==1)throw new Error('exec <id> [--env windows|wsl] -- <one quoted shell command>');operation={kind:'exec',command:args[0],environment};}
 else if((action==='upload'||action==='download')&&args.length===2)operation={kind:action,local:args[action==='upload'?0:1],remote:args[action==='upload'?1:0]};
 else throw new Error('Use list, exec, upload or download');
 const result=await manager.run(id,operation);process.stdout.write(result.stdout);process.stderr.write(result.stderr);process.exitCode=result.code;
}
main().catch(error=>{console.error(error instanceof Error?error.message:'Runner operation failed');process.exitCode=1;});
