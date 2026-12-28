import {hardenCurrentProcess} from '../dist/src/host/linux-file-lease.js';
import {openSupervisor} from './lib/supervisor.mjs';

process.umask(0o077);
try{
 hardenCurrentProcess();
 if(process.argv.length!==3)throw Error('configuration');
 const daemon=await openSupervisor({configPath:process.argv[2]});
 process.once('SIGTERM',()=>void daemon.close());
}catch{
 console.error('Coffee Supervisor cannot start. Check the private site policy and operation lease.');
 process.exitCode=1;
}
