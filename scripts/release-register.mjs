#!/usr/bin/env node
import {installRegistration} from './lib/release-registration.mjs';
process.umask(0o077);
try{
 const [part,policy,request,flag,pin]=process.argv.slice(2);
 if(process.argv.length!==7||flag!=='--confirm')throw Error('usage');
 console.log(JSON.stringify(await installRegistration(part,policy,request,pin)));
}catch(error){
 console.error(JSON.stringify({status:'BLOCKED',reason:error.releaseCode??'registration_unavailable'}));
 process.exitCode=1;
}
