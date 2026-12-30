import {spawn} from 'node:child_process';
import {isIPv6} from 'node:net';
import {isAbsolute} from 'node:path';

const fullPath=value=>typeof value==='string'&&isAbsolute(value)&&!/[\x00-\x1f"%]/.test(value);

export function validDestination(path){
 return typeof path==='string'&&/^[a-z]:\\(?:[\p{L}\p{N}_ .-]+\\)*ComputerUse\\windows\\[a-f0-9]{32}\.zip$/iu.test(path)&&
  !path.split('\\').some(name=>/[. ]$/.test(name));
}

// Bind once inside the trusted Host. No address, auth material or command
// arguments come from an Agent. Hosts with their own SSH adapter can instead
// supply transfer.scp directly and reuse that adapter's connection policy.
export function openSshScp({host,username,knownHosts,identityFile,controlPath,port=22}){
 if(typeof host!=='string'||!(/^[a-z0-9][a-z0-9.-]*$/i.test(host)||isIPv6(host))||
    typeof username!=='string'||!/^\w[\w.-]*$/.test(username)||
    !Number.isInteger(port)||port<1||port>65535||!fullPath(knownHosts)||
    controlPath!==undefined&&!fullPath(controlPath)||
    identityFile!==undefined&&!fullPath(identityFile))throw Error('invalid_scp_binding');
 const peer=username+'@'+(isIPv6(host)?'['+host+']':host);
 const flags=['-B','-q','-F','none','-P',String(port),'-o','StrictHostKeyChecking=yes',
  '-o','UpdateHostKeys=no','-o','GlobalKnownHostsFile=none',
  '-o','UserKnownHostsFile="'+(process.platform==='win32'?knownHosts.replaceAll('\\','/'):knownHosts)+'"'];
 if(identityFile)flags.push('-o','IdentitiesOnly=yes','-i',identityFile);
 if(controlPath)flags.push('-o','ControlPath="'+controlPath+'"');
 return async({source,destination,signal})=>{
  signal?.throwIfAborted();
  if(!fullPath(source)||!validDestination(destination))throw Error('invalid_scp_path');
  const remote=peer+':/'+destination.replaceAll('\\','/');
  await new Promise((resolve,reject)=>{
   const child=spawn('scp',[...flags,'--',source,remote],{signal,timeout:180000,windowsHide:true,stdio:'ignore'});
   child.once('error',()=>reject(Error('scp_failed')));
   child.once('close',code=>code===0?resolve():reject(Error('scp_failed')));
  });
 };
}
