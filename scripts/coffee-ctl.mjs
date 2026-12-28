import {supervisorCli} from './lib/supervisor-client.mjs';

try{
 const result=await supervisorCli(process.argv.slice(2));
 console.log(JSON.stringify(result));
 if(!result.ok)process.exitCode=1;
}catch{
 console.error('Supervisor unavailable. Query the original operation ID before any new request.');
 process.exitCode=1;
}
