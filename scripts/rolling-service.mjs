// Registered split roles use the authenticated private socket exclusively.
// A legacy inherited pipe still leaves listeners alive after operator EOF.
import {createInterface} from 'node:readline';
import {run} from '../dist/src/main.js';
import {rollingOwner,readPrivatePlan} from './lib/rolling-owner.mjs';

process.umask(0o077);
const config=process.argv[2];
if(!config)throw Error('usage: node scripts/rolling-service.mjs /absolute/private/config.json');
const settings=await readPrivatePlan(config);
const webOnly=settings.role==='web';
if(settings.role!==undefined&&!['all','web','host'].includes(settings.role))throw Error('Unknown resident role');
const owner=webOnly?await (await import('./lib/split-web.mjs')).openWebOwner(settings):await rollingOwner(settings);
try{
 if(webOnly)await run('web',undefined,owner.services);
 else await run(settings.role??'all',owner.services);
}catch{
 await owner.services.close();
 process.stderr.write('Resident service startup failed. Check exclusive ownership and approved configuration.\n');
 process.exit(1);
}
if(settings.control){
 const {listenRole}=await import('./lib/supervisor-role.mjs');
 try{
  const channel=await listenRole({...settings.control,owner,role:settings.role});
  channel.unref();
 }catch{
  console.error('Private role channel unavailable.');
  await owner.services.close();
  process.exit(1);
 }
}else{
const reader=createInterface({input:process.stdin,terminal:false});
for await(const line of reader){
 try{
  if(line.length>4096)throw Error('Oversized operator command');
  console.log(JSON.stringify({deployment:await owner.command(JSON.parse(line))}));
 }catch(error){
  const code=error?.releaseCode;
  console.log(JSON.stringify({deployment:'refused',reason:typeof code==='string'&&/^[a-z_]+$/.test(code)?code:'check_status'}));
 }
}
}
