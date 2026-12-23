import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {releaseVersion,npmReleaseVersion,versionHundredths,nextReleaseVersion} from '../../src/shared/release-version.mjs';
export {releaseVersion,npmReleaseVersion,versionHundredths};

export async function checkedReleaseVersion(repo){
 const version=(await readFile(join(repo,'VERSION'),'utf8')).trim();
 if(releaseVersion(version)==='unknown')throw Error('Invalid release VERSION');
 const pkg=JSON.parse(await readFile(join(repo,'package.json'),'utf8')),lock=JSON.parse(await readFile(join(repo,'package-lock.json'),'utf8')),npm=npmReleaseVersion(version);
 if(pkg.version!==npm||lock.version!==npm||lock.packages?.['']?.version!==npm)throw Error('Release metadata versions differ');
 return version;
}

export function assertReleaseIncrement(previous,current){
 if(previous===undefined){
  if(!['0.11','2.0.0'].includes(current))throw Error('Invalid first release');
  return;
 }
 if((previous==='1.39'||previous==='2.00')&&current==='2.0.0')return;
 if(previous==='1.39'&&current==='2.00')return; // Historical V2 candidate.
 if(npmReleaseVersion(previous)===previous){
  const parts=current.split('.');
  const index=previous.split('.').findIndex((part,i)=>part!==parts[i]);
  if(index>=0&&nextReleaseVersion(previous,['major','minor','patch'][index])===current)return;
 }else if(versionHundredths(previous)<200){
  const delta=versionHundredths(current)-versionHundredths(previous);
  if([1,10].includes(delta)&&versionHundredths(current)<200)return;
 }
 throw Error('A release requires a patch, minor or major increment');
}

// A deployed role can lag several releases. Only the same commit may reuse its version.
export function assertDeploymentVersion(previous,current){
 const next=npmReleaseVersion(current.version);
 if(Number(next.split('.')[0])>=2&&current.version!==next)throw Error('V2 requires a three-part version');
 if(!previous?.version||previous.version==='unknown')return;
 if(previous.sourceCommit===current.sourceCommit&&previous.version===current.version)return;
 if(previous.version==='2.00'&&current.version==='2.0.0')return;
 const before=npmReleaseVersion(previous.version).split('.').map(Number);
 const after=next.split('.').map(Number);
 const index=before.findIndex((value,i)=>value!==after[i]);
 if(index<0||before[index]>after[index])throw Error('New deployments must advance the active version');
}
