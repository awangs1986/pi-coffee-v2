import {hardenCurrentProcess} from '../dist/src/host/linux-file-lease.js';
import {readPrivate} from '../dist/src/shared/maintenance.js';
import {listen} from './lib/supervisor-transport.mjs';
import {forgeRequest} from './lib/supervisor-forge.mjs';
process.umask(0o077);
try{
 hardenCurrentProcess();
 if(process.argv.length!==3||!process.getuid())throw Error('identity');
 const site=JSON.parse(readPrivate(process.argv[2],16384));
 const server=await listen(site.socketPath,forgeRequest(site),90000);
 process.once('SIGTERM',()=>server.close());
}catch{
 console.error('Forge observation unavailable. Check the isolated witness registration.');
 process.exitCode=1;
}
