// Pre-installation check for a distribution directory. Never execute its code.
// The expected hashes and source come from the caller's trusted release channel.
import {createHash} from 'node:crypto';
import {readFileSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {release} from './provider/contract.mjs';

const sha=data=>createHash('sha256').update(data).digest('hex');
function requireMatch(condition,field){
 if(!condition)throw Error('release_mismatch_'+field);
}
export function checkPair(directory,pins){
 const bytes=(file,max)=>{
  const path=join(directory,file),s=lstatSync(path);
  requireMatch(s.isFile()&&s.size>0&&s.size<=max,'file');
  return readFileSync(path);
 };
 const metadata=file=>JSON.parse(bytes(file,2*1024*1024));
 const source=bytes('release.json',2*1024*1024);
 requireMatch(sha(source)===pins.metadata,'metadata');
 const row=JSON.parse(source);
 const provider='computer-use-provider-'+release.assistant+'.tgz';
 const device='computer-use-'+release.assistant+'.zip';
 requireMatch(/^[0-9a-f]{40}$/.test(pins.commit)&&row.source?.commit===pins.commit,'source');
 requireMatch(['read','business','full'].includes(pins.profile)&&row.profile===pins.profile&&
   row.readOnly===(pins.profile==='read'),'profile');
 requireMatch(row.version===release.assistant&&row.driverVersion===release.driver&&row.protocol===release.protocol&&
  row.platform==='windows-x64'&&row.provider?.version===row.version,'version');
 requireMatch(row.file===device&&row.hash===pins.device&&sha(bytes(device,256*1024*1024))===pins.device,'device');
 requireMatch(row.provider.file===provider&&row.provider.hash===pins.provider&&
  sha(bytes(provider,16*1024*1024))===pins.provider,'provider');
 const inside=metadata('pins.json');
 for(const key of ['hash','manifest','version','file','profile','buildId','driverVersion','schedulerHash','protocol'])
  requireMatch(inside[key]===row[key],key);
 const manifest=bytes('files.json',2*1024*1024);
 requireMatch(sha(manifest)===row.manifest,'manifest');
 const files=JSON.parse(manifest);
 requireMatch(/^[0-9a-f]{64}$/.test(row.buildId)&&files['cu-scheduler.exe']===row.schedulerHash&&
  ['worker.mjs','relay.ps1','session.ps1','cua/cua-driver.exe','LICENSE.cua','LICENSE.node',
   'LICENSE.scheduler.txt'].every(f=>/^[0-9a-f]{64}$/.test(files[f])),'inventory');
 return {buildId:row.buildId,version:row.version,profile:row.profile,commit:row.source.commit};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [dir,profile,commit,provider,device,metadata]=process.argv.slice(2);
 if(!metadata)throw Error('node check-pair.mjs <dir> <profile> <commit> <provider-sha256> <zip-sha256> <release-json-sha256>');
 console.log(JSON.stringify(checkPair(dir,{profile,commit,provider,device,metadata})));
}
