import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {artifacts,sha256} from '../scripts/lib/artifacts.mjs';
import {partDigest} from '../scripts/lib/release-combination.mjs';

export async function stageWeb(root:string,id:number,code:string){
  const commit=id.toString(16).repeat(40), directory=join(root,commit+'-web');
  await mkdir(join(directory,'dist/src/web'),{recursive:true});
  const entry='dist/src/web/business.js';
  await writeFile(join(directory,entry),code);
  const manifest={formatVersion:1,role:'web',sourceCommit:commit,version:'2.0.'+id,
    runtime:await artifacts(join(directory,'dist')),dependencies:{}};
  const bytes=JSON.stringify(manifest);
  await writeFile(join(directory,'release.json'),bytes);
  return {directory,commit,digest:partDigest(manifest,[entry]),manifestSha256:sha256(bytes)};
}
