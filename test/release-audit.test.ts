import {it,expect} from 'vitest';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
it('reports remote, running and verification identities independently and refuses to call a mixed release aligned',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-release-audit-'));let processFixture:ReturnType<typeof spawn>|undefined;try{
  const repo=join(root,'repo'),remote=join(root,'forge.git'),runtime=join(root,'runtime'),bin=join(root,'bin');for(const p of [repo,runtime,bin])await mkdir(p);
  const git=(...args:string[])=>exec('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test',...args],{cwd:repo});await git('init','-q','-b','main');await writeFile(join(repo,'VERSION'),'0.96\n');await git('add','.');await git('commit','-qm','base');const old=(await git('rev-parse','HEAD')).stdout.trim();await git('init','--bare','-q',remote);for(const name of ['origin','gitea'])await git('remote','add',name,remote);await git('push','-q','origin','main');
  await writeFile(join(repo,'VERSION'),'0.97\n');await git('commit','-qam','next');const current=(await git('rev-parse','HEAD')).stdout.trim();
  await mkdir(join(runtime,'dist/public'),{recursive:true});await writeFile(join(runtime,'release.json'),JSON.stringify({sourceCommit:current,version:'0.97'}));await writeFile(join(runtime,'dist/public/release-manifest.json'),JSON.stringify({sourceCommit:current,version:'0.97'}));
  processFixture=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:runtime,stdio:'ignore'});
  const configure=async(directory:string)=>writeFile(join(bin,'systemctl'),'#!'+process.execPath+'\nconsole.log('+JSON.stringify('ActiveState=active\nMainPID='+processFixture!.pid+'\nWorkingDirectory='+directory)+');\n',{mode:0o700});
  await configure(runtime);
  const config=join(root,'config.json'),receipt=join(root,'verification.json');await writeFile(config,JSON.stringify({webUnit:'web.service',hostUnit:'host.service',userUnit:true,schedulerUnit:'backup.service',configuration:join(repo,'VERSION'),external:join(repo,'VERSION')}));await writeFile(receipt,JSON.stringify({status:'passed',commit:old}));
  const run=async()=>JSON.parse((await exec(process.execPath,[resolve('scripts/release-audit.mjs'),'--repo',repo,'--config',config,'--verification',receipt],{env:{...process.env,PATH:bin+':'+process.env.PATH}})).stdout);
  expect(await run()).toMatchObject({scheduler:{commit:current},control:'unknown',configurationSha256:expect.stringMatching(/^[0-9a-f]{64}$/),externalSha256:expect.stringMatching(/^[0-9a-f]{64}$/),aligned:false,source:{commit:current},remotes:{origin:old,gitea:old},web:{commit:current},host:{commit:current},verification:{status:'passed',commit:old,matchesSource:false}});
  await git('push','-q','origin','main');await writeFile(receipt,JSON.stringify({status:'interrupted',commit:current}));expect(await run()).toMatchObject({aligned:false,verification:{status:'interrupted',matchesSource:true}});
  await writeFile(receipt,JSON.stringify({status:'passed',commit:current}));expect(await run()).toMatchObject({aligned:true});
  // A resident gateway can serve a newer release than the one in its cwd.
  const stub=join(root,'supervisor.mjs'),liveRole={commit:current,version:'0.97',generation:4};
  const installed={ok:true,control:'managed',busy:false,readOnly:false,actualRoles:{
    host:{commit:current,healthy:true},web:{commit:current,healthy:true}}};
  const managed=async({blocked=false,scheduler,observed=scheduler,schedulerUnit}:{
    blocked?:boolean;scheduler?:typeof liveRole;observed?:typeof liveRole;schedulerUnit?:string;
  }={})=>{
   const status={...installed,actualRoles:{...installed.actualRoles,scheduler:scheduler&&{...scheduler,state:'active'}}};
   const report={ok:true,observation:{blocked,roles:{host:liveRole,web:liveRole,browser:{...liveRole,version:'0.96',commit:old},
    scheduler:observed??{commit:'unknown',version:'unknown',generation:null}}}};
   const code='export async function supervisorCli([action]){return action==="status"?'+JSON.stringify(status)+':'+JSON.stringify(report)+'}';
   await writeFile(stub,`import {registerHooks} from 'node:module';registerHooks({resolve(name,ctx,next){
    return name.endsWith('/supervisor-client.mjs')?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(${JSON.stringify(code)})}:next(name,ctx);
   }});`);
   const config2=join(root,'managed.json');
   await writeFile(config2,JSON.stringify({control:'managed',userUnit:true,hostUnit:'host.service',webUnit:'web.service',schedulerUnit}));
   return JSON.parse((await exec(process.execPath,['--import',stub,resolve('scripts/release-audit.mjs'),'--repo',repo,'--config',config2,'--verification',receipt],{env:{...process.env,PATH:bin+':'+process.env.PATH}})).stdout);
  };
  const withoutScheduler=await managed();
  expect(withoutScheduler).toMatchObject({aligned:false,control:'managed',frontend:{commit:old,generation:4}});
  expect(withoutScheduler).not.toHaveProperty('scheduler');
  expect(await managed({blocked:true})).toMatchObject({aligned:false,control:'unknown',frontend:{commit:'unknown'}});
  // The installed owner, not a partial site description, defines the live roles.
  const scheduler={commit:old,version:'0.96',generation:9};
  expect.soft(await managed({scheduler})).toMatchObject({control:'managed',scheduler:{...scheduler,active:true}});
  expect.soft(await managed({scheduler:liveRole,schedulerUnit:'backup.service'})).toMatchObject({scheduler:{...liveRole,active:true}});
  const unknown={scheduler:{commit:'unknown',active:false},aligned:false};
  expect.soft(await managed({scheduler,observed:{...scheduler,generation:10}})).toMatchObject(unknown);
  expect.soft(await managed({scheduler,schedulerUnit:'backup.service'})).toMatchObject(unknown);
  expect.soft(await managed({observed:scheduler})).toMatchObject(unknown);
  // daemon-reload can change WorkingDirectory without changing the process still serving requests.
  const configured=join(root,'configured-next');await mkdir(join(configured,'dist/public'),{recursive:true});
  await writeFile(join(configured,'release.json'),JSON.stringify({sourceCommit:current,version:'0.97'}));
  await writeFile(join(configured,'dist/public/release-manifest.json'),JSON.stringify({sourceCommit:current,version:'0.97'}));
  await writeFile(join(runtime,'release.json'),JSON.stringify({sourceCommit:old,version:'0.96'}));
  await configure(configured);
  expect(await run()).toMatchObject({aligned:false,web:{commit:old,version:'0.96'},host:{commit:old,version:'0.96'}});
 }finally{processFixture?.kill('SIGKILL');await rm(root,{recursive:true,force:true});}
});
